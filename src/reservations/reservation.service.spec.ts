import { BadRequestException } from '@nestjs/common'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ReservationService } from './reservation.service.js'
import { ManagementService } from '../management/management.service.js'
import type { ManagementSettings } from '../management/management.types.js'

describe('ReservationService WhatsApp delivery', () => {
  const service = new ReservationService(new ManagementService())
  const reservation = {
    id: 'WR-ABC-123',
    reservationName: 'Cliente',
    phone: '+591 71749816',
    gameType: 'Wally' as const,
    paymentMethod: 'Pago por QR',
    bookings: [],
    createdAt: '2026-11-26T00:00:00.000Z',
  }
  const fetchMock = vi.fn<typeof fetch>()

  beforeEach(() => {
    vi.stubEnv('WHATSAPP_CLOUD_API_TOKEN', 'test-token')
    vi.stubEnv('WHATSAPP_PHONE_NUMBER_ID', 'test-phone-number-id')
    vi.stubEnv('WHATSAPP_TEMPLATE_NAME', 'wally_reservation_code')
    vi.stubEnv('WHATSAPP_TEMPLATE_LANGUAGE', 'es')
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockReset()
  })

  describe('ReservationService booking validation', () => {
    const dateInDays = (daysAhead: number) => {
      const date = new Date()
      date.setDate(date.getDate() + daysAhead)
      const month = String(date.getMonth() + 1).padStart(2, '0')
      const day = String(date.getDate()).padStart(2, '0')
      return `${date.getFullYear()}-${month}-${day}`
    }

    const settings: ManagementSettings = {
      courts: [{ id: 1, name: 'Cancha 1', active: true }],
      openingHours: {
        courts: [{
          id: 'daily',
          label: 'Todos los días',
          days: [0, 1, 2, 3, 4, 5, 6],
          opensAt: '10:00',
          closesAt: '11:00',
        }],
        sauna: [],
      },
      prices: [{
        id: 'raquet-hour',
        category: 'courts',
        label: 'Raquet',
        amount: 40,
        currency: 'Bs',
        unit: 'por hora',
        active: true,
      }],
      services: [],
      contact: { landline: '', mobile: '', whatsappNumber: '' },
      location: { coordinates: '', timeZone: 'America/La_Paz' },
      announcements: [],
      promotions: [],
      products: [{
        id: 'water-500',
        name: 'Agua 500 ml',
        description: 'Sin gas',
        category: 'drinks',
        price: 5,
        stock: 10,
        active: true,
        createdAt: '2026-11-30T00:00:00.000Z',
        updatedAt: '2026-11-30T00:00:00.000Z',
      }],
    }

    const createTestService = async (
      reservations: unknown[] = [],
      managementSettings: ManagementSettings = settings,
    ) => {
      const directory = await mkdtemp(join(tmpdir(), 'wally-reservation-test-'))
      const dataFile = join(directory, 'reservations.json')
      const management = new ManagementService()
      vi.spyOn(management, 'getSettings').mockResolvedValue(managementSettings)
      const adjustProductStock = vi.spyOn(management, 'adjustProductStock').mockResolvedValue([])

      const service = new ReservationService(management)
      Object.defineProperty(service, 'dataFile', { value: dataFile })
      await writeFile(dataFile, JSON.stringify(reservations), 'utf8')
      vi.spyOn(service, 'sendWhatsAppCode').mockResolvedValue({
        status: 'not-configured',
        provider: 'meta-whatsapp-cloud-api',
        recipient: '59171749816',
        missingConfiguration: [],
      })

      return { service, dataFile, directory, adjustProductStock }
    }

    const validBooking = {
      reservationName: 'Cliente',
      phone: '71749816',
      gameType: 'Wally' as const,
      ballProvidedByVenue: true,
      paymentMethod: 'Pago por QR',
      bookings: [{ date: dateInDays(5), courtId: 1, hours: ['10:00'] }],
    }

    it('rejects admin or customer bookings without selected hours as a bad request', async () => {
      const service = new ReservationService(new ManagementService())
      await expect(service.createReservation({
        bookings: [],
        reservationName: 'Cliente',
        phone: '71749816',
        gameType: 'Wally',
        ballProvidedByVenue: true,
        paymentMethod: 'Pago por QR',
      })).rejects.toBeInstanceOf(BadRequestException)
    })

    it('allows dashboard bookings without a payment method', async () => {
      const service = new ReservationService(new ManagementService())
      await expect(service.createAdminReservation({
        bookings: [],
        reservationName: 'Cliente',
        phone: '71749816',
        gameType: 'Wally',
      })).rejects.toThrow('Selecciona al menos un horario antes de confirmar.')
    })

    it('rejects negative dashboard advances', async () => {
      const service = new ReservationService(new ManagementService())
      await expect(service.createAdminReservation({
        bookings: [],
        reservationName: 'Cliente',
        phone: '71749816',
        gameType: 'Wally',
        depositAmount: -1,
      })).rejects.toThrow('El anticipo debe ser un monto válido igual o mayor a cero.')
    })

    it('does not allow a dashboard advance above court cost', async () => {
      const { service, directory } = await createTestService()
      const booking = {
        date: dateInDays(5),
        courtId: 1,
        hours: ['10:00'],
      }

      try {
        await expect(service.createAdminReservation({
          reservationName: 'Cliente',
          phone: '71749816',
          gameType: 'Raquet',
          depositAmount: 40.01,
          bookings: [booking],
        })).rejects.toThrow('El anticipo no puede superar el costo total de las canchas (Bs 40).')

        const created = await service.createAdminReservation({
          reservationName: 'Cliente',
          phone: '71749816',
          gameType: 'Raquet',
          depositAmount: 40,
          depositPaymentMethod: 'cash',
          bookings: [booking],
        })

        expect(created).toMatchObject({
          courtAmount: 40,
          depositAmount: 40,
          depositPaymentMethod: 'cash',
          depositReceivedAt: expect.any(String),
        })
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    })

    it('allows public bookings through the seventh calendar day', async () => {
      const { service, dataFile, directory } = await createTestService()

      try {
        const created = await service.createReservation({
          ...validBooking,
          ballProvidedByVenue: false,
          bookings: [{ date: dateInDays(6), courtId: 1, hours: ['10:00'] }],
        })
        const savedReservations = JSON.parse(await readFile(dataFile, 'utf8'))

        expect(created).toMatchObject({
          ballProvidedByVenue: false,
          bookings: [{ date: dateInDays(6), hours: ['10:00'] }],
        })
        expect(savedReservations[0].ballProvidedByVenue).toBe(false)
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    })

    it('requires public Wally reservations to select a ball option', async () => {
      const { service, directory } = await createTestService()

      try {
        await expect(service.createReservation({
          ...validBooking,
          ballProvidedByVenue: undefined,
        })).rejects.toThrow('Selecciona si la reserva de Wally será con balón o sin balón.')
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    })

    it('rejects public bookings beyond the seventh calendar day', async () => {
      const { service, directory } = await createTestService()

      try {
        await expect(service.createReservation({
          ...validBooking,
          bookings: [{ date: dateInDays(7), courtId: 1, hours: ['10:00'] }],
        })).rejects.toThrow('Las reservas públicas solo permiten fechas hasta 6 días después (7 días contando hoy).')
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    })

    it('allows public searches through the seventh calendar day', async () => {
      const { service, directory } = await createTestService()

      try {
        const lastBookableDay = dateInDays(6)
        const results = await service.searchAvailability({
          startDate: lastBookableDay,
          endDate: lastBookableDay,
          courtId: 'all',
          timeFrom: '10:00',
          timeTo: '11:00',
          duration: 1,
        })

        expect(results).toHaveLength(1)
        expect(results[0].date).toBe(lastBookableDay)
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    })

    it('rejects public searches extending beyond the seventh calendar day', async () => {
      const management = new ManagementService()
      vi.spyOn(management, 'getSettings').mockResolvedValue(settings)
      const service = new ReservationService(management)

      await expect(service.searchAvailability({
        startDate: dateInDays(5),
        endDate: dateInDays(7),
        courtId: 'all',
        timeFrom: '00:00',
        timeTo: '23:59',
        duration: 1,
      })).rejects.toThrow('La búsqueda pública solo permite fechas desde hoy hasta 6 días después (7 días contando hoy).')
    })

    it('allows dashboard bookings on any date and hourly slot', async () => {
      const { service, directory } = await createTestService()

      try {
        const availability = await service.getAdminAvailability('2030-01-02', 1)
        const reservation = await service.createAdminReservation({
          reservationName: 'Cliente',
          phone: '71749816',
          gameType: 'Wally',
          bookings: [{ date: '2030-01-02', courtId: 1, hours: ['23:00'] }],
        })

        expect(availability.openHours).toHaveLength(24)
        expect(availability.openHours).toContain('23:00')
        expect(reservation.bookings[0].hours).toEqual(['23:00'])
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    })

    it('allows dashboard edits outside public opening hours', async () => {
      const existingReservation = {
        id: 'WR-EDIT',
        status: 'confirmed',
        bookings: [{ date: dateInDays(5), courtId: 1, hours: ['10:00'] }],
      }
      const { service, directory } = await createTestService([existingReservation])

      try {
        const updated = await service.updateAdminReservation('WR-EDIT', {
          reservationName: 'Cliente',
          phone: '71749816',
          gameType: 'Wally',
          bookings: [{ date: '2030-01-02', courtId: 1, hours: ['23:00'] }],
        })

        expect(updated?.bookings[0].date).toBe('2030-01-02')
        expect(updated?.bookings[0].hours).toEqual(['23:00'])
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    })

    it('rejects an edit that makes the advance exceed the updated court cost', async () => {
      const existingReservation = {
        id: 'WR-EDIT-DEPOSIT',
        status: 'confirmed',
        reservationName: 'Cliente',
        phone: '71749816',
        gameType: 'Raquet',
        depositAmount: 80,
        courtHourlyRate: 40,
        courtAmount: 80,
        createdAt: '2030-01-01T10:00:00.000Z',
        bookings: [{ date: '2030-01-02', courtId: 1, hours: ['10:00', '11:00'] }],
      }
      const { service, directory } = await createTestService([existingReservation])

      try {
        const reducedBooking = [{
          date: '2030-01-02',
          courtId: 1,
          hours: ['10:00'],
        }]
        await expect(service.updateAdminReservation('WR-EDIT-DEPOSIT', {
          reservationName: 'Cliente',
          phone: '71749816',
          gameType: 'Raquet',
          depositAmount: 80,
          bookings: reducedBooking,
        })).rejects.toThrow('El anticipo no puede superar el costo total de las canchas (Bs 40).')

        const updated = await service.updateAdminReservation('WR-EDIT-DEPOSIT', {
          reservationName: 'Cliente',
          phone: '71749816',
          gameType: 'Raquet',
          depositAmount: 40,
          bookings: reducedBooking,
        })
        expect(updated).toMatchObject({ courtAmount: 40, depositAmount: 40 })
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    })

    it('records an added advance as a separate payment with its own method and date', async () => {
      const receivedAt = '2030-01-01T10:00:00.000Z'
      const existingReservation = {
        id: 'WR-DEPOSIT-LEDGER',
        status: 'confirmed',
        reservationName: 'Cliente',
        phone: '71749816',
        gameType: 'Raquet',
        depositAmount: 40,
        depositPaymentMethod: 'cash',
        depositReceivedAt: receivedAt,
        courtHourlyRate: 40,
        courtAmount: 80,
        bookings: [{ date: '2030-01-02', courtId: 1, hours: ['10:00', '11:00'] }],
      }
      const { service, directory } = await createTestService([existingReservation])

      try {
        const updated = await service.updateAdminReservation('WR-DEPOSIT-LEDGER', {
          reservationName: 'Cliente',
          phone: '71749816',
          gameType: 'Raquet',
          depositAmount: 80,
          depositPaymentMethod: 'qr',
          bookings: [{ date: '2030-01-02', courtId: 1, hours: ['10:00', '11:00'] }],
        })

        expect(updated?.depositPayments).toEqual([
          expect.objectContaining({
            amount: 40,
            paymentMethod: 'cash',
            receivedAt,
          }),
          expect.objectContaining({
            amount: 40,
            paymentMethod: 'qr',
            receivedAt: expect.any(String),
          }),
        ])
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    })

    it('does not expose deposit payment metadata from the public reservation lookup', async () => {
      const privateReservation = {
        id: 'WR-PUBLIC-LOOKUP',
        reservationName: 'Cliente',
        phone: '71749816',
        gameType: 'Raquet',
        bookings: [],
        createdAt: '2030-01-01T10:00:00.000Z',
        depositAmount: 20,
        depositPaymentMethod: 'cash',
        depositReceivedAt: '2030-01-01T10:00:00.000Z',
        depositPayments: [{
          id: 'deposit-1',
          amount: 20,
          paymentMethod: 'cash',
          receivedAt: '2030-01-01T10:00:00.000Z',
        }],
      }
      const { service, directory } = await createTestService([privateReservation])

      try {
        const result = await service.getReservation(privateReservation.id)
        expect(result).toHaveProperty('depositAmount', 20)
        expect(result).not.toHaveProperty('depositPaymentMethod')
        expect(result).not.toHaveProperty('depositReceivedAt')
        expect(result).not.toHaveProperty('depositPayments')
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    })

    it('rejects a slot already occupied by an active reservation', async () => {
      const existingReservation = {
        id: 'WR-EXISTING',
        status: 'confirmed',
        bookings: [{ date: dateInDays(5), courtId: 1, hours: ['10:00'] }],
      }
      const { service, directory } = await createTestService([existingReservation])

      try {
        await expect(service.createReservation(validBooking))
          .rejects.toThrow('El horario 10:00 ya está ocupado.')
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    })

    it('rejects duplicate slots within one reservation request', async () => {
      const { service, directory } = await createTestService()

      try {
        await expect(service.createReservation({
          ...validBooking,
          bookings: [
            ...validBooking.bookings,
            { date: validBooking.bookings[0].date, courtId: 1, hours: ['10:00'] },
          ],
        })).rejects.toThrow('El horario 10:00 está repetido en la solicitud.')
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    })

    it('allows only one concurrent reservation for the same slot', async () => {
      const { service, dataFile, directory } = await createTestService()

      try {
        const results = await Promise.allSettled([
          service.createReservation(validBooking),
          service.createReservation(validBooking),
        ])
        const fulfilled = results.filter((result) => result.status === 'fulfilled')
        const rejected = results.filter((result) => result.status === 'rejected')
        const savedReservations = JSON.parse(await readFile(dataFile, 'utf8'))

        expect(fulfilled).toHaveLength(1)
        expect(rejected).toHaveLength(1)
        expect(rejected[0]).toMatchObject({
          status: 'rejected',
          reason: expect.any(BadRequestException),
        })
        expect(savedReservations).toHaveLength(1)
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    })

    it('records products on the reservation account and includes the deposit in its balance', async () => {
      const reservation = {
        id: 'WR-CONSUMPTION',
        reservationName: 'Cliente',
        phone: '71749816',
        gameType: 'Raquet',
        bookings: [{ date: '2030-01-02', courtId: 1, hours: ['10:00'] }],
        depositAmount: 10,
        status: 'confirmed',
        createdAt: '2030-01-01T12:00:00.000Z',
      }
      const { service, directory } = await createTestService([reservation])

      try {
        await service.addConsumption('WR-CONSUMPTION', {
          items: [{ productId: 'water-500', quantity: 1, description: 'Sin hielo' }],
          paid: false,
        })
        await service.addConsumption('WR-CONSUMPTION', {
          items: [{ productId: 'water-500', quantity: 1, description: 'Con hielo' }],
          paid: false,
        })
        const [account] = await service.getAdminReservations({ date: '2030-01-02' })
        const [firstCharge, secondCharge] = account.consumptionCharges

        expect(account.consumptionCharges).toHaveLength(2)
        expect(firstCharge).toMatchObject({
          kind: 'product',
          productId: 'water-500',
          amount: 5,
          paid: false,
        })
        expect(account).toMatchObject({
          courtAmount: 40,
          totalAmount: 50,
          paidAmount: 10,
          balanceAmount: 40,
        })

        const paid = await service.payConsumptionCharge('WR-CONSUMPTION', firstCharge.id, 'qr')
        expect(paid).toMatchObject({
          paidAmount: 15,
          balanceAmount: 35,
        })
        expect(paid.consumptionCharges).toEqual(expect.arrayContaining([
          expect.objectContaining({
            id: firstCharge.id,
            paid: true,
            paymentMethod: 'qr',
            paidAt: expect.any(String),
          }),
          expect.objectContaining({ id: secondCharge.id, paid: false }),
        ]))

        const undone = await service.undoConsumptionChargePayment('WR-CONSUMPTION', firstCharge.id)
        expect(undone).toMatchObject({
          paidAmount: 10,
          balanceAmount: 40,
        })
        expect(undone.consumptionCharges).toEqual(expect.arrayContaining([
          expect.objectContaining({ id: firstCharge.id, paid: false }),
          expect.objectContaining({ id: secondCharge.id, paid: false }),
        ]))
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    })

    it('deducts stock when a product is sold and restores it when the pending charge is removed', async () => {
      const reservation = {
        id: 'WR-STOCK',
        reservationName: 'Cliente',
        phone: '71749816',
        gameType: 'Raquet',
        bookings: [{ date: '2030-01-02', courtId: 1, hours: ['10:00'] }],
        status: 'confirmed',
        createdAt: '2030-01-01T12:00:00.000Z',
      }
      const { service, adjustProductStock, directory } = await createTestService([reservation])

      try {
        const account = await service.addConsumption('WR-STOCK', {
          items: [{ productId: 'water-500', quantity: 2 }],
          paid: false,
        })
        const [charge] = account.consumptionCharges
        expect(adjustProductStock).toHaveBeenCalledWith([
          { productId: 'water-500', delta: -2 },
        ])

        await service.removeConsumptionCharge('WR-STOCK', charge.id)
        expect(adjustProductStock).toHaveBeenLastCalledWith([
          { productId: 'water-500', delta: 2 },
        ])
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    })

    it('rejects a sale when requested quantities exceed product stock', async () => {
      const reservation = {
        id: 'WR-OUT-OF-STOCK',
        reservationName: 'Cliente',
        phone: '71749816',
        gameType: 'Raquet',
        bookings: [{ date: '2030-01-02', courtId: 1, hours: ['10:00'] }],
        status: 'confirmed',
        createdAt: '2030-01-01T12:00:00.000Z',
      }
      const { service, adjustProductStock, directory } = await createTestService([reservation])

      try {
        await expect(service.addConsumption('WR-OUT-OF-STOCK', {
          items: [{ productId: 'water-500', quantity: 11 }],
          paid: false,
        })).rejects.toThrow('Stock insuficiente')
        expect(adjustProductStock).not.toHaveBeenCalled()
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    })

    it('keeps daily sales in the Otro account without listing it as a reservation', async () => {
      const { service, directory } = await createTestService()

      try {
        const emptyAccount = await service.getOtherSalesAccount('2030-01-02')
        expect(emptyAccount).toMatchObject({
          id: 'OTHER-2030-01-02',
          isOtherSalesAccount: true,
          reservationName: 'Otro',
          totalAmount: 0,
          balanceAmount: 0,
        })

        const added = await service.addConsumption(emptyAccount.id, {
          items: [{ productId: 'water-500', quantity: 1 }],
          paid: false,
        })
        expect(added).toMatchObject({
          isOtherSalesAccount: true,
          accountDate: '2030-01-02',
        })
        expect(await service.getOtherSalesAccount('2030-01-02')).toMatchObject({
          totalAmount: 5,
          balanceAmount: 5,
        })
        expect(await service.getAdminReservations({ date: '2030-01-02' })).toHaveLength(0)

        const paid = await service.checkoutReservation(emptyAccount.id, {
          qrAmount: 5,
          cashAmount: 0,
        })
        expect(paid).toMatchObject({
          totalAmount: 5,
          paidAmount: 5,
          balanceAmount: 0,
        })

        const undone = await service.undoCheckoutPayment(
          emptyAccount.id,
          paid.checkoutPayments[0].id,
        )
        expect(undone).toMatchObject({
          balanceAmount: 5,
          consumptionCharges: [{ paid: false }],
        })
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    })

    it('persists cash closures and prevents new sales for a closed Otro date', async () => {
      const { service, directory } = await createTestService()
      const todayParts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/La_Paz',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(new Date())
      const todayValues = Object.fromEntries(todayParts.map(({ type, value }) => [type, value]))
      const today = `${todayValues.year}-${todayValues.month}-${todayValues.day}`

      try {
        const oldAccount = await service.getOtherSalesAccount('2030-01-02')
        await service.addConsumption(oldAccount.id, {
          items: [{ productId: 'water-500', quantity: 1 }],
          paid: false,
        })
        const closure = await service.closeCashDay(today)
        expect(closure).toMatchObject({
          date: today,
          closedAt: expect.any(String),
        })
        expect(await service.getCashDayClosures(today, today)).toEqual([closure])
        await expect(service.addConsumption(`OTHER-${today}`, {
          items: [{ productId: 'water-500', quantity: 1 }],
          paid: false,
        })).rejects.toThrow(`La caja del ${today} está cerrada`)
        await expect(service.checkoutReservation(oldAccount.id, {
          qrAmount: 5,
          cashAmount: 0,
        })).rejects.toThrow(`La caja del ${today} está cerrada`)
        await expect(service.closeCashDay(today)).rejects.toThrow('ya está cerrada')
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    })

    it('extends a reservation only when all new slots are open and unoccupied', async () => {
      const reservation = {
        id: 'WR-EXTEND',
        reservationName: 'Cliente',
        phone: '71749816',
        gameType: 'Raquet',
        bookings: [{ date: '2030-01-02', courtId: 1, hours: ['10:00'] }],
        status: 'confirmed',
        createdAt: '2030-01-01T12:00:00.000Z',
      }
      const occupied = {
        id: 'WR-OTHER',
        reservationName: 'Otro cliente',
        phone: '71749817',
        gameType: 'Raquet',
        bookings: [{ date: '2030-01-02', courtId: 1, hours: ['12:00'] }],
        status: 'confirmed',
        createdAt: '2030-01-01T12:00:00.000Z',
      }
      const longerHours: ManagementSettings = {
        ...settings,
        openingHours: {
          ...settings.openingHours,
          courts: [{
            id: 'daily',
            label: 'Todos los días',
            days: [0, 1, 2, 3, 4, 5, 6],
            opensAt: '10:00',
            closesAt: '13:00',
          }],
        },
      }
      const { service, directory } = await createTestService([reservation, occupied], longerHours)

      try {
        await expect(service.extendReservation('WR-EXTEND', {
          date: '2030-01-02',
          courtId: 1,
          hours: ['10:00'],
          minutes: 120,
          paid: false,
        })).rejects.toThrow('La cancha ya está reservada durante ese horario; no se puede extender.')

        await service.extendReservation('WR-EXTEND', {
          date: '2030-01-02',
          courtId: 1,
          hours: ['10:00'],
          minutes: 60,
          paid: true,
          paymentMethod: 'qr',
        })
        const account = (await service.getAdminReservations({ date: '2030-01-02' }))
          .find((item) => item.id === 'WR-EXTEND')
        expect(account?.bookings[0].hours).toEqual(['10:00'])
        expect(account.consumptionCharges[0]).toMatchObject({
          kind: 'extension',
          amount: 40,
          paid: true,
          paymentMethod: 'qr',
          hours: ['11:00'],
        })
        expect((await service.getAdminAvailability('2030-01-02', 1)).occupiedHours).toContain('11:00')

        await service.updateAdminReservation('WR-EXTEND', {
          reservationName: 'Cliente',
          phone: '71749816',
          gameType: 'Raquet',
          bookings: [{ date: '2030-01-02', courtId: 1, hours: ['10:00'] }],
        })
        const updatedAccount = (await service.getAdminReservations({ date: '2030-01-02' }))
          .find((item) => item.id === 'WR-EXTEND')
        expect(updatedAccount).toMatchObject({ courtAmount: 40, totalAmount: 80 })
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    })

    it('applies a discount once and records split payments without overcharging', async () => {
      const reservation = {
        id: 'WR-CHECKOUT',
        reservationName: 'Cliente',
        phone: '71749816',
        gameType: 'Raquet',
        bookings: [{ date: '2030-01-02', courtId: 1, hours: ['10:00'] }],
        depositAmount: 10,
        status: 'confirmed',
        createdAt: '2030-01-01T12:00:00.000Z',
        consumptionCharges: [{
          id: 'water-charge',
          kind: 'product',
          productId: 'water-500',
          name: 'Agua 500 ml',
          description: '',
          quantity: 2,
          unitPrice: 5,
          amount: 10,
          paid: false,
          createdAt: '2030-01-02T10:00:00.000Z',
        }],
      }
      const { service, directory } = await createTestService([reservation])

      try {
        const partial = await service.checkoutReservation('WR-CHECKOUT', {
          qrAmount: 10,
          cashAmount: 5,
          discount: { type: 'amount', value: 5, reason: 'Cliente frecuente' },
        })
        expect(partial).toMatchObject({
          totalAmount: 50,
          discountAmount: 5,
          balanceAmount: 20,
          consumptionCharges: [{ paid: false }],
        })

        await expect(service.checkoutReservation('WR-CHECKOUT', {
          qrAmount: 21,
          cashAmount: 0,
        })).rejects.toThrow('El monto recibido no puede superar el saldo pendiente.')

        const final = await service.checkoutReservation('WR-CHECKOUT', {
          qrAmount: 0,
          cashAmount: 20,
        })
        expect(final).toMatchObject({
          paidAmount: 45,
          balanceAmount: 0,
          consumptionCharges: [{ paid: true, paymentMethod: 'account' }],
        })
        expect(final.checkoutPayments).toHaveLength(2)
        await expect(service.undoCheckoutPayment('WR-CHECKOUT', final.checkoutPayments[0].id))
          .rejects.toThrow('Solo se puede deshacer el último cobro registrado.')

        const undone = await service.undoCheckoutPayment('WR-CHECKOUT', final.checkoutPayments[1].id)
        expect(undone).toMatchObject({
          paidAmount: 25,
          balanceAmount: 20,
          consumptionCharges: [{ paid: false }],
          checkoutPayments: [{ amount: 15 }],
        })
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    })

    it('keeps the advance allocated to court and does not apply it to consumption', async () => {
      const reservation = {
        id: 'WR-DEPOSIT-COURT',
        reservationName: 'Cliente',
        phone: '71749816',
        gameType: 'Raquet',
        bookings: [{ date: '2030-01-02', courtId: 1, hours: ['10:00'] }],
        depositAmount: 40,
        courtHourlyRate: 40,
        courtAmount: 40,
        status: 'confirmed',
        createdAt: '2030-01-01T12:00:00.000Z',
        consumptionCharges: [{
          id: 'water-unpaid',
          kind: 'product',
          productId: 'water-500',
          productName: 'Agua 500 ml',
          quantity: 1,
          unitPrice: 5,
          amount: 5,
          paid: false,
          createdAt: '2030-01-01T13:00:00.000Z',
        }],
      }
      const { service, directory } = await createTestService([reservation])

      try {
        const [account] = await service.getAdminReservations({ date: '2030-01-02' })
        expect(account).toMatchObject({
          courtBalanceAmount: 0,
          consumptionBalanceAmount: 5,
          balanceAmount: 5,
          paidAmount: 40,
          consumptionCharges: [{ balanceAmount: 5, paid: false }],
        })
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    })

    it('allocates account payments to court first and preserves independent product balances', async () => {
      const reservation = {
        id: 'WR-ALLOCATED-CHECKOUT',
        reservationName: 'Cliente',
        phone: '71749816',
        gameType: 'Raquet',
        bookings: [{ date: '2030-01-02', courtId: 1, hours: ['10:00'] }],
        status: 'confirmed',
        createdAt: '2030-01-01T12:00:00.000Z',
        consumptionCharges: [
          {
            id: 'coke-first',
            kind: 'product',
            productId: 'water-500',
            name: 'Coca-Cola',
            description: '',
            quantity: 1,
            unitPrice: 5,
            amount: 5,
            paid: false,
            createdAt: '2030-01-02T10:00:00.000Z',
          },
          {
            id: 'coke-second',
            kind: 'product',
            productId: 'water-500',
            name: 'Coca-Cola',
            description: '',
            quantity: 1,
            unitPrice: 5,
            amount: 5,
            paid: false,
            createdAt: '2030-01-02T11:00:00.000Z',
          },
        ],
      }
      const { service, directory } = await createTestService([reservation])

      try {
        const partial = await service.checkoutReservation('WR-ALLOCATED-CHECKOUT', {
          qrAmount: 46,
          cashAmount: 0,
        })
        expect(partial).toMatchObject({
          courtBalanceAmount: 0,
          consumptionBalanceAmount: 4,
          balanceAmount: 4,
          consumptionCharges: [
            { id: 'coke-first', paid: true, paymentMethod: 'account', balanceAmount: 0 },
            { id: 'coke-second', paid: false, accountPaidAmount: 1, balanceAmount: 4 },
          ],
        })

        const paid = await service.payConsumptionCharge(
          'WR-ALLOCATED-CHECKOUT',
          'coke-second',
          'cash',
        )
        expect(paid).toMatchObject({
          paidAmount: 50,
          balanceAmount: 0,
          consumptionCharges: [
            { id: 'coke-first', paid: true, paymentMethod: 'account' },
            { id: 'coke-second', paid: true, paymentMethod: 'cash' },
          ],
        })

        await expect(service.undoCheckoutPayment(
          'WR-ALLOCATED-CHECKOUT',
          paid.checkoutPayments[0].id,
        )).rejects.toThrow('Deshaz primero el pago individual')

        const itemUndo = await service.undoConsumptionChargePayment(
          'WR-ALLOCATED-CHECKOUT',
          'coke-second',
        )
        expect(itemUndo.consumptionCharges).toMatchObject([
          { id: 'coke-first', paid: true, paymentMethod: 'account' },
          { id: 'coke-second', paid: false, balanceAmount: 4 },
        ])

        const checkoutUndo = await service.undoCheckoutPayment(
          'WR-ALLOCATED-CHECKOUT',
          paid.checkoutPayments[0].id,
        )
        expect(checkoutUndo).toMatchObject({
          courtBalanceAmount: 40,
          consumptionBalanceAmount: 10,
          balanceAmount: 50,
          consumptionCharges: [
            { id: 'coke-first', paid: false },
            { id: 'coke-second', paid: false },
          ],
        })
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('sends the backend-generated code with an approved template to the booking phone', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ messages: [{ id: 'wamid.1' }] })))

    const result = await service.sendWhatsAppCode(reservation)

    expect(result).toEqual({
      status: 'sent',
      provider: 'meta-whatsapp-cloud-api',
      recipient: '59171749816',
    })
    expect(fetchMock).toHaveBeenCalledWith(
      'https://graph.facebook.com/v22.0/test-phone-number-id/messages',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer test-token' }),
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: '59171749816',
          type: 'template',
          template: {
            name: 'wally_reservation_code',
            language: { code: 'es' },
            components: [{
              type: 'body',
              parameters: [{ type: 'text', text: 'WR-ABC-123' }],
            }],
          },
        }),
      }),
    )
  })

  it('does not attempt delivery when the template or credentials are missing', async () => {
    vi.stubEnv('WHATSAPP_TEMPLATE_NAME', '')

    const result = await service.sendWhatsAppCode(reservation)

    expect(result).toEqual({
      status: 'not-configured',
      provider: 'meta-whatsapp-cloud-api',
      recipient: '59171749816',
      missingConfiguration: ['WHATSAPP_TEMPLATE_NAME'],
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports a rejected WhatsApp API request', async () => {
    fetchMock.mockResolvedValue(new Response(
      JSON.stringify({ error: { message: 'Template not approved' } }),
      { status: 400 },
    ))

    const result = await service.sendWhatsAppCode(reservation)

    expect(result).toEqual({
      status: 'failed',
      provider: 'meta-whatsapp-cloud-api',
      recipient: '59171749816',
      error: 'Template not approved',
    })
  })
})
