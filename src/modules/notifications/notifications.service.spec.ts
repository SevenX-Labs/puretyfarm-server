jest.mock('@nestjs/config', () => ({
  ConfigService: jest.fn().mockImplementation(() => ({
    get: jest.fn(() => undefined),
  })),
}));
jest.mock('@nestjs/schedule', () => ({
  Cron: () => () => {},
  CronExpression: { EVERY_10_MINUTES: '*/10 * * * *' },
  ScheduleModule: { forRoot: () => ({ module: class {} }) },
}));

import { Prisma } from '@prisma/client';
import {
  buildAdminRescheduleMessage,
  buildAdminSkipMessage,
  buildCashRequestCancelledMessage,
  buildChangeRequestApprovedMessage,
  buildChangeRequestRejectedMessage,
  buildCreditRequestApprovedMessage,
  buildDeliverySettledMessage,
  buildLowBalanceMessage,
  buildManualCreditMessage,
  buildManualDebitMessage,
  buildOnlinePaymentCreditedMessage,
  buildOrderStatusMessage,
  buildPaymentFailedMessage,
  buildSubscriptionApprovedMessage,
  buildSubscriptionRenewedMessage,
  buildVipActivatedMessage,
  buildWalletRequestRejectedMessage,
  cleanOptionalText,
  PUSH_ALLOWED_ORDER_STATUSES,
} from './notification-templates';
import { NotificationsService, type ExpoLikeClient } from './notifications.service';
import { NotificationsJob } from '../scheduler/jobs/notifications.job';
import { DeliveryBillingService } from '../orders/delivery-billing.service';
import { SubscriptionsService } from '../subscriptions/subscriptions.service';
import { WalletService } from '../wallet/wallet.service';
import { VipPlansService } from '../vip-plans/vip-plans.service';
import { ManageDeliveryService } from '../manage-delivery/manage-delivery.service';
import { OrdersService } from '../orders/orders.service';
import { PaymentsService } from '../payments/payments.service';
import { PlansService } from '../plans/plans.service';
import { OrderStatus } from '../orders/orders.constants';
import { PaymentPurpose, PaymentTransactionStatus } from '../payments/payments.constants';

const VALID_TOKEN_1 = 'ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]';
const VALID_TOKEN_2 = 'ExponentPushToken[bbbbbbbbbbbbbbbbbbbbbb]';
const INVALID_TOKEN = 'not-a-valid-token';

function createMockExpo(overrides?: Partial<ExpoLikeClient>): ExpoLikeClient {
  return {
    chunkPushNotifications: jest.fn((msgs) => (msgs.length ? [msgs] : [])),
    sendPushNotificationsAsync: jest.fn(async (chunk) =>
      chunk.map((_, idx) => ({ status: 'ok' as const, id: `ticket-${idx + 1}` })),
    ),
    chunkPushNotificationReceiptIds: jest.fn((ids) => (ids.length ? [ids] : [])),
    getPushNotificationReceiptsAsync: jest.fn(async (ids) =>
      Object.fromEntries(ids.map((id) => [id, { status: 'ok' as const }])),
    ),
    ...overrides,
  };
}

function createInMemoryNotificationPrisma() {
  const notifications = new Map<string, any>();
  const eventKeys = new Map<string, string>();
  const tokens = new Map<string, { id: string; userId: string; token: string; platform: string; isActive: boolean; lastSeenAt: Date }>();
  let seq = 0;

  return {
    _notifications: notifications,
    _tokens: tokens,
    deviceToken: {
      upsert: jest.fn(async ({ where, update, create }: any) => {
        const existing = tokens.get(where.token);
        if (existing) {
          const updated = { ...existing, ...update };
          tokens.set(where.token, updated);
          return updated;
        }
        const row = { id: `dt-${++seq}`, ...create };
        tokens.set(where.token, row);
        return row;
      }),
      findMany: jest.fn(async ({ where }: any) =>
        Array.from(tokens.values()).filter(
          (t) => t.userId === where.userId && (where.isActive === undefined || t.isActive === where.isActive),
        ),
      ),
      deleteMany: jest.fn(async ({ where }: any) => {
        let count = 0;
        for (const [k, t] of Array.from(tokens.entries())) {
          const userMatch = !where.userId || t.userId === where.userId;
          const tokenMatch = where.token?.in
            ? where.token.in.includes(t.token)
            : !where.token || t.token === where.token;
          if (userMatch && tokenMatch) {
            tokens.delete(k);
            count++;
          }
        }
        return { count };
      }),
    },
    notification: {
      create: jest.fn(async ({ data }: any) => {
        if (eventKeys.has(data.eventKey)) {
          throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
            code: 'P2002',
            clientVersion: '6.19.3',
          });
        }
        const id = `notif-${++seq}`;
        const now = new Date();
        const row = {
          id,
          ...data,
          isRead: false,
          ticketIds: [],
          ticketCount: 0,
          receiptStatus: null,
          receiptMap: null,
          sentAt: null,
          createdAt: now,
          updatedAt: now,
        };
        notifications.set(id, row);
        eventKeys.set(data.eventKey, id);
        return { id };
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const existing = notifications.get(where.id);
        const updated = { ...existing, ...data, updatedAt: new Date() };
        notifications.set(where.id, updated);
        return updated;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const [id, n] of Array.from(notifications.entries())) {
          if (where?.id && n.id !== where.id) continue;
          if (where?.sendStatus && n.sendStatus !== where.sendStatus) continue;
          if (where?.updatedAt?.lte && !(n.updatedAt <= where.updatedAt.lte)) continue;
          if (where?.userId && n.userId !== where.userId) continue;
          if (where?.isRead !== undefined && n.isRead !== where.isRead) continue;
          notifications.set(id, { ...n, ...data, updatedAt: new Date() });
          count++;
        }
        return { count };
      }),
      findMany: jest.fn(async ({ where }: any) =>
        Array.from(notifications.values()).filter((n) => {
          if (where?.receiptStatus && n.receiptStatus !== where.receiptStatus) return false;
          if (where?.sendStatus && n.sendStatus !== where.sendStatus) return false;
          if (where?.ticketCount?.gt !== undefined && !(n.ticketCount > where.ticketCount.gt)) return false;
          if (where?.sentAt?.lte && (!n.sentAt || !(n.sentAt <= where.sentAt.lte))) return false;
          if (where?.updatedAt?.lte && !(n.updatedAt <= where.updatedAt.lte)) return false;
          if (where?.userId && n.userId !== where.userId) return false;
          return true;
        }),
      ),
      count: jest.fn(async () => notifications.size),
    },
  };
}

