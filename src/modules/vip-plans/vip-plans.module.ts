import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { AuthModule } from '../auth/auth.module';
import { PlansModule } from '../plans/plans.module';
import { WalletModule } from '../wallet/wallet.module';
import { VipPlansService } from './vip-plans.service';
import { VipPlansController } from './vip-plans.controller';
import { AdminVipPlansController } from './admin-vip-plans.controller';

@Module({
  imports: [PrismaModule, AuthModule, PlansModule, WalletModule],
  controllers: [VipPlansController, AdminVipPlansController],
  providers: [VipPlansService],
  exports: [VipPlansService],
})
export class VipPlansModule {}
