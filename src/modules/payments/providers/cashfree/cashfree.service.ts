import {
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';
import {
  CreateProviderPaymentInput,
  IPaymentProvider,
  ProviderCheckoutInstruction,
  ProviderRefundResult,
  ProviderVerificationResult,
} from '../payment-provider.interface';
import { PaymentTransactionStatus } from '../../payments.constants';
import { CashfreeClient } from './cashfree.client';
import {
  CASHFREE_CURRENCY_INR,
  CASHFREE_DEFAULT_RETURN_BASE_URL,
  CASHFREE_EVENT_PAYMENT_FAILED,
  CASHFREE_EVENT_PAYMENT_SUCCESS,
  CASHFREE_EVENT_PAYMENT_USER_DROPPED,
  CASHFREE_EVENT_REFUND_STATUS,
  CASHFREE_MIN_AMOUNT_PAISE,
  CASHFREE_ORDER_STATUS_EXPIRED,
  CASHFREE_ORDER_STATUS_PAID,
  CASHFREE_ORDER_STATUS_TERMINATED,
  CASHFREE_PAYMENT_STATUS_CANCELLED,
  CASHFREE_PAYMENT_STATUS_FAILED,
  CASHFREE_PAYMENT_STATUS_SUCCESS,
  CASHFREE_PAYMENT_STATUS_USER_DROPPED,
  CASHFREE_REFUND_ID_PREFIX,
  CASHFREE_WEBHOOK_PATH,
} from './cashfree.constants';
import {
  CashfreePaymentEntity,
  CashfreeWebhookPayload,
} from './cashfree.types';

export type CashfreeWebhookEventKind = 'ORDER' | 'REFUND' | 'UNKNOWN';

/**
 * Cashfree Payment Gateway implementation of {@link IPaymentProvider}.
 */
@Injectable()
export class CashfreeService implements IPaymentProvider {
  private readonly logger = new Logger(CashfreeService.name);

  constructor(
    private readonly configService: ConfigService,
    private readonly client: CashfreeClient,
  ) {}

  async createPayment(
    input: CreateProviderPaymentInput,
  ): Promise<ProviderCheckoutInstruction> {
    if (
      !Number.isInteger(input.amountPaise) ||
      input.amountPaise < CASHFREE_MIN_AMOUNT_PAISE
    ) {
      throw new InternalServerErrorException('Invalid payment amount');
    }

    const orderAmountRupees = Number((input.amountPaise / 100).toFixed(2));
    const cleanPhone = this.normalizeIndianPhone(input.customerPhone);
    const customerId = this.sanitizeId(`cust_${cleanPhone}`);

    const isSdk = input.channel === 'SDK';
    const orderMeta: { return_url?: string; notify_url: string } = {
      notify_url: this.buildNotifyUrl(),
    };
    if (!isSdk) {
      // Only attach browser return_url for WEB checkouts. Native mobile SDK
      // payments stay inside the app and settle via webhook + verify API.
      orderMeta.return_url = this.buildReturnUrl(input.transactionId);
    }

    const response = await this.client.createOrder({
      order_id: input.transactionId,
      order_amount: orderAmountRupees,
      order_currency: CASHFREE_CURRENCY_INR,
      customer_details: {
        customer_id: customerId,
        customer_name: (input.customerFirstName || 'Customer').slice(0, 100),
        customer_email: input.customerEmail || undefined,
        customer_phone: cleanPhone,
      },
      order_meta: orderMeta,
      order_note: (input.productInfo || 'PuretyFarm Payment').slice(0, 200),
    });

    const sessionId = response.payment_session_id || '';
    const expiresAt = response.order_expiry_time
      ? Date.parse(response.order_expiry_time)
      : undefined;

    if (input.channel === 'SDK') {
      return {
        endpoint: '',
        method: 'SDK',
        fields: {},
        token: sessionId,
        orderToken: sessionId,
        providerOrderId: response.cf_order_id
          ? String(response.cf_order_id)
          : response.order_id,
        expiresAt: Number.isFinite(expiresAt) ? expiresAt : undefined,
      };
    }

    // Hosted checkout: redirect URL carries session token for web checkout.
    const checkoutUrl = this.buildHostedCheckoutUrl(sessionId);

    return {
      endpoint: checkoutUrl,
      method: 'REDIRECT',
      fields: sessionId ? { paymentSessionId: sessionId } : {},
      redirectUrl: checkoutUrl,
      token: sessionId,
      orderToken: sessionId,
      providerOrderId: response.cf_order_id
        ? String(response.cf_order_id)
        : response.order_id,
      expiresAt: Number.isFinite(expiresAt) ? expiresAt : undefined,
    };
  }

  /**
   * Verifies a Cashfree order by querying the server-to-server Order Status API.
   * Never trusts an unverified client payload as proof of payment.
   */
  async verifyPayment(
    payload: Record<string, unknown>,
  ): Promise<ProviderVerificationResult> {
    const transactionId =
      this.extractString(payload, 'order_id') ||
      this.extractString(payload, 'transactionId') ||
      this.extractString(payload, 'merchantOrderId');

    if (!transactionId) {
      return {
        signatureValid: false,
        transactionId: null,
        providerPaymentId: null,
        amountPaise: null,
        status: null,
        rawStatus: null,
        failureCode: 'PAYMENT_TRANSACTION_ID_MISSING',
        failureMessage: 'Transaction id missing from Cashfree verification payload',
        sanitisedPayload: {},
      };
    }

    return this.verifyOrderFromApi(transactionId);
  }

  async verifyOrderFromApi(
    transactionId: string,
  ): Promise<ProviderVerificationResult> {
    const [order, payments] = await Promise.all([
      this.client.getOrder(transactionId),
      this.client.getOrderPayments(transactionId).catch(() => []),
    ]);

    const latestPayment = this.pickBestPayment(payments);
    const amountRupees =
      typeof latestPayment?.payment_amount === 'number'
        ? latestPayment.payment_amount
        : typeof order.order_amount === 'number'
          ? order.order_amount
          : null;
    const amountPaise =
      amountRupees !== null ? Math.round(amountRupees * 100) : null;

    const status = this.mapOrderAndPaymentStatus(
      order.order_status,
      latestPayment?.payment_status,
    );

    return {
      signatureValid: true,
      transactionId: order.order_id || transactionId,
      providerPaymentId: latestPayment?.cf_payment_id
        ? String(latestPayment.cf_payment_id)
        : order.cf_order_id
          ? String(order.cf_order_id)
          : null,
      amountPaise,
      status,
      rawStatus: latestPayment?.payment_status || order.order_status || null,
      failureCode: latestPayment?.error_details?.error_code || null,
      failureMessage:
        latestPayment?.error_details?.error_description ||
        latestPayment?.payment_message ||
        null,
      sanitisedPayload: {
        provider: 'CASHFREE',
        orderId: order.order_id,
        cfOrderId: order.cf_order_id ? String(order.cf_order_id) : null,
        orderStatus: order.order_status,
        paymentStatus: latestPayment?.payment_status ?? null,
        cfPaymentId: latestPayment?.cf_payment_id
          ? String(latestPayment.cf_payment_id)
          : null,
        bankReference: latestPayment?.bank_reference ?? null,
      },
    };
  }

  async refundPayment(input: {
    transactionId: string;
    providerPaymentId: string;
    amountPaise: number;
    reason: string;
  }): Promise<ProviderRefundResult> {
    const refundId = `${CASHFREE_REFUND_ID_PREFIX}_${input.transactionId}_${Date.now()}`.slice(
      0,
      40,
    );
    const refundAmount = Number((input.amountPaise / 100).toFixed(2));

    const res = await this.client.createRefund(input.transactionId, {
      refund_amount: refundAmount,
      refund_id: refundId,
      refund_note: (input.reason || 'PuretyFarm Refund').slice(0, 100),
    });

    const status = (res.refund_status || '').toUpperCase();
    const accepted = status === 'SUCCESS' || status === 'PENDING' || !status;

    return {
      accepted,
      providerRefundId: res.cf_refund_id
        ? String(res.cf_refund_id)
        : res.refund_id || refundId,
      message: res.status_description || res.refund_status || null,
    };
  }

  /**
   * Verifies Cashfree webhook HMAC-SHA256 signature:
   * base64(HMAC_SHA256(timestamp + rawBody, CASHFREE_SECRET_KEY))
   */
  verifyWebhookSignature(
    signatureHeader: string | undefined,
    timestampHeader: string | undefined,
    rawBody: string | Buffer,
  ): boolean {
    if (!signatureHeader || !timestampHeader) {
      return false;
    }

    const secret = this.configService.get<string>('CASHFREE_SECRET_KEY')?.trim();
    if (!secret) {
      this.logger.error('CASHFREE_SECRET_KEY is missing during webhook verification');
      return false;
    }

    const payload = `${timestampHeader}${rawBody.toString('utf8')}`;
    const expected = createHmac('sha256', secret)
      .update(payload)
      .digest('base64');

    const a = Buffer.from(signatureHeader.trim());
    const b = Buffer.from(expected);
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  interpretWebhookEvent(payload: CashfreeWebhookPayload): {
    kind: CashfreeWebhookEventKind;
    event: string | null;
    transactionId: string | null;
  } {
    const event = typeof payload.type === 'string' ? payload.type : null;
    const transactionId =
      payload.data?.order?.order_id ||
      payload.data?.payment?.order_id ||
      payload.data?.refund?.order_id ||
      null;

    if (
      event === CASHFREE_EVENT_PAYMENT_SUCCESS ||
      event === CASHFREE_EVENT_PAYMENT_FAILED ||
      event === CASHFREE_EVENT_PAYMENT_USER_DROPPED
    ) {
      return { kind: 'ORDER', event, transactionId };
    }
    if (event === CASHFREE_EVENT_REFUND_STATUS) {
      return { kind: 'REFUND', event, transactionId };
    }
    return { kind: 'UNKNOWN', event, transactionId };
  }

  private mapOrderAndPaymentStatus(
    orderStatus?: string,
    paymentStatus?: string,
  ): PaymentTransactionStatus {
    const oStatus = (orderStatus || '').toUpperCase();
    const pStatus = (paymentStatus || '').toUpperCase();

    if (
      oStatus === CASHFREE_ORDER_STATUS_PAID ||
      pStatus === CASHFREE_PAYMENT_STATUS_SUCCESS
    ) {
      return PaymentTransactionStatus.SUCCESS;
    }
    if (oStatus === CASHFREE_ORDER_STATUS_EXPIRED) {
      return PaymentTransactionStatus.EXPIRED;
    }
    if (oStatus === CASHFREE_ORDER_STATUS_TERMINATED) {
      return PaymentTransactionStatus.CANCELLED;
    }
    if (
      pStatus === CASHFREE_PAYMENT_STATUS_USER_DROPPED ||
      pStatus === CASHFREE_PAYMENT_STATUS_CANCELLED
    ) {
      return PaymentTransactionStatus.CANCELLED;
    }
    if (pStatus === CASHFREE_PAYMENT_STATUS_FAILED) {
      return PaymentTransactionStatus.FAILED;
    }
    return PaymentTransactionStatus.PENDING;
  }

  private pickBestPayment(
    payments: CashfreePaymentEntity[],
  ): CashfreePaymentEntity | null {
    if (!payments.length) return null;
    const succeeded = payments.find(
      (p) => (p.payment_status || '').toUpperCase() === CASHFREE_PAYMENT_STATUS_SUCCESS,
    );
    return succeeded || payments[0];
  }

  private resolveFrontendOrigin(): string {
    const explicit =
      this.configService.get<string>('PAYMENT_RETURN_BASE_URL') ||
      this.configService.get<string>('APP_PUBLIC_URL');
    if (explicit?.trim()) return explicit.trim().replace(/\/+$/, '');

    const resultUrl = this.configService
      .get<string>('PAYMENT_RESULT_REDIRECT_URL')
      ?.trim();
    if (resultUrl) {
      try {
        return new URL(resultUrl).origin;
      } catch {
        // fall through to default
      }
    }

    return CASHFREE_DEFAULT_RETURN_BASE_URL;
  }

  private buildReturnUrl(transactionId: string): string {
    const resultUrl = this.configService
      .get<string>('PAYMENT_RESULT_REDIRECT_URL')
      ?.trim();
    if (resultUrl) {
      try {
        const parsed = new URL(resultUrl);
        parsed.searchParams.set('transactionId', transactionId);
        return parsed.toString();
      } catch {
        // fall through to origin-based URL
      }
    }
    const base = this.resolveFrontendOrigin();
    return `${base}/payment/result?transactionId=${encodeURIComponent(transactionId)}`;
  }

  private buildNotifyUrl(): string {
    const explicit = this.configService.get<string>('CASHFREE_WEBHOOK_URL')?.trim();
    if (explicit) return explicit;
    const apiBase = (
      this.configService.get<string>('PUBLIC_API_BASE_URL') ||
      this.configService.get<string>('API_PUBLIC_URL') ||
      'https://api.puretyfarm.in'
    ).replace(/\/+$/, '');
    return `${apiBase}${CASHFREE_WEBHOOK_PATH}`;
  }

  private buildHostedCheckoutUrl(paymentSessionId: string): string {
    const returnBase = this.resolveFrontendOrigin();
    const mode =
      this.client.environment === 'PRODUCTION' ? 'production' : 'sandbox';
    return `${returnBase}/payment/cashfree?sessionId=${encodeURIComponent(paymentSessionId)}&mode=${mode}`;
  }

  private normalizeIndianPhone(raw: string): string {
    const digits = (raw || '').replace(/\D/g, '');
    if (digits.length >= 10) return digits.slice(-10);
    return '9999999999';
  }

  private sanitizeId(raw: string): string {
    return raw.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 50) || 'cust_default';
  }

  private extractString(
    obj: Record<string, unknown>,
    key: string,
  ): string | null {
    const val = obj[key];
    return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
  }
}
