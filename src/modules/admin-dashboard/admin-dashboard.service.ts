import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { AdminDashboardOverviewQueryDto } from './dto/admin-dashboard-overview-query.dto';

interface DateRange {
  from: Date;
  to: Date;
}

@Injectable()
export class AdminDashboardService {
  constructor(private readonly prisma: PrismaService) {}

  async getOverview(query: AdminDashboardOverviewQueryDto) {
    const period = this.resolvePeriod(query);
    const previousPeriod = this.calculatePreviousPeriod(period);

    const [
      customers,
      orders,
      sales,
      revenue,
      plans,
      deliveries,
      wallet,
      profit,
      alerts,
      trend,
      prevCustomersNew,
      prevOrdersTotal,
      prevSalesTotal,
      prevRevenueCollected,
      prevGrossProfit,
    ] = await Promise.all([
      this.getCustomerMetrics(period),
      this.getOrderMetrics(period),
      this.getSalesMetrics(period),
      this.getRevenueMetrics(period),
      this.getPlanMetrics(period),
      this.getDeliveryMetrics(period),
      this.getWalletMetrics(period),
      this.getProfitMetrics(period),
      this.getAlerts(),
      this.getDailyTrend(period),
      this.getNewCustomerCount(previousPeriod),
      this.getOrderCount(previousPeriod),
      this.getSalesTotalPaise(previousPeriod),
      this.getRevenueCollectedPaise(previousPeriod),
      this.getGrossProfitPaise(previousPeriod),
    ]);

    const comparison = {
      previousPeriod: {
        from: this.formatDate(previousPeriod.from),
        to: this.formatDate(previousPeriod.to),
      },
      customersNewChangePercent: this.percentChange(
        customers.new,
        prevCustomersNew,
      ),
      ordersChangePercent: this.percentChange(orders.total, prevOrdersTotal),
      salesChangePercent: this.percentChange(sales.totalPaise, prevSalesTotal),
      revenueChangePercent: this.percentChange(
        revenue.collectedPaise,
        prevRevenueCollected,
      ),
      grossProfitChangePercent: this.percentChange(
        profit.grossProfitPaise,
        prevGrossProfit,
      ),
      prevOrdersTotal,
      prevCustomersNew,
      prevRevenueCollectedPaise: prevRevenueCollected,
    };

    return {
      period: {
        from: this.formatDate(period.from),
        to: this.formatDate(period.to),
      },
      customers,
      orders,
      sales,
      revenue,
      plans,
      deliveries,
      wallet,
      profit,
      alerts,
      comparison,
      trend,
    };
  }

  private resolvePeriod(query: AdminDashboardOverviewQueryDto): DateRange {
    // Puretyfarm Raipur operates in Asia/Kolkata (IST = UTC+05:30).
    // Using UTC midnight causes records created in the first 5.5 hours of each IST day
    // (00:00 - 05:30 AM IST) to fall into the previous UTC date.
    // Parsing with +05:30 ensures the boundaries align with Indian Standard Time calendar days.
    const todayStr = this.formatDate(new Date());

    // When query.from is not specified, default to all-time (from beginning of operations)
    const fromStr = query.from || "2020-01-01";
    const toStr = query.to || todayStr;

    return {
      from: new Date(`${fromStr}T00:00:00.000+05:30`),
      to: new Date(`${toStr}T23:59:59.999+05:30`),
    };
  }

  private calculatePreviousPeriod(period: DateRange): DateRange {
    const durationMs = period.to.getTime() - period.from.getTime();
    const prevTo = new Date(period.from.getTime() - 1);
    const prevFrom = new Date(period.from.getTime() - durationMs - 1);
    return { from: prevFrom, to: prevTo };
  }

  private percentChange(current: number, previous: number): number {
    if (previous === 0) {
      return current === 0 ? 0 : 100;
    }
    return Math.round(((current - previous) / previous) * 10000) / 100;
  }

