import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DataManagementService } from './data-management.service.js'
import { ManagementService } from '../management/management.service.js'
import type { ManagementSettings } from '../management/management.types.js'
import { ReservationService } from '../reservations/reservation.service.js'
import type { Reservation } from '../reservations/reservation.types.js'

describe('DataManagementService', () => {
  const settings: ManagementSettings = {
    courts: [{ id: 1, name: 'Cancha 1', active: true }],
    openingHours: { courts: [], sauna: [] },
    prices: [],
    services: [],
    contact: { landline: '1', mobile: '1', whatsappNumber: '1' },
    location: { coordinates: '0,0', timeZone: 'America/La_Paz' },
    announcements: [],
    promotions: [],
    products: [],
  }

  const reservation = (id: string, date = '2026-11-28'): Reservation => ({
    id,
    reservationName: `Cliente ${id}`,
    phone: '71749816',
    gameType: 'Raquet',
    bookings: [{ date, courtId: 1, hours: ['18:00'] }],
    consumptionCharges: [],
    checkoutPayments: [],
    createdAt: '2026-11-20T12:00:00.000Z',
    status: 'confirmed',
  })

  const createFixture = async (initialReservations: Reservation[] = []) => {
    const directory = await mkdtemp(join(tmpdir(), 'wally-data-management-test-'))
    const management = new ManagementService()
    Object.defineProperty(management, 'dataFile', { value: join(directory, 'management.json') })
    await management.updateSettings(settings)

    const reservations = new ReservationService(management)
    Object.defineProperty(reservations, 'dataFile', { value: join(directory, 'reservations.json') })
    await reservations.importPersistentData(initialReservations, [], 'replace')

    const service = new DataManagementService(reservations, management)
    Object.defineProperty(service, 'operationsFile', { value: join(directory, 'data-operations.json') })
    return { directory, management, reservations, service }
  }

  const backup = (
    managementSettings: ManagementSettings,
    reservations: Reservation[],
  ) => ({
    format: 'raquet-dashboard-backup',
    version: 1,
    exportedAt: '2026-11-30T12:00:00.000Z',
    data: {
      settings: structuredClone(managementSettings),
      reservations,
      cashClosures: [],
    },
  })

  it('creates a versioned backup without including credentials', async () => {
    const { directory, service } = await createFixture([reservation('WR-1')])

    try {
      const saved = await service.downloadBackup()
      expect(saved).toMatchObject({
        format: 'raquet-dashboard-backup',
        version: 1,
        data: {
          reservations: [{ id: 'WR-1' }],
          settings: { courts: [{ id: 1 }] },
          cashClosures: [],
        },
      })
      expect(saved).not.toHaveProperty('password')
      expect(saved).not.toHaveProperty('sessionSecret')
      expect(await service.getHistory()).toMatchObject([
        { operation: 'backup-export', result: 'completed' },
      ])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('previews and merges only records not already present', async () => {
    const existing = reservation('WR-EXISTING')
    const { directory, management, reservations, service } = await createFixture([existing])
    const incomingSettings = structuredClone(settings)
    incomingSettings.products = [
      {
        id: 'product-existing',
        name: 'Agua',
        description: '',
        category: 'drinks',
        price: 5,
        stock: 12,
        active: true,
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-01T00:00:00.000Z',
      },
      {
        id: 'product-new',
        name: 'Jugo',
        description: '',
        category: 'drinks',
        price: 8,
        stock: 6,
        active: true,
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-01T00:00:00.000Z',
      },
    ]
    const currentSettings = structuredClone(settings)
    currentSettings.products = [incomingSettings.products[0]]
    await management.updateSettings(currentSettings)
    const imported = backup(incomingSettings, [
      existing,
      reservation('WR-NEW'),
    ])

    try {
      const preview = await service.previewImport(imported, 'merge')
      expect(preview).toMatchObject({
        canImport: true,
        sections: expect.arrayContaining([
          expect.objectContaining({ label: 'Reservas', newRecords: 1, duplicates: 1 }),
          expect.objectContaining({ label: 'Productos', newRecords: 1, duplicates: 1 }),
        ]),
      })
      const result = await service.importBackup(imported, 'merge', 'respaldo.json')
      const saved = await reservations.getPersistentData()

      expect(result).toMatchObject({ addedReservations: 1, totalReservations: 2 })
      expect(saved.reservations.map((item) => item.id)).toEqual(['WR-EXISTING', 'WR-NEW'])
      expect((await management.getSettings()).products.map((item) => item.id))
        .toEqual(['product-existing', 'product-new'])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('refuses to replace current data when imported reservation rows are invalid', async () => {
    const existing = reservation('WR-PRESERVED')
    const { directory, reservations, service } = await createFixture([existing])
    const invalidBackup = backup(settings, [{ id: 'WR-BROKEN' } as Reservation])

    try {
      const preview = await service.previewImport(invalidBackup, 'replace')
      expect(preview.canImport).toBe(false)
      await expect(service.importBackup(invalidBackup, 'replace'))
        .rejects.toThrow('No se puede importar este archivo')
      expect((await reservations.getPersistentData()).reservations.map((item) => item.id))
        .toEqual(['WR-PRESERVED'])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('accepts fractional quantities for time extensions', async () => {
    const { directory, service } = await createFixture()
    const withExtension = reservation('WR-EXTENSION')
    withExtension.consumptionCharges = [{
      id: 'charge-30-minutes',
      kind: 'extension',
      name: 'Horas extra',
      description: '19:00–19:30',
      quantity: 0.5,
      unitPrice: 20,
      amount: 10,
      paid: false,
      createdAt: '2026-11-20T12:00:00.000Z',
    }]

    try {
      const preview = await service.previewImport(backup(settings, [withExtension]), 'merge')
      expect(preview.canImport).toBe(true)
      expect(preview.sections).toContainEqual(
        expect.objectContaining({ label: 'Reservas', newRecords: 1, errors: 0 }),
      )
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('exports reservations by booking dates within the selected range', async () => {
    const { directory, service } = await createFixture([
      reservation('WR-IN-RANGE'),
      reservation('WR-OUT-OF-RANGE', '2026-12-02'),
    ])

    try {
      const rows = await service.getReservationExport('2026-11-01', '2026-11-30')
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        id: 'WR-IN-RANGE',
        bookings: [{ date: '2026-11-28' }],
      })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
