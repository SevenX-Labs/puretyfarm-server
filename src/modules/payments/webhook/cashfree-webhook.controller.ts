import {
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  Req,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { CashfreeWebhookService } from './cashfree-webhook.service';
import type { CashfreeWebhookPayload } from '../providers/cashfree/cashfree.types';

/**
 * Public Cashfree webhook endpoint registered in the Cashfree dashboard:
 * POST https://api.puretyfarm.in/api/v1/webhooks/cashfree
 */
@Controller(['api/v1/webhooks', 'webhooks'])
export class CashfreeWebhookController {
  constructor(private readonly webhookService: CashfreeWebhookService) {}

  @Post('cashfree')
  @HttpCode(HttpStatus.OK)
  async handleCashfreeWebhook(
    @Headers('x-webhook-signature') signature: string | undefined,
    @Headers('x-webhook-timestamp') timestamp: string | undefined,
    @Req() req: RawBodyRequest<Request>,
    @Body() payload: CashfreeWebhookPayload,
  ) {
    return this.webhookService.handle(
      signature,
      timestamp,
      req.rawBody,
      payload ?? {},
    );
  }
}