  private formatDate(date: Date): string {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(date);
  }

  // ── Customer Metrics ──
  // active = customers with an ACTIVE plan selection OR a qualifying order in the period.

  private async getCustomerMetrics(period: DateRange) {
    const [total, newCount, activePlanUserIds, orderUserIds] =
      await Promise.all([
        this.prisma.user.count({ where: { role: 'CUSTOMER' } }),
        this.getNewCustomerCount(period),
        this.prisma.planSelection.findMany({
          where: { status: 'ACTIVE' },
          select: { userId: true },
          distinct: ['userId'],
        }),
        this.prisma.order.findMany({
          where: {
            createdAt: { gte: period.from, lte: period.to },
            user: { role: 'CUSTOMER' },
            status: { notIn: ['CANCELLED', 'FAILED'] },
          },
          select: { userId: true },
          distinct: ['userId'],
        }),
      ]);

    const activePlanSet = new Set(activePlanUserIds.map((r) => r.userId));
    const activeSet = new Set(activePlanSet);
    for (const r of orderUserIds) activeSet.add(r.userId);

    return {
      total,
      new: newCount,
      active: activeSet.size,
      withActivePlan: activePlanSet.size,
    };
  }

  private async getNewCustomerCount(period: DateRange): Promise<number> {
    return this.prisma.user.count({
      where: {
        role: 'CUSTOMER',
        createdAt: { gte: period.from, lte: period.to },
      },
    });
  }

  // ── Order Metrics ──

  private async getOrderMetrics(period: DateRange) {
    const where = {
      createdAt: { gte: period.from, lte: period.to },
    };

    const groups = await this.prisma.order.groupBy({
      by: ['status'],
      where,
      _count: { id: true },
    });

    const statusMap: Record<string, number> = {};
    let total = 0;
    for (const g of groups) {
      statusMap[g.status] = g._count.id;
      total += g._count.id;
    }

    return {
      total,
      pending: statusMap['PENDING'] || 0,
      confirmed: statusMap['CONFIRMED'] || 0,
      processing: statusMap['PROCESSING'] || 0,
      outForDelivery: statusMap['OUT_FOR_DELIVERY'] || 0,
      delivered: statusMap['DELIVERED'] || 0,
      completed: statusMap['COMPLETED'] || 0,
      cancelled: statusMap['CANCELLED'] || 0,
      failed: statusMap['FAILED'] || 0,
    };
  }

  private async getOrderCount(period: DateRange): Promise<number> {
    return this.prisma.order.count({
      where: { createdAt: { gte: period.from, lte: period.to } },
    });
  }

  // ── Sales Metrics ──
  // Sales = value of customer purchases. Source of truth: PlanSelection.paidAmountPaise
  // for paid plan selections (avoids double-counting with prepaid orders).
  // For BUY_ONCE orders without a plan selection, use order.totalPaise.

  // Per-delivery plans are never paid as a whole (`paidAmountPaise` stays
  // null), so their sales are the delivery charges actually debited: orders
  // whose settlement is SETTLED, dated by when they were settled. Prepaid plans
  // never have a SETTLED order, so the two sources cannot overlap.
  private async getDeliveryChargeSales(period: DateRange) {
    const groups = await this.prisma.order.groupBy({
      by: ['planType'],
      where: {
        settlementStatus: 'SETTLED',
        settledAt: { gte: period.from, lte: period.to },
      },
      _sum: { totalPaise: true },
    });
    const byType: Record<string, number> = {};
    let totalPaise = 0;
    for (const g of groups) {
      const amount = g._sum.totalPaise || 0;
      byType[g.planType ?? 'PRODUCT'] = amount;
      totalPaise += amount;
    }
    return { totalPaise, byType };
  }

