import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export class ProductFaqItemDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  question: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  answer: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  sortOrder?: number;
}

export class CreateProductDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  title: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  skuId: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(5000)
  description: string;

  @Type(() => Number)
  @IsInt()
  @Min(100)
  originalPricePaise: number;

  @Type(() => Number)
  @IsInt()
  @Min(100)
  sellingPricePaise: number;

  @Type(() => Number)
  @IsInt()
  @Min(100)
  vipPricePaise: number;

  @Type(() => Number)
  @IsInt()
  @Min(0)
  stockQuantity: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  lowStockThreshold?: number;

  @IsOptional()
  @IsBoolean()
  trackStock?: boolean;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(25)
  @ValidateNested({ each: true })
  @Type(() => ProductFaqItemDto)
  faqs?: ProductFaqItemDto[];
}

export class UpdateProductDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  title?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  skuId?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(5000)
  description?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(100)
  originalPricePaise?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(100)
  sellingPricePaise?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(100)
  vipPricePaise?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  stockQuantity?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  lowStockThreshold?: number;

  @IsOptional()
  @IsBoolean()
  trackStock?: boolean;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(25)
  @ValidateNested({ each: true })
  @Type(() => ProductFaqItemDto)
  faqs?: ProductFaqItemDto[];
}

export class AdminListProductsQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @IsString()
  isActive?: string; // 'true' | 'false'

  @IsOptional()
  @IsString()
  stockStatus?: 'ALL' | 'IN_STOCK' | 'LOW_STOCK' | 'OUT_OF_STOCK';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class AdminReviewVisibilityDto {
  @IsBoolean()
  isVisible: boolean;
}

export enum ProductBuyNowPaymentMethod {
  WALLET = 'WALLET',
  ONLINE = 'ONLINE',
  CASH = 'CASH',
}

export class BuyNowProductDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  quantity: number;

  @IsUUID()
  addressId: string;

  @IsEnum(ProductBuyNowPaymentMethod)
  paymentMethod: ProductBuyNowPaymentMethod;
}

export class CreateProductReviewDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  rating: number;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  comment?: string;
}
