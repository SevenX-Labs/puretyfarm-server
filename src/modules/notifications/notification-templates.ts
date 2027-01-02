export type NotificationChannelId = 'important' | 'quiet';

export type CustomerNotificationType =
  | 'delivery'
  | 'topup'
  | 'wallet-low'
  | 'subscription';

export interface NotificationMessage {
  eventNumber: number;
  type: CustomerNotificationType;
  channelId: NotificationChannelId;
  title: string;
  body: string;
  screen: string;
}

export function formatRupees(paise: number): string {
  const safe = Number.isFinite(paise) ? Math.abs(paise) : 0;
  const rupees = safe / 100;
  return Number.isInteger(rupees) ? String(rupees) : rupees.toFixed(2);
}

/**
 * Normalizes an optional admin note/remark so empty strings, whitespace,
 * "undefined", or "null" are never rendered in customer-facing push text.
 */
export function cleanOptionalText(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === 'undefined' || lower === 'null') return null;
  return trimmed;
}

export function appendOptionalText(
  base: string,
  prefix: string,
  raw?: string | null,
): string {
  const clean = cleanOptionalText(raw);
  if (!clean) return base;
  return `${base} ${prefix}${clean}`;
}

export function formatRequestTypeLabel(requestType?: string | null): string {
  switch ((requestType || '').toUpperCase()) {
    case 'PAUSE':
      return 'pause';
    case 'RESUME':
      return 'resume';
    case 'CHANGE_QUANTITY':
      return 'quantity change';
    case 'CHANGE_FREQUENCY':
      return 'schedule/frequency change';
    case 'CHANGE_PLAN':
      return 'plan change';
    case 'SKIP':
      return 'skip';
    case 'RESCHEDULE':
      return 'reschedule';
    default:
      return 'plan change';
  }
}

export function formatPlanTypeLabel(planType?: string | null): string {
  switch ((planType || '').toUpperCase()) {
    case 'MONTHLY':
      return 'Monthly';
    case 'SEVEN_DAY_TRIAL':
      return '7-Day Trial';
    case 'BUY_ONCE':
      return 'Buy Once';
    default:
      return 'milk';
  }
}

export function buildDeliverySettledMessage(input: {
  outcome: 'SETTLED' | 'DELIVERED_PREPAID' | 'INSUFFICIENT_BALANCE';
  date?: string | null;
  amountPaise?: number | null;
  shortfallPaise?: number | null;
}): NotificationMessage {
  const dateLabel = input.date ? ` for ${input.date}` : '';
  if (input.outcome === 'SETTLED') {
    const amountText =
      typeof input.amountPaise === 'number' && input.amountPaise > 0
        ? ` ₹${formatRupees(input.amountPaise)} debited from wallet.`
        : '';
    return {
      eventNumber: 1,
      type: 'delivery',
      channelId: 'quiet',
      title: 'Milk Delivered',
      body: `Your delivery${dateLabel} is complete.${amountText}`,
      screen: '/(tabs)/orders',
    };
  }
  if (input.outcome === 'DELIVERED_PREPAID') {
    return {
      eventNumber: 2,
      type: 'delivery',
      channelId: 'quiet',
      title: 'Milk Delivered',
      body: `Your prepaid milk delivery${dateLabel} has been delivered.`,
      screen: '/(tabs)/orders',
    };
  }
  const shortfall =
    typeof input.shortfallPaise === 'number' && input.shortfallPaise > 0
      ? ` ₹${formatRupees(input.shortfallPaise)} is due —`
      : '';
  return {
    eventNumber: 3,
    type: 'wallet-low',
    channelId: 'important',
    title: 'Delivery Complete — Balance Short',
    body: `Delivered${dateLabel}.${shortfall} please recharge your wallet.`,
    screen: '/(tabs)/wallet',
  };
}

export function buildAdminSkipMessage(
  date: string,
  note?: string | null,
): NotificationMessage {
  return {
    eventNumber: 5,
    type: 'subscription',
    channelId: 'important',
    title: 'Delivery Skipped',
    body: appendOptionalText(
      `Our team skipped your ${date} delivery.`,
      '',
      note,
    ),
    screen: '/manage-subscription',
  };
}