  private async getSalesMetrics(period: DateRange) {
    const [planSalesGroups, deliverySales] = await Promise.all([
      this.prisma.planSelection.groupBy({
        by: ['planType'],
        where: {
          paidAt: { gte: period.from, lte: period.to },
          status: { notIn: ['CANCELLED', 'PENDING_PAYMENT'] },
          paidAmountPaise: { not: null },
        },
        _sum: { paidAmountPaise: true },
      }),
      this.getDeliveryChargeSales(period),
    ]);

    let buyOncePaise = 0;
    let trialPaise = 0;
    let monthlyPaise = 0;

    for (const g of planSalesGroups) {
      const amount = g._sum.paidAmountPaise || 0;
      switch (g.planType) {
        case 'BUY_ONCE':
          buyOncePaise = amount;
          break;
        case 'SEVEN_DAY_TRIAL':
          trialPaise = amount;
          break;
        case 'MONTHLY':
          monthlyPaise = amount;
          break;
      }
    }

    buyOncePaise += deliverySales.byType['BUY_ONCE'] || 0;
    trialPaise += deliverySales.byType['SEVEN_DAY_TRIAL'] || 0;
    monthlyPaise += deliverySales.byType['MONTHLY'] || 0;

    const totalPaise = buyOncePaise + trialPaise + monthlyPaise;

    return { totalPaise, buyOncePaise, trialPaise, monthlyPaise };
  }

  private async getSalesTotalPaise(period: DateRange): Promise<number> {
    const [result, deliverySales] = await Promise.all([
      this.prisma.planSelection.aggregate({
        where: {
          paidAt: { gte: period.from, lte: period.to },
          status: { notIn: ['CANCELLED', 'PENDING_PAYMENT'] },
          paidAmountPaise: { not: null },
        },
        _sum: { paidAmountPaise: true },
      }),
      this.getDeliveryChargeSales(period),
    ]);
    return (result._sum.paidAmountPaise || 0) + deliverySales.totalPaise;
  }

  // ── Revenue Metrics ──
  // Revenue = actual money collected for purchases, counted EXACTLY ONCE.
  //
  // Source of truth for plan revenue: the paid PlanSelection itself
  // (paidAmountPaise + paymentMethod), NOT the wallet/cash ledger. This is the
  // critical fix for the cash double-count: a cash plan flows
  //   Cash collected -> Wallet CREDIT -> Wallet DEBIT (PLAN_SELECTION),
  // so summing the CONFIRMED CashCollection AND the PLAN_SELECTION wallet debit
  // counted the same ₹500 twice (₹1,000). The underlying Cash -> Wallet CREDIT
  // -> Plan DEBIT ledger workflow is unchanged; only reporting is corrected.
  //
  //   cashPaise      = paid plan selections where paymentMethod = CASH
  //   walletPaise    = paid plan selections where paymentMethod = WALLET
  //                    + genuine standalone wallet ORDER debits
  //   collectedPaise = all paid plan selections + standalone wallet ORDER debits
  // Prepaid orders materialised from an already-paid plan carry no separate
  // wallet ORDER debit, so they are never re-counted here.
  // Wallet top-ups (CREDIT_REQUEST) are wallet funding, NOT revenue.

