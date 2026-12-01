import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
} from '@nestjs/common'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { ManagementService } from '../management/management.service.js'
import type {
  ManagementSettings,
  OpeningPeriod,
  VenueAnnouncement,
  VenuePrice,
  VenueProduct,
  VenuePromotion,
  VenueService,
} from '../management/management.types.js'
import { ReservationService } from '../reservations/reservation.service.js'
import type {
  CashDayClosure,
  ConsumptionCharge,
  Reservation,
} from '../reservations/reservation.types.js'

const BACKUP_FORMAT = 'raquet-dashboard-backup'
const BACKUP_VERSION = 1
const MAX_HISTORY_ENTRIES = 50

type ImportMode = 'merge' | 'replace'

type DataBackup = {
  format: typeof BACKUP_FORMAT
  version: typeof BACKUP_VERSION
  exportedAt: string
  data: {
    settings: ManagementSettings
    reservations: Reservation[]
    cashClosures: CashDayClosure[]
  }
}

type DataOperation = {
  id: string
  occurredAt: string
  operation: 'backup-export' | 'reservation-export' | 'import-merge' | 'import-replace'
  details: string
  result: 'completed' | 'completed-with-errors'
  errorCount: number
  recordCount: number
}

type ImportSection = {
  label: string
  inFile: number
  newRecords: number
  duplicates: number
  errors: number
}

