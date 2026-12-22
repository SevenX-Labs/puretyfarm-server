import { Module, forwardRef } from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { PaymentsController } from './payments.controller';
import { AdminPaymentsController } from './admin-payments.controller';
import { PhonePeRedirectController } from './phonepe-redirect.controller';
import { PhonePeWebhookController } from './webhook/phonepe-webhook.controller';
import { PhonePeWebhookService } from './webhook/phonepe-webhook.service';
import { PhonePeService } from './providers/phonepe/phonepe.service';
import { PhonePeClient } from './providers/phonepe/phonepe.client';
import { PhonePeAuthService } from './providers/phonepe/phonepe.auth.service';
import { CashfreeWebhookController } from './webhook/cashfree-webhook.controller';
import { CashfreeWebhookService } from './webhook/cashfree-webhook.service';
import { CashfreeService } from './providers/cashfree/cashfree.service';
import { CashfreeClient } from './providers/cashfree/cashfree.client';
import { PAYMENT_PROVIDER } from './providers/payment-provider.interface';
import { PrismaModule } from '../../prisma/prisma.module';
import { AuthModule } from '../auth/auth.module';
import { WalletModule } from '../wallet/wallet.module';
import { OrdersModule } from '../orders/orders.module';
import { PlansModule } from '../plans/plans.module';
import { OrderPaymentsController } from './order-payments.controller';

/**
 * One shared Payment module: customer APIs, admin APIs, Cashfree webhook,
 * and legacy PhonePe redirect/webhook handlers retained for historical or
 * in-flight payments.
 *
 * Cashfree is the active online payment provider.
 */
@Module({
  imports: [
    PrismaModule,
    AuthModule,
    forwardRef(() => WalletModule),
    forwardRef(() => OrdersModule),
    forwardRef(() => PlansModule),
  ],
  controllers: [
    PaymentsController,
    AdminPaymentsController,
    CashfreeWebhookController,
    PhonePeRedirectController,
    PhonePeWebhookController,
    OrderPaymentsController,
  ],
  providers: [
    PaymentsService,
    CashfreeWebhookService,
    CashfreeClient,
    CashfreeService,
    PhonePeWebhookService,
    PhonePeAuthService,
    PhonePeClient,
    PhonePeService,
    { provide: PAYMENT_PROVIDER, useExisting: CashfreeService },
  ],
  exports: [PaymentsService],
})
export class PaymentsModule {}
