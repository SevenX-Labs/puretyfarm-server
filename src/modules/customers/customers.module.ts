import { Module } from '@nestjs/common';
import { CustomersController } from './customers.controller';
import { CustomersService } from './customers.service';
import { PrismaModule } from '../../prisma/prisma.module';
import { AuthModule } from '../auth/auth.module';
import { ProfileModule } from '../profile/profile.module';
import { AddressModule } from '../address/address.module';
import { WalletModule } from '../wallet/wallet.module';
import { PlansModule } from '../plans/plans.module';
import { VipPlansModule } from '../vip-plans/vip-plans.module';

@Module({
  imports: [
    PrismaModule,
    AuthModule,
    ProfileModule,
    AddressModule,
    WalletModule,
    PlansModule,
    VipPlansModule,
  ],
  controllers: [CustomersController],
  providers: [CustomersService],
  exports: [CustomersService],
})
export class CustomersModule {}
