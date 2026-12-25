import { IsBoolean, IsIn } from 'class-validator';

/** Days of milk an admin may approve while the wallet is short. */
export const CREDIT_DAYS_OPTIONS = [2, 3];

export class ApproveCreditDaysDto {
  @IsIn(CREDIT_DAYS_OPTIONS, { message: 'days must be 2 or 3' })
  days: number;
}

export class SetAutoRenewDto {
  @IsBoolean({ message: 'autoRenew must be true or false' })
  autoRenew: boolean;
}
