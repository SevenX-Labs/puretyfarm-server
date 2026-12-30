import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  forwardRef,
} from '@nestjs/common';
import {
  CashCollectionStatus,
  MembershipType,
  OrderStatus,
  OrderType,
  PaymentStatus,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { WalletService } from '../wallet/wallet.service';
import { WalletTransactionReferenceType } from '../wallet/wallet.constants';
import { PaymentsService } from '../payments/payments.service';
import { RealtimeEventsService } from '../realtime/realtime-events.service';
import { ValkeyService } from '../../valkey/valkey.service';
import {
  generateInvoiceNumber,
  generateOrderNumber,
} from '../orders/order-number.util';
import { resolveFirstDeliveryDate } from '../plans/plans.service';
import { ProductStorageService } from './storage/product-storage.service';
import {
  AdminListProductsQueryDto,
  BuyNowProductDto,
  CreateProductDto,
  CreateProductReviewDto,
  ProductBuyNowPaymentMethod,
  ProductFaqItemDto,
  UpdateProductDto,
} from './dto/product.dto';
import {
  MAX_PRODUCT_IMAGES,
  compressProductImage,
  slugifyProductTitle,
  validateProductImageFile,
} from './utils/product-image.util';

const GUEST_PRODUCTS_CACHE_KEY = 'cache:products:guest:list';
const GUEST_PRODUCTS_CACHE_TTL_SECONDS = 60;

@Injectable()
export class ProductsService {
  private readonly logger = new Logger(ProductsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: ProductStorageService,
    @Inject(forwardRef(() => WalletService))
    private readonly walletService: WalletService,
    @Inject(forwardRef(() => PaymentsService))
    private readonly paymentsService: PaymentsService,
    @Optional() private readonly realtimeService?: RealtimeEventsService,
    @Optional() private readonly valkey?: ValkeyService,
  ) {}

  // ══════════════════════════════════════════════════════════════════
  //  HELPERS
  // ══════════════════════════════════════════════════════════════════

  private assertPricingConsistent(
    originalPricePaise: number,
    sellingPricePaise: number,
    vipPricePaise: number,
  ): void {
    if (sellingPricePaise > originalPricePaise) {
      throw new BadRequestException(
        'Selling price cannot be greater than original price (MRP)',
      );
    }
    if (vipPricePaise > sellingPricePaise) {
      throw new BadRequestException(
        'VIP price cannot be greater than regular selling price',
      );
    }
  }

  private async ensureUniqueSlug(
    tx: Prisma.TransactionClient,
    title: string,
    excludeProductId?: string,
  ): Promise<string> {
    const base = slugifyProductTitle(title);
    let candidate = base;
    let suffix = 2;

    for (let i = 0; i < 30; i += 1) {
      const existing = await tx.product.findUnique({
        where: { slug: candidate },
        select: { id: true },
      });
      if (!existing || existing.id === excludeProductId) {
        return candidate;
      }
      candidate = `${base}-${suffix}`;
      suffix += 1;
    }

    return `${base}-${Date.now().toString(36)}`;
  }

  private stockStatusFor(product: {
    trackStock: boolean;
    stockQuantity: number;
    lowStockThreshold: number;
  }): 'IN_STOCK' | 'LOW_STOCK' | 'OUT_OF_STOCK' {
    if (!product.trackStock) return 'IN_STOCK';
    if (product.stockQuantity <= 0) return 'OUT_OF_STOCK';
    if (product.stockQuantity <= product.lowStockThreshold) return 'LOW_STOCK';
    return 'IN_STOCK';
  }

  private async signImages(
    images: Array<{
      id: string;
      imagePath: string;
      isCover: boolean;
      sortOrder: number;
    }>,
  ) {
    const sorted = [...images].sort((a, b) => {
      if (a.isCover !== b.isCover) return a.isCover ? -1 : 1;
      if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
      return 0;
    });

    const signed = await Promise.all(
      sorted.map(async (img) => ({
        id: img.id,
        url: await this.storage.createSignedUrl(img.imagePath),
        isCover: img.isCover,
        sortOrder: img.sortOrder,
      })),
    );

    return signed;
  }

  private async recalculateProductRatingTx(
    tx: Prisma.TransactionClient,
    productId: string,
  ) {
    const agg = await tx.productReview.aggregate({
      where: { productId, isVisible: true },
      _avg: { rating: true },
      _count: { id: true },
    });

    const reviewCount = agg._count.id ?? 0;
    const averageRating =
      reviewCount > 0 ? Math.round((agg._avg.rating ?? 0) * 10) / 10 : 0;

    await tx.product.update({
      where: { id: productId },
      data: { averageRating, reviewCount },
    });

    return { averageRating, reviewCount };
  }

  private publishCatalogUpdated() {
    try {
      this.valkey?.delete(GUEST_PRODUCTS_CACHE_KEY).catch(() => {});
      this.realtimeService?.publishToAdmins([
        'admin.products.updated',
        'admin.dashboard.updated',
      ]);
      this.realtimeService?.broadcastToCustomers(['products.updated']);
    } catch {}
  }

  // ══════════════════════════════════════════════════════════════════
  //  ADMIN — PRODUCTS CRUD
  // ══════════════════════════════════════════════════════════════════

  async listAdminProducts(query: AdminListProductsQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const andConditions: Prisma.ProductWhereInput[] = [];
    if (query.isActive === 'true') andConditions.push({ isActive: true });
    if (query.isActive === 'false') andConditions.push({ isActive: false });

    if (query.search?.trim()) {
      const q = query.search.trim();
      andConditions.push({
        OR: [
          { title: { contains: q, mode: 'insensitive' } },
          { skuId: { contains: q, mode: 'insensitive' } },
          { slug: { contains: q, mode: 'insensitive' } },
        ],
      });
    }

    if (query.stockStatus === 'OUT_OF_STOCK') {
      andConditions.push({ trackStock: true, stockQuantity: { lte: 0 } });
    } else if (query.stockStatus === 'LOW_STOCK') {
      andConditions.push({ trackStock: true, stockQuantity: { gt: 0, lte: 5 } });
    } else if (query.stockStatus === 'IN_STOCK') {
      andConditions.push({
        OR: [{ trackStock: false }, { stockQuantity: { gt: 0 } }],
      });
    }

    const where: Prisma.ProductWhereInput =
      andConditions.length > 0 ? { AND: andConditions } : {};

    const [allRows, totalCount] = await Promise.all([
      this.prisma.product.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          images: { orderBy: { sortOrder: 'asc' } },
          _count: { select: { faqs: true, reviews: true, orderItems: true } },
        },
      }),
      this.prisma.product.count({ where }),
    ]);

    const filteredRows =
      query.stockStatus === 'LOW_STOCK'
        ? allRows.filter(
            (p) =>
              p.trackStock &&
              p.stockQuantity > 0 &&
              p.stockQuantity <= p.lowStockThreshold,
          )
        : allRows;

    const data = await Promise.all(
      filteredRows.map(async (p) => {
        const images = await this.signImages(p.images);
        const cover = images.find((i) => i.isCover) || images[0] || null;
        return {
          id: p.id,
          skuId: p.skuId,
          title: p.title,
          slug: p.slug,
          description: p.description,
          originalPricePaise: p.originalPricePaise,
          sellingPricePaise: p.sellingPricePaise,
          vipPricePaise: p.vipPricePaise,
          stockQuantity: p.stockQuantity,
          lowStockThreshold: p.lowStockThreshold,
          trackStock: p.trackStock,
          stockStatus: this.stockStatusFor(p),
          isActive: p.isActive,
          averageRating: p.averageRating,
          reviewCount: p.reviewCount,
          coverImageUrl: cover?.url ?? null,
          imageCount: images.length,
          faqCount: p._count.faqs,
          totalReviews: p._count.reviews,
          orderCount: p._count.orderItems,
          createdAt: p.createdAt,
          updatedAt: p.updatedAt,
        };
      }),
    );

    return {
      data,
      pagination: {
        page,
        limit,
        total: totalCount,
        totalPages: Math.max(1, Math.ceil(totalCount / limit)),
      },
    };
  }

  async getAdminProduct(id: string) {
    const product = await this.prisma.product.findUnique({
      where: { id },
      include: {
        images: { orderBy: { sortOrder: 'asc' } },
        faqs: { orderBy: { sortOrder: 'asc' } },
        reviews: {
          orderBy: { createdAt: 'desc' },
          include: {
            user: {
              select: {
                id: true,
                mobile: true,
                customerProfile: {
                  select: { firstName: true, lastName: true, membershipType: true },
                },
              },
            },
          },
        },
        _count: { select: { orderItems: true } },
      },
    });

    if (!product) {
      throw new NotFoundException('Product not found');
    }

    const images = await this.signImages(product.images);
    const cover = images.find((i) => i.isCover) || images[0] || null;

    return {
      id: product.id,
      skuId: product.skuId,
      title: product.title,
      slug: product.slug,
      description: product.description,
      originalPricePaise: product.originalPricePaise,
      sellingPricePaise: product.sellingPricePaise,
      vipPricePaise: product.vipPricePaise,
      stockQuantity: product.stockQuantity,
      lowStockThreshold: product.lowStockThreshold,
      trackStock: product.trackStock,
      stockStatus: this.stockStatusFor(product),
      isActive: product.isActive,
      averageRating: product.averageRating,
      reviewCount: product.reviewCount,
      coverImageUrl: cover?.url ?? null,
      images,
      faqs: product.faqs.map((f) => ({
        id: f.id,
        question: f.question,
        answer: f.answer,
        sortOrder: f.sortOrder,
      })),
      reviews: product.reviews.map((r) => ({
        id: r.id,
        rating: r.rating,
        title: r.title,
        comment: r.comment,
        isVerifiedPurchase: r.isVerifiedPurchase,
        isVisible: r.isVisible,
        createdAt: r.createdAt,
        customerName: r.user.customerProfile
          ? `${r.user.customerProfile.firstName} ${r.user.customerProfile.lastName}`.trim()
          : 'Customer',
        customerMobile: r.user.mobile,
        isVip: r.user.customerProfile?.membershipType === MembershipType.VIP,
      })),
      orderCount: product._count.orderItems,
      createdAt: product.createdAt,
      updatedAt: product.updatedAt,
    };
  }

  async createAdminProduct(dto: CreateProductDto) {
    this.assertPricingConsistent(
      dto.originalPricePaise,
      dto.sellingPricePaise,
      dto.vipPricePaise,
    );

    const cleanSku = dto.skuId.trim().toUpperCase();
    const existingSku = await this.prisma.product.findUnique({
      where: { skuId: cleanSku },
      select: { id: true },
    });
    if (existingSku) {
      throw new ConflictException(`SKU ID "${cleanSku}" is already in use`);
    }

    const created = await this.prisma.$transaction(async (tx) => {
      const slug = await this.ensureUniqueSlug(tx, dto.title);
      const product = await tx.product.create({
        data: {
          skuId: cleanSku,
          title: dto.title.trim(),
          slug,
          description: dto.description.trim(),
          originalPricePaise: dto.originalPricePaise,
          sellingPricePaise: dto.sellingPricePaise,
          vipPricePaise: dto.vipPricePaise,
          stockQuantity: dto.stockQuantity,
          lowStockThreshold: dto.lowStockThreshold ?? 5,
          trackStock: dto.trackStock ?? true,
          isActive: dto.isActive ?? true,
          faqs: dto.faqs?.length
            ? {
                create: dto.faqs.map((f, idx) => ({
                  question: f.question.trim(),
                  answer: f.answer.trim(),
                  sortOrder: f.sortOrder ?? idx,
                })),
              }
            : undefined,
        },
      });
      return product;
    });

    this.publishCatalogUpdated();
    return this.getAdminProduct(created.id);
  }

  async updateAdminProduct(id: string, dto: UpdateProductDto) {
    const existing = await this.prisma.product.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Product not found');

    const nextOriginal = dto.originalPricePaise ?? existing.originalPricePaise;
    const nextSelling = dto.sellingPricePaise ?? existing.sellingPricePaise;
    const nextVip = dto.vipPricePaise ?? existing.vipPricePaise;
    this.assertPricingConsistent(nextOriginal, nextSelling, nextVip);

    const nextSku = dto.skuId ? dto.skuId.trim().toUpperCase() : existing.skuId;
    if (nextSku !== existing.skuId) {
      const dup = await this.prisma.product.findUnique({
        where: { skuId: nextSku },
        select: { id: true },
      });
      if (dup && dup.id !== id) {
        throw new ConflictException(`SKU ID "${nextSku}" is already in use`);
      }
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.product.update({
        where: { id },
        data: {
          skuId: nextSku,
          ...(dto.title !== undefined ? { title: dto.title.trim() } : {}),
          ...(dto.description !== undefined
            ? { description: dto.description.trim() }
            : {}),
          originalPricePaise: nextOriginal,
          sellingPricePaise: nextSelling,
          vipPricePaise: nextVip,
          ...(dto.stockQuantity !== undefined
            ? { stockQuantity: dto.stockQuantity }
            : {}),
          ...(dto.lowStockThreshold !== undefined
            ? { lowStockThreshold: dto.lowStockThreshold }
            : {}),
          ...(dto.trackStock !== undefined
            ? { trackStock: dto.trackStock }
            : {}),
          ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
        },
      });

      if (dto.faqs !== undefined) {
        await tx.productFaq.deleteMany({ where: { productId: id } });
        if (dto.faqs.length > 0) {
          await tx.productFaq.createMany({
            data: dto.faqs.map((f: ProductFaqItemDto, idx: number) => ({
              productId: id,
              question: f.question.trim(),
              answer: f.answer.trim(),
              sortOrder: f.sortOrder ?? idx,
            })),
          });
        }
      }
    });

    this.publishCatalogUpdated();
    return this.getAdminProduct(id);
  }

  async deleteAdminProduct(id: string) {
    const product = await this.prisma.product.findUnique({
      where: { id },
      include: {
        images: true,
        _count: { select: { orderItems: true } },
      },
    });
    if (!product) throw new NotFoundException('Product not found');

    if (product._count.orderItems > 0) {
      await this.prisma.product.update({
        where: { id },
        data: { isActive: false },
      });
      this.publishCatalogUpdated();
      return {
        success: true,
        archived: true,
        message:
          'Product has existing orders, so it was archived (deactivated) instead of deleted.',
      };
    }

    await this.prisma.product.delete({ where: { id } });
    await this.storage.deleteProductImages(product.images.map((i) => i.imagePath));
    this.publishCatalogUpdated();
    return { success: true, archived: false, message: 'Product deleted.' };
  }

  async uploadAdminProductImages(
    productId: string,
    files: Express.Multer.File[],
    coverIndexRaw?: string | number,
  ) {
    if (!files || files.length === 0) {
      throw new BadRequestException('Please select at least one image');
    }

    const product = await this.prisma.product.findUnique({
      where: { id: productId },
      include: { images: { orderBy: { sortOrder: 'asc' } } },
    });
    if (!product) throw new NotFoundException('Product not found');

    const remainingSlots = MAX_PRODUCT_IMAGES - product.images.length;
    if (files.length > remainingSlots) {
      throw new BadRequestException(
        remainingSlots <= 0
          ? `Maximum ${MAX_PRODUCT_IMAGES} images allowed per product. Delete an existing image first.`
          : `You can upload at most ${remainingSlots} more image(s) (limit ${MAX_PRODUCT_IMAGES} total).`,
      );
    }

    // 1. Validate magic bytes, MIME & 3 MB cap before touching storage
    for (const file of files) {
      validateProductImageFile(file);
    }

    // 2. Compress every image into optimized WebP with sharp
    const compressedFiles = await Promise.all(
      files.map(async (f) => compressProductImage(f.buffer)),
    );

    // 3. Upload to storage; track paths for rollback if DB fails
    const uploadedPaths: string[] = [];
    try {
      for (const item of compressedFiles) {
        const storedPath = await this.storage.uploadProductImage(
          productId,
          item.buffer,
          item.mimetype,
        );
        uploadedPaths.push(storedPath);
      }

      const parsedCoverIndex =
        coverIndexRaw !== undefined && coverIndexRaw !== ''
          ? Number(coverIndexRaw)
          : NaN;
      const hasExplicitCoverIndex =
        Number.isInteger(parsedCoverIndex) &&
        parsedCoverIndex >= 0 &&
        parsedCoverIndex < uploadedPaths.length;

      const hasExistingCover = product.images.some((img) => img.isCover);
      const startOrder =
        product.images.length > 0
          ? Math.max(...product.images.map((i) => i.sortOrder)) + 1
          : 0;

      await this.prisma.$transaction(async (tx) => {
        if (hasExplicitCoverIndex) {
          await tx.productImage.updateMany({
            where: { productId },
            data: { isCover: false },
          });
        }

        await tx.productImage.createMany({
          data: uploadedPaths.map((imagePath, idx) => ({
            productId,
            imagePath,
            isCover: hasExplicitCoverIndex
              ? idx === parsedCoverIndex
              : !hasExistingCover && idx === 0,
            sortOrder: startOrder + idx,
          })),
        });
      });
    } catch (error) {
      await this.storage.deleteProductImages(uploadedPaths);
      throw error;
    }

    this.publishCatalogUpdated();
    return this.getAdminProduct(productId);
  }

  async setAdminProductCoverImage(productId: string, imageId: string) {
    const img = await this.prisma.productImage.findFirst({
      where: { id: imageId, productId },
    });
    if (!img) {
      throw new NotFoundException('Product image not found');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.productImage.updateMany({
        where: { productId },
        data: { isCover: false },
      });
      await tx.productImage.update({
        where: { id: imageId },
        data: { isCover: true },
      });
    });

    this.publishCatalogUpdated();
    return this.getAdminProduct(productId);
  }

  async deleteAdminProductImage(productId: string, imageId: string) {
    const img = await this.prisma.productImage.findFirst({
      where: { id: imageId, productId },
    });
    if (!img) {
      throw new NotFoundException('Product image not found');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.productImage.delete({ where: { id: imageId } });

      if (img.isCover) {
        const nextImg = await tx.productImage.findFirst({
          where: { productId },
          orderBy: { sortOrder: 'asc' },
        });
        if (nextImg) {
          await tx.productImage.update({
            where: { id: nextImg.id },
            data: { isCover: true },
          });
        }
      }
    });

    await this.storage.deleteProductImages([img.imagePath]);
    this.publishCatalogUpdated();
    return this.getAdminProduct(productId);
  }

  async updateAdminReviewVisibility(reviewId: string, isVisible: boolean) {
    const review = await this.prisma.productReview.findUnique({
      where: { id: reviewId },
    });
    if (!review) throw new NotFoundException('Review not found');

    await this.prisma.$transaction(async (tx) => {
      await tx.productReview.update({
        where: { id: reviewId },
        data: { isVisible },
      });
      await this.recalculateProductRatingTx(tx, review.productId);
    });

    this.publishCatalogUpdated();
    return this.getAdminProduct(review.productId);
  }

  // ══════════════════════════════════════════════════════════════════
  //  CUSTOMER — LISTING & DETAIL
  // ══════════════════════════════════════════════════════════════════

  private async isUserVip(userId?: string): Promise<boolean> {
    if (!userId) return false;
    const profile = await this.prisma.customerProfile.findUnique({
      where: { userId },
      select: { membershipType: true },
    });
    return profile?.membershipType === MembershipType.VIP;
  }

  async listCustomerProducts(userId?: string, search?: string) {
    // Cache ONLY the unauthenticated, non-search guest product listing.
    // Never cache authenticated or VIP responses in a shared key.
    const isGuestCatalog = !userId && !search?.trim();
    if (isGuestCatalog && this.valkey) {
      try {
        const cached = await this.valkey.get(GUEST_PRODUCTS_CACHE_KEY);
        if (cached) return JSON.parse(cached);
      } catch {}
    }

    const [isVip, products] = await Promise.all([
      this.isUserVip(userId),
      this.prisma.product.findMany({
        where: {
          isActive: true,
          ...(search?.trim()
            ? {
                OR: [
                  { title: { contains: search.trim(), mode: 'insensitive' } },
                  {
                    description: {
                      contains: search.trim(),
                      mode: 'insensitive',
                    },
                  },
                  { skuId: { contains: search.trim(), mode: 'insensitive' } },
                ],
              }
            : {}),
        },
        orderBy: { createdAt: 'desc' },
        include: {
          images: { orderBy: { sortOrder: 'asc' } },
        },
      }),
    ]);

    const items = await Promise.all(
      products.map(async (p) => {
        const images = await this.signImages(p.images);
        const cover = images.find((i) => i.isCover) || images[0] || null;
        const effectivePricePaise = isVip
          ? p.vipPricePaise
          : p.sellingPricePaise;
        const stockStatus = this.stockStatusFor(p);

        return {
          id: p.id,
          skuId: p.skuId,
          title: p.title,
          slug: p.slug,
          description: p.description,
          originalPricePaise: p.originalPricePaise,
          sellingPricePaise: p.sellingPricePaise,
          vipPricePaise: isVip ? p.vipPricePaise : null,
          effectivePricePaise,
          isVip,
          stockQuantity: p.stockQuantity,
          trackStock: p.trackStock,
          stockStatus,
          inStock: stockStatus !== 'OUT_OF_STOCK',
          averageRating: p.averageRating,
          reviewCount: p.reviewCount,
          coverImageUrl: cover?.url ?? null,
        };
      }),
    );

    const response = {
      isVip,
      products: items,
    };
    if (isGuestCatalog && this.valkey) {
      try {
        await this.valkey.set(
          GUEST_PRODUCTS_CACHE_KEY,
          JSON.stringify(response),
          GUEST_PRODUCTS_CACHE_TTL_SECONDS,
        );
      } catch {}
    }
    return response;
  }

  async getCustomerProductDetail(slugOrId: string, userId?: string) {
    const product = await this.prisma.product.findFirst({
      where: {
        isActive: true,
        OR: [{ slug: slugOrId }, { id: slugOrId }],
      },
      include: {
        images: { orderBy: { sortOrder: 'asc' } },
        faqs: { orderBy: { sortOrder: 'asc' } },
        reviews: {
          where: { isVisible: true },
          orderBy: { createdAt: 'desc' },
          include: {
            user: {
              select: {
                id: true,
                customerProfile: {
                  select: { firstName: true, lastName: true },
                },
              },
            },
          },
        },
      },
    });

    if (!product) {
      throw new NotFoundException('Product not found');
    }

    const [isVip, images, verifiedOrder] = await Promise.all([
      this.isUserVip(userId),
      this.signImages(product.images),
      userId
        ? this.prisma.order.findFirst({
            where: {
              userId,
              status: { in: [OrderStatus.DELIVERED, OrderStatus.COMPLETED] },
              items: { some: { productId: product.id } },
            },
            select: { id: true },
          })
        : Promise.resolve(null),
    ]);

    const effectivePricePaise = isVip
      ? product.vipPricePaise
      : product.sellingPricePaise;
    const stockStatus = this.stockStatusFor(product);

    const ratingCounts: Record<number, number> = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
    for (const r of product.reviews) {
      if (r.rating >= 1 && r.rating <= 5) {
        ratingCounts[r.rating] = (ratingCounts[r.rating] || 0) + 1;
      }
    }

    const myReviewRow = userId
      ? product.reviews.find((r) => r.userId === userId) || null
      : null;

    return {
      isVip,
      canReview: Boolean(verifiedOrder),
      product: {
        id: product.id,
        skuId: product.skuId,
        title: product.title,
        slug: product.slug,
        description: product.description,
        originalPricePaise: product.originalPricePaise,
        sellingPricePaise: product.sellingPricePaise,
        vipPricePaise: isVip ? product.vipPricePaise : null,
        effectivePricePaise,
        stockQuantity: product.stockQuantity,
        lowStockThreshold: product.lowStockThreshold,
        trackStock: product.trackStock,
        stockStatus,
        inStock: stockStatus !== 'OUT_OF_STOCK',
        averageRating: product.averageRating,
        reviewCount: product.reviewCount,
        ratingBreakdown: ratingCounts,
        images,
        coverImageUrl: (images.find((i) => i.isCover) || images[0])?.url ?? null,
        faqs: product.faqs.map((f) => ({
          id: f.id,
          question: f.question,
          answer: f.answer,
        })),
        reviews: product.reviews.map((r) => ({
          id: r.id,
          rating: r.rating,
          title: r.title,
          comment: r.comment,
          isVerifiedPurchase: r.isVerifiedPurchase,
          createdAt: r.createdAt,
          reviewerName: r.user.customerProfile
            ? `${r.user.customerProfile.firstName} ${r.user.customerProfile.lastName}`.trim()
            : 'Verified Customer',
          isMine: Boolean(userId && r.userId === userId),
        })),
        myReview: myReviewRow
          ? {
              id: myReviewRow.id,
              rating: myReviewRow.rating,
              title: myReviewRow.title,
              comment: myReviewRow.comment,
            }
          : null,
      },
    };
  }

  // ══════════════════════════════════════════════════════════════════
  //  CUSTOMER — DIRECT BUY NOW CHECKOUT (WALLET / ONLINE / CASH COD)
  // ══════════════════════════════════════════════════════════════════

  async buyNowProduct(
    productId: string,
    userId: string,
    dto: BuyNowProductDto,
    idempotencyKey?: string,
  ) {
    const qty = dto.quantity;

    const txResult = await this.prisma.$transaction(async (tx) => {
      // 1. Lock product row for atomic stock check & decrement
      const lockedRows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "products" WHERE "id" = ${productId} FOR UPDATE
      `;
      if (lockedRows.length === 0) {
        throw new NotFoundException('Product not found');
      }

      const product = await tx.product.findUniqueOrThrow({
        where: { id: productId },
      });

      if (!product.isActive) {
        throw new BadRequestException('This product is currently unavailable');
      }
      if (product.trackStock && product.stockQuantity < qty) {
        throw new ConflictException({
          error: 'INSUFFICIENT_STOCK',
          message:
            product.stockQuantity <= 0
              ? 'Sorry, this product is currently out of stock.'
              : `Only ${product.stockQuantity} unit(s) left in stock.`,
          availableStock: product.stockQuantity,
        });
      }

      // 2. Validate customer address ownership
      const address = await tx.customerAddress.findFirst({
        where: { id: dto.addressId, userId },
      });
      if (!address) {
        throw new BadRequestException(
          'Delivery address not found or does not belong to you',
        );
      }

      const addressSnapshot = {
        fullName: address.fullName,
        mobile: address.mobile,
        houseNumber: address.houseNumber,
        buildingName: address.buildingName,
        streetName: address.streetName,
        landmark: address.landmark,
        state: address.state,
        city: address.city,
        area: address.area,
        pincode: address.pincode,
        latitude: address.latitude,
        longitude: address.longitude,
      };

      // 3. Determine authoritative unit price (VIP vs Normal)
      const profile = await tx.customerProfile.findUnique({
        where: { userId },
        select: { membershipType: true },
      });
      const isVip = profile?.membershipType === MembershipType.VIP;
      const unitPricePaise = isVip
        ? product.vipPricePaise
        : product.sellingPricePaise;

      const subtotalPaise = unitPricePaise * qty;
      const discountPaise = Math.max(
        0,
        (product.originalPricePaise - unitPricePaise) * qty,
      );
      const deliveryFeePaise = 0;
      const totalPaise = subtotalPaise + deliveryFeePaise;

      // 4. Decrement stock atomically
      if (product.trackStock) {
        await tx.product.update({
          where: { id: product.id },
          data: { stockQuantity: { decrement: qty } },
        });
      }

      // 5. Compute scheduled delivery date using existing IST cutoff helper
      const deliveryDate = resolveFirstDeliveryDate();
      const orderNumber = await generateOrderNumber(tx as any);

      const isWallet = dto.paymentMethod === ProductBuyNowPaymentMethod.WALLET;
      const isCash = dto.paymentMethod === ProductBuyNowPaymentMethod.CASH;

      // 6. Create Order + OrderItem
      const order = await tx.order.create({
        data: {
          orderNumber,
          userId,
          orderType: OrderType.PRODUCT,
          planType: null,
          status:
            isWallet || isCash ? OrderStatus.CONFIRMED : OrderStatus.PENDING,
          paymentStatus: isWallet
            ? PaymentStatus.PAID
            : PaymentStatus.PENDING,
          subtotalPaise,
          discountPaise,
          taxPaise: 0,
          deliveryFeePaise,
          totalPaise,
          deliveryDate,
          addressSnapshot,
          items: {
            create: {
              productId: product.id,
              productNameSnapshot: `${product.title} (${product.skuId})`,
              quantity: qty,
              unitPricePaise,
              discountPaise,
              taxPaise: 0,
              totalPaise: subtotalPaise,
            },
          },
        },
        include: { items: true },
      });

      // 7. Apply payment branch inside the same transaction for WALLET & CASH
      let cashCollectionId: string | undefined;

      if (isWallet) {
        await this.walletService.debitWalletWithin(
          tx,
          userId,
          totalPaise,
          WalletTransactionReferenceType.ORDER,
          order.id,
          `Product order ${order.orderNumber} (${product.title} x${qty})`,
        );

        const invoiceNumber = await generateInvoiceNumber(tx as any);
        await tx.invoice.create({
          data: {
            invoiceNumber,
            orderId: order.id,
            financialSnapshot: {
              subtotalPaise,
              discountPaise,
              taxPaise: 0,
              deliveryFeePaise,
              totalPaise,
              items: order.items.map((i) => ({
                productId: i.productId,
                productNameSnapshot: i.productNameSnapshot,
                quantity: i.quantity,
                unitPricePaise: i.unitPricePaise,
                discountPaise: i.discountPaise,
                taxPaise: i.taxPaise,
                totalPaise: i.totalPaise,
              })),
            },
            addressSnapshot,
          },
        });
      } else if (isCash) {
        const cashCollection = await tx.cashCollection.create({
          data: {
            userId,
            orderId: order.id,
            amountPaise: totalPaise,
            status: CashCollectionStatus.PENDING,
          },
        });
        cashCollectionId = cashCollection.id;

        const invoiceNumber = await generateInvoiceNumber(tx as any);
        await tx.invoice.create({
          data: {
            invoiceNumber,
            orderId: order.id,
            financialSnapshot: {
              subtotalPaise,
              discountPaise,
              taxPaise: 0,
              deliveryFeePaise,
              totalPaise,
              items: order.items.map((i) => ({
                productId: i.productId,
                productNameSnapshot: i.productNameSnapshot,
                quantity: i.quantity,
                unitPricePaise: i.unitPricePaise,
                discountPaise: i.discountPaise,
                taxPaise: i.taxPaise,
                totalPaise: i.totalPaise,
              })),
            },
            addressSnapshot,
          },
        });
      }

      return {
        order,
        product,
        isVip,
        cashCollectionId,
        deliveryDate: deliveryDate.toISOString().slice(0, 10),
      };
    });

    // 8. For ONLINE (PhonePe), create gateway order payment AFTER transaction commits.
    //    If PhonePe initiation fails, fail the pending order and restore reserved stock cleanly.
    if (dto.paymentMethod === ProductBuyNowPaymentMethod.ONLINE) {
      const idemKey =
        idempotencyKey?.trim() || `prod_${txResult.order.id}_${Date.now()}`;
      try {
        const paymentResult = await this.paymentsService.createOrderPayment(
          userId,
          txResult.order.id,
          idemKey,
        );

        this.publishCatalogUpdated();
        try {
          this.realtimeService?.publishToCustomer(userId, ['orders.updated']);
          this.realtimeService?.publishToAdmins([
            'admin.orders.updated',
            'admin.payments.updated',
            'admin.dashboard.updated',
          ]);
        } catch {}

        return {
          success: true,
          paymentMethod: 'ONLINE',
          order: {
            id: txResult.order.id,
            orderNumber: txResult.order.orderNumber,
            status: txResult.order.status,
            paymentStatus: txResult.order.paymentStatus,
            totalPaise: txResult.order.totalPaise,
            deliveryDate: txResult.deliveryDate,
          },
          payment: paymentResult.payment,
          checkout: paymentResult.checkout,
          message: 'Redirecting to PhonePe payment gateway...',
        };
      } catch (err) {
        await this.restoreStockForFailedPendingOrder(txResult.order.id);
        throw err;
      }
    }

    this.publishCatalogUpdated();
    try {
      const custEvents: Array<'orders.updated' | 'wallet.updated'> =
        dto.paymentMethod === ProductBuyNowPaymentMethod.WALLET
          ? ['orders.updated', 'wallet.updated']
          : ['orders.updated'];
      this.realtimeService?.publishToCustomer(userId, custEvents);
      this.realtimeService?.publishToAdmins([
        'admin.orders.updated',
        ...(dto.paymentMethod === ProductBuyNowPaymentMethod.WALLET
          ? ['admin.wallets.updated' as const]
          : ['admin.payments.updated' as const]),
        'admin.dashboard.updated',
      ]);
    } catch {}

    return {
      success: true,
      paymentMethod: dto.paymentMethod,
      cashCollectionId: txResult.cashCollectionId,
      order: {
        id: txResult.order.id,
        orderNumber: txResult.order.orderNumber,
        status: txResult.order.status,
        paymentStatus: txResult.order.paymentStatus,
        totalPaise: txResult.order.totalPaise,
        deliveryDate: txResult.deliveryDate,
      },
      message:
        dto.paymentMethod === ProductBuyNowPaymentMethod.WALLET
          ? 'Order placed and paid via wallet!'
          : 'Order placed with Doorstep Cash (COD)!',
    };
  }

  private async restoreStockForFailedPendingOrder(orderId: string) {
    try {
      await this.prisma.$transaction(async (tx) => {
        const claimed = await tx.order.updateMany({
          where: {
            id: orderId,
            orderType: OrderType.PRODUCT,
            status: OrderStatus.PENDING,
          },
          data: {
            status: OrderStatus.FAILED,
            paymentStatus: PaymentStatus.FAILED,
          },
        });
        if (claimed.count === 0) return;

        const items = await tx.orderItem.findMany({
          where: { orderId },
        });
        for (const item of items) {
          if (item.productId) {
            await tx.product.updateMany({
              where: { id: item.productId, trackStock: true },
              data: { stockQuantity: { increment: item.quantity } },
            });
          }
        }
      });
    } catch (e) {
      this.logger.error(
        `Failed to restore stock for pending product order ${orderId}: ${String(e)}`,
      );
    }
  }

  // ══════════════════════════════════════════════════════════════════
  //  CUSTOMER — VERIFIED BUYER REVIEWS
  // ══════════════════════════════════════════════════════════════════

  async submitProductReview(
    productId: string,
    userId: string,
    dto: CreateProductReviewDto,
  ) {
    const product = await this.prisma.product.findUnique({
      where: { id: productId },
      select: { id: true, slug: true, isActive: true },
    });
    if (!product || !product.isActive) {
      throw new NotFoundException('Product not found');
    }

    // Verified buyer requirement: customer must have at least one DELIVERED or COMPLETED order containing this product
    const deliveredOrder = await this.prisma.order.findFirst({
      where: {
        userId,
        status: { in: [OrderStatus.DELIVERED, OrderStatus.COMPLETED] },
        items: { some: { productId } },
      },
      select: { id: true },
    });

    if (!deliveredOrder) {
      throw new ForbiddenException(
        'Only verified buyers who have received this product can post a review.',
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.productReview.upsert({
        where: {
          productId_userId: { productId, userId },
        },
        create: {
          productId,
          userId,
          rating: dto.rating,
          title: dto.title?.trim() || null,
          comment: dto.comment?.trim() || null,
          isVerifiedPurchase: true,
          isVisible: true,
        },
        update: {
          rating: dto.rating,
          title: dto.title?.trim() || null,
          comment: dto.comment?.trim() || null,
          isVerifiedPurchase: true,
          isVisible: true,
        },
      });

      await this.recalculateProductRatingTx(tx, productId);
    });

    this.publishCatalogUpdated();
    return this.getCustomerProductDetail(product.id, userId);
  }
}
