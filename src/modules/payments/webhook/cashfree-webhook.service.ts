import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { CashfreeService } from '../providers/cashfree/cashfree.service';
import { CashfreeWebhookPayload } from '../providers/cashfree/cashfree.types';
import { PaymentsService } from '../payments.service';
import type { AppliedOutcome } from '../payments.service';

export interface CashfreeWebhookResult {
  received: true;
  outcome: AppliedOutcome['outcome'] | 'IGNORED';
  status: string;
  transactionId: string | null;
}

/**
 * Processes Cashfree Payment Gateway webhooks.
 *
 * Security model:
 *   1. Verifies `x-webhook-signature` + `x-webhook-timestamp` HMAC-SHA256
 *      against the exact raw request body bytes.
 *   2. Re-queries Cashfree's server-to-server Order Status API as the source
 *      of truth before settling any payment.
 */
@Injectable()
export class CashfreeWebhookService {
  private readonly logger = new Logger(CashfreeWebhookService.name);

  constructor(
    private readonly provider: CashfreeService,
    private readonly paymentsService: PaymentsService,
  ) {}

  async handle(
    signatureHeader: string | undefined,
    timestampHeader: string | undefined,
    rawBody: Buffer | string | undefined,
    payload: CashfreeWebhookPayload,
  ): Promise<CashfreeWebhookResult> {
    const bodyToVerify =
      rawBody !== undefined ? rawBody : JSON.stringify(payload ?? {});

    if (
      !this.provider.verifyWebhookSignature(
        signatureHeader,
        timestampHeader,
        bodyToVerify,
      )
    ) {
      this.logger.warn('Rejected Cashfree webhook with invalid HMAC signature');
      throw new ForbiddenException({
        error: 'PAYMENT_SIGNATURE_INVALID',
        message: 'Cashfree webhook signature verification failed',
      });
    }

    const { kind, event, transactionId } =
      this.provider.interpretWebhookEvent(payload ?? {});

    this.logger.log(
      `Cashfree webhook received event=${event ?? 'unknown'} kind=${kind} transactionId=${transactionId ?? 'unknown'}`,
    );

    if (kind === 'UNKNOWN') {
      return {
        received: true,
        outcome: 'IGNORED',
        status: event ?? 'UNKNOWN',
        transactionId,
      };
    }

    if (!transactionId) {
      throw new BadRequestException({
        error: 'PAYMENT_TRANSACTION_ID_MISSING',
        message: 'Transaction id missing from Cashfree webhook payload',
      });
    }

    const verification = await this.provider.verifyOrderFromApi(transactionId);
    const applied = await this.paymentsService.applyVerifiedOutcome(
      verification,
      'WEBHOOK',
    );

    return {
      received: true,
      outcome: applied.outcome,
      status: applied.status,
      transactionId,
    };
  }
}
