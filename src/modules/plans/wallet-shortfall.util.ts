import { toIsoDateString } from '../../common/utils/ist-date.util';

/** Order statuses that still have a delivery ahead of them. */
const UPCOMING_ORDER_STATUSES = [
  'CONFIRMED',
  'PROCESSING',
  'OUT_FOR_DELIVERY',
];

export interface WalletShortfall {
  /** YYYY-MM-DD of the next delivery the wallet cannot cover. */
  nextDeliveryDate: string;
  nextDeliveryPaise: number;
  /** Charges for milk already delivered but not yet paid. */
  outstandingPaise: number;
  walletBalancePaise: number;
  /** Cost of a full 30-day cycle at the customer's own price and quantity. */
  monthlyPaise: number;
  /** What to add to clear dues and hold a full month's amount. */
  shortfallPaise: number;
  /** Last delivery date an admin has approved on credit, if any. */
  creditApprovedUntil: string | null;
  /** True when that approval covers the next delivery. */
  creditApproved: boolean;
}

/**
 * Raised when the wallet cannot pay the outstanding dues plus the next
 * delivery; null otherwise, or when no delivery is coming up. The amount asked
 * for is a whole month's, so the customer recharges once per cycle.
 */
export function computeWalletShortfall(input: {
  orders: Array<{
    status: string;
    settlementStatus: string | null;
    totalPaise: number;
    deliveryDate: Date | null;
    sellingPricePerLitrePaise: number | null;
    deliveryFeePaise: number;
  }>;
  /** Size of one 30-day cycle at the plan's current frequency and quantity. */
  cycle: { deliveries: number; litres: number };
  walletBalancePaise: number;
  creditApprovedUntil: Date | null | undefined;
  /** Today in IST, date-only. */
  today: Date;
}): WalletShortfall | null {
  const next = input.orders
    .filter(
      (o) =>
        o.deliveryDate &&
        o.deliveryDate.getTime() >= input.today.getTime() &&
        o.settlementStatus === 'PENDING' &&
        UPCOMING_ORDER_STATUSES.includes(o.status),
    )
    .sort((a, b) => a.deliveryDate!.getTime() - b.deliveryDate!.getTime())[0];
  if (!next) return null;

  const outstandingPaise = input.orders
    .filter((o) => o.settlementStatus === 'OUTSTANDING')
    .reduce((sum, o) => sum + o.totalPaise, 0);
  if (input.walletBalancePaise >= outstandingPaise + next.totalPaise) {
    return null;
  }

  const monthlyPaise =
    next.sellingPricePerLitrePaise != null
      ? input.cycle.litres * next.sellingPricePerLitrePaise +
        input.cycle.deliveries * next.deliveryFeePaise
      : input.cycle.deliveries * next.totalPaise;
  // Never less than what is due right now (one delivery can exceed the plan).
  const shortfallPaise =
    outstandingPaise +
    Math.max(monthlyPaise, next.totalPaise) -
    input.walletBalancePaise;

  const until = input.creditApprovedUntil ?? null;
  return {
    nextDeliveryDate: toIsoDateString(next.deliveryDate!),
    nextDeliveryPaise: next.totalPaise,
    outstandingPaise,
    walletBalancePaise: input.walletBalancePaise,
    monthlyPaise,
    shortfallPaise,
    creditApprovedUntil: until ? toIsoDateString(until) : null,
    creditApproved:
      until !== null && until.getTime() >= next.deliveryDate!.getTime(),
  };
}
