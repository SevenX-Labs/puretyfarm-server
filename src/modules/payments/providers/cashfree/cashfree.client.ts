import {
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  CASHFREE_DEFAULT_API_VERSION,
  CASHFREE_PRODUCTION_BASE_URL,
  CASHFREE_SANDBOX_BASE_URL,
} from './cashfree.constants';
import {
  CashfreeCreateOrderRequest,
  CashfreeCreateRefundRequest,
  CashfreeOrderResponse,
  CashfreePaymentEntity,
  CashfreeRefundResponse,
} from './cashfree.types';

/**
 * Low-level HTTP client for Cashfree Payment Gateway REST APIs.
 * Owns credentials, environment base URL, and header injection.
 */
@Injectable()
export class CashfreeClient {
  private readonly logger = new Logger(CashfreeClient.name);

  constructor(private readonly configService: ConfigService) {}

  get appId(): string {
    const val = this.configService.get<string>('CASHFREE_APP_ID')?.trim();
    if (!val) {
      throw new InternalServerErrorException('CASHFREE_APP_ID is not configured');
    }
    return val;
  }

  get secretKey(): string {
    const val = this.configService.get<string>('CASHFREE_SECRET_KEY')?.trim();
    if (!val) {
      throw new InternalServerErrorException(
        'CASHFREE_SECRET_KEY is not configured',
      );
    }
    return val;
  }

  get apiVersion(): string {
    return (
      this.configService.get<string>('CASHFREE_API_VERSION')?.trim() ||
      CASHFREE_DEFAULT_API_VERSION
    );
  }

  get environment(): 'SANDBOX' | 'PRODUCTION' {
    const raw = (
      this.configService.get<string>('CASHFREE_ENV') || 'SANDBOX'
    )
      .trim()
      .toUpperCase();
    return raw === 'PRODUCTION' ? 'PRODUCTION' : 'SANDBOX';
  }

  get baseUrl(): string {
    return this.environment === 'PRODUCTION'
      ? CASHFREE_PRODUCTION_BASE_URL
      : CASHFREE_SANDBOX_BASE_URL;
  }

  private buildHeaders(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'x-api-version': this.apiVersion,
      'x-client-id': this.appId,
      'x-client-secret': this.secretKey,
    };
  }

  private async request<T>(
    path: string,
    init: { method: 'GET' | 'POST'; body?: unknown },
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const res = await fetch(url, {
      method: init.method,
      headers: this.buildHeaders(),
      body: init.body ? JSON.stringify(init.body) : undefined,
    });

    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }

    if (!res.ok) {
      const message =
        parsed &&
        typeof parsed === 'object' &&
        'message' in parsed &&
        typeof (parsed as { message?: unknown }).message === 'string'
          ? (parsed as { message: string }).message
          : `Cashfree API failed with status ${res.status}`;
      this.logger.error(
        `Cashfree ${init.method} ${path} failed status=${res.status} message=${message}`,
      );
      throw new InternalServerErrorException(message);
    }

    return parsed as T;
  }

  async createOrder(
    payload: CashfreeCreateOrderRequest,
  ): Promise<CashfreeOrderResponse> {
    return this.request<CashfreeOrderResponse>('/orders', {
      method: 'POST',
      body: payload,
    });
  }

  async getOrder(orderId: string): Promise<CashfreeOrderResponse> {
    return this.request<CashfreeOrderResponse>(
      `/orders/${encodeURIComponent(orderId)}`,
      { method: 'GET' },
    );
  }

  async getOrderPayments(orderId: string): Promise<CashfreePaymentEntity[]> {
    const res = await this.request<CashfreePaymentEntity[]>(
      `/orders/${encodeURIComponent(orderId)}/payments`,
      { method: 'GET' },
    );
    return Array.isArray(res) ? res : [];
  }

  async createRefund(
    orderId: string,
    payload: CashfreeCreateRefundRequest,
  ): Promise<CashfreeRefundResponse> {
    return this.request<CashfreeRefundResponse>(
      `/orders/${encodeURIComponent(orderId)}/refunds`,
      {
        method: 'POST',
        body: payload,
      },
    );
  }
}
