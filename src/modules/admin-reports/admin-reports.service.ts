import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  AdminReportsQueryDto,
  ReportStatusFilter,
} from './dto/admin-reports-query.dto';
import { CustomerCalendarQueryDto } from './dto/customer-calendar-query.dto';

export type CustomerReportRowStatus =
  | 'DELIVERED'
  | 'SCHEDULED'
  | 'SKIPPED'
  | 'PAUSED'
  | 'CANCELLED'
  | 'RESCHEDULED_OUT';

export interface CustomerDeliveryReportRow {
  rowId: string;
  date: string;
  customerId: string;
  customerName: string;
  customerMobile: string;
  areaId: string | null;
  areaName: string;
  planType: string | null;
  planStatus: string | null;
  orderId: string | null;
  orderNumber: string | null;
  quantityLitres: number;
  reportStatus: CustomerReportRowStatus;
  isRescheduledIn: boolean;
  rescheduledFrom: string | null;
  rescheduledTo: string | null;
  actionBy: string | null;
  note: string | null;
}

export interface CustomerDeliverySummary {
  totalEvents: number;
  uniqueCustomers: number;
  deliveredCount: number;
  deliveredCustomers: number;
  deliveredLitres: number;
  scheduledCount: number;
  scheduledCustomers: number;
  scheduledLitres: number;
  skippedCount: number;
  skippedCustomers: number;
  skippedLitres: number;
  pausedCount: number;
  pausedCustomers: number;
  pausedLitres: number;
  cancelledCount: number;
  cancelledCustomers: number;
  cancelledLitres: number;
  rescheduledInCount: number;
  rescheduledInCustomers: number;
  rescheduledInLitres: number;
  rescheduledOutCount: number;
  rescheduledOutCustomers: number;
  rescheduledOutLitres: number;
}

export interface MilkRequirementDailyRow {
  date: string;
  activeCustomers: number;
  plannedBaselineLitres: number;
  netRequiredLitres: number;
  deliveredLitres: number;
  remainingLitres: number;
  skippedLitres: number;
  pausedLitres: number;
  cancelledLitres: number;
  rescheduledOutLitres: number;
  rescheduledInLitres: number;
}

export interface CustomerCalendarDay {
  date: string;
  dayOfMonth: number;
  status: CustomerReportRowStatus | 'NONE';
  hasRescheduledIn: boolean;
  totalLitres: number;
  events: CustomerDeliveryReportRow[];
}

export interface CustomerCalendarResponse {
  customer: {
    id: string;
    name: string;
    mobile: string;
    areaName: string;
    planType: string | null;
    planStatus: string | null;
  };
  month: string;
  period: {
    from: string;
    to: string;
    days: number;
  };
  summary: CustomerDeliverySummary & {
    deliveredDays: number;
    scheduledDays: number;
    skippedDays: number;
    pausedDays: number;
    cancelledDays: number;
    rescheduledDays: number;
    notDeliveredDays: number;
  };
  days: CustomerCalendarDay[];
}

export interface MilkRequirementAreaRow {
  areaId: string | null;
  areaName: string;
  activeCustomers: number;
  netRequiredLitres: number;
  deliveredLitres: number;
  remainingLitres: number;
  skippedLitres: number;
  pausedLitres: number;
  cancelledLitres: number;
  rescheduledOutLitres: number;
}

const MAX_RANGE_DAYS = 93;

function getTodayISTStr(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(
    new Date(),
  );
}

function toUtcDateOnly(dateStr: string): Date {
  return new Date(`${dateStr}T00:00:00.000Z`);
}

