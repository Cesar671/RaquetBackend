import { Module } from '@nestjs/common'
import { AdminAuthModule } from './auth/admin-auth.module.js'
import { AdminController } from './admin.controller.js'
import { ManagementModule } from '../management/management.module.js'
import { ReservationsModule } from '../reservations/reservations.module.js'

@Module({
  imports: [AdminAuthModule, ManagementModule, ReservationsModule],
  controllers: [AdminController],
})
export class AdminModule {}
