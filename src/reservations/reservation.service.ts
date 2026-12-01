import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
} from '@nestjs/common'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type {
  CreateAdminReservationInput,
  CreateReservationInput,
  AddConsumptionInput,
  CheckoutReservationInput,
  ConsumptionCharge,
  CashDayClosure,
  ExtendReservationInput,
  ReservationDiscount,
  Reservation,
} from './reservation.types.js'
import { ManagementService } from '../management/management.service.js'
import type { ManagementSettings } from '../management/management.types.js'

const getDateKey = (date: Date) => {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

const getDateKeyInTimeZone = (date: Date, timeZone: string) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date)
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]))
  return `${values.year}-${values.month}-${values.day}`
}

const PUBLIC_BOOKING_DAYS_AHEAD = 6
const fallbackCourtHourlyRates = {
  'wally-with-ball': 40,
  'wally-without-ball': 35,
  'raquet-hour': 40,
}

const roundMoney = (amount: number) => Math.round((amount + Number.EPSILON) * 100) / 100

@Injectable()
export class ReservationService {
  private readonly dataFile = join(process.cwd(), 'data', 'reservations.json')
  private writeQueue: Promise<void> = Promise.resolve()
  private mutationQueue: Promise<unknown> = Promise.resolve()

  constructor(private readonly management: ManagementService) {}

  private get cashClosuresFile() {
    return join(dirname(this.dataFile), 'cash-closures.json')
  }

