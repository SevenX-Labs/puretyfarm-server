// The monthly customer journey against a real PostgreSQL: row locks, unique
// keys and enum columns are part of what is being proved.
//
// Needs a disposable, migrated database in TEST_DATABASE_URL; skipped without
// one. It deliberately never falls back to DATABASE_URL.
// @nestjs/config ships as ESM, which Jest cannot require here.
jest.mock('@nestjs/config', () => ({ ConfigService: class {} }));

import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { addDays, toIsoDateString } from '../src/common/utils/ist-date.util';
import { DeliveryBillingService } from '../src/modules/orders/delivery-billing.service';
import { PlansService } from '../src/modules/plans/plans.service';
import { SubscriptionsService } from '../src/modules/subscriptions/subscriptions.service';
import { WalletService } from '../src/modules/wallet/wallet.service';

const url = process.env.TEST_DATABASE_URL;
const RATE = 9000; // ₹90/L, so 30 x 1 L = ₹2,700

(url ? describe : describe.skip)('recurring monthly subscription', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: url! } } });
  const wallet = new WalletService(
    prisma as any,
    { get: () => undefined } as any,
  );
  const plans = new PlansService(prisma as any, wallet);
  const billing = new DeliveryBillingService(prisma as any, wallet);
  const subs = new SubscriptionsService(prisma as any, plans, billing, wallet);

  /** 07:00 IST on a date-only day. */
  const morning = (d: Date) => new Date(d.getTime() + 90 * 60_000);
  const balance = async (userId: string) =>
    (await prisma.wallet.findUnique({ where: { userId } }))!.balancePaise;
  const credit = (userId: string, amountPaise: number) =>
    wallet.adminManualCredit(
      userId,
      'admin',
      { amountPaise, remark: 'recharge' } as any,
      randomUUID(),
    );
  const ordersOf = (planSelectionId: string) =>
    prisma.order.findMany({
      where: { planSelectionId },
      orderBy: { deliveryDate: 'asc' },
      include: { planDelivery: true },
    });

  async function subscribe(
    config: Record<string, unknown>,
    fundPaise: number,
  ) {
    const user = await prisma.user.create({
      data: { mobile: `9${Math.floor(Math.random() * 1e9)}` },
    });
    if (fundPaise > 0) await credit(user.id, fundPaise);
    const quote = await plans.createMonthlyQuote(user.id, config as any);
    const confirmed = await plans.confirmPlan(user.id, {
      quoteId: quote.quoteId,
      paymentMethod: 'WALLET',
    } as any);
    const first = addDays(new Date(new Date().toISOString().slice(0, 10)), 2);
    await plans.adminApproveSubscription('admin', confirmed.selectionId, {
      firstDeliveryDate: toIsoDateString(first),
    });
    return { userId: user.id, id: confirmed.selectionId, first };
  }

  beforeAll(async () => {
    subs.onModuleInit();
    await prisma.planConfig.upsert({
      where: { planType: 'MONTHLY' },
      create: {
        planType: 'MONTHLY',
        actualPricePerLitre: 10000,
        sellingPricePerLitre: RATE,
        quantityMin: 1,
        quantityMax: 5,
      } as any,
      update: { sellingPricePerLitre: RATE },
    });
  });
  afterAll(() => prisma.$disconnect());

  it('runs the whole journey: deliver, run short, approve, recharge, renew', async () => {
    const { userId, id, first } = await subscribe(
      { frequency: 'DAILY', quantityMode: 'FIXED', quantity: 1 },
      270_000,
    );
    let orders = await ordersOf(id);
    expect(orders).toHaveLength(30);
    expect(orders.reduce((s, o) => s + o.totalPaise, 0)).toBe(270_000);

    // Not due yet: nothing is generated early.
    expect(await subs.renewSubscription(id, morning(first))).toBe(false);

    // Three days before the end the next cycle appears, once.
    const nearEnd = morning(addDays(first, 26));
    const runs = await Promise.all([
      subs.renewSubscription(id, nearEnd),
      subs.renewSubscription(id, nearEnd),
    ]);
    expect(runs.filter(Boolean)).toHaveLength(1);
    orders = await ordersOf(id);
    expect(orders).toHaveLength(60);
    orders.forEach((o, i) =>
      expect(o.deliveryDate).toEqual(addDays(first, i)),
    );

    // The ₹2,700 pays for exactly the first 30 deliveries.
    for (let i = 0; i < 30; i++) {
      const r = await billing.settleDelivery(
        orders[i].id,
        'admin',
        morning(orders[i].deliveryDate!),
      );
      expect(r.outcome).toBe('SETTLED');
    }
    expect(await balance(userId)).toBe(0);

    // Delivery 31: alert, held until approved, then recorded as dues.
    const day31 = morning(orders[30].deliveryDate!);
    const alertFor = async (now: Date) =>
      (await subs.getWalletAlerts(now)).find((a) => a.userId === userId);
    expect(await alertFor(day31)).toMatchObject({
      creditApproved: false,
      monthlyPaise: 270_000,
      shortfallPaise: 270_000,
    });
    expect(
      (await billing.settleDelivery(orders[30].id, 'admin', day31)).outcome,
    ).toBe('APPROVAL_REQUIRED');

    const approval = await subs.approveCreditDays('admin', id, 2, day31);
    expect(approval.creditApprovedUntil).toBe(
      toIsoDateString(orders[31].deliveryDate!),
    );
    expect(await alertFor(day31)).toMatchObject({ creditApproved: true });
    for (const i of [30, 31]) {
      expect(
        (
          await billing.settleDelivery(
            orders[i].id,
            'admin',
            morning(orders[i].deliveryDate!),
          )
        ).outcome,
      ).toBe('INSUFFICIENT_BALANCE');
    }
    // The approval covers two days, not a third.
    expect(
      (
        await billing.settleDelivery(
          orders[32].id,
          'admin',
          morning(orders[32].deliveryDate!),
        )
      ).outcome,
    ).toBe('APPROVAL_REQUIRED');
    expect(
      (await plans.getCustomerSubscriptionSummary(userId))!.outstandingPaise,
    ).toBe(2 * RATE);

    // The recharge asked for is a full month plus the two unpaid days.
    expect(await alertFor(morning(orders[32].deliveryDate!))).toMatchObject({
      outstandingPaise: 2 * RATE,
      shortfallPaise: 270_000 + 2 * RATE,
    });

    // A part recharge clears the oldest day; the next clears the rest.
    await credit(userId, 10_000);
    expect(await balance(userId)).toBe(1_000);
    await credit(userId, 270_000);
    expect(await balance(userId)).toBe(1_000 + 270_000 - RATE);
    expect(
      await prisma.order.count({
        where: { userId, settlementStatus: 'OUTSTANDING' },
      }),
    ).toBe(0);
    expect(
      await prisma.walletTransaction.count({
        where: { wallet: { userId }, type: 'DEBIT' },
      }),
    ).toBe(32);
    expect(await alertFor(morning(orders[32].deliveryDate!))).toBeUndefined();

    // And it keeps going, month after month, at the customer's own price.
    await prisma.planConfig.update({
      where: { planType: 'MONTHLY' },
      data: { sellingPricePerLitre: 12_000 },
    });
    for (let cycle = 2; cycle < 6; cycle++) {
      const { endDate } = (await prisma.planSelection.findUnique({
        where: { id },
      }))!;
      expect(await subs.renewSubscription(id, morning(endDate!))).toBe(true);
    }
    await prisma.planConfig.update({
      where: { planType: 'MONTHLY' },
      data: { sellingPricePerLitre: RATE },
    });
    orders = await ordersOf(id);
    expect(orders).toHaveLength(180);
    expect(new Set(orders.map((o) => o.totalPaise))).toEqual(new Set([RATE]));
    expect(orders[179].deliveryDate).toEqual(addDays(first, 179));
  }, 60_000);

  it.each([
    [
      'alternate days',
      { frequency: 'ALTERNATE_DAYS', quantityMode: 'FIXED', quantity: 2 },
      15,
      2,
      [2, 2],
    ],
    [
      'A/B quantities',
      {
        frequency: 'DAILY',
        quantityMode: 'ALTERNATING',
        quantityA: 1,
        quantityB: 2,
      },
      30,
      1,
      [1, 2],
    ],
  ])(
    'keeps the pattern across cycles: %s',
    async (_label, config, perCycle, step, litres) => {
      const { id, first } = await subscribe(config, 100_000);
      const { endDate } = (await prisma.planSelection.findUnique({
        where: { id },
      }))!;
      await subs.renewSubscription(id, morning(endDate!));
      const orders = await ordersOf(id);
      expect(orders).toHaveLength(perCycle * 2);
      orders.forEach((o, i) => {
        expect(o.deliveryDate).toEqual(addDays(first, i * step));
        expect(o.planDelivery!.quantityLitres).toBe(litres[i % 2]);
      });
    },
  );

  it('does not renew when switched off or paused, and never books the past', async () => {
    const { id, first } = await subscribe(
      { frequency: 'DAILY', quantityMode: 'FIXED', quantity: 1 },
      100_000,
    );
    const late = morning(addDays(first, 40)); // ten days after the plan ended
    await subs.setAutoRenew(id, false);
    expect(await subs.renewSubscription(id, late)).toBe(false);
    await prisma.planSelection.update({
      where: { id },
      data: { autoRenew: true, status: 'PAUSED' },
    });
    expect(await subs.renewSubscription(id, late)).toBe(false);
    await prisma.planSelection.update({
      where: { id },
      data: { status: 'CONFIRMED' },
    });
    expect(await subs.renewSubscription(id, late)).toBe(true);
    const orders = await ordersOf(id);
    expect(orders).toHaveLength(60);
    expect(orders[30].deliveryDate).toEqual(addDays(first, 41));
  });
});
