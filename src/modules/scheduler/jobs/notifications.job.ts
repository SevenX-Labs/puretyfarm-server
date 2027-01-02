import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { NotificationsService } from '../../notifications/notifications.service';
import { areJobsEnabled } from '../jobs-enabled.util';

/**
 * Restart-safe background maintenance for push notifications:
 * - Recovers notifications stuck in PENDING before Expo was called (safe single send).
 * - Marks stale SENDING rows as SEND_UNKNOWN (never auto-retries to avoid duplicates).
 * - Checks Expo push receipts at least 15 minutes after send and removes
 *   DeviceNotRegistered tokens.
 *
 * Replaces the previous in-memory setTimeout, which was lost on process restart.
 */
@Injectable()
export class NotificationsJob {
  private readonly logger = new Logger(NotificationsJob.name);

  constructor(private readonly notificationsService: NotificationsService) {}

  @Cron(CronExpression.EVERY_10_MINUTES, { name: 'notifications-maintenance' })
  async handleMaintenance(): Promise<void> {
    if (!areJobsEnabled()) {
      return;
    }
    try {
      await this.notificationsService.recoverStuckNotifications();
    } catch (error) {
      this.logger.error(
        `notifications-recovery job=failed reason=${error instanceof Error ? error.name : 'UnknownError'}`,
      );
    }
    try {
      const result = await this.notificationsService.checkPendingReceipts();
      if (result.checkedNotifications > 0 || result.removedTokens > 0) {
        this.logger.log(
          `notifications-receipts job=complete checked=${result.checkedNotifications} ok=${result.okReceipts} err=${result.errorReceipts} removedTokens=${result.removedTokens}`,
        );
      }
    } catch (error) {
      this.logger.error(
        `notifications-receipts job=failed reason=${error instanceof Error ? error.name : 'UnknownError'}`,
      );
    }
  }
}
