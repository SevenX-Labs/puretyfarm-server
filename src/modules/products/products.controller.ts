import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ProductsService } from './products.service';
import { OptionalJwtAuthGuard } from '../../common/guards/optional-jwt-auth.guard';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import {
  BuyNowProductDto,
  CreateProductReviewDto,
} from './dto/product.dto';

@Controller(['api/v1/customer/products', 'customer/products'])
export class ProductsController {
  constructor(private readonly productsService: ProductsService) {}

  @Get()
  @UseGuards(OptionalJwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async listProducts(
    @CurrentUser() user?: JwtPayload,
    @Query('search') search?: string,
  ) {
    return this.productsService.listCustomerProducts(user?.sub, search);
  }

  @Get(':slugOrId')
  @UseGuards(OptionalJwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getProduct(
    @Param('slugOrId') slugOrId: string,
    @CurrentUser() user?: JwtPayload,
  ) {
    return this.productsService.getCustomerProductDetail(slugOrId, user?.sub);
  }

  @Post(':id/buy-now')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  async buyNow(
    @CurrentUser() user: JwtPayload,
    @Param('id', new ParseUUIDPipe()) productId: string,
    @Body() dto: BuyNowProductDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.productsService.buyNowProduct(
      productId,
      user.sub,
      dto,
      idempotencyKey,
    );
  }

  @Post(':id/reviews')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  async submitReview(
    @CurrentUser() user: JwtPayload,
    @Param('id', new ParseUUIDPipe()) productId: string,
    @Body() dto: CreateProductReviewDto,
  ) {
    return this.productsService.submitProductReview(productId, user.sub, dto);
  }
}
