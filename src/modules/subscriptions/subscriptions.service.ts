import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  addDays,
  toIsoDateString,
  toIstDateOnly,
} from '../../common/utils/ist-date.util';
import { DeliveryBillingService } from '../orders/delivery-billing.service';
import {
  DeliveryFrequency,
  DeliveryStatus,
  PlanBillingModel,
  PlanSelectionStatus,
  PlanType,
  QuantityMode,
} from '../plans/plans.constants';
import {
  PlansService,
  calculateMonthlyDeliveryOccurrences,
  monthlyCycleSize,
  quantityForOccurrence,
  resolveFirstDeliveryDate,
} from '../plans/plans.service';
import {
  computeWalletShortfall,
  type WalletShortfall,
} from '../plans/wallet-shortfall.util';
import { RealtimeEventsService } from '../realtime/realtime-events.service';
import { WalletService } from '../wallet/wallet.service';
import { NotificationsService } from '../notifications/notifications.service';
import {
  buildLowBalanceMessage,
  buildSubscriptionRenewedMessage,
} from '../notifications/notification-templates';
import { IST_TIMEZONE } from '../../common/utils/ist-date.util';

/** The next cycle is generated this many days before the current one ends. */
export const RENEWAL_LEAD_DAYS = 3;

const LIVE_STATUSES = [
  PlanSelectionStatus.CONFIRMED,
  PlanSelectionStatus.ACTIVE,
];

export interface WalletAlert extends WalletShortfall {
  subscriptionId: string;
  userId: string;
  customerName: string | null;
  customerMobile: string;
}

/**
 * Keeps monthly subscriptions running: generates each following 30-day cycle,
 * finds wallets that cannot cover the next delivery, records an admin's
 * approval to keep delivering on credit, and collects dues after a recharge.
 *
 * It never moves money itself. Every charge goes through
 * DeliveryBillingService.settleDelivery.
 */
@Injectable()
export class SubscriptionsService implements OnModuleInit {
  private readonly logger = new Logger(SubscriptionsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly plansService: PlansService,
    private readonly deliveryBilling: DeliveryBillingService,
    private readonly walletService: WalletService,
    @Optional() private readonly realtimeService?: RealtimeEventsService,
    @Optional() private readonly notificationsService?: NotificationsService,
  ) {}

  onModuleInit(): void {
    this.walletService.onCredited((userId) =>
      this.settleOutstandingForUser(userId),
    );
  }

  // ── Renewal ─────────────────────────────────────────────────────

  /** Generates the next cycle for every subscription about to run out. */
  async renewDueSubscriptions(
    now: Date = new Date(),
  ): Promise<{ renewed: number; failed: number }> {
    const due = await this.prisma.planSelection.findMany({
      where: {
        planType: PlanType.MONTHLY,
        billingModel: PlanBillingModel.PER_DELIVERY,
        autoRenew: true,
        status: { in: LIVE_STATUSES },
        endDate: { lte: addDays(toIstDateOnly(now), RENEWAL_LEAD_DAYS) },
      },
      select: { id: true },
    });

    let renewed = 0;
    let failed = 0;
    for (const { id } of due) {
      try {
        if (await this.renewSubscription(id, now)) renewed++;
      } catch (error) {
        // One customer's bad data must not stop everyone else's milk.
        failed++;
        this.logger.error(
          `SUBSCRIPTION RENEWAL FAILED selectionId=${id} ` +
            `reason=${error instanceof Error ? error.message : 'unknown'}`,
        );
      }
    }
    return { renewed, failed };
  }