describe('Notification Templates (all 18 approved events)', () => {
  it('strips empty, whitespace, undefined, and null optional text', () => {
    expect(cleanOptionalText('')).toBeNull();
    expect(cleanOptionalText('   ')).toBeNull();
    expect(cleanOptionalText('undefined')).toBeNull();
    expect(cleanOptionalText('NULL')).toBeNull();
    expect(cleanOptionalText(undefined)).toBeNull();
    expect(cleanOptionalText(null)).toBeNull();
    expect(cleanOptionalText('  Rain delay  ')).toBe('Rain delay');
  });

  it('builds #1, #2 (quiet) and #3 (important) messages accurately', () => {
    expect(buildDeliverySettledMessage({ outcome: 'SETTLED', date: '2027-01-02', amountPaise: 9000 }).channelId).toBe('quiet');
    expect(buildDeliverySettledMessage({ outcome: 'DELIVERED_PREPAID', date: '2027-01-02' }).channelId).toBe('quiet');
    expect(buildDeliverySettledMessage({ outcome: 'INSUFFICIENT_BALANCE', date: '2027-01-02', shortfallPaise: 4500 }).channelId).toBe('important');
  });

  it('builds #5, #6, #8, #9, #10, #11, #12, #13, #14, #17, #18, #19, #20, #25, #28 properly', () => {
    expect(buildAdminSkipMessage('2027-01-03', 'undefined').body).toBe('Our team skipped your 2027-01-03 delivery.');
    expect(buildAdminRescheduleMessage('2027-01-03', '2027-01-04', '').body).toBe('Your delivery moved from 2027-01-03 to 2027-01-04.');
    expect(buildOnlinePaymentCreditedMessage({ amountPaise: 50000, purpose: 'WALLET_TOPUP', duesSettledCount: 2, planAutoConfirmed: true }).body).toBe(
      '₹500 added to your PuretyFarm wallet. 2 pending delivery dues were settled. Your milk plan has been confirmed.',
    );
    expect(buildPaymentFailedMessage(25000).body).toBe(
      'Your ₹250 payment was not completed. If money was deducted, please check with your bank or contact us.',
    );
    expect(buildCreditRequestApprovedMessage(50000).eventNumber).toBe(10);
    const rejected = buildWalletRequestRejectedMessage(30000, undefined);
    const cancelled = buildCashRequestCancelledMessage(30000, '   ');
    expect(rejected.title).not.toBe(cancelled.title);
    expect(rejected.body).not.toBe(cancelled.body);
    expect(rejected.body).not.toContain('Reason:');
    expect(cancelled.body).not.toContain('Reason:');
    expect(buildManualCreditMessage(10000, null).body).toBe('₹100 credited to your wallet.');
    expect(buildManualDebitMessage(10000, 'Correction').body).toBe('₹100 debited from your wallet. Correction');
    expect(buildLowBalanceMessage(15000).eventNumber).toBe(14);
    expect(buildChangeRequestApprovedMessage('PAUSE').eventNumber).toBe(17);
    expect(buildChangeRequestRejectedMessage('CHANGE_QUANTITY', '').body).toBe('Your quantity change request was rejected.');
    expect(buildSubscriptionApprovedMessage('MONTHLY', '2027-01-05').eventNumber).toBe(19);
    const m20 = buildSubscriptionRenewedMessage('2027-02-01');
    expect(m20.channelId).toBe('quiet');
    expect(m20.body).not.toMatch(/no action needed/i);
    expect(buildVipActivatedMessage(200000).body).toContain('₹2000');
    expect(PUSH_ALLOWED_ORDER_STATUSES).toEqual(['OUT_FOR_DELIVERY', 'CANCELLED', 'FAILED']);
    expect(buildOrderStatusMessage({ status: 'OUT_FOR_DELIVERY', count: 3 }).body).toBe('3 orders are now out for delivery.');
  });
});