  private async getRevenueMetrics(period: DateRange) {
    const [
      planByMethod,
      planByType,
      walletOrderRevenue,
      walletTopUps,
      pendingCash,
      refunds,
    ] = await Promise.all([
      // Paid plan selections grouped by payment method (counts each plan once).
      this.prisma.planSelection.groupBy({
        by: ['paymentMethod'],
        where: {
          paidAt: { gte: period.from, lte: period.to },
          status: { notIn: ['CANCELLED', 'PENDING_PAYMENT'] },
          paidAmountPaise: { not: null },
        },
        _sum: { paidAmountPaise: true },
      }),
      // Paid plan selections grouped by plan type (counts each plan once).
      this.prisma.planSelection.groupBy({
        by: ['planType'],
        where: {
          paidAt: { gte: period.from, lte: period.to },
          status: { notIn: ['CANCELLED', 'PENDING_PAYMENT'] },
          paidAmountPaise: { not: null },
        },
        _sum: { paidAmountPaise: true },
      }),
      // Genuine standalone wallet debits for orders (not plan-materialised).
      this.prisma.walletTransaction.aggregate({
        where: {
          type: 'DEBIT',
          referenceType: 'ORDER',
          createdAt: { gte: period.from, lte: period.to },
        },
        _sum: { amountPaise: true },
      }),
      // Wallet top-ups (CREDIT transactions from CREDIT_REQUEST) — NOT revenue.
      this.prisma.walletTransaction.aggregate({
        where: {
          type: 'CREDIT',
          referenceType: 'CREDIT_REQUEST',
          createdAt: { gte: period.from, lte: period.to },
        },
        _sum: { amountPaise: true },
      }),
      // Pending cash collections
      this.prisma.cashCollection.aggregate({
        where: {
          status: { in: ['PENDING', 'COLLECTED'] },
          createdAt: { gte: period.from, lte: period.to },
        },
        _sum: { amountPaise: true },
      }),
      // Refunds
      this.prisma.payment.aggregate({
        where: {
          status: 'REFUNDED',
          refundedAt: { gte: period.from, lte: period.to },
        },
        _sum: { amountPaise: true },
      }),
    ]);

    let cashPaise = 0;
    let walletPlanPaise = 0;
    let totalPlanPaise = 0;
    for (const g of planByMethod) {
      const amount = g._sum.paidAmountPaise || 0;
      totalPlanPaise += amount;
      if (g.paymentMethod === 'CASH') cashPaise += amount;
      else if (g.paymentMethod === 'WALLET') walletPlanPaise += amount;
    }

    const walletOrderPaise = walletOrderRevenue._sum.amountPaise || 0;
    const walletPaise = walletPlanPaise + walletOrderPaise;
    // Count every paid plan once (incl. any legacy null-method rows) plus
    // genuine standalone order payments.
    const collectedPaise = totalPlanPaise + walletOrderPaise;

    const revByType: Record<string, number> = {};
    for (const g of planByType) {
      revByType[g.planType] = g._sum.paidAmountPaise || 0;
    }

    return {
      collectedPaise,
      walletPaise,
      cashPaise,
      buyOncePaise: revByType['BUY_ONCE'] || 0,
      trialPaise: revByType['SEVEN_DAY_TRIAL'] || 0,
      monthlyPaise: revByType['MONTHLY'] || 0,
      walletTopUpsPaise: walletTopUps._sum.amountPaise || 0,
      pendingCashPaise: pendingCash._sum.amountPaise || 0,
      refundsPaise: refunds._sum.amountPaise || 0,
    };
  }

  // Collected revenue for a period, counted exactly once per purchase. Mirrors
  // getRevenueMetrics: paid plan selections (cash + wallet, once each) plus
  // genuine standalone wallet ORDER debits. See getRevenueMetrics for why the
  // ledger must not be summed directly for cash plans.
  private async getRevenueCollectedPaise(period: DateRange): Promise<number> {
    const [paidPlans, walletOrder] = await Promise.all([
      this.prisma.planSelection.aggregate({
        where: {
          paidAt: { gte: period.from, lte: period.to },
          status: { notIn: ['CANCELLED', 'PENDING_PAYMENT'] },
          paidAmountPaise: { not: null },
        },
        _sum: { paidAmountPaise: true },
      }),
      this.prisma.walletTransaction.aggregate({
        where: {
          type: 'DEBIT',
          referenceType: 'ORDER',
          createdAt: { gte: period.from, lte: period.to },
        },
        _sum: { amountPaise: true },
      }),
    ]);
    return (
      (paidPlans._sum.paidAmountPaise || 0) +
      (walletOrder._sum.amountPaise || 0)
    );
  }

  // ── Plan Metrics ──