  /**
   * Extends one subscription by another 30-day cycle at its existing price.
   * The row lock plus the re-check of `endDate` make overlapping runs safe:
   * the second one finds the plan already extended and does nothing.
   */
  async renewSubscription(
    selectionId: string,
    now: Date = new Date(),
  ): Promise<boolean> {
    const today = toIstDateOnly(now);

    const renewed = await this.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "plan_selections" WHERE "id" = ${selectionId} FOR UPDATE`;
        const selection = await tx.planSelection.findUnique({
          where: { id: selectionId },
        });
        if (
          !selection ||
          !selection.autoRenew ||
          selection.planType !== PlanType.MONTHLY ||
          selection.billingModel !== PlanBillingModel.PER_DELIVERY ||
          !LIVE_STATUSES.includes(selection.status as PlanSelectionStatus) ||
          !selection.endDate ||
          selection.endDate.getTime() >
            addDays(today, RENEWAL_LEAD_DAYS).getTime()
        ) {
          return null;
        }

        const lastDelivery = await tx.planDelivery.findFirst({
          where: { selectionId, status: { not: DeliveryStatus.SKIPPED } },
          orderBy: { deliveryDate: 'desc' },
          select: { deliveryDate: true, occurrence: true },
        });
        // Price, fee and delivery window carry over from the customer's own
        // orders, so a plan price edit never silently reprices a subscriber.
        const lastOrder = await tx.order.findFirst({
          where: {
            planSelectionId: selectionId,
            sellingPricePerLitrePaise: { not: null },
          },
          orderBy: { createdAt: 'desc' },
        });
        if (!lastOrder || lastOrder.sellingPricePerLitrePaise == null) {
          throw new ConflictException(
            'Subscription has no priced order to renew from',
          );
        }

        const frequency = (selection.frequency ??
          DeliveryFrequency.DAILY) as DeliveryFrequency;
        const step = frequency === DeliveryFrequency.ALTERNATE_DAYS ? 2 : 1;

        // Continue the existing cadence: step on from the last real delivery
        // until past the current cycle and onto a day that can still be
        // served (a plan resumed or renewed late must not book the past).
        const earliest = Math.max(
          addDays(selection.endDate, 1).getTime(),
          resolveFirstDeliveryDate(now).getTime(),
        );
        let start = lastDelivery?.deliveryDate ?? selection.endDate;
        let occurrence = lastDelivery?.occurrence ?? 0;
        while (start.getTime() < earliest) {
          start = addDays(start, step);
          occurrence++;
        }

        const count = calculateMonthlyDeliveryOccurrences(frequency, start);
        const dates = Array.from({ length: count }, (_, i) =>
          addDays(start, i * step),
        );
        const end = dates[dates.length - 1];

        // Dates stood down by an earlier reschedule still have a row. Nobody
        // asked to skip them in this cycle, so they are put back.
        await tx.planDelivery.updateMany({
          where: {
            selectionId,
            deliveryDate: { in: dates },
            status: DeliveryStatus.SKIPPED,
            actionBy: null,
          },
          data: { status: DeliveryStatus.SCHEDULED },
        });
        await tx.planDelivery.createMany({
          data: dates.map((deliveryDate, i) => ({
            selectionId,
            userId: selection.userId,
            deliveryDate,
            occurrence: occurrence + i,
            quantityLitres: quantityForOccurrence(
              (selection.quantityMode ?? QuantityMode.FIXED) as QuantityMode,
              occurrence + i,
              selection.quantity,
              selection.quantityA,
              selection.quantityB,
            ),
            status: DeliveryStatus.SCHEDULED,
          })),
          skipDuplicates: true,
        });
        await this.plansService.materializeOrdersForSchedule(
          tx,
          selectionId,
          selection.userId,
          PlanType.MONTHLY,
          {
            sellingPricePerLitrePaise: lastOrder.sellingPricePerLitrePaise,
            actualPricePerLitrePaise: lastOrder.actualPricePerLitrePaise,
            deliveryFeePaise: lastOrder.deliveryFeePaise,
            deliveryStartTime: lastOrder.deliveryStartTime,
            deliveryEndTime: lastOrder.deliveryEndTime,
          },
        );
        const updated = await tx.planSelection.update({
          where: { id: selectionId },
          data: {
            endDate: end,
            renewalCount: { increment: 1 },
            lastRenewedAt: now,
          },
        });
        return { userId: updated.userId, start, end, cycle: updated.renewalCount + 1 };
      },
      { maxWait: 15_000, timeout: 60_000 },
    );
    if (!renewed) return false;

    this.logger.log(
      `SUBSCRIPTION RENEWED selectionId=${selectionId} cycle=${renewed.cycle} ` +
        `start=${toIsoDateString(renewed.start)} end=${toIsoDateString(renewed.end)}`,
    );
    this.publish(renewed.userId);
    // Notification #20 — quiet channel, no "No action needed"
    if (this.notificationsService) {
      try {
        const endDate = toIsoDateString(renewed.end);
        const msg = buildSubscriptionRenewedMessage(endDate);
        void this.notificationsService
          .sendNotification({
            userId: renewed.userId,
            eventKey: `subscription:${selectionId}:renewed:${renewed.cycle}`,
            ...msg,
            extraData: { selectionId, endDate, cycle: renewed.cycle },
          })
          .catch(() => {});
      } catch {}
    }
    return true;
  }

  async setAutoRenew(selectionId: string, autoRenew: boolean) {
    const selection = await this.requireMonthly(selectionId);
    await this.prisma.planSelection.update({
      where: { id: selectionId },
      data: { autoRenew },
    });
    // Switching it on for a plan that already ran out restarts it now.
    const renewed = autoRenew
      ? await this.renewSubscription(selectionId)
      : false;
    this.publish(selection.userId);
    return { success: true, subscriptionId: selectionId, autoRenew, renewed };
  }

  // ── Wallet monitoring ───────────────────────────────────────────

  /** Live monthly plans whose wallet cannot cover dues plus the next delivery. */
  async getWalletAlerts(now: Date = new Date()): Promise<WalletAlert[]> {
    const today = toIstDateOnly(now);
    const selections = await this.prisma.planSelection.findMany({
      where: {
        planType: PlanType.MONTHLY,
        billingModel: PlanBillingModel.PER_DELIVERY,
        status: { in: LIVE_STATUSES },
      },
      select: {
        id: true,
        userId: true,
        creditApprovedUntil: true,
        frequency: true,
        quantityMode: true,
        quantity: true,
        quantityA: true,
        quantityB: true,
        orders: {
          where: {
            OR: [
              { settlementStatus: 'OUTSTANDING' },
              { settlementStatus: 'PENDING', deliveryDate: { gte: today } },
            ],
          },
          select: {
            status: true,
            settlementStatus: true,
            totalPaise: true,
            deliveryDate: true,
            sellingPricePerLitrePaise: true,
            deliveryFeePaise: true,
          },
        },
        user: {
          select: {
            mobile: true,
            wallet: { select: { balancePaise: true } },
            customerProfile: { select: { firstName: true, lastName: true } },
          },
        },
      },
    });

    return selections
      .flatMap((s) => {
        const shortfall = computeWalletShortfall({
          orders: s.orders,
          walletBalancePaise: s.user.wallet?.balancePaise ?? 0,
          creditApprovedUntil: s.creditApprovedUntil,
          cycle: monthlyCycleSize(s, today),
          today,
        });
        if (!shortfall) return [];
        const profile = s.user.customerProfile;
        return [
          {
            ...shortfall,
            subscriptionId: s.id,
            userId: s.userId,
            customerName: profile
              ? [profile.firstName, profile.lastName].filter(Boolean).join(' ')
              : null,
            customerMobile: s.user.mobile,
          },
        ];
      })
      .sort(
        (a, b) =>
          Number(a.creditApproved) - Number(b.creditApproved) ||
          a.nextDeliveryDate.localeCompare(b.nextDeliveryDate),
      );
  }

  /** Scheduled check: refreshes the admin alert list and customer reminders. */
  async notifyWalletAlerts(now: Date = new Date()): Promise<number> {
    const alerts = await this.getWalletAlerts(now);
    const istHour = Number(
      new Intl.DateTimeFormat('en-GB', {
        timeZone: IST_TIMEZONE,
        hour: '2-digit',
        hour12: false,
      }).format(now),
    );
    const isEveningPushWindow = istHour === 18;
    const todayIst = toIsoDateString(toIstDateOnly(now));

    for (const alert of alerts) {
      this.publish(alert.userId);
      // Notification #14 — push at 6 PM IST only, max once/day/customer.
      // 5 AM job's other work (this.publish) remains unchanged.
      if (isEveningPushWindow && this.notificationsService) {
        try {
          const msg = buildLowBalanceMessage(alert.shortfallPaise);
          void this.notificationsService
            .sendNotification({
              userId: alert.userId,
              eventKey: `wallet:low-balance:${alert.userId}:${todayIst}`,
              ...msg,
              extraData: { shortfallPaise: alert.shortfallPaise, date: todayIst },
            })
            .catch(() => {});
        } catch {}
      }
    }
    return alerts.length;
  }

  /**
   * Lets the next `days` deliveries go out although the wallet is short. Their
   * charges are recorded as outstanding and collected on the next recharge.
   */
  async approveCreditDays(
    adminId: string,
    selectionId: string,
    days: number,
    now: Date = new Date(),
  ) {
    const selection = await this.requireMonthly(selectionId);
    if (!LIVE_STATUSES.includes(selection.status as PlanSelectionStatus)) {
      throw new ConflictException({
        error: 'SUBSCRIPTION_NOT_LIVE',
        message: `A ${selection.status} subscription has no deliveries to approve.`,
      });
    }

    const upcoming = await this.prisma.planDelivery.findMany({
      where: {
        selectionId,
        status: DeliveryStatus.SCHEDULED,
        deliveryDate: { gte: toIstDateOnly(now) },
      },
      orderBy: { deliveryDate: 'asc' },
      take: days,
      select: { deliveryDate: true },
    });
    if (upcoming.length === 0) {
      throw new ConflictException({
        error: 'NO_UPCOMING_DELIVERIES',
        message: 'This subscription has no upcoming deliveries to approve.',
      });
    }
    // Near the end of a cycle fewer rows may exist yet; count on into the next.
    const step =
      selection.frequency === DeliveryFrequency.ALTERNATE_DAYS ? 2 : 1;
    const until = addDays(
      upcoming[upcoming.length - 1].deliveryDate,
      (days - upcoming.length) * step,
    );

    await this.prisma.planSelection.update({
      where: { id: selectionId },
      data: {
        creditApprovedUntil: until,
        creditApprovedAt: now,
        creditApprovedByAdminId: adminId,
      },
    });
    this.logger.log(
      `CREDIT DAYS APPROVED selectionId=${selectionId} days=${days} ` +
        `until=${toIsoDateString(until)} adminId=${adminId}`,
    );
    this.publish(selection.userId);
    return {
      success: true,
      subscriptionId: selectionId,
      days,
      creditApprovedUntil: toIsoDateString(until),
    };
  }

  // ── Dues ────────────────────────────────────────────────────────

  /**
   * Charges outstanding deliveries, oldest first, for as long as the wallet
   * covers them. Safe to run concurrently: settleDelivery locks each order and
   * can never charge it twice.
   */
  async settleOutstandingForUser(userId: string): Promise<number> {
    const orders = await this.prisma.order.findMany({
      where: { userId, settlementStatus: 'OUTSTANDING' },
      orderBy: [{ deliveryDate: 'asc' }, { createdAt: 'asc' }],
      select: { id: true, totalPaise: true },
    });
    let settled = 0;
    for (const order of orders) {
      const wallet = await this.prisma.wallet.findUnique({
        where: { userId },
        select: { balancePaise: true },
      });
      if (!wallet || wallet.balancePaise < order.totalPaise) break;
      const result = await this.deliveryBilling.settleDelivery(order.id, null);
      if (result.outcome === 'SETTLED') settled++;
    }
    if (settled > 0) {
      this.logger.log(`DUES SETTLED userId=${userId} orders=${settled}`);
      this.publish(userId);
    }
    return settled;
  }

  /** Safety net for a recharge whose immediate settlement was interrupted. */
  async settleAllOutstanding(): Promise<number> {
    const users = await this.prisma.order.findMany({
      where: {
        settlementStatus: 'OUTSTANDING',
        user: { wallet: { balancePaise: { gt: 0 } } },
      },
      distinct: ['userId'],
      select: { userId: true },
    });
    let settled = 0;
    for (const { userId } of users) {
      try {
        settled += await this.settleOutstandingForUser(userId);
      } catch (error) {
        this.logger.error(
          `DUES SETTLEMENT FAILED userId=${userId} ` +
            `reason=${error instanceof Error ? error.message : 'unknown'}`,
        );
      }
    }
    return settled;
  }

  // ── Helpers ─────────────────────────────────────────────────────

  private async requireMonthly(selectionId: string) {
    const selection = await this.prisma.planSelection.findUnique({
      where: { id: selectionId },
    });
    if (!selection) throw new NotFoundException('Subscription not found');
    if (
      selection.planType !== PlanType.MONTHLY ||
      selection.billingModel !== PlanBillingModel.PER_DELIVERY
    ) {
      throw new ConflictException({
        error: 'NOT_A_RECURRING_SUBSCRIPTION',
        message: 'Only monthly plans charged per delivery can recur.',
      });
    }
    return selection;
  }

  private publish(userId: string): void {
    try {
      this.realtimeService?.publishToCustomer(userId, [
        'plan.updated',
        'orders.updated',
      ]);
      this.realtimeService?.publishToAdmins([
        'admin.plans.updated',
        'admin.orders.updated',
      ]);
    } catch {
      // Live refresh is best effort.
    }
  }
}
