import {
  Body,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common'
import { AdminAuthGuard } from './auth/admin-auth.guard.js'
import { ManagementService } from '../management/management.service.js'
import type {
  ManagementSettings,
  VenueProductInput,
  VenuePromotionInput,
} from '../management/management.types.js'
import { ReservationService } from '../reservations/reservation.service.js'
import { DataManagementService } from './data-management.service.js'
import type {
  AddConsumptionInput,
  CheckoutReservationInput,
  CreateAdminReservationInput,
  ExtendReservationInput,
} from '../reservations/reservation.types.js'

@UseGuards(AdminAuthGuard)
@Controller('api/admin')
export class AdminController {
  constructor(
    private readonly reservations: ReservationService,
    private readonly management: ManagementService,
    private readonly data: DataManagementService,
  ) {}

  @Get('overview')
  getOverview() {
    return this.reservations.getAdminOverview()
  }

  @Get('availability')
  getAvailability(
    @Query('date') date: string,
    @Query('courtId') courtId: string,
  ) {
    return this.reservations.getAdminAvailability(date, Number(courtId))
  }

  @Get('reservations')
  getReservations(
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('date') date?: string,
  ) {
    return this.reservations.getAdminReservations({ status, search, date })
  }

  @Get('consumption/other')
  getOtherSalesAccount(@Query('date') date: string) {
    return this.reservations.getOtherSalesAccount(date)
  }

  @Get('income/other')
  getIncomeOtherAccounts(
    @Query('from') from: string,
    @Query('to') to: string,
  ) {
    return this.reservations.getOtherSalesAccounts(from, to)
  }

  @Get('income/closures')
  getIncomeClosures(
    @Query('from') from: string,
    @Query('to') to: string,
  ) {
    return this.reservations.getCashDayClosures(from, to)
  }

  @Post('income/closures')
  closeIncomeDay(@Body() body: { date?: string }) {
    return this.reservations.closeCashDay(body?.date ?? '')
  }

  @Get('data/summary')
  getDataSummary() {
    return this.data.getSummary()
  }

  @Get('data/history')
  getDataHistory() {
    return this.data.getHistory()
  }

  @Get('data/backup')
  downloadDataBackup() {
    return this.data.downloadBackup()
  }

  @Get('data/reservations')
  exportReservations(
    @Query('from') from: string,
    @Query('to') to: string,
  ) {
    return this.data.getReservationExport(from, to)
  }

  @Post('data/preview')
  previewDataImport(@Body() body: { backup?: unknown; mode?: 'merge' | 'replace' }) {
    return this.data.previewImport(body?.backup, body?.mode ?? 'merge')
  }

  @Post('data/import')
  importData(@Body() body: {
    backup?: unknown
    mode?: 'merge' | 'replace'
    fileName?: string
  }) {
    return this.data.importBackup(body?.backup, body?.mode ?? 'merge', body?.fileName)
  }

  @Post('reservations')
  createReservation(@Body() body: CreateAdminReservationInput) {
    return this.reservations.createAdminReservation(body)
  }

  @Get('reservations/:id/availability')
  async getReservationAvailability(
    @Param('id') id: string,
    @Query('date') date: string,
    @Query('courtId') courtId: string,
  ) {
    const availability = await this.reservations.getAdminReservationAvailability(
      id,
      date,
      Number(courtId),
    )
    if (!availability) throw new NotFoundException('No encontramos una reserva con ese ID.')
    return availability
  }

  @Post('reservations/:id/consumption')
  async addReservationConsumption(
    @Param('id') id: string,
    @Body() body: AddConsumptionInput,
  ) {
    const reservation = await this.reservations.addConsumption(id, body)
    if (!reservation) throw new NotFoundException('No encontramos una reserva con ese ID.')
    return reservation
  }

  @Delete('reservations/:id/consumption/:chargeId')
  async removeReservationConsumption(
    @Param('id') id: string,
    @Param('chargeId') chargeId: string,
  ) {
    const reservation = await this.reservations.removeConsumptionCharge(id, chargeId)
    if (!reservation) throw new NotFoundException('No encontramos ese consumo.')
    return reservation
  }

  @Post('reservations/:id/consumption/:chargeId/payment')
  async payReservationConsumption(
    @Param('id') id: string,
    @Param('chargeId') chargeId: string,
    @Body() body: { paymentMethod?: string },
  ) {
    const reservation = await this.reservations.payConsumptionCharge(
      id,
      chargeId,
      body?.paymentMethod ?? '',
    )
    if (!reservation) throw new NotFoundException('No encontramos ese consumo.')
    return reservation
  }

  @Delete('reservations/:id/consumption/:chargeId/payment')
  async undoReservationConsumptionPayment(
    @Param('id') id: string,
    @Param('chargeId') chargeId: string,
  ) {
    const reservation = await this.reservations.undoConsumptionChargePayment(id, chargeId)
    if (!reservation) throw new NotFoundException('No encontramos ese consumo.')
    return reservation
  }

  @Post('reservations/:id/extensions')
  async extendReservation(
    @Param('id') id: string,
    @Body() body: ExtendReservationInput,
  ) {
    const reservation = await this.reservations.extendReservation(id, body)
    if (!reservation) throw new NotFoundException('No encontramos una reserva con ese ID.')
    return reservation
  }

  @Post('reservations/:id/checkout')
  async checkoutReservation(
    @Param('id') id: string,
    @Body() body: CheckoutReservationInput,
  ) {
    const reservation = await this.reservations.checkoutReservation(id, body)
    if (!reservation) throw new NotFoundException('No encontramos una reserva con ese ID.')
    return reservation
  }

  @Delete('reservations/:id/checkout/:paymentId')
  async undoCheckoutPayment(
    @Param('id') id: string,
    @Param('paymentId') paymentId: string,
  ) {
    const reservation = await this.reservations.undoCheckoutPayment(id, paymentId)
    if (!reservation) throw new NotFoundException('No encontramos el cobro.')
    return reservation
  }

  @Patch('reservations/:id')
  async updateReservation(
    @Param('id') id: string,
    @Body() body: CreateAdminReservationInput,
  ) {
    const reservation = await this.reservations.updateAdminReservation(id, body)
    if (!reservation) throw new NotFoundException('No encontramos una reserva con ese ID.')
    return reservation
  }

  @Patch('reservations/:id/status')
  async updateReservationStatus(
    @Param('id') id: string,
    @Body() body: { status?: string },
  ) {
    const reservation = await this.reservations.updateReservationStatus(id, body?.status ?? '')
    if (!reservation) throw new NotFoundException('No encontramos una reserva con ese ID.')
    return reservation
  }

  @Get('settings')
  getSettings() {
    return this.management.getSettings()
  }

  @Put('settings')
  updateSettings(@Body() body: ManagementSettings) {
    return this.management.updateSettings(body)
  }

  @Post('announcements')
  async createAnnouncement(
    @Body() body: { title: string; message: string; active: boolean },
  ) {
    return this.management.createAnnouncement(body)
  }

  @Patch('announcements/:id')
  async updateAnnouncement(
    @Param('id') id: string,
    @Body() body: { title: string; message: string; active: boolean },
  ) {
    const announcement = await this.management.updateAnnouncement(id, body)
    if (!announcement) throw new NotFoundException('No encontramos ese anuncio.')
    return announcement
  }

  @Delete('announcements/:id')
  async deleteAnnouncement(@Param('id') id: string) {
    const announcement = await this.management.deleteAnnouncement(id)
    if (!announcement) throw new NotFoundException('No encontramos ese anuncio.')
    return announcement
  }

  @Post('promotions')
  createPromotion(@Body() body: VenuePromotionInput) {
    return this.management.createPromotion(body)
  }

  @Patch('promotions/:id')
  async updatePromotion(
    @Param('id') id: string,
    @Body() body: VenuePromotionInput,
  ) {
    const promotion = await this.management.updatePromotion(id, body)
    if (!promotion) throw new NotFoundException('No encontramos esa promoción.')
    return promotion
  }

  @Delete('promotions/:id')
  async deletePromotion(@Param('id') id: string) {
    const promotion = await this.management.deletePromotion(id)
    if (!promotion) throw new NotFoundException('No encontramos esa promoción.')
    return promotion
  }

  @Post('products')
  createProduct(@Body() body: VenueProductInput) {
    return this.management.createProduct(body)
  }

  @Patch('products/:id')
  async updateProduct(
    @Param('id') id: string,
    @Body() body: VenueProductInput,
  ) {
    const product = await this.management.updateProduct(id, body)
    if (!product) throw new NotFoundException('No encontramos ese producto.')
    return product
  }
}