  private async getPlanMetrics(period: DateRange) {
    const [activeGroups, buyOnceCustomers, newSelections] = await Promise.all([
      this.prisma.planSelection.groupBy({
        by: ['planType'],
        where: { status: 'ACTIVE' },
        _count: { id: true },
      }),
      this.prisma.planSelection
        .groupBy({
          by: ['userId'],
          where: {
            planType: 'BUY_ONCE',
            status: { in: ['CONFIRMED', 'ACTIVE', 'COMPLETED'] },
          },
        })
        .then((r) => r.length),
      this.prisma.planSelection.count({
        where: {
          createdAt: { gte: period.from, lte: period.to },
        },
      }),
    ]);

    const activeMap: Record<string, number> = {};
    for (const g of activeGroups) {
      activeMap[g.planType] = g._count.id;
    }

    return {
      activeMonthly: activeMap['MONTHLY'] || 0,
      activeTrial: activeMap['SEVEN_DAY_TRIAL'] || 0,
      buyOnceCustomers,
      newSelections,
    };
  }

  // ── Delivery Metrics ──

  private async getDeliveryMetrics(period: DateRange) {
    const groups = await this.prisma.planDelivery.groupBy({
      by: ['status'],
      where: {
        deliveryDate: { gte: period.from, lte: period.to },
      },
      _count: { id: true },
    });

    const statusMap: Record<string, number> = {};
    for (const g of groups) {
      statusMap[g.status] = g._count.id;
    }

    const scheduled = statusMap['SCHEDULED'] || 0;
    const delivered = statusMap['DELIVERED'] || 0;
    const skipped = statusMap['SKIPPED'] || 0;

    // Eligible = all deliveries (scheduled + delivered + skipped), excluding none
    // since the current schema only has SCHEDULED, SKIPPED, DELIVERED
    const eligible = scheduled + delivered + skipped;
    const completionPercent =
      eligible > 0 ? Math.round((delivered / eligible) * 10000) / 100 : 0;

    return {
      scheduled,
      delivered,
      skipped,
      cancelled: 0,
      failed: 0,
      completionPercent,
    };
  }

  // ── Wallet Metrics ──

  private async getWalletMetrics(period: DateRange) {
    const [balanceResult, topUpResult] = await Promise.all([
      this.prisma.wallet.aggregate({
        where: { user: { role: 'CUSTOMER' } },
        _sum: { balancePaise: true },
      }),
      this.prisma.walletTransaction.aggregate({
        where: {
          type: 'CREDIT',
          referenceType: 'CREDIT_REQUEST',
          createdAt: { gte: period.from, lte: period.to },
        },
        _sum: { amountPaise: true },
      }),
    ]);

    return {
      totalCustomerBalancePaise: balanceResult._sum.balancePaise || 0,
      walletTopUpsPaise: topUpResult._sum.amountPaise || 0,
    };
  }

  // ── Profit Metrics ──
  // The system has no actual procurement cost field. actualPricePerLitre is MRP,
  // not procurement cost. productCostPaise is 0 and costDataAvailable is false.
  // grossProfitPaise = salesPaise - deliveryCostPaise (contribution margin only).

  private async getProfitMetrics(period: DateRange) {
    const [salesResult, deliveryCostResult, deliverySales] = await Promise.all([
      this.prisma.planSelection.aggregate({
        where: {
          paidAt: { gte: period.from, lte: period.to },
          status: { notIn: ['CANCELLED', 'PENDING_PAYMENT'] },
          paidAmountPaise: { not: null },
        },
        _sum: { paidAmountPaise: true },
      }),
      this.prisma.order.aggregate({
        where: {
          createdAt: { gte: period.from, lte: period.to },
          status: { notIn: ['CANCELLED', 'FAILED'] },
        },
        _sum: { deliveryFeePaise: true },
      }),
      this.getDeliveryChargeSales(period),
    ]);

    const salesPaise =
      (salesResult._sum.paidAmountPaise || 0) + deliverySales.totalPaise;
    const deliveryCostPaise = deliveryCostResult._sum.deliveryFeePaise || 0;
    const productCostPaise = 0;

    const grossProfitPaise = salesPaise - productCostPaise - deliveryCostPaise;
    const grossMarginPercent =
      salesPaise > 0
        ? Math.round((grossProfitPaise / salesPaise) * 10000) / 100
        : 0;

    return {
      salesPaise,
      productCostPaise,
      deliveryCostPaise,
      grossProfitPaise,
      grossMarginPercent,
      costDataAvailable: false,
    };
  }