type PreparedImport = {
  backup: DataBackup
  reservations: Reservation[]
  closures: CashDayClosure[]
  sections: ImportSection[]
  errors: Array<{ section: string; detail: string }>
  canImport: boolean
  totalNewRecords: number
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

const isValidDateKey = (value: unknown): value is string => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

const isValidTimestamp = (value: unknown): value is string =>
  typeof value === 'string' && !Number.isNaN(new Date(value).getTime())

const isValidHour = (value: unknown): value is string =>
  typeof value === 'string' && /^(?:[01]\d|2[0-3]):00$/.test(value)

const isValidCharge = (value: unknown): value is ConsumptionCharge => {
  if (!isRecord(value)) return false
  return typeof value.id === 'string'
    && Boolean(value.id.trim())
    && typeof value.kind === 'string'
    && ['product', 'extension'].includes(value.kind)
    && typeof value.name === 'string'
    && typeof value.description === 'string'
    && Number.isFinite(value.quantity)
    && Number(value.quantity) > 0
    && Number.isFinite(value.unitPrice)
    && Number(value.unitPrice) >= 0
    && Number.isFinite(value.amount)
    && Number(value.amount) >= 0
    && typeof value.paid === 'boolean'
    && (value.paymentMethod === undefined
      || (typeof value.paymentMethod === 'string'
        && ['qr', 'cash', 'account'].includes(value.paymentMethod)))
    && isValidTimestamp(value.createdAt)
    && (value.paidAt === undefined || isValidTimestamp(value.paidAt))
}

const isValidReservation = (value: unknown): value is Reservation => {
  if (!isRecord(value)) return false
  if (
    typeof value.id !== 'string'
    || !value.id.trim()
    || typeof value.reservationName !== 'string'
    || typeof value.phone !== 'string'
    || !['Wally', 'Raquet'].includes(String(value.gameType))
    || !isValidTimestamp(value.createdAt)
    || !Array.isArray(value.bookings)
  ) {
    return false
  }
  if (value.isOtherSalesAccount === true) {
    if (!isValidDateKey(value.accountDate) || value.id !== `OTHER-${value.accountDate}`) {
      return false
    }
  } else if (value.bookings.length === 0) {
    return false
  }

  const bookings = value.bookings as unknown[]
  if (bookings.some((booking) =>
    !isRecord(booking)
    || !isValidDateKey(booking.date)
    || !Number.isInteger(booking.courtId)
    || !Array.isArray(booking.hours)
    || (booking.hours as unknown[]).length === 0
    || (booking.hours as unknown[]).some((hour) => !isValidHour(hour)),
  )) {
    return false
  }

  if (
    value.consumptionCharges !== undefined
    && (!Array.isArray(value.consumptionCharges)
      || (value.consumptionCharges as unknown[]).some((charge) => !isValidCharge(charge))
      || new Set((value.consumptionCharges as Array<Record<string, unknown>>)
        .map((charge) => charge.id)).size !== value.consumptionCharges.length)
  ) {
    return false
  }
  if (
    value.checkoutPayments !== undefined
    && (!Array.isArray(value.checkoutPayments)
      || (value.checkoutPayments as unknown[]).some((payment) =>
        !isRecord(payment)
        || typeof payment.id !== 'string'
        || !payment.id.trim()
        || !Number.isFinite(payment.amount)
        || Number(payment.amount) < 0
        || !Number.isFinite(payment.qrAmount)
        || Number(payment.qrAmount) < 0
        || !Number.isFinite(payment.cashAmount)
        || Number(payment.cashAmount) < 0
        || !isValidTimestamp(payment.createdAt)
        || (payment.courtAllocatedAmount !== undefined
          && (!Number.isFinite(payment.courtAllocatedAmount)
            || Number(payment.courtAllocatedAmount) < 0))
        || (payment.chargeAllocations !== undefined
          && (!Array.isArray(payment.chargeAllocations)
            || payment.chargeAllocations.some((allocation: unknown) =>
              !isRecord(allocation)
              || typeof allocation.chargeId !== 'string'
              || !allocation.chargeId.trim()
              || !Number.isFinite(allocation.amount)
              || Number(allocation.amount) < 0,
            )
            || new Set((payment.chargeAllocations as Array<Record<string, unknown>>)
              .map((allocation) => allocation.chargeId)).size !== payment.chargeAllocations.length)),
      )
      || new Set((value.checkoutPayments as Array<Record<string, unknown>>)
        .map((payment) => payment.id)).size !== value.checkoutPayments.length)
  ) {
    return false
  }
  if (value.depositAmount !== undefined && (!Number.isFinite(Number(value.depositAmount)) || Number(value.depositAmount) < 0)) {
    return false
  }
  if (
    value.depositPaymentMethod !== undefined
    && (typeof value.depositPaymentMethod !== 'string'
      || !['qr', 'cash'].includes(value.depositPaymentMethod))
  ) {
    return false
  }
  if (
    value.depositPayments !== undefined
    && (!Array.isArray(value.depositPayments)
      || (value.depositPayments as unknown[]).some((payment) =>
        !isRecord(payment)
        || typeof payment.id !== 'string'
        || !payment.id.trim()
        || !Number.isFinite(payment.amount)
        || Number(payment.amount) < 0
        || !isValidTimestamp(payment.receivedAt)
        || (payment.paymentMethod !== undefined
          && (typeof payment.paymentMethod !== 'string'
            || !['qr', 'cash'].includes(payment.paymentMethod))),
      )
      || new Set((value.depositPayments as Array<Record<string, unknown>>)
        .map((payment) => payment.id)).size !== value.depositPayments.length)
  ) {
    return false
  }
  if (
    value.status !== undefined
    && (typeof value.status !== 'string'
      || !['pending', 'confirmed', 'cancelled', 'completed'].includes(value.status))
  ) {
    return false
  }
  if (
    value.discount !== undefined
    && (!isRecord(value.discount)
      || typeof value.discount.type !== 'string'
      || !['amount', 'percent'].includes(value.discount.type)
      || !Number.isFinite(value.discount.value)
      || Number(value.discount.value) < 0
      || typeof value.discount.reason !== 'string')
  ) {
    return false
  }
  return true
}

const isValidClosure = (value: unknown): value is CashDayClosure =>
  isRecord(value)
  && isValidDateKey(value.date)
  && isValidTimestamp(value.closedAt)

function mergeById<T extends { id: string | number }>(current: T[], incoming: T[]) {
  const result = [...current]
  const knownIds = new Set(current.map((item) => String(item.id)))
  for (const item of incoming) {
    const id = String(item.id)
    if (knownIds.has(id)) continue
    result.push(item)
    knownIds.add(id)
  }
  return result
}

function mergeSettings(
  current: ManagementSettings,
  incoming: ManagementSettings,
): ManagementSettings {
  return {
    ...current,
    courts: mergeById(current.courts, incoming.courts),
    openingHours: {
      courts: mergeById<OpeningPeriod>(current.openingHours.courts, incoming.openingHours.courts),
      sauna: mergeById<OpeningPeriod>(current.openingHours.sauna, incoming.openingHours.sauna),
    },
    prices: mergeById<VenuePrice>(current.prices, incoming.prices),
    services: mergeById<VenueService>(current.services, incoming.services),
    announcements: mergeById<VenueAnnouncement>(current.announcements, incoming.announcements),
    promotions: mergeById<VenuePromotion>(current.promotions, incoming.promotions),
    products: mergeById<VenueProduct>(current.products, incoming.products),
  }
}

@Injectable()
export class DataManagementService {
  private readonly operationsFile = join(process.cwd(), 'data', 'data-operations.json')
  private operationsQueue: Promise<void> = Promise.resolve()
  private importQueue: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly reservations: ReservationService,
    private readonly management: ManagementService,
  ) {}

  private parseBackup(value: unknown): DataBackup {
    if (
      !isRecord(value)
      || value.format !== BACKUP_FORMAT
      || value.version !== BACKUP_VERSION
      || !isValidTimestamp(value.exportedAt)
      || !isRecord(value.data)
      || !Array.isArray(value.data.reservations)
      || !Array.isArray(value.data.cashClosures)
    ) {
      throw new BadRequestException(
        'El archivo no es una copia de seguridad compatible de Raquet Dashboard.',
      )
    }
    return value as DataBackup
  }

  private async createBackup(): Promise<DataBackup> {
    const [persistentData, settings] = await Promise.all([
      this.reservations.getPersistentData(),
      this.management.getSettings(),
    ])
    return {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      exportedAt: new Date().toISOString(),
      data: {
        settings,
        reservations: persistentData.reservations,
        cashClosures: persistentData.cashClosures,
      },
    }
  }

  async getSummary() {
    const backup = await this.createBackup()
    const reservationCount = backup.data.reservations.length
    const productCount = backup.data.settings.products.length
    const consumptionCount = backup.data.reservations.reduce(
      (total, reservation) => total + (reservation.consumptionCharges?.length ?? 0),
      0,
    )
    return {
      fileSizeBytes: Buffer.byteLength(JSON.stringify(backup, null, 2), 'utf8'),
      totalRecords: reservationCount
        + productCount
        + consumptionCount
        + backup.data.cashClosures.length
        + backup.data.settings.courts.length
        + backup.data.settings.openingHours.courts.length
        + backup.data.settings.openingHours.sauna.length
        + backup.data.settings.prices.length
        + backup.data.settings.services.length
        + backup.data.settings.announcements.length
        + backup.data.settings.promotions.length,
      reservationCount,
      productCount,
      consumptionCount,
      closureCount: backup.data.cashClosures.length,
    }
  }

  async downloadBackup() {
    const backup = await this.createBackup()
    await this.recordOperation({
      operation: 'backup-export',
      details: 'Base de datos completa',
      recordCount: backup.data.reservations.length
        + backup.data.settings.products.length
        + backup.data.reservations.reduce(
          (total, reservation) => total + (reservation.consumptionCharges?.length ?? 0),
          0,
        )
        + backup.data.cashClosures.length,
      errorCount: 0,
      result: 'completed',
    })
    return backup
  }

  async getReservationExport(startDate: string, endDate: string) {
    if (!isValidDateKey(startDate) || !isValidDateKey(endDate) || startDate > endDate) {
      throw new BadRequestException('Selecciona un rango de fechas válido para exportar reservas.')
    }
    const reservations = await this.reservations.getAdminReservations({})
    const rows = reservations
      .map((reservation) => ({
        ...reservation,
        bookings: reservation.bookings.filter((booking) =>
          booking.date >= startDate && booking.date <= endDate,
        ),
      }))
      .filter((reservation) => reservation.bookings.length > 0)
    await this.recordOperation({
      operation: 'reservation-export',
      details: `Reservas · ${startDate} a ${endDate}`,
      recordCount: rows.length,
      errorCount: 0,
      result: 'completed',
    })
    return rows
  }

  async getHistory() {
    try {
      const content = await readFile(this.operationsFile, 'utf8')
      const parsed = JSON.parse(content)
      return Array.isArray(parsed) ? parsed.slice(0, 50) as DataOperation[] : []
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }

  private async recordOperation(
    operation: Omit<DataOperation, 'id' | 'occurredAt'>,
  ) {
    const write = this.operationsQueue.then(async () => {
      const history = await this.getHistory()
      history.unshift({
        ...operation,
        id: randomUUID(),
        occurredAt: new Date().toISOString(),
      })
      await mkdir(dirname(this.operationsFile), { recursive: true })
      const temporaryFile = `${this.operationsFile}.tmp`
      await writeFile(
        temporaryFile,
        JSON.stringify(history.slice(0, MAX_HISTORY_ENTRIES), null, 2),
        'utf8',
      )
      await rename(temporaryFile, this.operationsFile)
    })
    this.operationsQueue = write.catch(() => {})
    return write
  }

  private async prepareImport(
    rawBackup: unknown,
    mode: ImportMode,
  ): Promise<PreparedImport> {
    const backup = this.parseBackup(rawBackup)
    const currentData = await this.reservations.getPersistentData()
    const currentSettings = await this.management.getSettings()
    const errors: PreparedImport['errors'] = []
    let importedSettings: ManagementSettings | null = null
    try {
      importedSettings = this.management.validateImportedSettings(backup.data.settings)
    } catch (error) {
      errors.push({
        section: 'Configuración',
        detail: error instanceof Error ? error.message : 'La configuración del local no es válida.',
      })
    }

    const existingReservationIds = new Set(currentData.reservations.map((item) =>
      item.id.toLocaleUpperCase(),
    ))
    const seenReservationIds = new Set<string>()
    const validReservations: Reservation[] = []
    const reservationSection: ImportSection = {
      label: 'Reservas',
      inFile: backup.data.reservations.length,
      newRecords: 0,
      duplicates: 0,
      errors: 0,
    }
    const consumptionSection: ImportSection = {
      label: 'Consumos',
      inFile: 0,
      newRecords: 0,
      duplicates: 0,
      errors: 0,
    }

    for (const [index, rawReservation] of backup.data.reservations.entries()) {
      const rawChargeCount = isRecord(rawReservation)
        && Array.isArray(rawReservation.consumptionCharges)
        ? rawReservation.consumptionCharges.length
        : 0
      consumptionSection.inFile += rawChargeCount
      if (!isValidReservation(rawReservation)) {
        reservationSection.errors += 1
        consumptionSection.errors += rawChargeCount
        errors.push({ section: 'Reservas', detail: `Registro ${index + 1}: los datos de la reserva están incompletos o no son válidos.` })
        continue
      }

      const normalizedId = rawReservation.id.toLocaleUpperCase()
      if (seenReservationIds.has(normalizedId)) {
        reservationSection.duplicates += 1
        consumptionSection.duplicates += rawChargeCount
        errors.push({ section: 'Reservas', detail: `ID repetido dentro del archivo: ${rawReservation.id}.` })
        continue
      }
      seenReservationIds.add(normalizedId)

      if (mode === 'merge' && existingReservationIds.has(normalizedId)) {
        reservationSection.duplicates += 1
        consumptionSection.duplicates += rawChargeCount
        continue
      }
      validReservations.push(rawReservation)
      reservationSection.newRecords += 1
      consumptionSection.newRecords += rawChargeCount
    }

    const fileSettings = importedSettings ?? backup.data.settings
    const productIds = new Set<string>()
    const currentProductIds = new Set(currentSettings.products.map((item) => item.id))
    const productSection: ImportSection = {
      label: 'Productos',
      inFile: Array.isArray(fileSettings?.products) ? fileSettings.products.length : 0,
      newRecords: 0,
      duplicates: 0,
      errors: importedSettings ? 0 : 1,
    }
    if (importedSettings) {
      for (const product of importedSettings.products) {
        if (productIds.has(product.id)) {
          productSection.duplicates += 1
        } else if (mode === 'merge' && currentProductIds.has(product.id)) {
          productSection.duplicates += 1
        } else {
          productSection.newRecords += 1
        }
        productIds.add(product.id)
      }
    }

    const otherSettingsArrays = importedSettings
      ? [
          importedSettings.courts,
          importedSettings.openingHours.courts,
          importedSettings.openingHours.sauna,
          importedSettings.prices,
          importedSettings.services,
          importedSettings.announcements,
          importedSettings.promotions,
        ]
      : []
    const currentSettingsArrays = [
      currentSettings.courts,
      currentSettings.openingHours.courts,
      currentSettings.openingHours.sauna,
      currentSettings.prices,
      currentSettings.services,
      currentSettings.announcements,
      currentSettings.promotions,
    ]
    const configurationSection: ImportSection = {
      label: 'Configuración',
      inFile: otherSettingsArrays.reduce((total, rows) => total + rows.length, 0),
      newRecords: 0,
      duplicates: 0,
      errors: importedSettings ? 0 : 1,
    }
    for (const [index, rows] of otherSettingsArrays.entries()) {
      const currentIds = new Set(currentSettingsArrays[index].map((row) => String(row.id)))
      const incomingIds = new Set<string>()
      for (const row of rows) {
        const id = String(row.id)
        if (incomingIds.has(id) || (mode === 'merge' && currentIds.has(id))) {
          configurationSection.duplicates += 1
        } else {
          configurationSection.newRecords += 1
        }
        incomingIds.add(id)
      }
    }

    const seenClosureDates = new Set<string>()
    const currentClosureDates = new Set(currentData.cashClosures.map((item) => item.date))
    const closureSection: ImportSection = {
      label: 'Cierres de caja',
      inFile: backup.data.cashClosures.length,
      newRecords: 0,
      duplicates: 0,
      errors: 0,
    }
    const validClosures: CashDayClosure[] = []
    for (const [index, rawClosure] of backup.data.cashClosures.entries()) {
      if (!isValidClosure(rawClosure)) {
        closureSection.errors += 1
        errors.push({ section: 'Cierres de caja', detail: `Registro ${index + 1}: la fecha o marca de cierre no es válida.` })
        continue
      }
      if (
        seenClosureDates.has(rawClosure.date)
        || (mode === 'merge' && currentClosureDates.has(rawClosure.date))
      ) {
        closureSection.duplicates += 1
        continue
      }
      seenClosureDates.add(rawClosure.date)
      validClosures.push(rawClosure)
      closureSection.newRecords += 1
    }

    const sections = [
      reservationSection,
      productSection,
      consumptionSection,
      configurationSection,
      closureSection,
    ]
    const hasErrors = sections.some((section) => section.errors > 0)
    const hasFileDuplicates = errors.some((error) =>
      error.detail.startsWith('ID repetido dentro del archivo:'),
    ) || (mode === 'replace' && closureSection.duplicates > 0)
    const canImport = importedSettings !== null
      && (mode === 'merge' || (!hasErrors && !hasFileDuplicates))
    const totalNewRecords = sections.reduce((total, section) => total + section.newRecords, 0)

    return {
      backup: {
        ...backup,
        data: {
          ...backup.data,
          settings: importedSettings ?? backup.data.settings,
        },
      },
      reservations: validReservations,
      closures: validClosures,
      sections,
      errors,
      canImport,
      totalNewRecords,
    }
  }

  async previewImport(rawBackup: unknown, mode: ImportMode) {
    if (mode !== 'merge' && mode !== 'replace') {
      throw new BadRequestException('Selecciona si deseas unir o reemplazar los datos.')
    }
    const prepared = await this.prepareImport(rawBackup, mode)
    return {
      canImport: prepared.canImport,
      mode,
      sections: prepared.sections,
      errors: prepared.errors.slice(0, 20),
      totalNewRecords: prepared.totalNewRecords,
      note: mode === 'merge'
        ? 'Los registros repetidos se omiten. Se agregan productos y listas nuevas; los datos generales del local se conservan.'
        : 'El reemplazo borra los datos actuales y los sustituye por el contenido del archivo.',
    }
  }

  async importBackup(
    rawBackup: unknown,
    mode: ImportMode,
    fileName = 'copia-de-seguridad.json',
  ) {
    if (mode !== 'merge' && mode !== 'replace') {
      throw new BadRequestException('Selecciona si deseas unir o reemplazar los datos.')
    }
    const operation = this.importQueue.then(async () => {
      const prepared = await this.prepareImport(rawBackup, mode)
      if (!prepared.canImport) {
        throw new BadRequestException(
          'No se puede importar este archivo. Corrige los errores o usa “Unir” para omitir filas no válidas.',
        )
      }
      const currentSettings = await this.management.getSettings()
      const currentData = await this.reservations.getPersistentData()
      const nextSettings = mode === 'replace'
        ? prepared.backup.data.settings
        : this.management.validateImportedSettings(
            mergeSettings(currentSettings, prepared.backup.data.settings),
          )
      let settingsSaved = false
      let recordsSaved = false
      try {
        await this.management.updateSettings(nextSettings)
        settingsSaved = true
        const importResult = await this.reservations.importPersistentData(
          prepared.reservations,
          prepared.closures,
          mode,
        )
        recordsSaved = true
        const errorCount = prepared.sections.reduce((total, section) => total + section.errors, 0)
        const safeFileName = (typeof fileName === 'string' ? fileName : 'copia-de-seguridad.json')
          .slice(0, 160)
          .replace(/[<>:"/\\|?*]/g, '_')
        await this.recordOperation({
          operation: mode === 'merge' ? 'import-merge' : 'import-replace',
          details: `${safeFileName} · ${mode === 'merge' ? 'Unir' : 'Reemplazar'}`,
          recordCount: importResult.addedReservations
            + importResult.addedClosures
            + prepared.sections
              .filter((section) => section.label !== 'Reservas' && section.label !== 'Cierres de caja')
              .reduce((total, section) => total + section.newRecords, 0),
          errorCount,
          result: errorCount > 0 ? 'completed-with-errors' : 'completed',
        })
        return {
          ...importResult,
          sections: prepared.sections,
          errors: prepared.errors.slice(0, 20),
          errorCount,
          result: errorCount > 0 ? 'completed-with-errors' : 'completed',
        }
      } catch (error) {
        try {
          if (recordsSaved) {
            await this.reservations.importPersistentData(
              currentData.reservations,
              currentData.cashClosures,
              'replace',
            )
          }
          if (settingsSaved) await this.management.updateSettings(currentSettings)
        } catch {
          throw new InternalServerErrorException(
            'Falló la importación y no se pudo completar la restauración automática. Revisa los datos del servidor antes de continuar.',
          )
        }
        throw error
      }
    })
    this.importQueue = operation.catch(() => {})
    return operation
  }
}
