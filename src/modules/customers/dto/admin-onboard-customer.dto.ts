import {
  IsBoolean,
  IsEmail,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { Gender, MembershipType } from '@prisma/client';
import {
  DeliveryFrequency,
  QuantityMode,
} from '../../plans/plans.constants';

export class AdminOnboardAddressDto {
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  houseNumber: string;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  buildingName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  streetName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  landmark?: string;

  @IsUUID()
  stateId: string;

  @IsUUID()
  cityId: string;

  @IsUUID()
  areaId: string;

  @IsOptional()
  @IsString()
  @MaxLength(12)
  pincode?: string;
}

export class AdminOnboardPlanDto {
  @IsEnum(['BUY_ONCE', 'SEVEN_DAY_TRIAL', 'MONTHLY', 'VIP'])
  planType: 'BUY_ONCE' | 'SEVEN_DAY_TRIAL' | 'MONTHLY' | 'VIP';

  @IsOptional()
  @IsUUID()
  vipPlanId?: string;

  @IsOptional()
  @IsEnum(DeliveryFrequency)
  frequency?: DeliveryFrequency;

  @IsOptional()
  @IsEnum(QuantityMode)
  quantityMode?: QuantityMode;

  @IsOptional()
  @IsInt()
  @Min(1)
  quantity?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  quantityA?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  quantityB?: number;

  @IsEnum(['WALLET', 'CASH'])
  paymentMethod: 'WALLET' | 'CASH';

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'firstDeliveryDate must be in YYYY-MM-DD format',
  })
  firstDeliveryDate?: string;

  @IsOptional()
  @IsBoolean()
  autoApprove?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  approvalNote?: string;

  @IsOptional()
  @IsBoolean()
  creditVipCashback?: boolean;
}

export class AdminOnboardCustomerDto {
  @IsString()
  @MinLength(10)
  @MaxLength(16)
  mobile: string;

  @IsString()
  @MinLength(1)
  @MaxLength(80)
  firstName: string;

  @IsString()
  @MinLength(1)
  @MaxLength(80)
  lastName: string;

  @IsOptional()
  @IsString()
  @MaxLength(16)
  whatsappNumber?: string;

  @IsOptional()
  @IsEmail()
  email?: string;

  @IsOptional()
  @IsEnum(Gender)
  gender?: Gender;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'dateOfBirth must be in YYYY-MM-DD format',
  })
  dateOfBirth?: string;

  @IsOptional()
  @IsEnum(MembershipType)
  membershipType?: MembershipType;

  @IsOptional()
  @ValidateNested()
  @Type(() => AdminOnboardAddressDto)
  address?: AdminOnboardAddressDto;

  @IsOptional()
  @IsInt()
  @Min(0)
  initialWalletCreditPaise?: number;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  walletRemark?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => AdminOnboardPlanDto)
  plan?: AdminOnboardPlanDto;
}