  private async getGrossProfitPaise(period: DateRange): Promise<number> {
    const [salesResult, deliveryCostResult, deliverySales] = await Promise.all([
      this.prisma.planSelection.aggregate({
        where: {
          paidAt: { gte: period.from, lte: period.to },
          status: { notIn: ['CANCELLED', 'PENDING_PAYMENT'] },
          paidAmountPaise: { not: null },
        },
        _sum: { paidAmountPaise: true },
      }),
      this.prisma.order.aggregate({
        where: {
          createdAt: { gte: period.from, lte: period.to },
          status: { notIn: ['CANCELLED', 'FAILED'] },
        },
        _sum: { deliveryFeePaise: true },
      }),
      this.getDeliveryChargeSales(period),
    ]);
    return (
      (salesResult._sum.paidAmountPaise || 0) +
      deliverySales.totalPaise -
      (deliveryCostResult._sum.deliveryFeePaise || 0)
    );
  }

  // ── Alerts ──

  private async getAlerts() {
    const [pendingCash, pendingWallet, pendingDelivery, failedOrders] =
      await Promise.all([
        this.prisma.cashCollection.count({
          where: { status: { in: ['PENDING', 'COLLECTED'] } },
        }),
        this.prisma.walletCreditRequest.count({
          where: { status: 'PENDING' },
        }),
        this.prisma.manageDeliveryChangeRequest.count({
          where: { status: 'PENDING' },
        }),
        this.prisma.order.count({
          where: { status: 'FAILED' },
        }),
      ]);

    return {
      pendingCashCollections: pendingCash,
      pendingWalletApprovals: pendingWallet,
      pendingDeliveryChangeRequests: pendingDelivery,
      failedOrders,
    };
  }

  // ── Daily Trend ──

