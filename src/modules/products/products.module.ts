import { Module, forwardRef } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { ValkeyModule } from '../../valkey/valkey.module';
import { AuthModule } from '../auth/auth.module';
import { WalletModule } from '../wallet/wallet.module';
import { PaymentsModule } from '../payments/payments.module';
import { ProductsController } from './products.controller';
import { AdminProductsController } from './admin-products.controller';
import { ProductsService } from './products.service';
import { ProductStorageService } from './storage/product-storage.service';
import { OptionalJwtAuthGuard } from '../../common/guards/optional-jwt-auth.guard';

@Module({
  imports: [
    PrismaModule,
    ValkeyModule,
    AuthModule,
    forwardRef(() => WalletModule),
    forwardRef(() => PaymentsModule),
  ],
  controllers: [ProductsController, AdminProductsController],
  providers: [ProductsService, ProductStorageService, OptionalJwtAuthGuard],
  exports: [ProductsService, ProductStorageService],
})
export class ProductsModule {}
