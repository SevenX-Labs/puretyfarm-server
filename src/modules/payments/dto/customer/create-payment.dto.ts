import { IsEnum, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';
import { PaymentChannel, PaymentMethod } from '../../payments.constants';

/**
 * Starts a wallet top-up.
 *
 * Deliberately minimal. The customer supplies ONLY how much and how they wish
 * to pay. Everything financially meaningful — the payable amount sent to the
 * gateway, the transaction id, the payment status, the wallet balance and whether
 * the credit is approved — is derived server-side.
 *
 * `userId`, `status`, `adminId`, `walletBalance` and `refundStatus` are absent
 * on purpose: the global ValidationPipe runs with `whitelist: true`, so any
 * such field a client sends is stripped before this object is constructed.
 */
export class CreatePaymentDto {
  /** Top-up amount in INTEGER PAISE (₹1 = 100). The minimum and the wallet balance ceiling are checked in the service; @Max only guards the INT4 column. */
  @IsInt({ message: 'amount must be an integer (paise)' })
  @Min(1, { message: 'amount must be greater than 0' })
  @Max(2_147_483_647, { message: 'amount exceeds maximum allowed' })
  amount: number;

  /** ONLINE routes through PhonePe; CASH creates a cash collection. */
  @IsEnum(PaymentMethod, {
    message: `paymentMethod must be one of: ${Object.values(PaymentMethod).join(', ')}`,
  })
  paymentMethod: PaymentMethod;

  /** Optional checkout channel: WEB (hosted redirect, default) or SDK (native mobile order token). */
  @IsOptional()
  @IsEnum(PaymentChannel, {
    message: `channel must be one of: ${Object.values(PaymentChannel).join(', ')}`,
  })
  channel?: PaymentChannel;

  /** Optional plan quote id when this payment is funding a subscription plan. */
  @IsOptional()
  @IsString({ message: 'quoteId must be a string' })
  quoteId?: string;
}