  private async getDailyTrend(period: DateRange) {
    const days: string[] = [];
    const maxTrendDays = 30;
    const diffDays = Math.ceil((period.to.getTime() - period.from.getTime()) / (1000 * 60 * 60 * 24));
    let cursor = new Date(period.from);
    if (diffDays > maxTrendDays) {
      cursor = new Date(period.to.getTime() - (maxTrendDays - 1) * 24 * 60 * 60 * 1000);
      cursor.setUTCHours(0, 0, 0, 0);
    }
    const end = new Date(period.to);
    end.setUTCHours(0, 0, 0, 0);
    while (cursor <= end) {
      days.push(this.formatDate(cursor));
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    const trendFrom = days.length > 0 ? new Date(`${days[0]}T00:00:00.000+05:30`) : period.from;

    // Fetch daily aggregates in parallel.
    // Revenue per day shares getRevenueMetrics' source of truth: paid plan
    // selections (counted once, by paidAt) PLUS genuine standalone wallet ORDER
    // debits. It deliberately does NOT sum PLAN_SELECTION wallet debits or cash
    // collections directly (which would double-count cash plans, or re-include
    // a plan that was later cancelled).
    const [
      salesByDay,
      orderRevenueByDay,
      profitDeliveryCostByDay,
      ordersByDay,
      deliveriesByDay,
      deliverySalesByDay,
    ] = await Promise.all([
      this.prisma.$queryRaw<{ day: Date; total: bigint }[]>`
          SELECT DATE("paidAt") AS day, SUM("paidAmountPaise")::bigint AS total
          FROM plan_selections
          WHERE "paidAt" >= ${trendFrom} AND "paidAt" <= ${period.to}
            AND status NOT IN ('CANCELLED', 'PENDING_PAYMENT')
            AND "paidAmountPaise" IS NOT NULL
          GROUP BY DATE("paidAt")
        `,
      this.prisma.$queryRaw<{ day: Date; total: bigint }[]>`
          SELECT DATE("createdAt") AS day, SUM("amountPaise")::bigint AS total
          FROM wallet_transactions
          WHERE type = 'DEBIT'
            AND "referenceType" = 'ORDER'
            AND "createdAt" >= ${trendFrom} AND "createdAt" <= ${period.to}
          GROUP BY DATE("createdAt")
        `,
      this.prisma.$queryRaw<{ day: Date; total: bigint }[]>`
          SELECT DATE("createdAt") AS day, SUM("deliveryFeePaise")::bigint AS total
          FROM orders
          WHERE "createdAt" >= ${trendFrom} AND "createdAt" <= ${period.to}
            AND status NOT IN ('CANCELLED', 'FAILED')
          GROUP BY DATE("createdAt")
        `,
      this.prisma.$queryRaw<{ day: Date; count: bigint }[]>`
          SELECT DATE("createdAt") AS day, COUNT(*)::bigint AS count
          FROM orders
          WHERE "createdAt" >= ${trendFrom} AND "createdAt" <= ${period.to}
          GROUP BY DATE("createdAt")
        `,
      this.prisma.$queryRaw<{ day: Date; count: bigint }[]>`
          SELECT "deliveryDate" AS day, COUNT(*)::bigint AS count
          FROM plan_deliveries
          WHERE "deliveryDate" >= ${trendFrom} AND "deliveryDate" <= ${period.to}
            AND status = 'DELIVERED'
          GROUP BY "deliveryDate"
        `,
      // Per-delivery plan sales: settled delivery charges, by settlement day.
      this.prisma.$queryRaw<{ day: Date; total: bigint }[]>`
          SELECT DATE("settledAt") AS day, SUM("totalPaise")::bigint AS total
          FROM orders
          WHERE "settlementStatus" = 'SETTLED'
            AND "settledAt" >= ${trendFrom} AND "settledAt" <= ${period.to}
          GROUP BY DATE("settledAt")
        `,
    ]);

    const deliverySalesMap = this.toDayMap(deliverySalesByDay, 'total');
    const salesMap = this.toDayMap(salesByDay, 'total');
    const orderRevenueMap = this.toDayMap(orderRevenueByDay, 'total');
    const deliveryCostMap = this.toDayMap(profitDeliveryCostByDay, 'total');
    const ordersMap = this.toDayMap(ordersByDay, 'count');
    const deliveriesMap = this.toDayMap(deliveriesByDay, 'count');

    const daily = days.map((date) => {
      const planSalesPaise = salesMap[date] || 0;
      const salesPaise = planSalesPaise + (deliverySalesMap[date] || 0);
      const deliveryCost = deliveryCostMap[date] || 0;
      return {
        date,
        salesPaise,
        // Delivery charges are wallet ORDER debits, so they are already inside
        // `orderRevenueMap`; only prepaid plan sales are added to it here.
        revenueCollectedPaise: planSalesPaise + (orderRevenueMap[date] || 0),
        grossProfitPaise: salesPaise - deliveryCost,
        orders: ordersMap[date] || 0,
        deliveries: deliveriesMap[date] || 0,
      };
    });

    return { daily };
  }

  private toDayMap(
    rows: { day: Date; total?: bigint; count?: bigint }[],
    field: 'total' | 'count',
  ): Record<string, number> {
    const map: Record<string, number> = {};
    for (const row of rows) {
      const key = this.formatDate(row.day);
      map[key] = Number(row[field] ?? 0);
    }
    return map;
  }
}