describe('NotificationsService delivery, recovery, scheduled receipts, and failure resilience', () => {
  const originalPushEnabled = process.env.PUSH_ENABLED;
  const originalJobsEnabled = process.env.JOBS_ENABLED;

  afterEach(() => {
    process.env.PUSH_ENABLED = originalPushEnabled;
    if (originalJobsEnabled === undefined) delete process.env.JOBS_ENABLED;
    else process.env.JOBS_ENABLED = originalJobsEnabled;
    jest.restoreAllMocks();
  });

  it('registers multiple devices, reassigns on account switch, and removes on logout', async () => {
    const prisma = createInMemoryNotificationPrisma();
    const svc = new NotificationsService(prisma as any, createMockExpo());

    await svc.registerDeviceToken('user-1', VALID_TOKEN_1, 'android');
    await svc.registerDeviceToken('user-1', VALID_TOKEN_2, 'android');
    expect(prisma._tokens.size).toBe(2);
    await svc.registerDeviceToken('user-2', VALID_TOKEN_1, 'android');
    expect(prisma._tokens.get(VALID_TOKEN_1)?.userId).toBe('user-2');
    await svc.unregisterDeviceToken('user-1', VALID_TOKEN_2);
    expect(prisma._tokens.has(VALID_TOKEN_2)).toBe(false);
    expect(prisma._tokens.has(VALID_TOKEN_1)).toBe(true);
  });

  it('sends to two devices, deduplicates eventKey, cleans invalid tokens, and respects 15-min receipt window', async () => {
    const prisma = createInMemoryNotificationPrisma();
    prisma._tokens.set(VALID_TOKEN_1, { id: '1', userId: 'u1', token: VALID_TOKEN_1, platform: 'android', isActive: true, lastSeenAt: new Date() });
    prisma._tokens.set(VALID_TOKEN_2, { id: '2', userId: 'u1', token: VALID_TOKEN_2, platform: 'android', isActive: true, lastSeenAt: new Date() });
    prisma._tokens.set(INVALID_TOKEN, { id: '3', userId: 'u1', token: INVALID_TOKEN, platform: 'android', isActive: true, lastSeenAt: new Date() });

    const expo = createMockExpo({
      sendPushNotificationsAsync: jest.fn(async () => [
        { status: 'ok' as const, id: 't-1' },
        { status: 'error' as const, message: 'Not registered', details: { error: 'DeviceNotRegistered' as const } },
      ]),
      getPushNotificationReceiptsAsync: jest.fn(async () => ({
        't-1': { status: 'error' as const, message: 'Uninstalled', details: { error: 'DeviceNotRegistered' as const } },
      })),
    });

    const svc = new NotificationsService(prisma as any, expo);
    const msg = buildCreditRequestApprovedMessage(50000);

    const first = await svc.sendNotification({ ...msg, userId: 'u1', eventKey: 'evt-dup-1' });
    expect(first.sent).toBe(true);
    expect(prisma._tokens.has(INVALID_TOKEN)).toBe(false);
    expect(prisma._tokens.has(VALID_TOKEN_2)).toBe(false);

    const second = await svc.sendNotification({ ...msg, userId: 'u1', eventKey: 'evt-dup-1' });
    expect(second).toEqual({ sent: false, reason: 'DUPLICATE_EVENT' });
    expect(expo.sendPushNotificationsAsync).toHaveBeenCalledTimes(1);

    // Too early (only 5 min later) -> receipt check skips it
    const early = await svc.checkPendingReceipts(100, new Date(Date.now() + 5 * 60 * 1000));
    expect(early.checkedNotifications).toBe(0);
    expect(prisma._tokens.has(VALID_TOKEN_1)).toBe(true);

    // 16 min later -> receipt check runs and deletes DeviceNotRegistered token
    const ready = await svc.checkPendingReceipts(100, new Date(Date.now() + 16 * 60 * 1000));
    expect(ready.removedTokens).toBe(1);
    expect(prisma._tokens.has(VALID_TOKEN_1)).toBe(false);
  });

  it('recovers stuck PENDING rows once and marks stale SENDING rows as SEND_UNKNOWN without double-sending', async () => {
    const prisma = createInMemoryNotificationPrisma();
    prisma._tokens.set(VALID_TOKEN_1, { id: '1', userId: 'u1', token: VALID_TOKEN_1, platform: 'android', isActive: true, lastSeenAt: new Date() });
    const oldPendingTime = new Date(Date.now() - 5 * 60 * 1000);
    const oldSendingTime = new Date(Date.now() - 15 * 60 * 1000);

    prisma._notifications.set('p-stuck', {
      id: 'p-stuck',
      userId: 'u1',
      eventKey: 'stuck:pending:1',
      eventNumber: 12,
      type: 'topup',
      channelId: 'important',
      title: 'Wallet Credited',
      body: '₹100 credited to your wallet.',
      data: { screen: '/(tabs)/wallet' },
      sendStatus: 'PENDING',
      ticketIds: [],
      ticketCount: 0,
      receiptStatus: null,
      createdAt: oldPendingTime,
      updatedAt: oldPendingTime,
    });
    prisma._notifications.set('s-stale', {
      id: 's-stale',
      userId: 'u1',
      eventKey: 'stuck:sending:1',
      eventNumber: 12,
      type: 'topup',
      channelId: 'important',
      title: 'Wallet Credited',
      body: '₹200 credited to your wallet.',
      data: { screen: '/(tabs)/wallet' },
      sendStatus: 'SENDING',
      ticketIds: [],
      ticketCount: 0,
      receiptStatus: null,
      createdAt: oldSendingTime,
      updatedAt: oldSendingTime,
    });

    const expo = createMockExpo();
    const svc = new NotificationsService(prisma as any, expo);

    const res = await svc.recoverStuckNotifications();
    expect(res).toEqual({ recoveredSent: 1, recoveredFailed: 0, markedUnknown: 1 });
    expect(prisma._notifications.get('p-stuck').sendStatus).toBe('SENT');
    expect(prisma._notifications.get('s-stale').sendStatus).toBe('SEND_UNKNOWN');
    expect(expo.sendPushNotificationsAsync).toHaveBeenCalledTimes(1);

    // Running recovery again sends nothing more
    const res2 = await svc.recoverStuckNotifications();
    expect(res2).toEqual({ recoveredSent: 0, recoveredFailed: 0, markedUnknown: 0 });
    expect(expo.sendPushNotificationsAsync).toHaveBeenCalledTimes(1);
  });

  it('handles permission denied (NO_TOKENS), push service outage, and PUSH_ENABLED=false', async () => {
    const prisma = createInMemoryNotificationPrisma();
    const expoDown = createMockExpo({
      sendPushNotificationsAsync: jest.fn(async () => {
        throw new Error('Expo API 503 Unavailable');
      }),
    });
    const svc = new NotificationsService(prisma as any, expoDown);

    const noTok = await svc.sendNotification({ ...buildPaymentFailedMessage(10000), userId: 'u-no', eventKey: 'evt-no' });
    expect(noTok.reason).toBe('NO_TOKENS');

    await svc.registerDeviceToken('u-fail', VALID_TOKEN_1, 'android');
    const failed = await svc.sendNotification({ ...buildPaymentFailedMessage(10000), userId: 'u-fail', eventKey: 'evt-fail' });
    expect(failed.reason).toBe('ERROR');
    expect(prisma._notifications.get(failed.notificationId!).sendStatus).toBe('FAILED');

    process.env.PUSH_ENABLED = 'false';
    const disabled = await svc.sendNotification({ ...buildLowBalanceMessage(5000), userId: 'u-fail', eventKey: 'evt-dis' });
    expect(disabled).toEqual({ sent: false, reason: 'DISABLED' });
  });

  it('NotificationsJob runs recovery + receipts and skips when JOBS_ENABLED=false', async () => {
    const svc = {
      recoverStuckNotifications: jest.fn(async () => ({ recoveredSent: 0, recoveredFailed: 0, markedUnknown: 0 })),
      checkPendingReceipts: jest.fn(async () => ({ checkedNotifications: 0, okReceipts: 0, errorReceipts: 0, removedTokens: 0 })),
    };
    const job = new NotificationsJob(svc as any);

    process.env.JOBS_ENABLED = 'false';
    await job.handleMaintenance();
    expect(svc.recoverStuckNotifications).not.toHaveBeenCalled();
    expect(svc.checkPendingReceipts).not.toHaveBeenCalled();

    process.env.JOBS_ENABLED = 'true';
    await job.handleMaintenance();
    expect(svc.recoverStuckNotifications).toHaveBeenCalledTimes(1);
    expect(svc.checkPendingReceipts).toHaveBeenCalledTimes(1);
  });
});

