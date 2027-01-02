import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { PaymentExpiryJob } from './jobs/payment-expiry.job';
import { SubscriptionCycleJob } from './jobs/subscription-cycle.job';
import { NotificationsJob } from './jobs/notifications.job';
import { PaymentsModule } from '../payments/payments.module';
import { SubscriptionsModule } from '../subscriptions/subscriptions.module';

/**
 * Application-wide cron scheduler.
 *
 * `ScheduleModule.forRoot()` is initialised here, and ONLY here, to avoid
 * registering the cron discovery lifecycle twice. Each individual job is a
 * `@Injectable()` provider that owns one `@Cron(...)` method and delegates all
 * real work to the module that already owns that concern — the scheduler is
 * only an automatic timer.
 */
@Module({
  imports: [ScheduleModule.forRoot(), PaymentsModule, SubscriptionsModule],
  providers: [PaymentExpiryJob, SubscriptionCycleJob, NotificationsJob],
})
export class SchedulerModule {}