export function buildAdminRescheduleMessage(
  fromDate: string,
  toDate: string,
  note?: string | null,
): NotificationMessage {
  return {
    eventNumber: 6,
    type: 'subscription',
    channelId: 'important',
    title: 'Delivery Rescheduled',
    body: appendOptionalText(
      `Your delivery moved from ${fromDate} to ${toDate}.`,
      '',
      note,
    ),
    screen: '/manage-subscription',
  };
}

export function buildOnlinePaymentCreditedMessage(input: {
  amountPaise: number;
  purpose: 'WALLET_TOPUP' | 'ORDER';
  duesSettledCount?: number;
  planAutoConfirmed?: boolean;
}): NotificationMessage {
  const parts: string[] = [];
  if (input.purpose === 'ORDER') {
    parts.push(`Your ₹${formatRupees(input.amountPaise)} order payment is confirmed.`);
  } else {
    parts.push(`₹${formatRupees(input.amountPaise)} added to your PuretyFarm wallet.`);
  }
  const dues = input.duesSettledCount ?? 0;
  if (dues > 0) {
    parts.push(
      `${dues} pending ${dues === 1 ? 'delivery due was' : 'delivery dues were'} settled.`,
    );
  }
  if (input.planAutoConfirmed) {
    parts.push('Your milk plan has been confirmed.');
  }
  return {
    eventNumber: 8,
    type: 'topup',
    channelId: 'important',
    title: input.purpose === 'ORDER' ? 'Payment Successful' : 'Wallet Credited',
    body: parts.join(' '),
    screen:
      input.planAutoConfirmed
        ? '/manage-subscription'
        : input.purpose === 'ORDER'
          ? '/(tabs)/orders'
          : '/(tabs)/wallet',
  };
}

export function buildPaymentFailedMessage(
  amountPaise: number,
): NotificationMessage {
  return {
    eventNumber: 9,
    type: 'wallet-low',
    channelId: 'important',
    title: 'Payment Failed',
    body: `Your ₹${formatRupees(amountPaise)} payment was not completed. If money was deducted, please check with your bank or contact us.`,
    screen: '/(tabs)/wallet',
  };
}

export function buildCreditRequestApprovedMessage(
  amountPaise: number,
): NotificationMessage {
  return {
    eventNumber: 10,
    type: 'topup',
    channelId: 'important',
    title: 'Top-Up Approved',
    body: `Your ₹${formatRupees(amountPaise)} wallet request is approved and added to your balance.`,
    screen: '/(tabs)/wallet',
  };
}

export function buildWalletRequestRejectedMessage(
  amountPaise: number,
  note?: string | null,
): NotificationMessage {
  return {
    eventNumber: 11,
    type: 'wallet-low',
    channelId: 'important',
    title: 'Wallet Request Rejected',
    body: appendOptionalText(
      `Your ₹${formatRupees(amountPaise)} wallet request was rejected.`,
      'Reason: ',
      note,
    ),
    screen: '/(tabs)/wallet',
  };
}

export function buildCashRequestCancelledMessage(
  amountPaise: number,
  note?: string | null,
): NotificationMessage {
  return {
    eventNumber: 11,
    type: 'wallet-low',
    channelId: 'important',
    title: 'Cash Request Cancelled',
    body: appendOptionalText(
      `Your ₹${formatRupees(amountPaise)} cash collection request was cancelled. No amount was credited.`,
      'Reason: ',
      note,
    ),
    screen: '/(tabs)/wallet',
  };
}

export function buildManualCreditMessage(
  amountPaise: number,
  remark?: string | null,
): NotificationMessage {
  return {
    eventNumber: 12,
    type: 'topup',
    channelId: 'important',
    title: 'Wallet Credited',
    body: appendOptionalText(
      `₹${formatRupees(amountPaise)} credited to your wallet.`,
      '',
      remark,
    ),
    screen: '/(tabs)/wallet',
  };
}

