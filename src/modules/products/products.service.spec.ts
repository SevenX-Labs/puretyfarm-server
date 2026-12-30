jest.mock('./storage/product-storage.service', () => ({
  ProductStorageService: jest.fn(),
}));
jest.mock('../wallet/wallet.service', () => ({
  WalletService: jest.fn(),
}));
jest.mock('../payments/payments.service', () => ({
  PaymentsService: jest.fn(),
}));

import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { MembershipType, OrderStatus } from '@prisma/client';
jest.mock('../../valkey/valkey.service', () => ({
  ValkeyService: class {},
}));

import { ProductsService } from './products.service';
import { ProductStorageService } from './storage/product-storage.service';
import { PrismaService } from '../../prisma/prisma.service';
import { WalletService } from '../wallet/wallet.service';
import { PaymentsService } from '../payments/payments.service';
import { ProductBuyNowPaymentMethod } from './dto/product.dto';

describe('ProductsService', () => {
  let service: ProductsService;

  const mockStorage = {
    uploadProductImage: jest.fn().mockResolvedValue('products/p1/img.webp'),
    deleteProductImages: jest.fn().mockResolvedValue(undefined),
    createSignedUrl: jest.fn().mockResolvedValue('https://cdn.example.com/img.webp'),
  };

  const mockWallet = {
    debitWalletWithin: jest.fn().mockResolvedValue({ id: 'wtx-1' }),
  };

  const mockPayments = {
    createOrderPayment: jest.fn().mockResolvedValue({
      payment: { id: 'pay-1', transactionId: 'TXN123' },
      checkout: { endpoint: 'https://phonepe.test/pay', method: 'GET', fields: {} },
    }),
  };

  const baseProduct = {
    id: 'prod-1',
    skuId: 'PF-GHEE-500',
    title: 'A2 Vedic Bilona Ghee',
    slug: 'a2-vedic-bilona-ghee',
    description: 'Traditional bilona method A2 Gir cow ghee.',
    originalPricePaise: 180000,
    sellingPricePaise: 150000,
    vipPricePaise: 135000,
    stockQuantity: 10,
    lowStockThreshold: 5,
    trackStock: true,
    isActive: true,
    averageRating: 4.5,
    reviewCount: 2,
    createdAt: new Date(),
    updatedAt: new Date(),
    images: [
      { id: 'img-1', imagePath: 'products/prod-1/cover.webp', isCover: true, sortOrder: 0 },
    ],
  };

  const makeMockPrisma = () => {
    const prisma: any = {
      product: {
        findUnique: jest.fn(),
        findUniqueOrThrow: jest.fn(),
        findFirst: jest.fn(),
        findMany: jest.fn(),
        count: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
        delete: jest.fn(),
      },
      productImage: {
        createMany: jest.fn(),
        updateMany: jest.fn(),
        findFirst: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
      productFaq: {
        deleteMany: jest.fn(),
        createMany: jest.fn(),
      },
      productReview: {
        upsert: jest.fn(),
        aggregate: jest.fn().mockResolvedValue({ _avg: { rating: 5 }, _count: { id: 1 } }),
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      customerProfile: {
        findUnique: jest.fn(),
      },
      customerAddress: {
        findFirst: jest.fn(),
      },
      order: {
        findFirst: jest.fn(),
        create: jest.fn(),
        updateMany: jest.fn(),
      },
      orderItem: {
        findMany: jest.fn(),
      },
      invoice: {
        create: jest.fn(),
      },
      cashCollection: {
        create: jest.fn(),
      },
      $queryRaw: jest.fn(),
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    return prisma;
  };

  let mockPrisma: ReturnType<typeof makeMockPrisma>;

  beforeEach(async () => {
    mockPrisma = makeMockPrisma();
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProductsService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: ProductStorageService, useValue: mockStorage },
        { provide: WalletService, useValue: mockWallet },
        { provide: PaymentsService, useValue: mockPayments },
      ],
    }).compile();

    service = module.get<ProductsService>(ProductsService);
  });

  it('rejects invalid pricing hierarchy on createAdminProduct', async () => {
    await expect(
      service.createAdminProduct({
        title: 'Test Ghee',
        skuId: 'SKU-1',
        description: 'Pure ghee',
        originalPricePaise: 100000,
        sellingPricePaise: 120000, // > MRP
        vipPricePaise: 90000,
        stockQuantity: 5,
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.createAdminProduct({
        title: 'Test Ghee',
        skuId: 'SKU-1',
        description: 'Pure ghee',
        originalPricePaise: 150000,
        sellingPricePaise: 100000,
        vipPricePaise: 110000, // > selling
        stockQuantity: 5,
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('resolves VIP price only for VIP members and hides it from normal members', async () => {
    mockPrisma.customerProfile.findUnique.mockResolvedValueOnce({
      membershipType: MembershipType.VIP,
    });
    mockPrisma.product.findMany.mockResolvedValue([baseProduct]);

    const vipRes = await service.listCustomerProducts('user-vip');
    expect(vipRes.isVip).toBe(true);
    expect(vipRes.products[0].effectivePricePaise).toBe(135000);
    expect(vipRes.products[0].vipPricePaise).toBe(135000);
    expect(vipRes.products[0].coverImageUrl).toBe('https://cdn.example.com/img.webp');

    mockPrisma.customerProfile.findUnique.mockResolvedValueOnce({
      membershipType: MembershipType.NORMAL,
    });
    const normalRes = await service.listCustomerProducts('user-normal');
    expect(normalRes.isVip).toBe(false);
    expect(normalRes.products[0].effectivePricePaise).toBe(150000);
    expect(normalRes.products[0].vipPricePaise).toBeNull();
  });

  it('blocks buyNowProduct when stock is insufficient', async () => {
    mockPrisma.$queryRaw.mockResolvedValue([{ id: 'prod-1' }]);
    mockPrisma.product.findUniqueOrThrow.mockResolvedValue({
      ...baseProduct,
      stockQuantity: 1,
    });

    await expect(
      service.buyNowProduct('prod-1', 'u1', {
        quantity: 2,
        addressId: '11111111-1111-1111-1111-111111111111',
        paymentMethod: ProductBuyNowPaymentMethod.WALLET,
      }),
    ).rejects.toThrow(ConflictException);
  });

  it('completes buyNowProduct with WALLET using VIP pricing and decrements stock', async () => {
    mockPrisma.$queryRaw.mockResolvedValue([{ id: 'prod-1' }]);
    mockPrisma.product.findUniqueOrThrow.mockResolvedValue(baseProduct);
    mockPrisma.customerAddress.findFirst.mockResolvedValue({
      id: 'addr-1',
      fullName: 'Test User',
      mobile: '+919999999999',
      houseNumber: '12',
      state: 'Chhattisgarh',
      city: 'Raipur',
      area: 'VIP Road',
    });
    mockPrisma.customerProfile.findUnique.mockResolvedValue({
      membershipType: MembershipType.VIP,
    });
    mockPrisma.order.findFirst.mockResolvedValue(null);
    mockPrisma.invoice.create.mockResolvedValue({ invoiceNumber: 'INV-10001' });
    mockPrisma.order.create.mockResolvedValue({
      id: 'ord-1',
      orderNumber: 'PF10001',
      status: OrderStatus.CONFIRMED,
      paymentStatus: 'PAID',
      totalPaise: 270000,
      items: [
        {
          productId: 'prod-1',
          productNameSnapshot: 'A2 Vedic Bilona Ghee (PF-GHEE-500)',
          quantity: 2,
          unitPricePaise: 135000,
          discountPaise: 90000,
          taxPaise: 0,
          totalPaise: 270000,
        },
      ],
    });

    const res = await service.buyNowProduct('prod-1', 'u1', {
      quantity: 2,
      addressId: 'addr-1',
      paymentMethod: ProductBuyNowPaymentMethod.WALLET,
    });

    expect(res.success).toBe(true);
    expect(mockPrisma.product.update).toHaveBeenCalledWith({
      where: { id: 'prod-1' },
      data: { stockQuantity: { decrement: 2 } },
    });
    expect(mockWallet.debitWalletWithin).toHaveBeenCalledWith(
      mockPrisma,
      'u1',
      270000,
      'ORDER',
      'ord-1',
      expect.any(String),
    );
  });

  it('creates CashCollection on COD buyNowProduct', async () => {
    mockPrisma.$queryRaw.mockResolvedValue([{ id: 'prod-1' }]);
    mockPrisma.product.findUniqueOrThrow.mockResolvedValue(baseProduct);
    mockPrisma.customerAddress.findFirst.mockResolvedValue({
      id: 'addr-1',
      fullName: 'Test User',
      mobile: '+919999999999',
      houseNumber: '12',
      state: 'Chhattisgarh',
      city: 'Raipur',
      area: 'VIP Road',
    });
    mockPrisma.customerProfile.findUnique.mockResolvedValue({
      membershipType: MembershipType.NORMAL,
    });
    mockPrisma.order.create.mockResolvedValue({
      id: 'ord-cod',
      orderNumber: 'PF10002',
      status: OrderStatus.CONFIRMED,
      paymentStatus: 'PENDING',
      totalPaise: 150000,
      items: [],
    });
    mockPrisma.cashCollection.create.mockResolvedValue({ id: 'cc-1' });
    mockPrisma.invoice.create.mockResolvedValue({ invoiceNumber: 'INV-10002' });

    const res = await service.buyNowProduct('prod-1', 'u1', {
      quantity: 1,
      addressId: 'addr-1',
      paymentMethod: ProductBuyNowPaymentMethod.CASH,
    });

    expect(res.cashCollectionId).toBe('cc-1');
    expect(mockPrisma.cashCollection.create).toHaveBeenCalledWith({
      data: {
        userId: 'u1',
        orderId: 'ord-cod',
        amountPaise: 150000,
        status: 'PENDING',
      },
    });
  });

  it('rejects product review from user who has not received the product', async () => {
    mockPrisma.product.findUnique.mockResolvedValue({
      id: 'prod-1',
      slug: 'ghee',
      isActive: true,
    });
    mockPrisma.order.findFirst.mockResolvedValue(null);

    await expect(
      service.submitProductReview('prod-1', 'u1', { rating: 5, comment: 'Great!' }),
    ).rejects.toThrow(ForbiddenException);
  });
});
