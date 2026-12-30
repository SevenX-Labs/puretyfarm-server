import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { IST_TIMEZONE } from '../../../common/utils/ist-date.util';
import { SubscriptionsService } from '../../subscriptions/subscriptions.service';
import { areJobsEnabled } from '../jobs-enabled.util';

/**
 * Timers for recurring subscriptions. All work, and all idempotency, lives in
 * SubscriptionsService; handlers never throw, so a failure cannot crash Nest.
 */
@Injectable()
export class SubscriptionCycleJob {
  private readonly logger = new Logger(SubscriptionCycleJob.name);

  constructor(private readonly subscriptions: SubscriptionsService) {}

  /** Hourly, so a missed run (deploy, restart) catches up the same day. */
  @Cron('5 * * * *', { name: 'subscription-renewal' })
  async handleRenewals(): Promise<void> {
    if (!areJobsEnabled()) {
      return;
    }
    await this.run('subscription-renewal', async () => {
      const { renewed, failed } =
        await this.subscriptions.renewDueSubscriptions();
      return renewed + failed > 0 ? `renewed=${renewed} failed=${failed}` : null;
    });
    await this.run('dues-settlement', async () => {
      const settled = await this.subscriptions.settleAllOutstanding();
      return settled > 0 ? `settled=${settled}` : null;
    });
  }

  /** Evening before, and again early on the morning of, each delivery. */
  @Cron('0 5,18 * * *', { name: 'wallet-check', timeZone: IST_TIMEZONE })
  async handleWalletCheck(): Promise<void> {
    if (!areJobsEnabled()) {
      return;
    }
    await this.run('wallet-check', async () => {
      const alerts = await this.subscriptions.notifyWalletAlerts();
      return alerts > 0 ? `lowBalance=${alerts}` : null;
    });
  }

  private async run(
    job: string,
    work: () => Promise<string | null>,
  ): Promise<void> {
    try {
      const summary = await work();
      if (summary) this.logger.log(`${job} job=complete ${summary}`);
    } catch (error) {
      this.logger.error(
        `${job} job=failed reason=${error instanceof Error ? error.name : 'UnknownError'}`,
      );
    }
  }
}