export function buildManualDebitMessage(
  amountPaise: number,
  remark?: string | null,
): NotificationMessage {
  return {
    eventNumber: 13,
    type: 'wallet-low',
    channelId: 'important',
    title: 'Wallet Debited',
    body: appendOptionalText(
      `₹${formatRupees(amountPaise)} debited from your wallet.`,
      '',
      remark,
    ),
    screen: '/(tabs)/wallet',
  };
}

export function buildLowBalanceMessage(
  shortfallPaise: number,
): NotificationMessage {
  return {
    eventNumber: 14,
    type: 'wallet-low',
    channelId: 'important',
    title: 'Low Wallet Balance',
    body: `Balance is low for tomorrow's milk. Please add ₹${formatRupees(shortfallPaise)} before delivery.`,
    screen: '/wallet-topup',
  };
}

export function buildChangeRequestApprovedMessage(
  requestType?: string | null,
): NotificationMessage {
  return {
    eventNumber: 17,
    type: 'subscription',
    channelId: 'important',
    title: 'Request Approved',
    body: `Your ${formatRequestTypeLabel(requestType)} request has been approved and applied to your plan.`,
    screen: '/manage-subscription',
  };
}

export function buildChangeRequestRejectedMessage(
  requestType?: string | null,
  note?: string | null,
): NotificationMessage {
  return {
    eventNumber: 18,
    type: 'subscription',
    channelId: 'important',
    title: 'Request Rejected',
    body: appendOptionalText(
      `Your ${formatRequestTypeLabel(requestType)} request was rejected.`,
      'Reason: ',
      note,
    ),
    screen: '/manage-subscription',
  };
}

export function buildSubscriptionApprovedMessage(
  planType: string | null | undefined,
  startDate: string,
): NotificationMessage {
  return {
    eventNumber: 19,
    type: 'subscription',
    channelId: 'important',
    title: 'Subscription Approved',
    body: `Your ${formatPlanTypeLabel(planType)} plan is active! First delivery starts on ${startDate}.`,
    screen: '/manage-subscription',
  };
}

export function buildSubscriptionRenewedMessage(
  endDate: string,
): NotificationMessage {
  return {
    eventNumber: 20,
    type: 'subscription',
    channelId: 'quiet',
    title: 'Plan Auto-Renewed',
    body: `Your monthly plan renewed through ${endDate}.`,
    screen: '/manage-subscription',
  };
}

export function buildVipActivatedMessage(
  cashbackPaise: number,
): NotificationMessage {
  return {
    eventNumber: 25,
    type: 'subscription',
    channelId: 'important',
    title: 'VIP Activated!',
    body:
      cashbackPaise > 0
        ? `Welcome to VIP! ₹${formatRupees(cashbackPaise)} cashback has been added to your wallet.`
        : 'Welcome to VIP! Your membership is now active.',
    screen: '/vip/status',
  };
}

export const PUSH_ALLOWED_ORDER_STATUSES = [
  'OUT_FOR_DELIVERY',
  'CANCELLED',
  'FAILED',
] as const;
export type PushAllowedOrderStatus =
  (typeof PUSH_ALLOWED_ORDER_STATUSES)[number];

export function buildOrderStatusMessage(input: {
  status: PushAllowedOrderStatus;
  orderNumber?: string;
  count?: number;
}): NotificationMessage {
  const count = input.count ?? 1;
  const label =
    input.status === 'OUT_FOR_DELIVERY'
      ? 'Out for Delivery'
      : input.status === 'CANCELLED'
        ? 'Cancelled'
        : 'Failed';
  const verbPhrase =
    input.status === 'OUT_FOR_DELIVERY'
      ? 'out for delivery'
      : input.status === 'CANCELLED'
        ? 'cancelled'
        : 'failed';

  if (count > 1) {
    return {
      eventNumber: 28,
      type: 'delivery',
      channelId: 'important',
      title: `Orders ${label}`,
      body: `${count} orders are now ${verbPhrase}.`,
      screen: '/(tabs)/orders',
    };
  }
  const ref = input.orderNumber ? `Order #${input.orderNumber}` : 'Your order';
  return {
    eventNumber: 28,
    type: 'delivery',
    channelId: 'important',
    title: `Order ${label}`,
    body: `${ref} is now ${verbPhrase}.`,
    screen: '/(tabs)/orders',
  };
}
