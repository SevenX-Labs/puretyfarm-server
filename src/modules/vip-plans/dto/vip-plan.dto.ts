import {
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import {
  DeliveryFrequency,
  QuantityMode,
} from '../../plans/plans.constants';

export class CreateVipPlanDto {
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name: string;

  @IsInt()
  @Min(100)
  topupAmountPaise: number;

  @IsInt()
  @Min(0)
  cashbackPaise: number;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  benefits?: string[];

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  sortOrder?: number;
}

export class UpdateVipPlanDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsInt()
  @Min(100)
  topupAmountPaise?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  cashbackPaise?: number;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  benefits?: string[];

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  sortOrder?: number;
}

export class EnrollVipPlanDto {
  @IsEnum(DeliveryFrequency)
  frequency: DeliveryFrequency;

  @IsEnum(QuantityMode)
  quantityMode: QuantityMode;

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
}

export class CreditVipCashbackDto {
  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;
}
