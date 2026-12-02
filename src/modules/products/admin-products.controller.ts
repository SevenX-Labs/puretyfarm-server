import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { ProductsService } from './products.service';
import {
  AdminListProductsQueryDto,
  AdminReviewVisibilityDto,
  CreateProductDto,
  UpdateProductDto,
} from './dto/product.dto';
import {
  MAX_PRODUCT_IMAGES,
  productImagesMulterOptions,
} from './utils/product-image.util';

@Controller(['api/v1/admin/products', 'admin/products'])
@UseGuards(JwtAuthGuard)
@Roles('ADMIN')
export class AdminProductsController {
  constructor(private readonly productsService: ProductsService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  async listProducts(@Query() query: AdminListProductsQueryDto) {
    return this.productsService.listAdminProducts(query);
  }

  @Get(':id')
  @HttpCode(HttpStatus.OK)
  async getProduct(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.productsService.getAdminProduct(id);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async createProduct(@Body() dto: CreateProductDto) {
    return this.productsService.createAdminProduct(dto);
  }

  @Patch(':id')
  @HttpCode(HttpStatus.OK)
  async updateProduct(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateProductDto,
  ) {
    return this.productsService.updateAdminProduct(id, dto);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  async deleteProduct(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.productsService.deleteAdminProduct(id);
  }

  @Post(':id/images')
  @UseInterceptors(
    FilesInterceptor('images', MAX_PRODUCT_IMAGES, productImagesMulterOptions),
  )
  @HttpCode(HttpStatus.OK)
  async uploadImages(
    @Param('id', new ParseUUIDPipe()) id: string,
    @UploadedFiles() files: Express.Multer.File[],
    @Body('coverIndex') coverIndex?: string,
  ) {
    return this.productsService.uploadAdminProductImages(id, files, coverIndex);
  }

  @Patch(':id/cover/:imageId')
  @HttpCode(HttpStatus.OK)
  async setCoverImage(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('imageId', new ParseUUIDPipe()) imageId: string,
  ) {
    return this.productsService.setAdminProductCoverImage(id, imageId);
  }

  @Delete(':id/images/:imageId')
  @HttpCode(HttpStatus.OK)
  async deleteImage(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('imageId', new ParseUUIDPipe()) imageId: string,
  ) {
    return this.productsService.deleteAdminProductImage(id, imageId);
  }

  @Patch('reviews/:reviewId/visibility')
  @HttpCode(HttpStatus.OK)
  async updateReviewVisibility(
    @Param('reviewId', new ParseUUIDPipe()) reviewId: string,
    @Body() dto: AdminReviewVisibilityDto,
  ) {
    return this.productsService.updateAdminReviewVisibility(
      reviewId,
      dto.isVisible,
    );
  }
}