describe('Real trigger function tests (all 18 events: commit order, rollback, push failure resilience)', () => {
  it('#1 DeliveryBillingService.settleDelivery (SETTLED): post-commit only, no push on rollback, survives push failure', async () => {
    const order: string[] = [];
    const notifications = {
      sendNotification: jest.fn(async () => {
        order.push('push');
        throw new Error('Expo down');
      }),
    };
    const prisma = {
      $transaction: jest.fn(async (cb: any) => {
        const res = await cb({});
        order.push('tx-commit');
        return res;
      }),
    };
    const svc = new DeliveryBillingService(prisma as any, {} as any, undefined, notifications as any);
    jest.spyOn(svc as any, 'settleDeliveryWithin').mockResolvedValueOnce({
      outcome: 'SETTLED', orderId: 'ord-1', orderNumber: 'PF-001', customerId: 'u1', scheduledDate: '2027-01-02', requiredPaise: 9000, shortfallPaise: null,
    });
    const out = await svc.settleDelivery('ord-1', 'admin-1');
    expect(out.outcome).toBe('SETTLED');
    expect(order).toEqual(['tx-commit', 'push']);
    expect(notifications.sendNotification).toHaveBeenCalledTimes(1);
    expect(notifications.sendNotification).toHaveBeenCalledWith(expect.objectContaining({ eventNumber: 1, channelId: 'quiet', eventKey: 'delivery:ord-1:settled' }));

    // Rollback -> zero push
    notifications.sendNotification.mockClear();
    prisma.$transaction.mockRejectedValueOnce(new Error('DB deadlock'));
    await expect(svc.settleDelivery('ord-1b', 'admin-1')).rejects.toThrow('DB deadlock');
    expect(notifications.sendNotification).not.toHaveBeenCalled();
  });

  it('#2 DeliveryBillingService.settleDelivery (DELIVERED_PREPAID): post-commit quiet push, no push on rollback', async () => {
    const order: string[] = [];
    const notifications = { sendNotification: jest.fn(async () => { order.push('push'); throw new Error('Expo down'); }) };
    const prisma = { $transaction: jest.fn(async (cb: any) => { const r = await cb({}); order.push('tx-commit'); return r; }) };
    const svc = new DeliveryBillingService(prisma as any, {} as any, undefined, notifications as any);
    jest.spyOn(svc as any, 'settleDeliveryWithin').mockResolvedValueOnce({
      outcome: 'DELIVERED_PREPAID', orderId: 'ord-2', orderNumber: 'PF-002', customerId: 'u1', scheduledDate: '2027-01-02', requiredPaise: 0, shortfallPaise: null,
    });
    expect((await svc.settleDelivery('ord-2', 'admin-1')).outcome).toBe('DELIVERED_PREPAID');
    expect(order).toEqual(['tx-commit', 'push']);
    expect(notifications.sendNotification).toHaveBeenCalledWith(expect.objectContaining({ eventNumber: 2, channelId: 'quiet', eventKey: 'delivery:ord-2:settled' }));

    notifications.sendNotification.mockClear();
    prisma.$transaction.mockRejectedValueOnce(new Error('Rollback'));
    await expect(svc.settleDelivery('ord-2b', 'admin-1')).rejects.toThrow('Rollback');
    expect(notifications.sendNotification).not.toHaveBeenCalled();
  });

  it('#3 DeliveryBillingService.settleDelivery (INSUFFICIENT_BALANCE): post-commit important push, no push on rollback', async () => {
    const order: string[] = [];
    const notifications = { sendNotification: jest.fn(async () => { order.push('push'); throw new Error('Expo down'); }) };
    const prisma = { $transaction: jest.fn(async (cb: any) => { const r = await cb({}); order.push('tx-commit'); return r; }) };
    const svc = new DeliveryBillingService(prisma as any, {} as any, undefined, notifications as any);
    jest.spyOn(svc as any, 'settleDeliveryWithin').mockResolvedValueOnce({
      outcome: 'INSUFFICIENT_BALANCE', orderId: 'ord-3', orderNumber: 'PF-003', customerId: 'u1', scheduledDate: '2027-01-02', requiredPaise: 9000, shortfallPaise: 4500,
    });
    expect((await svc.settleDelivery('ord-3', 'admin-1')).outcome).toBe('INSUFFICIENT_BALANCE');
    expect(order).toEqual(['tx-commit', 'push']);
    expect(notifications.sendNotification).toHaveBeenCalledWith(expect.objectContaining({ eventNumber: 3, channelId: 'important', eventKey: 'delivery:ord-3:settled' }));

    notifications.sendNotification.mockClear();
    prisma.$transaction.mockRejectedValueOnce(new Error('Rollback'));
    await expect(svc.settleDelivery('ord-3b', 'admin-1')).rejects.toThrow('Rollback');
    expect(notifications.sendNotification).not.toHaveBeenCalled();
  });

  it('#5 ManageDeliveryService.adminSkipDelivery: post-commit only, no push on rollback, survives push failure', async () => {
    const order: string[] = [];
    const notifications = { sendNotification: jest.fn(async () => { order.push('push'); throw new Error('Expo down'); }) };
    const prisma = {
      planDelivery: { findFirst: jest.fn(async () => ({ id: 'd1', deliveryDate: new Date('2099-01-10T00:00:00Z'), status: 'SCHEDULED' })) },
      $transaction: jest.fn(async () => { order.push('tx-commit'); }),
    };
    const svc = new ManageDeliveryService(prisma as any, {} as any, {} as any, undefined, notifications as any);
    jest.spyOn(svc as any, 'requireActiveSelectionForUser').mockResolvedValue({ id: 'sel-1' });

    const out = await svc.adminSkipDelivery('admin-1', 'u1', { deliveryDate: '2099-01-10', note: '   ' } as any);
    expect(out.success).toBe(true);
    expect(order).toEqual(['tx-commit', 'push']);
    expect(notifications.sendNotification).toHaveBeenCalledWith(expect.objectContaining({ eventNumber: 5, body: 'Our team skipped your 2099-01-10 delivery.' }));

    notifications.sendNotification.mockClear();
    prisma.$transaction.mockRejectedValueOnce(new Error('Rollback'));
    await expect(svc.adminSkipDelivery('admin-1', 'u1', { deliveryDate: '2099-01-10', note: '' } as any)).rejects.toThrow('Rollback');
    expect(notifications.sendNotification).not.toHaveBeenCalled();
  });

  it('#6 ManageDeliveryService.adminRescheduleDelivery: post-commit only, no push on rollback, survives push failure', async () => {
    const order: string[] = [];
    const notifications = { sendNotification: jest.fn(async () => { order.push('push'); throw new Error('Expo down'); }) };
    const prisma = {
      planDelivery: {
        findFirst: jest.fn(async () => ({ id: 'd1', deliveryDate: new Date('2099-01-10T00:00:00Z'), status: 'SCHEDULED' })),
        findMany: jest.fn(async () => [{ id: 'd1', deliveryDate: new Date('2099-01-10T00:00:00Z') }]),
      },
      $transaction: jest.fn(async () => { order.push('tx-commit'); }),
    };
    const svc = new ManageDeliveryService(prisma as any, {} as any, {} as any, undefined, notifications as any);
    jest.spyOn(svc as any, 'requireActiveSelectionForUser').mockResolvedValue({ id: 'sel-1' });

    const out = await svc.adminRescheduleDelivery('admin-1', 'u1', { fromDate: '2099-01-10', toDate: '2099-01-12', note: '' } as any);
    expect(out.success).toBe(true);
    expect(order).toEqual(['tx-commit', 'push']);
    expect(notifications.sendNotification).toHaveBeenCalledWith(expect.objectContaining({ eventNumber: 6, body: 'Your delivery moved from 2099-01-10 to 2099-01-12.' }));

    notifications.sendNotification.mockClear();
    prisma.$transaction.mockRejectedValueOnce(new Error('Rollback'));
    await expect(svc.adminRescheduleDelivery('admin-1', 'u1', { fromDate: '2099-01-10', toDate: '2099-01-12', note: '' } as any)).rejects.toThrow('Rollback');
    expect(notifications.sendNotification).not.toHaveBeenCalled();
  });

  it('#8 PaymentsService.applyVerifiedOutcome (SUCCESS): one combined push post-commit, no duplicate on replay, no push on rollback, survives push failure', async () => {
    const order: string[] = [];
    const notifications = { sendNotification: jest.fn(async () => { order.push('push'); throw new Error('Expo down'); }) };
    const wallet = { notifyCredited: jest.fn(async () => { order.push('notifyCredited'); return 2; }), cancelCreditRequest: jest.fn() };
    const plans = { confirmPlan: jest.fn(async () => { order.push('confirmPlan'); return { selectionId: 'sel-1' }; }) };
    const prisma = {
      payment: {
        findUnique: jest.fn(async ({ select }: any) =>
          select
            ? { userId: 'u1', providerResponse: { quoteId: 'q1' }, amountPaise: 50000, purpose: PaymentPurpose.WALLET_TOPUP }
            : { id: 'pay-1', transactionId: 'TXN1', userId: 'u1', amountPaise: 50000, purpose: PaymentPurpose.WALLET_TOPUP, status: PaymentTransactionStatus.PENDING, orderId: null },
        ),
      },
    };
    const svc = new PaymentsService(prisma as any, { get: () => '30' } as any, wallet as any, plans as any, {} as any, undefined, notifications as any);
    jest.spyOn(svc as any, 'applySuccess').mockImplementationOnce(async () => {
      order.push('tx-commit');
      return { outcome: 'APPLIED', paymentId: 'pay-1', transactionId: 'TXN1', status: PaymentTransactionStatus.SUCCESS, walletCredited: true, requiresAdminApproval: false, creditRequestStatus: 'COMPLETED' };
    });

    const out = await svc.applyVerifiedOutcome({ signatureValid: true, transactionId: 'TXN1', amountPaise: 50000, status: PaymentTransactionStatus.SUCCESS } as any, 'WEBHOOK');
    expect(out.status).toBe(PaymentTransactionStatus.SUCCESS);
    expect(order).toEqual(['tx-commit', 'notifyCredited', 'confirmPlan', 'push']);
    expect(notifications.sendNotification).toHaveBeenCalledTimes(1);
    expect(notifications.sendNotification).toHaveBeenCalledWith(expect.objectContaining({
      eventNumber: 8,
      eventKey: 'payment:pay-1:credited',
      body: '₹500 added to your PuretyFarm wallet. 2 pending delivery dues were settled. Your milk plan has been confirmed.',
    }));

    // Duplicate webhook -> 0 pushes
    notifications.sendNotification.mockClear();
    jest.spyOn(svc as any, 'applySuccess').mockResolvedValueOnce({ outcome: 'DUPLICATE', paymentId: 'pay-1', transactionId: 'TXN1', status: PaymentTransactionStatus.SUCCESS, walletCredited: false, requiresAdminApproval: false, creditRequestStatus: 'COMPLETED' });
    await svc.applyVerifiedOutcome({ signatureValid: true, transactionId: 'TXN1', amountPaise: 50000, status: PaymentTransactionStatus.SUCCESS } as any, 'WEBHOOK');
    expect(notifications.sendNotification).not.toHaveBeenCalled();

    // Transaction failure / rollback -> 0 pushes
    jest.spyOn(svc as any, 'applySuccess').mockRejectedValueOnce(new Error('Tx failed'));
    await expect(svc.applyVerifiedOutcome({ signatureValid: true, transactionId: 'TXN1', amountPaise: 50000, status: PaymentTransactionStatus.SUCCESS } as any, 'WEBHOOK')).rejects.toThrow('Tx failed');
    expect(notifications.sendNotification).not.toHaveBeenCalled();
  });

  it('#9 PaymentsService.applyVerifiedOutcome (FAILED): exact wording post-commit, no push on rollback, survives push failure', async () => {
    const order: string[] = [];
    const notifications = { sendNotification: jest.fn(async () => { order.push('push'); throw new Error('Expo down'); }) };
    const prisma = {
      payment: {
        findUnique: jest.fn(async () => ({ id: 'pay-9', transactionId: 'TXN9', userId: 'u1', amountPaise: 50000, purpose: PaymentPurpose.WALLET_TOPUP, status: PaymentTransactionStatus.PENDING, orderId: null })),
      },
    };
    const svc = new PaymentsService(prisma as any, { get: () => '30' } as any, {} as any, {} as any, {} as any, undefined, notifications as any);
    jest.spyOn(svc as any, 'applyFailure').mockImplementationOnce(async () => {
      order.push('tx-commit');
      return { outcome: 'APPLIED', paymentId: 'pay-9', transactionId: 'TXN9', status: PaymentTransactionStatus.FAILED, walletCredited: false, requiresAdminApproval: false, creditRequestStatus: 'CANCELLED' };
    });

    const out = await svc.applyVerifiedOutcome({ signatureValid: true, transactionId: 'TXN9', amountPaise: 50000, status: PaymentTransactionStatus.FAILED } as any, 'WEBHOOK');
    expect(out.status).toBe(PaymentTransactionStatus.FAILED);
    expect(order).toEqual(['tx-commit', 'push']);
    expect(notifications.sendNotification).toHaveBeenCalledWith(expect.objectContaining({
      eventNumber: 9,
      eventKey: 'payment:pay-9:failed',
      body: 'Your ₹500 payment was not completed. If money was deducted, please check with your bank or contact us.',
    }));

    notifications.sendNotification.mockClear();
    jest.spyOn(svc as any, 'applyFailure').mockRejectedValueOnce(new Error('Rollback'));
    await expect(svc.applyVerifiedOutcome({ signatureValid: true, transactionId: 'TXN9', amountPaise: 50000, status: PaymentTransactionStatus.FAILED } as any, 'WEBHOOK')).rejects.toThrow('Rollback');
    expect(notifications.sendNotification).not.toHaveBeenCalled();
  });

  it('#10 WalletService.approveCreditRequest and PaymentsService.confirmCashCollection: post-commit, never triggers #12, survives push failure', async () => {
    const order: string[] = [];
    const notifications = { sendNotification: jest.fn(async () => { order.push('push'); throw new Error('Expo down'); }) };
    const prismaW = {
      $transaction: jest.fn(async () => { order.push('wallet-tx-commit'); return { success: true }; }),
      walletCreditRequest: { findUnique: jest.fn(async () => ({ amountPaise: 40000, wallet: { userId: 'u1' } })) },
    };
    const walletSvc = new WalletService(prismaW as any, { get: () => '100' } as any, undefined, notifications as any);
    expect((await walletSvc.approveCreditRequest('cr-1', 'a1')).success).toBe(true);
    expect(order).toEqual(['wallet-tx-commit', 'push']);
    expect(notifications.sendNotification).toHaveBeenCalledTimes(1);
    expect(notifications.sendNotification).toHaveBeenCalledWith(expect.objectContaining({ eventNumber: 10, eventKey: 'credit-request:cr-1:approved' }));

    // Rollback -> 0 push
    notifications.sendNotification.mockClear();
    prismaW.$transaction.mockRejectedValueOnce(new Error('Conflict'));
    await expect(walletSvc.approveCreditRequest('cr-1b', 'a1')).rejects.toThrow('Conflict');
    expect(notifications.sendNotification).not.toHaveBeenCalled();

    // Cash confirm path -> #10 only, never #12
    const cashOrder: string[] = [];
    const cashNotif = { sendNotification: jest.fn(async () => { cashOrder.push('push'); throw new Error('Expo down'); }) };
    const walletDep = {
      notifyCredited: jest.fn(async () => 0),
      creditConfirmedCashRequest: jest.fn(async () => ({ request: { id: 'cr-cash-1' } })),
    };
    const prismaP = {
      cashCollection: {
        findUnique: jest.fn(async () => ({ userId: 'u1', amountPaise: 30000, walletCreditRequestId: 'cr-cash-1', planSelectionId: null, orderId: null })),
        updateMany: jest.fn(async () => ({ count: 1 })),
        findUniqueOrThrow: jest.fn(async () => ({ id: 'cc-1', userId: 'u1', amountPaise: 30000, walletCreditRequestId: 'cr-cash-1', planSelectionId: null, orderId: null, confirmedAt: new Date() })),
      },
      $transaction: jest.fn(async (cb: any) => { const r = await cb(prismaP); cashOrder.push('cash-tx-commit'); return r; }),
    };
    const paySvc = new PaymentsService(prismaP as any, { get: () => '30' } as any, walletDep as any, {} as any, {} as any, undefined, cashNotif as any);
    expect((await paySvc.confirmCashCollection('cc-1', 'admin-1', {} as any)).success).toBe(true);
    expect(cashOrder).toEqual(['cash-tx-commit', 'push']);
    expect(cashNotif.sendNotification).toHaveBeenCalledTimes(1);
    expect(cashNotif.sendNotification).toHaveBeenCalledWith(expect.objectContaining({ eventNumber: 10, eventKey: 'credit-request:cr-cash-1:approved' }));

    cashNotif.sendNotification.mockClear();
    prismaP.$transaction.mockRejectedValueOnce(new Error('Cash tx rollback'));
    await expect(paySvc.confirmCashCollection('cc-1', 'admin-1', {} as any)).rejects.toThrow();
    expect(cashNotif.sendNotification).not.toHaveBeenCalled();
  });

  it('#11 WalletService.rejectCreditRequest & PaymentsService.cancelCashCollection: distinct wording, post-commit, no push on rollback', async () => {
    const order: string[] = [];
    const notifications = { sendNotification: jest.fn(async () => { order.push('push'); throw new Error('Expo down'); }) };
    const prismaW = {
      $transaction: jest.fn(async () => { order.push('reject-tx-commit'); return { success: true }; }),
      walletCreditRequest: { findUnique: jest.fn(async () => ({ amountPaise: 40000, wallet: { userId: 'u1' } })) },
    };
    const walletSvc = new WalletService(prismaW as any, { get: () => '100' } as any, undefined, notifications as any);
    expect((await walletSvc.rejectCreditRequest('cr-2', 'a1', { note: 'Mismatch' } as any)).success).toBe(true);
    expect(order).toEqual(['reject-tx-commit', 'push']);
    expect(notifications.sendNotification).toHaveBeenCalledWith(expect.objectContaining({ eventNumber: 11, title: 'Wallet Request Rejected', eventKey: 'credit-request:cr-2:rejected' }));

    notifications.sendNotification.mockClear();
    prismaW.$transaction.mockRejectedValueOnce(new Error('Rollback'));
    await expect(walletSvc.rejectCreditRequest('cr-2b', 'a1', { note: 'x' } as any)).rejects.toThrow('Rollback');
    expect(notifications.sendNotification).not.toHaveBeenCalled();

    const cOrder: string[] = [];
    const cNotif = { sendNotification: jest.fn(async () => { cOrder.push('push'); throw new Error('Expo down'); }) };
    const prismaP = {
      cashCollection: {
        findUnique: jest.fn(async () => ({ userId: 'u1', amountPaise: 30000, walletCreditRequestId: 'cr-cash-2', planSelectionId: null })),
        updateMany: jest.fn(async () => ({ count: 1 })),
        findUniqueOrThrow: jest.fn(async () => ({ id: 'cc-2', userId: 'u1', amountPaise: 30000, walletCreditRequestId: 'cr-cash-2', planSelectionId: null, orderId: null, adminNote: 'No show' })),
      },
      $transaction: jest.fn(async (cb: any) => { const r = await cb(prismaP); cOrder.push('cancel-tx-commit'); return r; }),
    };
    const paySvc = new PaymentsService(prismaP as any, { get: () => '30' } as any, { cancelCreditRequest: jest.fn(async () => true) } as any, {} as any, {} as any, undefined, cNotif as any);
    expect((await paySvc.cancelCashCollection('cc-2', 'admin-1', { note: 'No show' } as any)).success).toBe(true);
    expect(cOrder).toEqual(['cancel-tx-commit', 'push']);
    expect(cNotif.sendNotification).toHaveBeenCalledWith(expect.objectContaining({ eventNumber: 11, title: 'Cash Request Cancelled', eventKey: 'credit-request:cr-cash-2:cancelled' }));

    cNotif.sendNotification.mockClear();
    prismaP.$transaction.mockRejectedValueOnce(new Error('Rollback'));
    await expect(paySvc.cancelCashCollection('cc-2', 'admin-1', { note: 'No show' } as any)).rejects.toThrow('Rollback');
    expect(cNotif.sendNotification).not.toHaveBeenCalled();
  });

  it('#12 WalletService.adminManualCredit: post-commit, skipped on suppressPush/replay, no push on rollback, survives push failure', async () => {
    const order: string[] = [];
    const notifications = { sendNotification: jest.fn(async () => { order.push('push'); throw new Error('Expo down'); }) };
    const prisma = {
      user: { findUnique: jest.fn(async () => ({ id: 'u1', mobile: '9999999999', email: null })) },
      $transaction: jest.fn(async (cb: any) => {
        const res = await cb({ walletTransaction: { findUnique: jest.fn(async () => null) } });
        order.push('tx-commit');
        return res;
      }),
    };
    const svc = new WalletService(prisma as any, { get: () => '100' } as any, undefined, notifications as any);
    jest.spyOn(svc as any, 'creditWalletWithin').mockResolvedValue({ walletId: 'w1', balanceAfterPaise: 40000, transactionId: 'tx1' });

    const out = await svc.adminManualCredit('u1', 'a1', { amountPaise: 20000, remark: 'Goodwill bonus' }, 'mc-key');
    expect(out.success).toBe(true);
    expect(order).toEqual(['tx-commit', 'push']);
    expect(notifications.sendNotification).toHaveBeenCalledWith(expect.objectContaining({ eventNumber: 12, eventKey: 'wallet:manual-credit:mc-key' }));

    // suppressPush -> 0 pushes
    notifications.sendNotification.mockClear();
    await svc.adminManualCredit('u1', 'a1', { amountPaise: 20000, remark: 'VIP cashback' }, 'vip-key', { suppressPush: true });
    expect(notifications.sendNotification).not.toHaveBeenCalled();

    // rollback -> 0 pushes
    prisma.$transaction.mockRejectedValueOnce(new Error('Rollback'));
    await expect(svc.adminManualCredit('u1', 'a1', { amountPaise: 20000, remark: 'Fail' }, 'mc-fail')).rejects.toThrow('Rollback');
    expect(notifications.sendNotification).not.toHaveBeenCalled();
  });

  it('#13 WalletService.adminManualDebit: post-commit, no push on rollback, survives push failure', async () => {
    const order: string[] = [];
    const notifications = { sendNotification: jest.fn(async () => { order.push('push'); throw new Error('Expo down'); }) };
    const prisma = {
      user: { findUnique: jest.fn(async () => ({ id: 'u1', mobile: '9999999999', email: null })) },
      $transaction: jest.fn(async (cb: any) => {
        const res = await cb({ walletTransaction: { findUnique: jest.fn(async () => null) } });
        order.push('tx-commit');
        return res;
      }),
    };
    const svc = new WalletService(prisma as any, { get: () => '100' } as any, undefined, notifications as any);
    jest.spyOn(svc as any, 'debitWalletWithin').mockResolvedValue({ walletId: 'w1', balanceAfterPaise: 10000, transactionId: 'tx2' });

    const out = await svc.adminManualDebit('u1', 'a1', { amountPaise: 10000, remark: 'Adjustment' }, 'md-key');
    expect(out.success).toBe(true);
    expect(order).toEqual(['tx-commit', 'push']);
    expect(notifications.sendNotification).toHaveBeenCalledWith(expect.objectContaining({ eventNumber: 13, eventKey: 'wallet:manual-debit:md-key' }));

    notifications.sendNotification.mockClear();
    prisma.$transaction.mockRejectedValueOnce(new Error('Rollback'));
    await expect(svc.adminManualDebit('u1', 'a1', { amountPaise: 10000, remark: 'Fail' }, 'md-fail')).rejects.toThrow('Rollback');
    expect(notifications.sendNotification).not.toHaveBeenCalled();
  });

  it('#14 SubscriptionsService.notifyWalletAlerts: pushes ONLY at 6 PM IST (never 5 AM IST), survives push failure', async () => {
    const notifications = { sendNotification: jest.fn(async () => { throw new Error('Expo down'); }) };
    const svc = new SubscriptionsService({} as any, {} as any, {} as any, {} as any, undefined, notifications as any);
    jest.spyOn(svc, 'getWalletAlerts').mockResolvedValue([{ userId: 'u1', shortfallPaise: 12000 } as any]);
    const publishSpy = jest.spyOn(svc as any, 'publish').mockImplementation(() => {});

    // 05:00 IST = 23:30 UTC previous day
    await svc.notifyWalletAlerts(new Date('2027-01-01T23:30:00.000Z'));
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(notifications.sendNotification).not.toHaveBeenCalled();

    // 18:00 IST = 12:30 UTC same day
    const count = await svc.notifyWalletAlerts(new Date('2027-01-02T12:30:00.000Z'));
    expect(count).toBe(1);
    expect(notifications.sendNotification).toHaveBeenCalledTimes(1);
    expect(notifications.sendNotification).toHaveBeenCalledWith(expect.objectContaining({ eventNumber: 14, eventKey: 'wallet:low-balance:u1:2027-01-02' }));
  });

  it('#17 ManageDeliveryService.approveRequest: post-commit only, no push on rollback, survives push failure', async () => {
    const order: string[] = [];
    const notifications = { sendNotification: jest.fn(async () => { order.push('push'); throw new Error('Expo down'); }) };
    const prisma = {
      manageDeliveryChangeRequest: { findUnique: jest.fn(async () => ({ userId: 'u1', requestType: 'PAUSE' })) },
      $transaction: jest.fn(async () => { order.push('tx-commit'); return { success: true }; }),
    };
    const svc = new ManageDeliveryService(prisma as any, {} as any, {} as any, undefined, notifications as any);

    expect((await svc.approveRequest('admin-1', 'req-1')).success).toBe(true);
    expect(order).toEqual(['tx-commit', 'push']);
    expect(notifications.sendNotification).toHaveBeenCalledWith(expect.objectContaining({ eventNumber: 17, eventKey: 'change-request:req-1:approved' }));

    notifications.sendNotification.mockClear();
    prisma.$transaction.mockRejectedValueOnce(new Error('Rollback'));
    await expect(svc.approveRequest('admin-1', 'req-1b')).rejects.toThrow('Rollback');
    expect(notifications.sendNotification).not.toHaveBeenCalled();
  });

  it('#18 ManageDeliveryService.rejectRequest: post-commit only, no push on rollback, survives push failure', async () => {
    const order: string[] = [];
    const notifications = { sendNotification: jest.fn(async () => { order.push('push'); throw new Error('Expo down'); }) };
    const prisma = {
      manageDeliveryChangeRequest: { findUnique: jest.fn(async () => ({ userId: 'u1', requestType: 'PAUSE' })) },
      $transaction: jest.fn(async () => { order.push('tx-commit'); return { success: true }; }),
    };
    const svc = new ManageDeliveryService(prisma as any, {} as any, {} as any, undefined, notifications as any);

    expect((await svc.rejectRequest('admin-1', 'req-2', { note: 'Cut-off passed' } as any)).success).toBe(true);
    expect(order).toEqual(['tx-commit', 'push']);
    expect(notifications.sendNotification).toHaveBeenCalledWith(expect.objectContaining({ eventNumber: 18, eventKey: 'change-request:req-2:rejected' }));

    notifications.sendNotification.mockClear();
    prisma.$transaction.mockRejectedValueOnce(new Error('Rollback'));
    await expect(svc.rejectRequest('admin-1', 'req-2b', { note: 'x' } as any)).rejects.toThrow('Rollback');
    expect(notifications.sendNotification).not.toHaveBeenCalled();
  });

  it('#19 PlansService.adminApproveSubscription: post-commit only, no push on rollback, survives push failure', async () => {
    const order: string[] = [];
    const notifications = { sendNotification: jest.fn(async () => { order.push('push'); throw new Error('Expo down'); }) };
    const prisma = {
      $transaction: jest.fn(async () => { order.push('tx-commit'); return { success: true, subscriptionId: 'sub-1', startDate: '2027-01-10' }; }),
      planSelection: { findUnique: jest.fn(async () => ({ userId: 'u1', planType: 'MONTHLY' })) },
    };
    const svc = new PlansService(prisma as any, {} as any, undefined, undefined, notifications as any);

    expect((await svc.adminApproveSubscription('admin-1', 'sub-1', {} as any)).success).toBe(true);
    expect(order).toEqual(['tx-commit', 'push']);
    expect(notifications.sendNotification).toHaveBeenCalledWith(expect.objectContaining({ eventNumber: 19, eventKey: 'subscription:sub-1:approved' }));

    notifications.sendNotification.mockClear();
    prisma.$transaction.mockRejectedValueOnce(new Error('Rollback'));
    await expect(svc.adminApproveSubscription('admin-1', 'sub-1b', {} as any)).rejects.toThrow('Rollback');
    expect(notifications.sendNotification).not.toHaveBeenCalled();
  });

  it('#20 SubscriptionsService.renewSubscription: post-commit quiet push without "No action needed", no push on rollback, survives push failure', async () => {
    const order: string[] = [];
    const notifications = { sendNotification: jest.fn(async () => { order.push('push'); throw new Error('Expo down'); }) };
    const prisma = {
      $transaction: jest.fn(async () => {
        order.push('tx-commit');
        return { userId: 'u1', cycle: 2, start: new Date('2027-02-01T00:00:00.000Z'), end: new Date('2027-03-02T00:00:00.000Z') };
      }),
    };
    const svc = new SubscriptionsService(prisma as any, {} as any, {} as any, {} as any, undefined, notifications as any);

    expect(await svc.renewSubscription('sel-1')).toBe(true);
    expect(order).toEqual(['tx-commit', 'push']);
    const call = (notifications.sendNotification as jest.Mock).mock.calls[0][0];
    expect(call.eventNumber).toBe(20);
    expect(call.channelId).toBe('quiet');
    expect(call.body).not.toMatch(/no action needed/i);

    notifications.sendNotification.mockClear();
    prisma.$transaction.mockRejectedValueOnce(new Error('Rollback'));
    await expect(svc.renewSubscription('sel-1b')).rejects.toThrow('Rollback');
    expect(notifications.sendNotification).not.toHaveBeenCalled();
  });

  it('#25 VipPlansService.creditCashbackAndActivate: suppresses #12, sends only #25 post-commit, no push on failure, survives push failure', async () => {
    const order: string[] = [];
    const notifications = { sendNotification: jest.fn(async () => { order.push('push'); throw new Error('Expo down'); }) };
    const wallet = {
      adminManualCredit: jest.fn(async () => { order.push('credit'); return { success: true }; }),
    };
    const prisma = {
      customerVipEnrollment: {
        findUnique: jest.fn(async () => ({ id: 'enr-1', userId: 'u1', vipPlanId: 'vp-1', cashbackPaise: 200000, cashbackCredited: false, status: 'PENDING', vipPlan: { name: 'VIP 20K' } })),
        updateMany: jest.fn(async () => ({ count: 1 })),
        update: jest.fn(async () => ({})),
      },
      customerProfile: { updateMany: jest.fn(async () => { order.push('upgrade-vip'); return { count: 1 }; }) },
    };
    const svc = new VipPlansService(prisma as any, {} as any, wallet as any, notifications as any);

    expect((await svc.creditCashbackAndActivate('enr-1', 'admin-1', { note: 'Approved' })).success).toBe(true);
    expect(order).toEqual(['credit', 'upgrade-vip', 'push']);
    expect(wallet.adminManualCredit).toHaveBeenCalledWith('u1', 'admin-1', expect.objectContaining({ amountPaise: 200000 }), 'vip-cashback-enr-1', { suppressPush: true });
    expect(notifications.sendNotification).toHaveBeenCalledTimes(1);
    expect(notifications.sendNotification).toHaveBeenCalledWith(expect.objectContaining({ eventNumber: 25, eventKey: 'vip:enr-1:activated' }));

    // Wallet credit fails -> claim rolled back, zero push
    notifications.sendNotification.mockClear();
    wallet.adminManualCredit.mockRejectedValueOnce(new Error('Credit failed'));
    await expect(svc.creditCashbackAndActivate('enr-1', 'admin-1', { note: 'Retry' })).rejects.toThrow('Credit failed');
    expect(notifications.sendNotification).not.toHaveBeenCalled();
  });

  it('#28 OrdersService.updateOrderStatus & bulkUpdateOrderStatus: post-commit, one push per customer in bulk, never DELIVERED, no push on rollback, survives push failure', async () => {
    const order: string[] = [];
    const notifications = { sendNotification: jest.fn(async () => { order.push('push'); throw new Error('Expo down'); }) };
    const ordersMap: Record<string, any> = {
      o1: { id: 'o1', userId: 'u1', orderNumber: 'PF-1', status: OrderStatus.PROCESSING, planDelivery: null },
      o2: { id: 'o2', userId: 'u1', orderNumber: 'PF-2', status: OrderStatus.PROCESSING, planDelivery: null },
      o3: { id: 'o3', userId: 'u2', orderNumber: 'PF-3', status: OrderStatus.PROCESSING, planDelivery: null },
      o4: { id: 'o4', userId: 'u1', orderNumber: 'PF-4', orderType: 'MILK', status: OrderStatus.PROCESSING, planDelivery: null },
    };
    const prisma = {
      order: { findUnique: jest.fn(async ({ where }: any) => ordersMap[where.id] ?? null) },
      $transaction: jest.fn(async (cb: any) => {
        const res = await cb({ order: { updateMany: jest.fn(async () => ({ count: 1 })) }, planDelivery: { updateMany: jest.fn(async () => ({ count: 1 })) } });
        order.push('tx-commit');
        return res;
      }),
    };
    const svc = new OrdersService(prisma as any, {} as any, undefined, notifications as any);

    // Bulk: 2 customers -> 2 grouped pushes after commits
    const bulkRes = await svc.bulkUpdateOrderStatus({ orderIds: ['o1', 'o2', 'o3'], status: OrderStatus.OUT_FOR_DELIVERY });
    expect(bulkRes.successCount).toBe(3);
    expect(order).toEqual(['tx-commit', 'tx-commit', 'tx-commit', 'push', 'push']);
    expect(notifications.sendNotification).toHaveBeenCalledTimes(2);
    expect(notifications.sendNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1', eventNumber: 28, body: '2 orders are now out for delivery.' }));
    expect(notifications.sendNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u2', eventNumber: 28, body: 'Order #PF-3 is now out for delivery.' }));

    // Single updateOrderStatus rollback -> 0 pushes
    notifications.sendNotification.mockClear();
    prisma.$transaction.mockRejectedValueOnce(new Error('Tx rollback'));
    await expect(svc.updateOrderStatus('o4', { status: OrderStatus.CANCELLED })).rejects.toThrow('Tx rollback');
    expect(notifications.sendNotification).not.toHaveBeenCalled();

    // DELIVERED in bulk routes to deliveryBilling (covered by #1-#3), never sends #28
    const deliveryBilling = {
      settleDelivery: jest.fn(async () => ({ outcome: 'SETTLED', orderNumber: 'PF-5', customerId: 'u1', requiredPaise: 9000, availableBalancePaise: 10000, shortfallPaise: 0 })),
    };
    const svcDeliv = new OrdersService(prisma as any, deliveryBilling as any, undefined, notifications as any);
    await svcDeliv.bulkUpdateOrderStatus({ orderIds: ['o5'], status: OrderStatus.DELIVERED });
    expect(deliveryBilling.settleDelivery).toHaveBeenCalledTimes(1);
    expect(notifications.sendNotification).not.toHaveBeenCalled();
  });
});