  private async readCashClosures(): Promise<CashDayClosure[]> {
    try {
      const content = await readFile(this.cashClosuresFile, 'utf8')
      const parsed = JSON.parse(content)
      return Array.isArray(parsed) ? parsed : []
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }

  private async assertCashDayOpen(date: string) {
    const closures = await this.readCashClosures()
    if (closures.some((closure) => closure.date === date)) {
      throw new BadRequestException(`La caja del ${date} está cerrada; no se pueden registrar ventas ni cobros.`)
    }
  }

  private getAccountingDate(settings: ManagementSettings, date = new Date()) {
    return getDateKeyInTimeZone(date, settings.location.timeZone)
  }

  private normalizeRecipient(phone: string) {
    const digits = phone.replace(/\D/g, '')
    if (digits.startsWith('591') && digits.length === 11) return digits
    if (/^[567]\d{7}$/.test(digits)) return `591${digits}`
    return digits
  }

  async sendWhatsAppCode(reservation: Reservation) {
    const token = process.env.WHATSAPP_CLOUD_API_TOKEN
    const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID
    const templateName = process.env.WHATSAPP_TEMPLATE_NAME
    const recipient = this.normalizeRecipient(reservation.phone)
    const missingConfiguration = [
      !token && 'WHATSAPP_CLOUD_API_TOKEN',
      !phoneNumberId && 'WHATSAPP_PHONE_NUMBER_ID',
      !templateName && 'WHATSAPP_TEMPLATE_NAME',
    ].filter((key): key is string => Boolean(key))

    if (!token || !phoneNumberId || !templateName) {
      return {
        status: 'not-configured' as const,
        provider: 'meta-whatsapp-cloud-api' as const,
        recipient,
        missingConfiguration,
      }
    }

    const graphVersion = process.env.WHATSAPP_GRAPH_VERSION || 'v22.0'
    const url = `https://graph.facebook.com/${graphVersion}/${phoneNumberId}/messages`
    const templateLanguage = process.env.WHATSAPP_TEMPLATE_LANGUAGE || 'es_ES'
    const body = {
      messaging_product: 'whatsapp',
      to: recipient,
      type: 'template',
      template: {
        name: templateName,
        language: { code: templateLanguage },
        components: [{
          type: 'body',
          parameters: [{ type: 'text', text: reservation.id }],
        }],
      },
    }

    try {
      const response = await fetch(url, {
        method: 'POST',
        signal: AbortSignal.timeout(10_000),
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      })
      const payload = await response.json().catch(() => null)

      if (!response.ok) {
        const detail = payload?.error?.message
          || `WhatsApp respondió con estado HTTP ${response.status}.`
        return {
          status: 'failed' as const,
          provider: 'meta-whatsapp-cloud-api' as const,
          recipient,
          error: detail,
        }
      }

      return {
        status: 'sent' as const,
        provider: 'meta-whatsapp-cloud-api' as const,
        recipient,
      }
    } catch (error) {
      return {
        status: 'failed' as const,
        provider: 'meta-whatsapp-cloud-api' as const,
        recipient,
        error: error instanceof Error
          ? error.name === 'TimeoutError' || error.name === 'AbortError'
            ? 'WhatsApp no respondió dentro del tiempo esperado.'
            : error.message
          : 'No se pudo conectar con WhatsApp.',
      }
    }
  }

  async getCourts() {
    const settings = await this.management.getSettings()
    return settings.courts
      .filter((court) => court.active)
      .map(({ id, name }) => ({ id, name }))
  }

  getOpenHoursForDate(dateKey: string, settings: ManagementSettings) {
    const date = new Date(`${dateKey}T12:00:00`)
    if (Number.isNaN(date.getTime())) return []
    const period = settings.openingHours.courts.find((item) => item.days.includes(date.getDay()))
    if (!period) return []
    const opening = Number(period.opensAt.slice(0, 2)) * 60 + Number(period.opensAt.slice(3, 5))
    const closing = Number(period.closesAt.slice(0, 2)) * 60 + Number(period.closesAt.slice(3, 5))
    if (closing <= opening) return []
    return Array.from({ length: Math.floor((closing - opening) / 60) }, (_, index) =>
      `${String(Math.floor((opening + index * 60) / 60)).padStart(2, '0')}:${String((opening + index * 60) % 60).padStart(2, '0')}`,
    )
  }

  private getAllHourlySlots() {
    return Array.from({ length: 24 }, (_, hour) => `${String(hour).padStart(2, '0')}:00`)
  }

  private getCourtHourlyRate(
    gameType: Reservation['gameType'],
    ballProvidedByVenue: boolean | undefined,
    settings: ManagementSettings,
  ) {
    const priceId = gameType === 'Raquet'
      ? 'raquet-hour'
      : ballProvidedByVenue
        ? 'wally-with-ball'
        : 'wally-without-ball'
    const configuredPrice = settings.prices.find((price) => price.id === priceId)?.amount
    return Number(configuredPrice ?? fallbackCourtHourlyRates[priceId])
  }

  private getReservationFinancials(reservation: Reservation, settings: ManagementSettings) {
    const courtHourlyRate = reservation.courtHourlyRate
      ?? this.getCourtHourlyRate(reservation.gameType, reservation.ballProvidedByVenue, settings)
    const courtAmount = reservation.courtAmount
      ?? roundMoney(reservation.bookings.reduce((total, booking) =>
        total + booking.hours.length * courtHourlyRate, 0,
      ))
    const consumptionCharges = reservation.consumptionCharges ?? []
    const checkoutPayments = reservation.checkoutPayments ?? []
    const chargesAmount = consumptionCharges.reduce((total, charge) => total + charge.amount, 0)
    const totalAmount = roundMoney(courtAmount + chargesAmount)
    const discount = reservation.discount
    const discountAmount = discount
      ? roundMoney(discount.type === 'percent'
        ? totalAmount * discount.value / 100
        : discount.value)
      : 0
    let remainingDiscount = discountAmount
    const chargesInOrder = [...consumptionCharges].sort((first, second) =>
      first.createdAt.localeCompare(second.createdAt) || first.id.localeCompare(second.id),
    )
    const discountByCharge = new Map<string, number>()
    const accountPaidByCharge = new Map<string, number>(
      consumptionCharges.map((charge) => [charge.id, Number(charge.accountPaidAmount) || 0]),
    )

    const allocateToCharges = (credit: number) => {
      let remaining = credit
      for (const charge of chargesInOrder) {
        if (remaining <= 0) break
        if (charge.paid && charge.paymentMethod !== 'account') continue
        const alreadyCovered = (accountPaidByCharge.get(charge.id) ?? 0)
          + (discountByCharge.get(charge.id) ?? 0)
        const available = Math.max(0, charge.amount - alreadyCovered)
        const applied = Math.min(remaining, available)
        accountPaidByCharge.set(
          charge.id,
          roundMoney((accountPaidByCharge.get(charge.id) ?? 0) + applied),
        )
        remaining = roundMoney(remaining - applied)
      }
    }

    const depositAmount = Number(reservation.depositAmount) || 0
    let courtBalanceAmount = Math.max(0, courtAmount - Math.min(depositAmount, courtAmount))
    const discountOnCourt = Math.min(courtBalanceAmount, remainingDiscount)
    courtBalanceAmount = roundMoney(courtBalanceAmount - discountOnCourt)
    remainingDiscount = roundMoney(remainingDiscount - discountOnCourt)
    for (const charge of chargesInOrder) {
      if (remainingDiscount <= 0) break
      if (charge.paid && charge.paymentMethod !== 'account') continue
      const available = Math.max(
        0,
        charge.amount
        - (accountPaidByCharge.get(charge.id) ?? 0),
      )
      const applied = Math.min(remainingDiscount, available)
      discountByCharge.set(charge.id, applied)
      remainingDiscount = roundMoney(remainingDiscount - applied)
    }

    const paymentsInOrder = [...checkoutPayments].sort((first, second) =>
      first.createdAt.localeCompare(second.createdAt) || first.id.localeCompare(second.id),
    )
    for (const payment of paymentsInOrder) {
      if (payment.courtAllocatedAmount === undefined) {
        const appliedToCourt = Math.min(payment.amount, courtBalanceAmount)
        courtBalanceAmount = roundMoney(courtBalanceAmount - appliedToCourt)
        allocateToCharges(roundMoney(payment.amount - appliedToCourt))
        continue
      }

      courtBalanceAmount = roundMoney(
        Math.max(0, courtBalanceAmount - payment.courtAllocatedAmount),
      )
    }

    const calculatedCharges = consumptionCharges.map((charge) => {
      const accountPaidAmount = Math.min(
        charge.amount,
        accountPaidByCharge.get(charge.id) ?? 0,
      )
      const chargeDiscountAmount = Math.min(
        charge.amount - accountPaidAmount,
        discountByCharge.get(charge.id) ?? 0,
      )
      const directlyPaid = charge.paid && charge.paymentMethod !== 'account'
      const coveredByDiscount = accountPaidAmount + chargeDiscountAmount >= charge.amount
      const coveredByAccount = accountPaidAmount > 0 && coveredByDiscount
      const balanceAmount = directlyPaid || coveredByDiscount
        ? 0
        : roundMoney(Math.max(0, charge.amount - accountPaidAmount - chargeDiscountAmount))
      return {
        ...charge,
        paid: directlyPaid || coveredByAccount,
        paymentMethod: directlyPaid ? charge.paymentMethod : coveredByAccount ? 'account' : undefined,
        accountPaidAmount,
        discountAmount: chargeDiscountAmount,
        balanceAmount,
      }
    })
    const consumptionBalanceAmount = roundMoney(
      calculatedCharges.reduce((total, charge) => total + charge.balanceAmount, 0),
    )
    const balanceAmount = roundMoney(courtBalanceAmount + consumptionBalanceAmount)
    const directPayments = calculatedCharges.reduce((total, charge) =>
      total + (charge.paid && charge.paymentMethod !== 'account'
        ? Math.max(0, charge.amount - charge.accountPaidAmount - charge.discountAmount)
        : 0),
    0)
    const paidAmount = roundMoney(
      depositAmount
      + checkoutPayments.reduce((total, payment) => total + payment.amount, 0)
      + directPayments,
    )
    return {
      courtHourlyRate,
      courtAmount,
      consumptionCharges: calculatedCharges,
      checkoutPayments,
      totalAmount,
      discountAmount,
      paidAmount,
      courtBalanceAmount: roundMoney(courtBalanceAmount),
      consumptionBalanceAmount,
      balanceAmount,
    }
  }

  private getReservationStatus(reservation: Reservation) {
    return reservation.status ?? 'confirmed'
  }

  private getReservedHours(reservation: Reservation, date: string, courtId: number) {
    return new Set([
      ...reservation.bookings
        .filter((booking) => booking.date === date && booking.courtId === courtId)
        .flatMap((booking) => booking.hours),
      ...(reservation.consumptionCharges ?? [])
        .filter((charge) =>
          charge.kind === 'extension'
          && charge.bookingDate === date
          && charge.courtId === courtId,
        )
        .flatMap((charge) => charge.hours ?? []),
    ])
  }

  private assertCanManageConsumption(reservation: Reservation) {
    if (reservation.status === 'cancelled' || reservation.status === 'completed') {
      throw new BadRequestException('No se puede registrar consumo en una reserva cancelada o completada.')
    }
  }

  private assertDepositWithinCourt(depositAmount: number, courtAmount: number) {
    if (depositAmount > courtAmount) {
      throw new BadRequestException(
        `El anticipo no puede superar el costo total de las canchas (Bs ${courtAmount}).`,
      )
    }
  }

  private getOtherSalesDate(id: string) {
    const match = /^OTHER-(\d{4}-\d{2}-\d{2})$/i.exec(id.trim())
    return match && this.validateDate(match[1]) ? match[1] : null
  }

  private createOtherSalesAccount(date: string): Reservation {
    return {
      id: `OTHER-${date}`,
      isOtherSalesAccount: true,
      accountDate: date,
      reservationName: 'Otro',
      phone: '',
      gameType: 'Wally',
      depositAmount: 0,
      courtHourlyRate: 0,
      courtAmount: 0,
      consumptionCharges: [],
      checkoutPayments: [],
      bookings: [],
      createdAt: `${date}T12:00:00.000Z`,
      status: 'confirmed',
    }
  }

  private getPublicBookingDateRange() {
    const today = new Date()
    const end = new Date(today.getFullYear(), today.getMonth(), today.getDate())
    end.setDate(end.getDate() + PUBLIC_BOOKING_DAYS_AHEAD)
    return { startDate: getDateKey(today), endDate: getDateKey(end) }
  }

  private isValidHourlySlot(hour: string) {
    return /^(?:[01]\d|2[0-3]):00$/.test(hour)
  }

  async getAvailabilitySlots(dateKey: string) {
    if (!this.validateDate(dateKey)) throw new Error('La fecha proporcionada no es válida.')
    const settings = await this.management.getSettings()
    return this.getOpenHoursForDate(dateKey, settings)
  }

  private async readReservations(): Promise<Reservation[]> {
    try {
      const content = await readFile(this.dataFile, 'utf8')
      const parsed = JSON.parse(content)
      return Array.isArray(parsed) ? parsed : []
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }

  private persistReservations(reservations: Reservation[]) {
    const operation = this.writeQueue.then(async () => {
      await mkdir(dirname(this.dataFile), { recursive: true })
      const temporaryFile = `${this.dataFile}.tmp`
      await writeFile(temporaryFile, JSON.stringify(reservations, null, 2), 'utf8')
      await rename(temporaryFile, this.dataFile)
    })
    this.writeQueue = operation.catch(() => {})
    return operation
  }

  private async persistReservationsWithStockAdjustments(
    reservations: Reservation[],
    adjustments: Array<{ productId: string; delta: number }>,
  ) {
    if (adjustments.length === 0) {
      await this.persistReservations(reservations)
      return
    }

    await this.management.adjustProductStock(adjustments)
    try {
      await this.persistReservations(reservations)
    } catch (error) {
      try {
        await this.management.adjustProductStock(
          adjustments.map(({ productId, delta }) => ({ productId, delta: -delta })),
        )
      } catch (rollbackError) {
        const detail = rollbackError instanceof Error ? ` ${rollbackError.message}` : ''
        throw new InternalServerErrorException(
          `No se pudo guardar la venta ni restaurar el stock.${detail}`,
        )
      }
      throw error
    }
  }

  private async persistCashClosures(closures: CashDayClosure[]) {
    await mkdir(dirname(this.cashClosuresFile), { recursive: true })
    const temporaryFile = `${this.cashClosuresFile}.tmp`
    await writeFile(temporaryFile, JSON.stringify(closures, null, 2), 'utf8')
    await rename(temporaryFile, this.cashClosuresFile)
  }

  async getCashDayClosures(startDate: string, endDate: string) {
    if (!this.validateDate(startDate) || !this.validateDate(endDate) || startDate > endDate) {
      throw new BadRequestException('El rango de fechas del reporte no es válido.')
    }
    return (await this.readCashClosures())
      .filter((closure) => closure.date >= startDate && closure.date <= endDate)
      .sort((first, second) => first.date.localeCompare(second.date))
  }

  async closeCashDay(date: string) {
    if (!this.validateDate(date)) {
      throw new BadRequestException('La fecha de cierre de caja no es válida.')
    }
    const operation = this.mutationQueue.then(async () => {
      const settings = await this.management.getSettings()
      if (date > this.getAccountingDate(settings)) {
        throw new BadRequestException('No se puede cerrar una caja de una fecha futura.')
      }
      const closures = await this.readCashClosures()
      if (closures.some((closure) => closure.date === date)) {
        throw new BadRequestException(`La caja del ${date} ya está cerrada.`)
      }
      const closure = { date, closedAt: new Date().toISOString() }
      await this.persistCashClosures([...closures, closure])
      return closure
    })
    this.mutationQueue = operation.catch(() => {})
    return operation
  }

  private validateDate(date: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false
    const dateValue = new Date(`${date}T12:00:00`)
    if (Number.isNaN(dateValue.getTime())) return false
    return getDateKey(dateValue) === date
  }

  private validatePhone(phone: string) {
    const normalized = phone.replace(/[\s().-]/g, '')
    return /^(?:\+?591)?[567]\d{7}$/.test(normalized)
  }

  async getOccupied(date: string, courtId: number) {
    const settings = await this.management.getSettings()
    const court = settings.courts.find((item) => item.id === courtId && item.active)
    if (!this.validateDate(date) || !court) {
      throw new Error('Solicitud inválida.')
    }

    const reservations = (await this.readReservations())
      .filter((reservation) => !reservation.isOtherSalesAccount)
    const occupied = new Set<string>()

    for (const reservation of reservations) {
      if (reservation.status === 'cancelled') continue
      for (const hour of this.getReservedHours(reservation, date, courtId)) occupied.add(hour)
    }

    return {
      date,
      courtId,
      occupiedHours: Array.from(occupied).sort(),
      openHours: this.getOpenHoursForDate(date, settings),
    }
  }

  async getAdminAvailability(date: string, courtId: number) {
    const settings = await this.management.getSettings()
    const court = settings.courts.find((item) => item.id === courtId && item.active)
    if (!this.validateDate(date) || !court) {
      throw new BadRequestException('Solicitud inválida.')
    }

    const reservations = await this.readReservations()
    const occupied = new Set<string>()
    for (const reservation of reservations) {
      if (reservation.status === 'cancelled') continue
      for (const hour of this.getReservedHours(reservation, date, courtId)) occupied.add(hour)
    }

    return {
      date,
      courtId,
      occupiedHours: Array.from(occupied).sort(),
      openHours: this.getAllHourlySlots(),
    }
  }

  async searchAvailability(params: {
    startDate: string
    endDate: string
    courtId: string
    timeFrom: string
    timeTo: string
    duration: number
  }) {
    if (!this.validateDate(params.startDate) || !this.validateDate(params.endDate)) {
      throw new Error('Las fechas proporcionadas no son válidas.')
    }
    if (params.startDate > params.endDate) {
      throw new Error('La fecha final debe ser igual o posterior a la fecha inicial.')
    }
    const publicDateRange = this.getPublicBookingDateRange()
    if (
      params.startDate < publicDateRange.startDate
      || params.endDate > publicDateRange.endDate
    ) {
      throw new Error('La búsqueda pública solo permite fechas desde hoy hasta 6 días después (7 días contando hoy).')
    }
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(params.timeFrom)
      || !/^([01]\d|2[0-3]):[0-5]\d$/.test(params.timeTo)
      || params.timeFrom >= params.timeTo) {
      throw new Error('El rango horario no es válido.')
    }
    if (![1, 2, 3].includes(params.duration)) {
      throw new Error('La duración no es válida.')
    }

    const settings = await this.management.getSettings()
    const courts = settings.courts.filter((court) => court.active)
    const courtIds = params.courtId === 'all'
      ? courts.map((court) => court.id)
      : [Number(params.courtId)]
    if (courtIds.some((courtId) => !courts.some((court) => court.id === courtId))) {
      throw new Error('La cancha seleccionada no existe.')
    }

    const reservations = await this.readReservations()
    const results: Array<{ date: string; court: { id: number; name: string }; hours: string[] }> = []
    const current = new Date(`${params.startDate}T12:00:00`)
    const end = new Date(`${params.endDate}T12:00:00`)

    while (current <= end) {
      const date = getDateKey(current)
      for (const courtId of courtIds) {
        const court = courts.find((item) => item.id === courtId)!
        const openHours = this.getOpenHoursForDate(date, settings)
        const occupied = new Set<string>()

        for (const reservation of reservations) {
          if (reservation.status === 'cancelled') continue
          for (const hour of this.getReservedHours(reservation, date, courtId)) occupied.add(hour)
        }

        for (let index = 0; index < openHours.length; index += 1) {
          const startTime = openHours[index]
          const hours = openHours.slice(index, index + params.duration)
          if (hours.length !== params.duration || startTime < params.timeFrom) continue

          const lastHour = Number(hours.at(-1)!.slice(0, 2))
          const endTime = `${String(lastHour + 1).padStart(2, '0')}:00`
          if (endTime <= params.timeTo && !hours.some((hour) => occupied.has(hour))) {
            results.push({ date, court: { id: court.id, name: court.name }, hours })
          }
        }
      }
      current.setDate(current.getDate() + 1)
    }

    return results
  }

  async createReservation(input: CreateReservationInput) {
    return this.queueReservationCreation(input, true)
  }

  async createAdminReservation(input: CreateAdminReservationInput) {
    return this.queueReservationCreation(input, false)
  }

  private queueReservationCreation(
    input: CreateReservationInput | CreateAdminReservationInput,
    requirePaymentMethod: boolean,
  ) {
    const operation = this.mutationQueue.then(() =>
      this.createReservationLocked(input, requirePaymentMethod),
    )
    this.mutationQueue = operation.catch(() => {})
    return operation
  }

  private async createReservationLocked(
    input: CreateReservationInput | CreateAdminReservationInput,
    requirePaymentMethod: boolean,
  ) {
    if (!input?.reservationName?.trim()) {
      throw new BadRequestException('El nombre de la reserva es obligatorio.')
    }
    if (!this.validatePhone(input.phone?.trim() ?? '')) {
      throw new BadRequestException('Ingresa un celular boliviano válido.')
    }
    if (!['Wally', 'Raquet'].includes(input.gameType)) {
      throw new BadRequestException('El tipo de juego no es válido.')
    }
    if (
      requirePaymentMethod
      && input.gameType === 'Wally'
      && typeof input.ballProvidedByVenue !== 'boolean'
    ) {
      throw new BadRequestException('Selecciona si la reserva de Wally será con balón o sin balón.')
    }
    const paymentMethod = 'paymentMethod' in input ? input.paymentMethod : undefined
    const validPaymentMethods = ['Pago por QR', 'Confirmación por WhatsApp']
    if (
      (requirePaymentMethod && !validPaymentMethods.includes(paymentMethod ?? ''))
      || (paymentMethod !== undefined && !validPaymentMethods.includes(paymentMethod))
    ) {
      throw new BadRequestException('El método de pago no es válido.')
    }
    const depositAmount = 'depositAmount' in input ? input.depositAmount ?? 0 : 0
    const depositPaymentMethod = 'depositPaymentMethod' in input
      ? input.depositPaymentMethod
      : undefined
    if (!Number.isFinite(depositAmount) || depositAmount < 0) {
      throw new BadRequestException('El anticipo debe ser un monto válido igual o mayor a cero.')
    }
    if (
      !Array.isArray(input.bookings)
      || input.bookings.length === 0
      || input.bookings.some((booking) => !booking || !Array.isArray(booking.hours))
    ) {
      throw new BadRequestException('Selecciona al menos un horario antes de confirmar.')
    }

    const normalizedBookings = input.bookings.map((booking) => ({
      date: booking.date,
      courtId: Number(booking.courtId),
      hours: Array.from(new Set(booking.hours)),
    }))

    const settings = await this.management.getSettings()
    const reservations = await this.readReservations()
    const requestedSlots = new Set<string>()
    const publicDateRange = requirePaymentMethod ? this.getPublicBookingDateRange() : null

    for (const booking of normalizedBookings) {
      const court = settings.courts.find((item) => item.id === booking.courtId && item.active)
      if (!this.validateDate(booking.date) || !court || booking.hours.length === 0) {
        throw new BadRequestException('Hay horarios inválidos en la reserva.')
      }
      if (requirePaymentMethod) {
        if (publicDateRange && booking.date < publicDateRange.startDate) {
          throw new BadRequestException('No puedes reservar horarios en una fecha pasada.')
        }
        if (publicDateRange && booking.date > publicDateRange.endDate) {
          throw new BadRequestException('Las reservas públicas solo permiten fechas hasta 6 días después (7 días contando hoy).')
        }
      }

      const openHours = requirePaymentMethod
        ? new Set(this.getOpenHoursForDate(booking.date, settings))
        : null
      for (const hour of booking.hours) {
        const isAllowedHour = openHours ? openHours.has(hour) : this.isValidHourlySlot(hour)
        if (!isAllowedHour) {
          throw new BadRequestException(openHours
            ? `El horario ${hour} no está dentro del horario de atención.`
            : `El horario ${hour} no es válido.`)
        }
        const requestedSlot = `${booking.date}:${booking.courtId}:${hour}`
        if (requestedSlots.has(requestedSlot)) {
          throw new BadRequestException(`El horario ${hour} está repetido en la solicitud.`)
        }
        requestedSlots.add(requestedSlot)
      }

      const occupied = new Set<string>()
      for (const reservation of reservations) {
        if (reservation.status === 'cancelled') continue
        for (const hour of this.getReservedHours(reservation, booking.date, booking.courtId)) {
          occupied.add(hour)
        }
      }

      const conflict = booking.hours.find((hour) => occupied.has(hour))
      if (conflict) throw new BadRequestException(`El horario ${conflict} ya está ocupado.`)
    }

    const courtHourlyRate = this.getCourtHourlyRate(
      input.gameType,
      input.ballProvidedByVenue,
      settings,
    )
    const courtAmount = roundMoney(
      normalizedBookings.reduce((total, booking) =>
        total + booking.hours.length * courtHourlyRate, 0,
      ),
    )
    this.assertDepositWithinCourt(depositAmount, courtAmount)
    if (depositAmount > 0) {
      if (!['qr', 'cash'].includes(depositPaymentMethod ?? '')) {
        throw new BadRequestException('Selecciona si el anticipo se recibió por QR o físico.')
      }
      await this.assertCashDayOpen(this.getAccountingDate(settings))
    }
    const createdAt = new Date().toISOString()
    const reservation: Reservation = {
      id: `WR-${randomUUID().toUpperCase()}`,
      reservationName: input.reservationName.trim(),
      phone: input.phone.trim(),
      gameType: input.gameType,
      ...(input.gameType === 'Wally' && typeof input.ballProvidedByVenue === 'boolean'
        ? { ballProvidedByVenue: input.ballProvidedByVenue }
        : {}),
      ...(paymentMethod ? { paymentMethod } : {}),
      depositAmount,
      ...(depositAmount > 0
        ? {
            depositPaymentMethod,
            depositReceivedAt: createdAt,
            depositPayments: [{
              id: randomUUID(),
              amount: depositAmount,
              paymentMethod: depositPaymentMethod,
              receivedAt: createdAt,
            }],
          }
        : {}),
      courtHourlyRate,
      courtAmount,
      consumptionCharges: [],
      checkoutPayments: [],
      bookings: normalizedBookings,
      createdAt,
      status: 'confirmed',
    }

    const whatsappDelivery = await this.sendWhatsAppCode(reservation)
    const reservationWithDelivery = { ...reservation, whatsappDelivery }

    await this.persistReservations([
      ...reservations,
      reservationWithDelivery,
    ])
    return reservationWithDelivery
  }

  async getAdminReservationAvailability(id: string, date: string, courtId: number) {
    const settings = await this.management.getSettings()
    const court = settings.courts.find((item) => item.id === courtId)
    if (!this.validateDate(date) || !court) {
      throw new BadRequestException('Solicitud inválida.')
    }

    const reservations = await this.readReservations()
    const reservation = reservations.find((item) =>
      item.id.toUpperCase() === id.trim().toUpperCase(),
    )
    if (!reservation || reservation.isOtherSalesAccount) return null

    const occupied = new Set<string>()
    for (const item of reservations) {
      if (item.status === 'cancelled') continue
      for (const hour of this.getReservedHours(item, date, courtId)) occupied.add(hour)
    }
    const ownHours = this.getReservedHours(reservation, date, courtId)

    return {
      date,
      courtId,
      occupiedHours: Array.from(occupied).filter((hour) => !ownHours.has(hour)).sort(),
      openHours: this.getAllHourlySlots(),
    }
  }

  async updateAdminReservation(id: string, input: CreateAdminReservationInput) {
    const operation = this.mutationQueue.then(async () => {
      const reservations = await this.readReservations()
      const reservation = reservations.find((item) =>
        item.id.toUpperCase() === id.trim().toUpperCase(),
      )
      if (!reservation || reservation.isOtherSalesAccount) return null
      if (reservation.status === 'cancelled') {
        throw new BadRequestException('No se puede modificar una reserva cancelada.')
      }
      if (!input?.reservationName?.trim()) {
        throw new BadRequestException('El nombre de la reserva es obligatorio.')
      }
      if (!this.validatePhone(input.phone?.trim() ?? '')) {
        throw new BadRequestException('Ingresa un celular boliviano válido.')
      }
      if (!['Wally', 'Raquet'].includes(input.gameType)) {
        throw new BadRequestException('El tipo de juego no es válido.')
      }
      const depositAmount = input.depositAmount ?? reservation.depositAmount ?? 0
      if (!Number.isFinite(depositAmount) || depositAmount < 0) {
        throw new BadRequestException('El anticipo debe ser un monto válido igual o mayor a cero.')
      }
      if (
        !Array.isArray(input.bookings)
        || input.bookings.length === 0
        || input.bookings.some((booking) => !booking || !Array.isArray(booking.hours))
      ) {
        throw new BadRequestException('La reserva debe conservar al menos un horario.')
      }

      const bookings = input.bookings.map((booking) => ({
        date: booking.date,
        courtId: Number(booking.courtId),
        hours: Array.from(new Set(booking.hours)),
      }))
      const settings = await this.management.getSettings()
      const otherReservations = reservations.filter((item) =>
        item.id.toUpperCase() !== reservation.id.toUpperCase() && item.status !== 'cancelled',
      )
      const selectedHours = new Set<string>()

      for (const booking of bookings) {
        const court = settings.courts.find((item) => item.id === booking.courtId)
        const isExistingBooking = reservation.bookings.some((existing) =>
          existing.date === booking.date
          && existing.courtId === booking.courtId
          && existing.hours.length === booking.hours.length
          && existing.hours.every((hour) => booking.hours.includes(hour)),
        )
        if (
          !this.validateDate(booking.date)
          || !court
          || (!court.active && !isExistingBooking)
          || booking.hours.length === 0
        ) {
          throw new BadRequestException('Hay horarios inválidos en la reserva.')
        }
        const dateCourtKey = `${booking.date}:${booking.courtId}`
        for (const hour of booking.hours) {
          if (!this.isValidHourlySlot(hour)) {
            throw new BadRequestException(`El horario ${hour} no es válido.`)
          }
          const uniqueHourKey = `${dateCourtKey}:${hour}`
          if (selectedHours.has(uniqueHourKey)) {
            throw new BadRequestException(`El horario ${hour} está repetido en la reserva.`)
          }
          selectedHours.add(uniqueHourKey)
          if (otherReservations.some((item) =>
            this.getReservedHours(item, booking.date, booking.courtId).has(hour),
          )) {
            throw new BadRequestException(`El horario ${hour} ya está ocupado.`)
          }
          const ownExtensions = (reservation.consumptionCharges ?? [])
            .filter((charge) =>
              charge.kind === 'extension'
              && charge.bookingDate === booking.date
              && charge.courtId === booking.courtId,
            )
            .some((charge) => charge.hours?.includes(hour))
          if (ownExtensions) {
            throw new BadRequestException(`El horario ${hour} ya está registrado como extensión de esta reserva.`)
          }
        }
      }

      const ballProvidedByVenue = input.gameType === 'Wally'
        ? input.ballProvidedByVenue ?? reservation.ballProvidedByVenue
        : undefined
      const courtHourlyRate = this.getCourtHourlyRate(input.gameType, ballProvidedByVenue, settings)
      const courtAmount = roundMoney(
        bookings.reduce((total, booking) => total + booking.hours.length * courtHourlyRate, 0),
      )
      this.assertDepositWithinCourt(depositAmount, courtAmount)
      const previousDepositAmount = Number(reservation.depositAmount) || 0
      const depositIncreased = depositAmount > previousDepositAmount
      const depositPayments = [...(reservation.depositPayments ?? [])]
      if (depositPayments.length === 0 && previousDepositAmount > 0) {
        depositPayments.push({
          id: randomUUID(),
          amount: previousDepositAmount,
          paymentMethod: reservation.depositPaymentMethod,
          receivedAt: reservation.depositReceivedAt ?? reservation.createdAt,
        })
      }
      if (depositIncreased) {
        if (!['qr', 'cash'].includes(input.depositPaymentMethod ?? '')) {
          throw new BadRequestException('Selecciona si el nuevo anticipo se recibió por QR o físico.')
        }
        await this.assertCashDayOpen(this.getAccountingDate(settings))
        const receivedAt = new Date().toISOString()
        depositPayments.push({
          id: randomUUID(),
          amount: roundMoney(depositAmount - previousDepositAmount),
          paymentMethod: input.depositPaymentMethod,
          receivedAt,
        })
      } else if (depositAmount < previousDepositAmount) {
        let amountToRemove = roundMoney(previousDepositAmount - depositAmount)
        for (let index = depositPayments.length - 1; index >= 0 && amountToRemove > 0; index -= 1) {
          const payment = depositPayments[index]
          await this.assertCashDayOpen(this.getAccountingDate(
            settings,
            new Date(payment.receivedAt),
          ))
          const removed = Math.min(amountToRemove, payment.amount)
          payment.amount = roundMoney(payment.amount - removed)
          amountToRemove = roundMoney(amountToRemove - removed)
        }
        if (amountToRemove > 0) {
          throw new BadRequestException('No se pudo ajustar el historial de anticipos de la reserva.')
        }
      }
      const activeDepositPayments = depositPayments.filter((payment) => payment.amount > 0)
      const latestDepositPayment = activeDepositPayments.at(-1)
      Object.assign(reservation, {
        reservationName: input.reservationName.trim(),
        phone: input.phone.trim(),
        gameType: input.gameType,
        ballProvidedByVenue,
        depositAmount,
        depositPayments: activeDepositPayments,
        depositPaymentMethod: latestDepositPayment?.paymentMethod,
        depositReceivedAt: latestDepositPayment?.receivedAt,
        courtHourlyRate,
        courtAmount,
        bookings,
      })
      await this.persistReservations(reservations)
      return { ...reservation }
    })
    this.mutationQueue = operation.catch(() => {})
    return operation
  }

  async addConsumption(id: string, input: AddConsumptionInput) {
    const operation = this.mutationQueue.then(async () => {
      if (
        !Array.isArray(input?.items)
        || input.items.length === 0
        || typeof input.paid !== 'boolean'
        || (input.paid && !['qr', 'cash'].includes(input.paymentMethod ?? ''))
      ) {
        throw new BadRequestException('Selecciona productos y revisa cómo se pagará el consumo.')
      }

      const reservations = await this.readReservations()
      let reservation = reservations.find((item) =>
        item.id.toUpperCase() === id.trim().toUpperCase(),
      )
      if (!reservation) {
        const accountDate = this.getOtherSalesDate(id)
        if (accountDate) {
          reservation = this.createOtherSalesAccount(accountDate)
          reservations.push(reservation)
        }
      }
      if (!reservation) return null
      this.assertCanManageConsumption(reservation)

      const settings = await this.management.getSettings()
      const accountingDate = reservation.isOtherSalesAccount
        ? reservation.accountDate ?? this.getAccountingDate(settings)
        : this.getAccountingDate(settings)
      await this.assertCashDayOpen(accountingDate)
      if (input.paid) await this.assertCashDayOpen(this.getAccountingDate(settings))
      const products = input.items.map((item) => {
        const product = settings.products.find((candidate) =>
          candidate.id === item.productId && candidate.active,
        )
        if (
          !product
          || !Number.isInteger(item.quantity)
          || item.quantity < 1
          || item.quantity > 99
          || (item.description !== undefined
            && (typeof item.description !== 'string' || item.description.trim().length > 140))
        ) {
          throw new BadRequestException('Revisa los productos, las cantidades y sus descripciones.')
        }
        return {
          product,
          quantity: item.quantity,
          description: item.description?.trim() ?? '',
        }
      })
      const requestedQuantities = new Map<string, number>()
      for (const { product, quantity } of products) {
        requestedQuantities.set(
          product.id,
          (requestedQuantities.get(product.id) ?? 0) + quantity,
        )
      }
      for (const [productId, quantity] of requestedQuantities) {
        const product = settings.products.find((item) => item.id === productId)
        if (!product || product.stock < quantity) {
          throw new BadRequestException(
            `Stock insuficiente para ${product?.name ?? 'el producto'}. Disponible: ${product?.stock ?? 0} unidades.`,
          )
        }
      }

      const createdAt = new Date().toISOString()
      const charges: ConsumptionCharge[] = products.map(({ product, quantity, description }) => ({
        id: randomUUID(),
        kind: 'product',
        productId: product.id,
        category: product.category,
        name: product.name,
        description,
        quantity,
        unitPrice: product.price,
        amount: roundMoney(product.price * quantity),
        paid: input.paid,
        ...(input.paid ? { paymentMethod: input.paymentMethod } : {}),
        createdAt,
        ...(input.paid ? { paidAt: createdAt } : {}),
      }))
      reservation.consumptionCharges = [...(reservation.consumptionCharges ?? []), ...charges]
      await this.persistReservationsWithStockAdjustments(
        reservations,
        [...requestedQuantities].map(([productId, quantity]) => ({
          productId,
          delta: -quantity,
        })),
      )
      return { ...reservation }
    })
    this.mutationQueue = operation.catch(() => {})
    return operation
  }

  async removeConsumptionCharge(id: string, chargeId: string) {
    const operation = this.mutationQueue.then(async () => {
      const reservations = await this.readReservations()
      const reservation = reservations.find((item) =>
        item.id.toUpperCase() === id.trim().toUpperCase(),
      )
      if (!reservation) return null
      this.assertCanManageConsumption(reservation)

      const charges = reservation.consumptionCharges ?? []
      const charge = charges.find((item) => item.id === chargeId)
      if (!charge) return null
      const settings = await this.management.getSettings()
      await this.assertCashDayOpen(this.getAccountingDate(settings, new Date(charge.createdAt)))
      const account = this.getReservationFinancials(reservation, settings)
      const chargeAccount = account.consumptionCharges.find((item) => item.id === chargeId)
      if (
        charge.kind !== 'product'
        || !chargeAccount
        || chargeAccount.paid
        || chargeAccount.accountPaidAmount > 0
      ) {
        throw new BadRequestException('Solo se pueden eliminar productos pendientes de pago.')
      }

      reservation.consumptionCharges = charges.filter((item) => item.id !== chargeId)
      const stockAdjustments = charge.productId
        && settings.products.some((product) => product.id === charge.productId)
        ? [{ productId: charge.productId, delta: charge.quantity }]
        : []
      await this.persistReservationsWithStockAdjustments(
        reservations,
        stockAdjustments,
      )
      return { ...reservation }
    })
    this.mutationQueue = operation.catch(() => {})
    return operation
  }

  async payConsumptionCharge(id: string, chargeId: string, paymentMethod: string) {
    const operation = this.mutationQueue.then(async () => {
      if (!['qr', 'cash'].includes(paymentMethod)) {
        throw new BadRequestException('Selecciona un método de pago válido.')
      }

      const reservations = await this.readReservations()
      const reservation = reservations.find((item) =>
        item.id.toUpperCase() === id.trim().toUpperCase(),
      )
      if (!reservation) return null
      this.assertCanManageConsumption(reservation)

      const charge = (reservation.consumptionCharges ?? []).find((item) => item.id === chargeId)
      if (!charge) return null
      const settings = await this.management.getSettings()
      await this.assertCashDayOpen(this.getAccountingDate(settings))
      const account = this.getReservationFinancials(reservation, settings)
      const chargeAccount = account.consumptionCharges.find((item) => item.id === chargeId)
      if (
        charge.kind !== 'product'
        || !chargeAccount
        || chargeAccount.paid
        || chargeAccount.balanceAmount <= 0
      ) {
        throw new BadRequestException('Solo se pueden registrar pagos de productos pendientes.')
      }

      charge.paid = true
      charge.paymentMethod = paymentMethod === 'qr' ? 'qr' : 'cash'
      charge.paidAt = new Date().toISOString()
      await this.persistReservations(reservations)
      return {
        ...reservation,
        ...this.getReservationFinancials(reservation, settings),
      }
    })
    this.mutationQueue = operation.catch(() => {})
    return operation
  }

  async undoConsumptionChargePayment(id: string, chargeId: string) {
    const operation = this.mutationQueue.then(async () => {
      const reservations = await this.readReservations()
      const reservation = reservations.find((item) =>
        item.id.toUpperCase() === id.trim().toUpperCase(),
      )
      if (!reservation) return null
      this.assertCanManageConsumption(reservation)

      const charge = (reservation.consumptionCharges ?? []).find((item) => item.id === chargeId)
      if (!charge) return null
      if (charge.kind !== 'product' || !charge.paid || charge.paymentMethod === 'account') {
        throw new BadRequestException('Solo se puede deshacer el pago individual de un producto.')
      }

      const settings = await this.management.getSettings()
      const paidAt = charge.paidAt ?? charge.createdAt
      await this.assertCashDayOpen(this.getAccountingDate(settings, new Date(paidAt)))
      charge.paid = false
      delete charge.paymentMethod
      delete charge.paidAt
      await this.persistReservations(reservations)
      return {
        ...reservation,
        ...this.getReservationFinancials(reservation, settings),
      }
    })
    this.mutationQueue = operation.catch(() => {})
    return operation
  }

  async extendReservation(id: string, input: ExtendReservationInput) {
    const operation = this.mutationQueue.then(async () => {
      if (
        !this.validateDate(input?.date)
        || !Number.isInteger(input?.courtId)
        || !Array.isArray(input?.hours)
        || input.hours.length === 0
        || ![30, 60, 90, 120].includes(input.minutes)
        || typeof input.paid !== 'boolean'
        || (input.paid && !['qr', 'cash'].includes(input.paymentMethod ?? ''))
      ) {
        throw new BadRequestException('Revisa el horario y la duración de la extensión.')
      }

      const reservations = await this.readReservations()
      const reservation = reservations.find((item) =>
        item.id.toUpperCase() === id.trim().toUpperCase(),
      )
      if (!reservation) return null
      this.assertCanManageConsumption(reservation)
      if (reservation.isOtherSalesAccount) {
        throw new BadRequestException('La cuenta Otro no tiene horarios para extender.')
      }

      const targetHours = [...new Set(input.hours)].sort()
      const targetBooking = reservation.bookings.find((booking) =>
        booking.date === input.date
        && booking.courtId === input.courtId
        && booking.hours.length === targetHours.length
        && [...booking.hours].sort().every((hour, index) => hour === targetHours[index]),
      )
      if (!targetBooking) {
        throw new BadRequestException('No encontramos ese horario dentro de la reserva.')
      }
      const sortedHours = [...targetBooking.hours].sort()
      const bookingExtensionHours = (reservation.consumptionCharges ?? [])
        .filter((charge) =>
          charge.kind === 'extension'
          && charge.bookingDate === input.date
          && charge.courtId === input.courtId
          && [...(charge.bookingHours ?? [])].sort().join(',') === targetHours.join(','),
        )
        .flatMap((charge) => charge.hours ?? [])
      const effectiveHours = [...new Set([...sortedHours, ...bookingExtensionHours])].sort()
      if (effectiveHours.some((hour, index) =>
        index > 0 && Number(hour.slice(0, 2)) !== Number(effectiveHours[index - 1].slice(0, 2)) + 1,
      )) {
        throw new BadRequestException('Solo se puede extender un bloque de horas consecutivas.')
      }

      const settings = await this.management.getSettings()
      await this.assertCashDayOpen(this.getAccountingDate(settings))
      if (input.date < getDateKeyInTimeZone(new Date(), settings.location.timeZone)) {
        throw new BadRequestException('No se puede extender una reserva de una fecha pasada.')
      }
      const court = settings.courts.find((item) => item.id === input.courtId)
      if (!court) throw new BadRequestException('La cancha de la reserva ya no está disponible.')
      const lastHour = Number(effectiveHours[effectiveHours.length - 1].slice(0, 2))
      const extensionSlotCount = Math.ceil(input.minutes / 60)
      const extensionHours = Array.from({ length: extensionSlotCount }, (_, index) =>
        `${String(lastHour + 1 + index).padStart(2, '0')}:00`,
      )
      const openHours = new Set(this.getOpenHoursForDate(input.date, settings))
      if (extensionHours.some((hour) => !openHours.has(hour))) {
        throw new BadRequestException('La extensión excede el horario de atención del local.')
      }

      const occupiedByAnotherBooking = reservations.some((otherReservation) =>
        otherReservation.status !== 'cancelled'
        && extensionHours.some((hour) =>
          this.getReservedHours(otherReservation, input.date, input.courtId).has(hour),
        ),
      )
      if (occupiedByAnotherBooking) {
        throw new BadRequestException('La cancha ya está reservada durante ese horario; no se puede extender.')
      }

      const hourlyRate = this.getCourtHourlyRate(
        reservation.gameType,
        reservation.ballProvidedByVenue,
        settings,
      )
      const amount = roundMoney(hourlyRate * input.minutes / 60)
      const createdAt = new Date().toISOString()
      const charge: ConsumptionCharge = {
        id: randomUUID(),
        kind: 'extension',
        bookingDate: input.date,
        courtId: input.courtId,
        bookingHours: sortedHours,
        hours: extensionHours,
        name: `Horas extra · ${court.name}`,
        description: `${extensionHours[0]}–${String(
          Math.floor((lastHour * 60 + 60 + input.minutes) / 60),
        ).padStart(2, '0')}:${String((lastHour * 60 + 60 + input.minutes) % 60).padStart(2, '0')}`,
        quantity: input.minutes / 60,
        unitPrice: hourlyRate,
        amount,
        paid: input.paid,
        ...(input.paid ? { paymentMethod: input.paymentMethod } : {}),
        createdAt,
        ...(input.paid ? { paidAt: createdAt } : {}),
      }
      reservation.consumptionCharges = [...(reservation.consumptionCharges ?? []), charge]
      await this.persistReservations(reservations)
      return { ...reservation }
    })
    this.mutationQueue = operation.catch(() => {})
    return operation
  }

  async checkoutReservation(id: string, input: CheckoutReservationInput) {
    const operation = this.mutationQueue.then(async () => {
      const qrAmount = Number(input?.qrAmount)
      const cashAmount = Number(input?.cashAmount)
      if (
        !Number.isFinite(qrAmount)
        || qrAmount < 0
        || !Number.isFinite(cashAmount)
        || cashAmount < 0
      ) {
        throw new BadRequestException('Ingresa montos de pago válidos para QR y pago físico.')
      }

      const reservations = await this.readReservations()
      const reservation = reservations.find((item) =>
        item.id.toUpperCase() === id.trim().toUpperCase(),
      )
      if (!reservation) return null
      this.assertCanManageConsumption(reservation)

      const settings = await this.management.getSettings()
      if (qrAmount + cashAmount > 0 || input.discount) {
        await this.assertCashDayOpen(this.getAccountingDate(settings))
      }
      const checkoutPayments = reservation.checkoutPayments ?? []
      let discount: ReservationDiscount | undefined = reservation.discount
      if (input.discount) {
        const candidate = input.discount
        if (
          !['amount', 'percent'].includes(candidate.type)
          || !Number.isFinite(candidate.value)
          || candidate.value < 0
          || (candidate.type === 'percent' && candidate.value > 100)
          || typeof candidate.reason !== 'string'
          || candidate.reason.trim().length > 100
        ) {
          throw new BadRequestException('Revisa el descuento y el motivo ingresado.')
        }
        if (checkoutPayments.length > 0) {
          throw new BadRequestException('No se puede cambiar el descuento después de registrar un cobro.')
        }
        const current = this.getReservationFinancials(reservation, settings)
        const uncollectedAmount = current.balanceAmount
        const discountAmount = roundMoney(candidate.type === 'percent'
          ? current.totalAmount * candidate.value / 100
          : candidate.value)
        if (discountAmount > uncollectedAmount) {
          throw new BadRequestException('El descuento no puede superar el saldo pendiente antes del descuento.')
        }
        discount = {
          type: candidate.type,
          value: candidate.value,
          reason: candidate.reason.trim(),
        }
      }

      const financials = this.getReservationFinancials(
        { ...reservation, discount },
        settings,
      )
      const amount = roundMoney(qrAmount + cashAmount)
      if (amount > financials.balanceAmount) {
        throw new BadRequestException('El monto recibido no puede superar el saldo pendiente.')
      }
      if (financials.balanceAmount > 0 && amount <= 0) {
        throw new BadRequestException('Ingresa al menos un monto recibido para registrar el cobro.')
      }

      if (discount) reservation.discount = discount
      let remainingPayment = amount
      const courtAllocatedAmount = Math.min(remainingPayment, financials.courtBalanceAmount)
      remainingPayment = roundMoney(remainingPayment - courtAllocatedAmount)
      const chargeAllocations: Array<{ chargeId: string; amount: number }> = []
      const chargesById = new Map(
        (reservation.consumptionCharges ?? []).map((charge) => [charge.id, charge]),
      )
      const chargesInOrder = [...financials.consumptionCharges].sort((first, second) =>
        first.createdAt.localeCompare(second.createdAt) || first.id.localeCompare(second.id),
      )
      for (const charge of chargesInOrder) {
        if (remainingPayment <= 0) break
        const allocation = roundMoney(Math.min(remainingPayment, charge.balanceAmount))
        if (allocation <= 0) continue
        const storedCharge = chargesById.get(charge.id)
        if (!storedCharge) continue
        storedCharge.accountPaidAmount = roundMoney(
          (Number(storedCharge.accountPaidAmount) || 0) + allocation,
        )
        const remainingChargeBalance = roundMoney(charge.balanceAmount - allocation)
        if (remainingChargeBalance <= 0) {
          storedCharge.paid = true
          storedCharge.paymentMethod = 'account'
        }
        chargeAllocations.push({ chargeId: charge.id, amount: allocation })
        remainingPayment = roundMoney(remainingPayment - allocation)
      }

      if (amount > 0 || financials.balanceAmount === 0) {
        reservation.checkoutPayments = [
          ...checkoutPayments,
          {
            id: randomUUID(),
            amount,
            qrAmount: roundMoney(qrAmount),
            cashAmount: roundMoney(cashAmount),
            createdAt: new Date().toISOString(),
            courtAllocatedAmount,
            chargeAllocations,
          },
        ]
      }
      await this.persistReservations(reservations)
      return {
        ...reservation,
        ...this.getReservationFinancials(reservation, settings),
      }
    })
    this.mutationQueue = operation.catch(() => {})
    return operation
  }

  async undoCheckoutPayment(id: string, paymentId: string) {
    const operation = this.mutationQueue.then(async () => {
      const reservations = await this.readReservations()
      const reservation = reservations.find((item) =>
        item.id.toUpperCase() === id.trim().toUpperCase(),
      )
      if (!reservation) return null
      this.assertCanManageConsumption(reservation)

      const checkoutPayments = reservation.checkoutPayments ?? []
      const lastPayment = checkoutPayments.at(-1)
      if (!lastPayment || lastPayment.id !== paymentId) {
        throw new BadRequestException('Solo se puede deshacer el último cobro registrado.')
      }
      const settings = await this.management.getSettings()
      await this.assertCashDayOpen(this.getAccountingDate(settings, new Date(lastPayment.createdAt)))
      const allocatedChargeIds = new Set(
        (lastPayment.chargeAllocations ?? []).map((allocation) => allocation.chargeId),
      )
      if ((reservation.consumptionCharges ?? []).some((charge) =>
        allocatedChargeIds.has(charge.id)
        && charge.paid
        && charge.paymentMethod !== 'account',
      )) {
        throw new BadRequestException(
          'Deshaz primero el pago individual de los productos cubiertos por este cobro.',
        )
      }

      reservation.checkoutPayments = checkoutPayments.slice(0, -1)
      const chargesById = new Map(
        (reservation.consumptionCharges ?? []).map((charge) => [charge.id, charge]),
      )
      for (const allocation of lastPayment.chargeAllocations ?? []) {
        const charge = chargesById.get(allocation.chargeId)
        if (!charge) continue
        const remainingAmount = roundMoney(
          (Number(charge.accountPaidAmount) || 0) - allocation.amount,
        )
        if (remainingAmount > 0) {
          charge.accountPaidAmount = remainingAmount
        } else {
          delete charge.accountPaidAmount
        }
      }
      const account = this.getReservationFinancials(reservation, settings)
      const calculatedCharges = new Map(account.consumptionCharges.map((charge) => [charge.id, charge]))
      for (const charge of reservation.consumptionCharges ?? []) {
        if (charge.paymentMethod !== 'account') continue
        const calculatedCharge = calculatedCharges.get(charge.id)
        if (calculatedCharge?.paid) continue
        charge.paid = false
        delete charge.paymentMethod
      }
      await this.persistReservations(reservations)
      return {
        ...reservation,
        ...this.getReservationFinancials(reservation, settings),
      }
    })
    this.mutationQueue = operation.catch(() => {})
    return operation
  }

  async getAdminOverview() {
    const reservations = (await this.readReservations())
      .filter((reservation) => !reservation.isOtherSalesAccount)
    const today = getDateKey(new Date())
    const activeReservations = reservations.filter((reservation) => reservation.status !== 'cancelled')
    const statusCounts = {
      pending: reservations.filter((reservation) => reservation.status === 'pending').length,
      confirmed: reservations.filter((reservation) => !reservation.status || reservation.status === 'confirmed').length,
      completed: reservations.filter((reservation) => reservation.status === 'completed').length,
      cancelled: reservations.filter((reservation) => reservation.status === 'cancelled').length,
    }

    return {
      todayBookings: activeReservations.filter((reservation) =>
        reservation.bookings.some((booking) => booking.date === today),
      ).length,
      upcomingBookings: activeReservations.filter((reservation) =>
        reservation.bookings.some((booking) => booking.date >= today),
      ).length,
      pendingReservations: statusCounts.pending,
      whatsappIssues: reservations.filter((reservation) =>
        reservation.whatsappDelivery?.status === 'failed'
        || reservation.whatsappDelivery?.status === 'not-configured',
      ).length,
      statusCounts,
      recentReservations: [...reservations]
        .sort((first, second) => second.createdAt.localeCompare(first.createdAt))
        .slice(0, 6)
        .map((reservation) => ({ ...reservation, status: reservation.status ?? 'confirmed' })),
    }
  }

  async getAdminReservations(filters: { status?: string; search?: string; date?: string }) {
    const [reservations, settings] = await Promise.all([
      this.readReservations(),
      this.management.getSettings(),
    ])
    const search = filters.search?.trim().toLocaleLowerCase()

    return reservations
      .filter((reservation) => !reservation.isOtherSalesAccount)
      .filter((reservation) => !filters.status || filters.status === 'all' || (reservation.status ?? 'confirmed') === filters.status)
      .filter((reservation) => !filters.date || reservation.bookings.some((booking) => booking.date === filters.date))
      .filter((reservation) => !search
        || reservation.id.toLocaleLowerCase().includes(search)
        || reservation.reservationName.toLocaleLowerCase().includes(search)
        || reservation.phone.toLocaleLowerCase().includes(search),
      )
      .sort((first, second) => second.createdAt.localeCompare(first.createdAt))
      .map((reservation) => ({
        ...reservation,
        ...this.getReservationFinancials(reservation, settings),
        status: this.getReservationStatus(reservation),
      }))
  }

  async getPersistentData() {
    const [reservations, cashClosures] = await Promise.all([
      this.readReservations(),
      this.readCashClosures(),
    ])
    return { reservations, cashClosures }
  }

  async importPersistentData(
    incomingReservations: Reservation[],
    incomingClosures: CashDayClosure[],
    mode: 'merge' | 'replace',
  ) {
    const operation = this.mutationQueue.then(async () => {
      const currentReservations = await this.readReservations()
      const currentClosures = await this.readCashClosures()
      let nextReservations: Reservation[]
      let nextClosures: CashDayClosure[]
      let addedReservations = incomingReservations.length
      let addedClosures = incomingClosures.length

      if (mode === 'replace') {
        nextReservations = incomingReservations
        nextClosures = incomingClosures
      } else {
        const reservationIds = new Set(currentReservations.map((reservation) =>
          reservation.id.toLocaleUpperCase(),
        ))
        const newReservations = incomingReservations.filter((reservation) => {
          const id = reservation.id.toLocaleUpperCase()
          if (reservationIds.has(id)) return false
          reservationIds.add(id)
          return true
        })
        const closureDates = new Set(currentClosures.map((closure) => closure.date))
        const newClosures = incomingClosures.filter((closure) => {
          if (closureDates.has(closure.date)) return false
          closureDates.add(closure.date)
          return true
        })
        addedReservations = newReservations.length
        addedClosures = newClosures.length
        nextReservations = [...currentReservations, ...newReservations]
        nextClosures = [...currentClosures, ...newClosures]
      }

      let reservationsSaved = false
      try {
        await this.persistReservations(nextReservations)
        reservationsSaved = true
        await this.persistCashClosures(nextClosures)
      } catch (error) {
        try {
          if (reservationsSaved) await this.persistReservations(currentReservations)
          await this.persistCashClosures(currentClosures)
        } catch {
          throw new InternalServerErrorException(
            'Falló la importación y no se pudo completar la restauración automática. Revisa los datos del servidor antes de continuar.',
          )
        }
        throw error
      }

      return {
        addedReservations,
        addedClosures,
        totalReservations: nextReservations.length,
        totalClosures: nextClosures.length,
      }
    })
    this.mutationQueue = operation.catch(() => {})
    return operation
  }

  async getOtherSalesAccount(date: string) {
    if (!this.validateDate(date)) {
      throw new BadRequestException('La fecha de la cuenta Otro no es válida.')
    }
    const [reservations, settings] = await Promise.all([
      this.readReservations(),
      this.management.getSettings(),
    ])
    const reservation = reservations.find((item) =>
      item.isOtherSalesAccount && item.accountDate === date,
    ) ?? this.createOtherSalesAccount(date)
    return {
      ...reservation,
      ...this.getReservationFinancials(reservation, settings),
      status: this.getReservationStatus(reservation),
    }
  }

  async getOtherSalesAccounts(startDate: string, endDate: string) {
    if (!this.validateDate(startDate) || !this.validateDate(endDate) || startDate > endDate) {
      throw new BadRequestException('El rango de fechas del reporte no es válido.')
    }
    const [reservations, settings] = await Promise.all([
      this.readReservations(),
      this.management.getSettings(),
    ])
    const fallsWithinRange = (timestamp?: string) => {
      if (!timestamp) return false
      const date = new Date(timestamp)
      return !Number.isNaN(date.getTime())
        && this.getAccountingDate(settings, date) >= startDate
        && this.getAccountingDate(settings, date) <= endDate
    }
    return reservations
      .filter((reservation) => reservation.isOtherSalesAccount)
      .filter((reservation) =>
        ((reservation.accountDate ?? '') >= startDate
        && (reservation.accountDate ?? '') <= endDate)
        || (reservation.consumptionCharges ?? []).some((charge) =>
          fallsWithinRange(charge.createdAt) || fallsWithinRange(charge.paidAt),
        )
        || (reservation.checkoutPayments ?? []).some((payment) => fallsWithinRange(payment.createdAt)),
      )
      .map((reservation) => ({
        ...reservation,
        ...this.getReservationFinancials(reservation, settings),
        status: this.getReservationStatus(reservation),
      }))
  }

  async updateReservationStatus(id: string, status: string) {
    if (!['pending', 'confirmed', 'cancelled', 'completed'].includes(status)) {
      throw new BadRequestException('El estado de reserva no es válido.')
    }

    const operation = this.mutationQueue.then(async () => {
      const reservations = await this.readReservations()
      const reservation = reservations.find((item) => item.id.toUpperCase() === id.trim().toUpperCase())
      if (!reservation || reservation.isOtherSalesAccount) return null
      reservation.status = status as Reservation['status']
      await this.persistReservations(reservations)
      return { ...reservation }
    })
    this.mutationQueue = operation.catch(() => {})
    return operation
  }

  async getReservation(id: string) {
    const reservations = await this.readReservations()
    const reservation = reservations.find((item) =>
      item.id.toUpperCase() === id.trim().toUpperCase(),
    )
    if (!reservation || reservation.isOtherSalesAccount) return null
    const publicReservation = { ...reservation }
    delete publicReservation.courtHourlyRate
    delete publicReservation.courtAmount
    delete publicReservation.consumptionCharges
    delete publicReservation.checkoutPayments
    delete publicReservation.discount
    delete publicReservation.depositPaymentMethod
    delete publicReservation.depositReceivedAt
    delete publicReservation.depositPayments
    return publicReservation
  }

}
