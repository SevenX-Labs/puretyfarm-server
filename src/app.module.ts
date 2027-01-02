import { RealtimeModule } from "./modules/realtime/realtime.module";
import { NotificationsModule } from "./modules/notifications/notifications.module";
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './modules/auth/auth.module';
import { UsersModule } from './modules/users/users.module';
import { ValkeyModule } from './valkey/valkey.module';
import { validateEnv } from './config/env.validation';
import { ProfileModule } from './modules/profile/profile.module';
import { LocationsModule } from './modules/locations/locations.module';
import { AddressModule } from './modules/address/address.module';
import { WalletModule } from './modules/wallet/wallet.module';
import { PaymentsModule } from './modules/payments/payments.module';
import { PlansModule } from './modules/plans/plans.module';
import { ManageDeliveryModule } from './modules/manage-delivery/manage-delivery.module';
import { CustomersModule } from './modules/customers/customers.module';
import { OrdersModule } from './modules/orders/orders.module';
import { SchedulerModule } from './modules/scheduler/scheduler.module';
import { AdminDashboardModule } from './modules/admin-dashboard/admin-dashboard.module';
import { AdminReportsModule } from './modules/admin-reports/admin-reports.module';
import { ProductsModule } from './modules/products/products.module';
import { VipPlansModule } from './modules/vip-plans/vip-plans.module';

@Module({
  imports: [
    RealtimeModule,
    NotificationsModule,
    ConfigModule.forRoot({
      isGlobal: true,
      validate: validateEnv,
    }),
    PrismaModule,
    AuthModule,
    UsersModule,
    ValkeyModule,
    ProfileModule,
    LocationsModule,
    AddressModule,
    WalletModule,
    PaymentsModule,
    PlansModule,
    ManageDeliveryModule,
    CustomersModule,
    OrdersModule,
    SchedulerModule,
    AdminDashboardModule,
    AdminReportsModule,
    ProductsModule,
    VipPlansModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