function formatDateOnly(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function enumerateDates(fromStr: string, toStr: string): string[] {
  const result: string[] = [];
  const cur = toUtcDateOnly(fromStr);
  const end = toUtcDateOnly(toStr);
  while (cur.getTime() <= end.getTime()) {
    result.push(formatDateOnly(cur));
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return result;
}

function resolveDailySelectionLitres(sel: {
  quantityMode: string | null;
  quantity: number | null;
  quantityA: number | null;
  quantityB: number | null;
}): number {
  if (sel.quantityMode === 'ALTERNATING') {
    const a = sel.quantityA ?? 0;
    const b = sel.quantityB ?? 0;
    if (a > 0 && b > 0) return Math.round((a + b) / 2);
    return a || b || 0;
  }
  return sel.quantity ?? 0;
}

function buildCustomerDisplayName(user: {
  mobile: string;
  customerProfile?: { firstName: string; lastName: string } | null;
}): string {
  if (user.customerProfile) {
    const full = [
      user.customerProfile.firstName,
      user.customerProfile.lastName,
    ]
      .filter(Boolean)
      .join(' ')
      .trim();
    if (full) return full;
  }
  return user.mobile;
}

function pickUserArea(user: {
  addresses?: Array<{
    areaId: string;
    area: string;
    areaRef?: { id: string; name: string } | null;
  }>;
}): { areaId: string | null; areaName: string } {
  const preferred = (user.addresses ?? [])[0];
  if (preferred) {
    return {
      areaId: preferred.areaRef?.id ?? preferred.areaId ?? null,
      areaName: preferred.areaRef?.name ?? preferred.area ?? 'Unassigned Area',
    };
  }
  return { areaId: null, areaName: 'Unassigned Area' };
}

const USER_WITH_AREA_SELECT = {
  id: true,
  mobile: true,
  customerProfile: {
    select: { firstName: true, lastName: true },
  },
  addresses: {
    select: {
      areaId: true,
      area: true,
      areaRef: { select: { id: true, name: true } },
    },
    orderBy: { createdAt: 'desc' as const },
    take: 1,
  },
};

@Injectable()
export class AdminReportsService {
  constructor(private readonly prisma: PrismaService) {}

  resolveRange(query: AdminReportsQueryDto): {
    fromStr: string;
    toStr: string;
    fromDate: Date;
    toDate: Date;
    dates: string[];
  } {
    const todayStr = getTodayISTStr();
    const fromStr = query.date || query.from || todayStr;
    const toStr = query.date || query.to || fromStr;

    const fromDate = toUtcDateOnly(fromStr);
    const toDate = toUtcDateOnly(toStr);

    if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime())) {
      throw new BadRequestException('Invalid date filter supplied.');
    }
    if (fromDate.getTime() > toDate.getTime()) {
      throw new BadRequestException(
        'from date cannot be later than to date.',
      );
    }

    const days =
      Math.floor(
        (toDate.getTime() - fromDate.getTime()) / (24 * 60 * 60 * 1000),
      ) + 1;
    if (days > MAX_RANGE_DAYS) {
      throw new BadRequestException(
        `Date range cannot exceed ${MAX_RANGE_DAYS} days.`,
      );
    }

    return {
      fromStr,
      toStr,
      fromDate,
      toDate,
      dates: enumerateDates(fromStr, toStr),
    };
  }

  /**
   * Builds normalized, zero-double-count delivery & quantity rows for the date range
   * strictly using read-only queries.
   */
  private async loadNormalizedEvents(
    fromDate: Date,
    toDate: Date,
    dates: string[],
    areaFilterId?: string,
    search?: string,
  ): Promise<{
    rows: CustomerDeliveryReportRow[];
    areas: Array<{ id: string; name: string }>;
  }> {
    const searchNeedle = (search ?? '').trim().toLowerCase();

    const [
      deliveriesInRange,
      rescheduledOutDeliveries,
      pausedSelections,
      unlinkedCancelledOrders,
      activeAreas,
    ] = await Promise.all([
      this.prisma.planDelivery.findMany({
        where: {
          deliveryDate: { gte: fromDate, lte: toDate },
        },
        include: {
          user: { select: USER_WITH_AREA_SELECT },
          selection: {
            select: {
              id: true,
              planType: true,
              status: true,
            },
          },
          order: {
            select: {
              id: true,
              orderNumber: true,
              status: true,
              addressSnapshot: true,
            },
          },
        },
        orderBy: [{ deliveryDate: 'asc' }, { createdAt: 'asc' }],
      }),

      this.prisma.planDelivery.findMany({
        where: {
          rescheduledFrom: { gte: fromDate, lte: toDate },
        },
        include: {
          user: { select: USER_WITH_AREA_SELECT },
          selection: {
            select: {
              id: true,
              planType: true,
              status: true,
            },
          },
          order: {
            select: {
              id: true,
              orderNumber: true,
            },
          },
        },
        orderBy: [{ rescheduledFrom: 'asc' }, { createdAt: 'asc' }],
      }),

      this.prisma.planSelection.findMany({
        where: {
          status: 'PAUSED',
          OR: [{ startDate: null }, { startDate: { lte: toDate } }],
          AND: [{ OR: [{ endDate: null }, { endDate: { gte: fromDate } }] }],
        },
        include: {
          user: { select: USER_WITH_AREA_SELECT },
        },
      }),

      this.prisma.order.findMany({
        where: {
          orderType: 'SUBSCRIPTION',
          status: 'CANCELLED',
          planDeliveryId: null,
          deliveryDate: { gte: fromDate, lte: toDate },
        },
        include: {
          user: { select: USER_WITH_AREA_SELECT },
          items: {
            select: { quantity: true },
          },
          planSelection: {
            select: { planType: true, status: true },
          },
        },
      }),

      this.prisma.area.findMany({
        where: { isActive: true },
        select: { id: true, name: true },
        orderBy: { name: 'asc' },
      }),
    ]);

    const rows: CustomerDeliveryReportRow[] = [];
    // Track (selectionId, date) covered by PlanDelivery rows so paused plans
    // without materialized rows do not double-count materialized paused days.
    const coveredSelectionDates = new Set<string>();

    for (const d of deliveriesInRange) {
      const dateStr = formatDateOnly(d.deliveryDate);
      coveredSelectionDates.add(`${d.selectionId}:${dateStr}`);

      const reschedFromStr = d.rescheduledFrom
        ? formatDateOnly(d.rescheduledFrom)
        : null;
      const isRescheduledIn = Boolean(
        reschedFromStr && reschedFromStr !== dateStr,
      );

      let reportStatus: CustomerReportRowStatus;
      if (d.status === 'DELIVERED') {
        reportStatus = 'DELIVERED';
      } else if (d.selection.status === 'PAUSED') {
        reportStatus = 'PAUSED';
      } else if (d.selection.status === 'CANCELLED') {
        reportStatus = 'CANCELLED';
      } else if (d.status === 'SKIPPED') {
        reportStatus = 'SKIPPED';
      } else if (d.order?.status === 'CANCELLED') {
        reportStatus = 'CANCELLED';
      } else {
        reportStatus = 'SCHEDULED';
      }

      const area = pickUserArea(d.user);
      rows.push({
        rowId: `deliv-${d.id}`,
        date: dateStr,
        customerId: d.user.id,
        customerName: buildCustomerDisplayName(d.user),
        customerMobile: d.user.mobile,
        areaId: area.areaId,
        areaName:
          (d.order?.addressSnapshot as { areaName?: string } | null)
            ?.areaName || area.areaName,
        planType: d.selection.planType,
        planStatus: d.selection.status,
        orderId: d.order?.id ?? null,
        orderNumber: d.order?.orderNumber ?? null,
        quantityLitres: d.quantityLitres,
        reportStatus,
        isRescheduledIn,
        rescheduledFrom: reschedFromStr,
        rescheduledTo: null,
        actionBy: d.actionBy ?? null,
        note: d.adminNote ?? null,
      });
    }

    // Track deliveries moved OFF a date inside [from, to]
    for (const d of rescheduledOutDeliveries) {
      if (!d.rescheduledFrom) continue;
      const movedFromStr = formatDateOnly(d.rescheduledFrom);
      const movedToStr = formatDateOnly(d.deliveryDate);
      if (movedFromStr === movedToStr) continue;

      const area = pickUserArea(d.user);
      rows.push({
        rowId: `resched-out-${d.id}`,
        date: movedFromStr,
        customerId: d.user.id,
        customerName: buildCustomerDisplayName(d.user),
        customerMobile: d.user.mobile,
        areaId: area.areaId,
        areaName: area.areaName,
        planType: d.selection.planType,
        planStatus: d.selection.status,
        orderId: d.order?.id ?? null,
        orderNumber: d.order?.orderNumber ?? null,
        quantityLitres: d.quantityLitres,
        reportStatus: 'RESCHEDULED_OUT',
        isRescheduledIn: false,
        rescheduledFrom: movedFromStr,
        rescheduledTo: movedToStr,
        actionBy: d.actionBy ?? null,
        note: d.adminNote ?? null,
      });
    }

    // Unmaterialized dates for PAUSED subscriptions
    for (const sel of pausedSelections) {
      const dailyLitres = resolveDailySelectionLitres(sel);
      if (dailyLitres <= 0) continue;

      const selStart = sel.startDate ? formatDateOnly(sel.startDate) : null;
      const selEnd = sel.endDate ? formatDateOnly(sel.endDate) : null;
      const area = pickUserArea(sel.user);

      for (const dateStr of dates) {
        if (selStart && dateStr < selStart) continue;
        if (selEnd && dateStr > selEnd) continue;
        if (coveredSelectionDates.has(`${sel.id}:${dateStr}`)) continue;

        rows.push({
          rowId: `paused-${sel.id}-${dateStr}`,
          date: dateStr,
          customerId: sel.user.id,
          customerName: buildCustomerDisplayName(sel.user),
          customerMobile: sel.user.mobile,
          areaId: area.areaId,
          areaName: area.areaName,
          planType: sel.planType,
          planStatus: sel.status,
          orderId: null,
          orderNumber: null,
          quantityLitres: dailyLitres,
          reportStatus: 'PAUSED',
          isRescheduledIn: false,
          rescheduledFrom: null,
          rescheduledTo: null,
          actionBy: 'ADMIN',
          note: 'Subscription currently paused',
        });
      }
    }

    // Unlinked CANCELLED subscription orders
    for (const ord of unlinkedCancelledOrders) {
      if (!ord.deliveryDate) continue;
      const dateStr = formatDateOnly(ord.deliveryDate);
      const area = pickUserArea(ord.user);
      const qty = ord.items.reduce((sum, item) => sum + item.quantity, 0);

      rows.push({
        rowId: `cancelled-ord-${ord.id}`,
        date: dateStr,
        customerId: ord.user.id,
        customerName: buildCustomerDisplayName(ord.user),
        customerMobile: ord.user.mobile,
        areaId: area.areaId,
        areaName:
          (ord.addressSnapshot as { areaName?: string } | null)?.areaName ||
          area.areaName,
        planType: ord.planSelection?.planType ?? ord.planType ?? null,
        planStatus: ord.planSelection?.status ?? 'CANCELLED',
        orderId: ord.id,
        orderNumber: ord.orderNumber,
        quantityLitres: qty,
        reportStatus: 'CANCELLED',
        isRescheduledIn: false,
        rescheduledFrom: null,
        rescheduledTo: null,
        actionBy: null,
        note: 'Cancelled order',
      });
    }

    const filtered = rows.filter((r) => {
      if (areaFilterId && r.areaId !== areaFilterId) return false;
      if (searchNeedle) {
        const hay =
          `${r.customerName} ${r.customerMobile} ${r.areaName} ${r.orderNumber ?? ''}`.toLowerCase();
        if (!hay.includes(searchNeedle)) return false;
      }
      return true;
    });

    filtered.sort((a, b) => {
      if (a.date !== b.date) return a.date.localeCompare(b.date);
      return a.customerName.localeCompare(b.customerName);
    });

    return { rows: filtered, areas: activeAreas };
  }

  private summarizeCustomerRows(
    rows: CustomerDeliveryReportRow[],
  ): CustomerDeliverySummary {
    const uniqueCustomers = new Set<string>();
    const deliveredSet = new Set<string>();
    const scheduledSet = new Set<string>();
    const skippedSet = new Set<string>();
    const pausedSet = new Set<string>();
    const cancelledSet = new Set<string>();
    const reschedInSet = new Set<string>();
    const reschedOutSet = new Set<string>();

    let deliveredCount = 0;
    let deliveredLitres = 0;
    let scheduledCount = 0;
    let scheduledLitres = 0;
    let skippedCount = 0;
    let skippedLitres = 0;
    let pausedCount = 0;
    let pausedLitres = 0;
    let cancelledCount = 0;
    let cancelledLitres = 0;
    let rescheduledInCount = 0;
    let rescheduledInLitres = 0;
    let rescheduledOutCount = 0;
    let rescheduledOutLitres = 0;

    for (const r of rows) {
      uniqueCustomers.add(r.customerId);

      if (r.isRescheduledIn) {
        rescheduledInCount += 1;
        rescheduledInLitres += r.quantityLitres;
        reschedInSet.add(r.customerId);
      }

      switch (r.reportStatus) {
        case 'DELIVERED':
          deliveredCount += 1;
          deliveredLitres += r.quantityLitres;
          deliveredSet.add(r.customerId);
          break;
        case 'SCHEDULED':
          scheduledCount += 1;
          scheduledLitres += r.quantityLitres;
          scheduledSet.add(r.customerId);
          break;
        case 'SKIPPED':
          skippedCount += 1;
          skippedLitres += r.quantityLitres;
          skippedSet.add(r.customerId);
          break;
        case 'PAUSED':
          pausedCount += 1;
          pausedLitres += r.quantityLitres;
          pausedSet.add(r.customerId);
          break;
        case 'CANCELLED':
          cancelledCount += 1;
          cancelledLitres += r.quantityLitres;
          cancelledSet.add(r.customerId);
          break;
        case 'RESCHEDULED_OUT':
          rescheduledOutCount += 1;
          rescheduledOutLitres += r.quantityLitres;
          reschedOutSet.add(r.customerId);
          break;
      }
    }

    return {
      totalEvents: rows.length,
      uniqueCustomers: uniqueCustomers.size,
      deliveredCount,
      deliveredCustomers: deliveredSet.size,
      deliveredLitres,
      scheduledCount,
      scheduledCustomers: scheduledSet.size,
      scheduledLitres,
      skippedCount,
      skippedCustomers: skippedSet.size,
      skippedLitres,
      pausedCount,
      pausedCustomers: pausedSet.size,
      pausedLitres,
      cancelledCount,
      cancelledCustomers: cancelledSet.size,
      cancelledLitres,
      rescheduledInCount,
      rescheduledInCustomers: reschedInSet.size,
      rescheduledInLitres,
      rescheduledOutCount,
      rescheduledOutCustomers: reschedOutSet.size,
      rescheduledOutLitres,
    };
  }

  private applyStatusFilter(
    rows: CustomerDeliveryReportRow[],
    status?: ReportStatusFilter,
  ): CustomerDeliveryReportRow[] {
    if (!status || status === 'ALL') return rows;
    if (status === 'RESCHEDULED_IN') {
      return rows.filter((r) => r.isRescheduledIn);
    }
    return rows.filter((r) => r.reportStatus === status);
  }

  private buildMilkReport(
    dates: string[],
    rows: CustomerDeliveryReportRow[],
    summary: CustomerDeliverySummary,
  ) {
    const netRequiredLitres = summary.deliveredLitres + summary.scheduledLitres;
    const plannedBaselineLitres =
      netRequiredLitres +
      summary.skippedLitres +
      summary.pausedLitres +
      summary.cancelledLitres +
      summary.rescheduledOutLitres;

    const activeCustomersSet = new Set<string>();
    for (const r of rows) {
      if (r.reportStatus === 'DELIVERED' || r.reportStatus === 'SCHEDULED') {
        activeCustomersSet.add(r.customerId);
      }
    }

    const dayMap = new Map<
      string,
      {
        activeCustomers: Set<string>;
        deliveredLitres: number;
        remainingLitres: number;
        skippedLitres: number;
        pausedLitres: number;
        cancelledLitres: number;
        rescheduledOutLitres: number;
        rescheduledInLitres: number;
      }
    >();

    for (const d of dates) {
      dayMap.set(d, {
        activeCustomers: new Set<string>(),
        deliveredLitres: 0,
        remainingLitres: 0,
        skippedLitres: 0,
        pausedLitres: 0,
        cancelledLitres: 0,
        rescheduledOutLitres: 0,
        rescheduledInLitres: 0,
      });
    }

    const areaMap = new Map<
      string,
      {
        areaId: string | null;
        areaName: string;
        activeCustomers: Set<string>;
        deliveredLitres: number;
        remainingLitres: number;
        skippedLitres: number;
        pausedLitres: number;
        cancelledLitres: number;
        rescheduledOutLitres: number;
      }
    >();

    for (const r of rows) {
      const dayEntry = dayMap.get(r.date);
      if (dayEntry) {
        if (r.isRescheduledIn) {
          dayEntry.rescheduledInLitres += r.quantityLitres;
        }
        switch (r.reportStatus) {
          case 'DELIVERED':
            dayEntry.deliveredLitres += r.quantityLitres;
            dayEntry.activeCustomers.add(r.customerId);
            break;
          case 'SCHEDULED':
            dayEntry.remainingLitres += r.quantityLitres;
            dayEntry.activeCustomers.add(r.customerId);
            break;
          case 'SKIPPED':
            dayEntry.skippedLitres += r.quantityLitres;
            break;
          case 'PAUSED':
            dayEntry.pausedLitres += r.quantityLitres;
            break;
          case 'CANCELLED':
            dayEntry.cancelledLitres += r.quantityLitres;
            break;
          case 'RESCHEDULED_OUT':
            dayEntry.rescheduledOutLitres += r.quantityLitres;
            break;
        }
      }

      const areaKey = r.areaId ?? `name:${r.areaName}`;
      let areaEntry = areaMap.get(areaKey);
      if (!areaEntry) {
        areaEntry = {
          areaId: r.areaId,
          areaName: r.areaName,
          activeCustomers: new Set<string>(),
          deliveredLitres: 0,
          remainingLitres: 0,
          skippedLitres: 0,
          pausedLitres: 0,
          cancelledLitres: 0,
          rescheduledOutLitres: 0,
        };
        areaMap.set(areaKey, areaEntry);
      }

      switch (r.reportStatus) {
        case 'DELIVERED':
          areaEntry.deliveredLitres += r.quantityLitres;
          areaEntry.activeCustomers.add(r.customerId);
          break;
        case 'SCHEDULED':
          areaEntry.remainingLitres += r.quantityLitres;
          areaEntry.activeCustomers.add(r.customerId);
          break;
        case 'SKIPPED':
          areaEntry.skippedLitres += r.quantityLitres;
          break;
        case 'PAUSED':
          areaEntry.pausedLitres += r.quantityLitres;
          break;
        case 'CANCELLED':
          areaEntry.cancelledLitres += r.quantityLitres;
          break;
        case 'RESCHEDULED_OUT':
          areaEntry.rescheduledOutLitres += r.quantityLitres;
          break;
      }
    }

    const dailyBreakdown: MilkRequirementDailyRow[] = dates.map((d) => {
      const entry = dayMap.get(d)!;
      const net = entry.deliveredLitres + entry.remainingLitres;
      return {
        date: d,
        activeCustomers: entry.activeCustomers.size,
        plannedBaselineLitres:
          net +
          entry.skippedLitres +
          entry.pausedLitres +
          entry.cancelledLitres +
          entry.rescheduledOutLitres,
        netRequiredLitres: net,
        deliveredLitres: entry.deliveredLitres,
        remainingLitres: entry.remainingLitres,
        skippedLitres: entry.skippedLitres,
        pausedLitres: entry.pausedLitres,
        cancelledLitres: entry.cancelledLitres,
        rescheduledOutLitres: entry.rescheduledOutLitres,
        rescheduledInLitres: entry.rescheduledInLitres,
      };
    });

    const areaBreakdown: MilkRequirementAreaRow[] = Array.from(
      areaMap.values(),
    )
      .map((a) => ({
        areaId: a.areaId,
        areaName: a.areaName,
        activeCustomers: a.activeCustomers.size,
        netRequiredLitres: a.deliveredLitres + a.remainingLitres,
        deliveredLitres: a.deliveredLitres,
        remainingLitres: a.remainingLitres,
        skippedLitres: a.skippedLitres,
        pausedLitres: a.pausedLitres,
        cancelledLitres: a.cancelledLitres,
        rescheduledOutLitres: a.rescheduledOutLitres,
      }))
      .sort((a, b) => b.netRequiredLitres - a.netRequiredLitres);

    return {
      summary: {
        plannedBaselineLitres,
        netRequiredLitres,
        deliveredLitres: summary.deliveredLitres,
        remainingLitres: summary.scheduledLitres,
        skippedLitres: summary.skippedLitres,
        pausedLitres: summary.pausedLitres,
        cancelledLitres: summary.cancelledLitres,
        rescheduledOutLitres: summary.rescheduledOutLitres,
        rescheduledInLitres: summary.rescheduledInLitres,
        activeCustomersCount: activeCustomersSet.size,
        deliveredCustomersCount: summary.deliveredCustomers,
        remainingCustomersCount: summary.scheduledCustomers,
        skippedCustomersCount: summary.skippedCustomers,
        pausedCustomersCount: summary.pausedCustomers,
        cancelledCustomersCount: summary.cancelledCustomers,
        rescheduledCustomersCount:
          summary.rescheduledInCustomers + summary.rescheduledOutCustomers,
      },
      dailyBreakdown,
      areaBreakdown,
    };
  }

  async getCustomerDeliveryReport(query: AdminReportsQueryDto) {
    const range = this.resolveRange(query);
    const { rows: allRows, areas } = await this.loadNormalizedEvents(
      range.fromDate,
      range.toDate,
      range.dates,
      query.areaId,
      query.search,
    );
    const summary = this.summarizeCustomerRows(allRows);
    const filteredRows = this.applyStatusFilter(allRows, query.status);

    return {
      period: {
        from: range.fromStr,
        to: range.toStr,
        days: range.dates.length,
      },
      summary,
      rows: filteredRows,
      areas,
    };
  }

  async getMilkRequirementReport(query: AdminReportsQueryDto) {
    const range = this.resolveRange(query);
    const { rows, areas } = await this.loadNormalizedEvents(
      range.fromDate,
      range.toDate,
      range.dates,
      query.areaId,
      query.search,
    );
    const customerSummary = this.summarizeCustomerRows(rows);
    const milkReport = this.buildMilkReport(range.dates, rows, customerSummary);

    return {
      period: {
        from: range.fromStr,
        to: range.toStr,
        days: range.dates.length,
      },
      ...milkReport,
      areas,
    };
  }

  async getCustomerCalendar(
    query: CustomerCalendarQueryDto,
  ): Promise<CustomerCalendarResponse> {
    const todayStr = getTodayISTStr();
    const monthStr = query.month || todayStr.slice(0, 7);
    const [yearNum, monthNum] = monthStr.split('-').map(Number);
    const lastDay = new Date(Date.UTC(yearNum, monthNum, 0)).getUTCDate();
    const fromStr = `${monthStr}-01`;
    const toStr = `${monthStr}-${String(lastDay).padStart(2, '0')}`;
    const fromDate = toUtcDateOnly(fromStr);
    const toDate = toUtcDateOnly(toStr);
    const dates = enumerateDates(fromStr, toStr);

    const [userRecord, loaded] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: query.customerId },
        select: USER_WITH_AREA_SELECT,
      }),
      this.loadNormalizedEvents(fromDate, toDate, dates),
    ]);

    const customerRows = loaded.rows.filter(
      (r) => r.customerId === query.customerId,
    );
    const summary = this.summarizeCustomerRows(customerRows);

    const eventsByDate = new Map<string, CustomerDeliveryReportRow[]>();
    for (const row of customerRows) {
      const list = eventsByDate.get(row.date) ?? [];
      list.push(row);
      eventsByDate.set(row.date, list);
    }

    const statusPriority: Record<CustomerReportRowStatus, number> = {
      DELIVERED: 6,
      SCHEDULED: 5,
      PAUSED: 4,
      SKIPPED: 3,
      CANCELLED: 2,
      RESCHEDULED_OUT: 1,
    };

    let deliveredDays = 0;
    let scheduledDays = 0;
    let skippedDays = 0;
    let pausedDays = 0;
    let cancelledDays = 0;
    let rescheduledDays = 0;

    const days: CustomerCalendarDay[] = dates.map((dateStr, idx) => {
      const dayEvents = eventsByDate.get(dateStr) ?? [];
      let primaryStatus: CustomerReportRowStatus | 'NONE' = 'NONE';
      let hasRescheduledIn = false;
      let totalLitres = 0;

      for (const ev of dayEvents) {
        if (ev.isRescheduledIn) hasRescheduledIn = true;
        if (ev.reportStatus === 'DELIVERED' || ev.reportStatus === 'SCHEDULED') {
          totalLitres += ev.quantityLitres;
        }
        if (
          primaryStatus === 'NONE' ||
          statusPriority[ev.reportStatus] > statusPriority[primaryStatus]
        ) {
          primaryStatus = ev.reportStatus;
        }
      }

      if (totalLitres === 0 && dayEvents.length > 0) {
        totalLitres = dayEvents.reduce((sum, ev) => sum + ev.quantityLitres, 0);
      }

      if (primaryStatus === 'DELIVERED') deliveredDays++;
      else if (primaryStatus === 'SCHEDULED') scheduledDays++;
      else if (primaryStatus === 'SKIPPED') skippedDays++;
      else if (primaryStatus === 'PAUSED') pausedDays++;
      else if (primaryStatus === 'CANCELLED') cancelledDays++;

      if (hasRescheduledIn || primaryStatus === 'RESCHEDULED_OUT') {
        rescheduledDays++;
      }

      return {
        date: dateStr,
        dayOfMonth: idx + 1,
        status: primaryStatus,
        hasRescheduledIn,
        totalLitres,
        events: dayEvents,
      };
    });

    const latestEvent = customerRows[0] ?? null;
    const area = userRecord ? pickUserArea(userRecord) : { areaName: latestEvent?.areaName ?? 'Unassigned Area' };

    return {
      customer: {
        id: query.customerId,
        name: userRecord
          ? buildCustomerDisplayName(userRecord)
          : (latestEvent?.customerName ?? 'Customer'),
        mobile: userRecord?.mobile ?? latestEvent?.customerMobile ?? '',
        areaName: area.areaName,
        planType: latestEvent?.planType ?? null,
        planStatus: latestEvent?.planStatus ?? null,
      },
      month: monthStr,
      period: {
        from: fromStr,
        to: toStr,
        days: dates.length,
      },
      summary: {
        ...summary,
        deliveredDays,
        scheduledDays,
        skippedDays,
        pausedDays,
        cancelledDays,
        rescheduledDays,
        notDeliveredDays: skippedDays + pausedDays + cancelledDays,
      },
      days,
    };
  }

  async getOverview(query: AdminReportsQueryDto) {
    const range = this.resolveRange(query);
    const { rows: allRows, areas } = await this.loadNormalizedEvents(
      range.fromDate,
      range.toDate,
      range.dates,
      query.areaId,
      query.search,
    );
    const customerSummary = this.summarizeCustomerRows(allRows);
    const milkReport = this.buildMilkReport(
      range.dates,
      allRows,
      customerSummary,
    );
    const filteredRows = this.applyStatusFilter(allRows, query.status);

    return {
      period: {
        from: range.fromStr,
        to: range.toStr,
        days: range.dates.length,
      },
      areas,
      customerReport: {
        summary: customerSummary,
        rows: filteredRows,
      },
      milkReport,
    };
  }
}
