import { Module } from '@nestjs/common'
import { ManagementModule } from '../management/management.module.js'
import { ReservationController } from './reservation.controller.js'
import { ReservationService } from './reservation.service.js'

@Module({
  imports: [ManagementModule],
  controllers: [ReservationController],
  providers: [ReservationService],
  exports: [ReservationService],
})
export class ReservationsModule {}
