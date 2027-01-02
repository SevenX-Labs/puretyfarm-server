jest.mock('@nestjs/config', () => ({
  ConfigService: jest.fn().mockImplementation(() => ({ get: jest.fn() })),
}));

import { Test, TestingModule } from '@nestjs/testing';
import {
  PlansService,
  calculateMonthlyDeliveryOccurrences,
  calculateTotalLitres,
  generateDeliveryDates,
  quantityForOccurrence,
  resolveFirstDeliveryDate,
  getOrderCutoffPolicy,
  isAfterOrderCutoff,
  toDateOnly,
} from './plans.service';
import {
  IST_UTC_OFFSET_MINUTES,
  toIstDateOnly,
  istMinutesSinceMidnight,
} from '../../common/utils/ist-date.util';
import { PrismaService } from '../../prisma/prisma.service';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import {
  PlanType,
  PlanBillingModel,
  DeliveryFrequency,
  QuantityMode,
  PlanQuoteStatus,
  PlanSelectionStatus,
  QUOTE_EXPIRY_MINUTES,
  TRIAL_DURATION_DAYS,
  ORDER_CUTOFF_MINUTES_IST,
} from './plans.constants';
import { PlanPaymentMethod } from './dto/customer/confirm-plan.dto';
import { WalletTransactionReferenceType } from '../wallet/wallet.constants';
import { WalletService } from '../wallet/wallet.service';

describe('PlansService', () => {
  let service: PlansService;

  // ── Prisma mock ──
  const mockPrisma: any = {
    planConfig: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
      create: jest.fn(),
    },
    planSelection: {
      count: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      findFirst: jest.fn(),
    },
    planDelivery: {
      createMany: jest.fn(),
      findMany: jest.fn(),
      groupBy: jest.fn(),
    },
    order: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      create: jest.fn(),
    },
    invoice: { count: jest.fn() },
    customerAddress: { findFirst: jest.fn() },
    wallet: { findUnique: jest.fn(), findMany: jest.fn() },
    walletTransaction: { groupBy: jest.fn() },
    walletCreditRequest: { groupBy: jest.fn() },
    cashCollection: { create: jest.fn() },
    planQuote: {
      create: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    $executeRaw: jest.fn().mockResolvedValue(1),
    $transaction: jest.fn(),
  };

  const mockWalletService: any = {
    debitWalletWithin: jest.fn().mockResolvedValue(undefined),
    creditWalletWithin: jest.fn().mockResolvedValue(undefined),
  };

  const USER = 'user-1';
  const OTHER = 'user-2';

  /** Default BUY_ONCE config */
  const buyOnceConfig = {
    id: 'cfg-bo',
    planType: PlanType.BUY_ONCE,
    isActive: true,
    actualPricePerLitre: 12000, // ₹120.00 in paise
    sellingPricePerLitre: 10000, // ₹100.00 in paise
    quantityMin: 1,
    quantityMax: 5,
    maxUsages: 7,
    trialDurationDays: 7,
  };

  /** Default TRIAL config */
  const trialConfig = {
    id: 'cfg-tr',
    planType: PlanType.SEVEN_DAY_TRIAL,
    isActive: true,
    actualPricePerLitre: 11000, // ₹110.00 in paise
    sellingPricePerLitre: 9500, // ₹95.00 in paise
    quantityMin: 1,
    quantityMax: 5,
    maxUsages: 1,
    trialDurationDays: 7,
  };

  /** Default MONTHLY config */
  const monthlyConfig = {
    id: 'cfg-mo',
    planType: PlanType.MONTHLY,
    isActive: true,
    actualPricePerLitre: 10000, // ₹100.00 in paise
    sellingPricePerLitre: 9000, // ₹90.00 in paise
    quantityMin: 1,
    quantityMax: 5,
    maxUsages: 0,
    trialDurationDays: 0,
    dailyEnabled: true,
    alternateDaysEnabled: true,
    fixedQuantityEnabled: true,
    alternatingQuantityEnabled: true,
  };

  /**
   * Helper: makes planConfig.findFirst return the appropriate config for the
   * requested planType argument.
   */
  function setupConfigMock() {
    mockPrisma.planConfig.findFirst.mockImplementation(
      ({ where }: { where: { planType: string } }) => {
        switch (where.planType) {
          case PlanType.BUY_ONCE:
            return buyOnceConfig;
          case PlanType.SEVEN_DAY_TRIAL:
            return trialConfig;
          case PlanType.MONTHLY:
            return monthlyConfig;
          default:
            return null;
        }
      },
    );
  }

  beforeEach(async () => {
    jest.clearAllMocks();
    setupConfigMock();
    // Default: no usages for any plan.
    mockPrisma.planSelection.count.mockResolvedValue(0);
    // Default: no current plan and an unfunded customer with no wallet.
    mockPrisma.planSelection.findFirst.mockResolvedValue(null);
    mockPrisma.wallet.findMany.mockResolvedValue([]);
    mockPrisma.walletTransaction.groupBy.mockResolvedValue([]);
    mockPrisma.walletCreditRequest.groupBy.mockResolvedValue([]);
    mockPrisma.planDelivery.groupBy.mockResolvedValue([]);
    mockPrisma.order.findMany.mockResolvedValue([]);
    // Default: quote create echoes back with id.
    mockPrisma.planQuote.create.mockImplementation(({ data }: any) => ({
      id: 'quote-1',
      ...data,
    }));

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PlansService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: WalletService, useValue: mockWalletService },
      ],
    }).compile();
    service = module.get<PlansService>(PlansService);
  });

  // ══════════════════════════════════════════════════════════════
  //  PLANS OVERVIEW
  // ══════════════════════════════════════════════════════════════

  describe('getPlansOverview', () => {
    it('new customer gets all 3 plans available', async () => {
      const result = await service.getPlansOverview(USER);
      expect(result.plans).toHaveLength(3);
      expect(result.plans[0]).toMatchObject({
        type: PlanType.BUY_ONCE,
        available: true,
      });
      expect(result.plans[1]).toMatchObject({
        type: PlanType.SEVEN_DAY_TRIAL,
        available: true,
      });
      expect(result.plans[2]).toMatchObject({
        type: PlanType.MONTHLY,
        available: true,
      });
    });
  });

  // ══════════════════════════════════════════════════════════════
  //  BUY ONCE — ELIGIBILITY
  // ══════════════════════════════════════════════════════════════

  describe('getBuyOnceEligibility', () => {
    it('new customer is eligible with 7 remaining', async () => {
      const result = await service.getBuyOnceEligibility(USER);
      expect(result.eligible).toBe(true);
      expect(result.usageCount).toBe(0);
      expect(result.remainingUses).toBe(7);
      expect(result.maxUses).toBe(7);
    });

    it('after 1 use, still eligible with 6 remaining', async () => {
      // First call: trial check (0 = no trial), second call: buy once count (1)
      mockPrisma.planSelection.count
        .mockResolvedValueOnce(0) // trial check
        .mockResolvedValueOnce(1); // buy-once count
      const result = await service.getBuyOnceEligibility(USER);
      expect(result.eligible).toBe(true);
      expect(result.usageCount).toBe(1);
      expect(result.remainingUses).toBe(6);
    });

    it('after 6 uses, still eligible with 1 remaining', async () => {
      mockPrisma.planSelection.count
        .mockResolvedValueOnce(0) // trial check
        .mockResolvedValueOnce(6); // buy-once count
      const result = await service.getBuyOnceEligibility(USER);
      expect(result.eligible).toBe(true);
      expect(result.usageCount).toBe(6);
      expect(result.remainingUses).toBe(1);
    });

    it('after 7 uses, no longer eligible', async () => {
      mockPrisma.planSelection.count
        .mockResolvedValueOnce(0) // trial check
        .mockResolvedValueOnce(7); // buy-once count
      const result = await service.getBuyOnceEligibility(USER);
      expect(result.eligible).toBe(false);
      expect(result.remainingUses).toBe(0);
      expect(result.blockedReason).toBe('MAX_USES_REACHED');
    });

    it('Trial already used blocks Buy Once', async () => {
      mockPrisma.planSelection.count
        .mockResolvedValueOnce(1) // trial check = used
        .mockResolvedValueOnce(0); // buy-once count
      const result = await service.getBuyOnceEligibility(USER);
      expect(result.eligible).toBe(false);
      expect(result.blockedReason).toBe('TRIAL_ALREADY_USED');
    });

    it('returns ineligible when plan not configured', async () => {
      mockPrisma.planConfig.findFirst.mockResolvedValue(null);
      const result = await service.getBuyOnceEligibility(USER);
      expect(result.eligible).toBe(false);
      expect(result.blockedReason).toBe('PLAN_NOT_CONFIGURED');
    });
  });

  // ══════════════════════════════════════════════════════════════
  //  BUY ONCE — QUOTE
  // ══════════════════════════════════════════════════════════════

  describe('createBuyOnceQuote', () => {
    it('calculates amount server-side for qty=3', async () => {
      const result = await service.createBuyOnceQuote(USER, {
        quantityLitres: 3,
      });
      expect(result.plan).toBe(PlanType.BUY_ONCE);
      expect(result.quantity).toBe(3);
      expect(result.totalLitres).toBe(3);
      expect(result.sellingPricePerLitre).toBe(10000); // paise
      expect(result.totalSellingAmount).toBe(30000); // 3L × ₹100 = ₹300.00
      expect(result.totalActualAmount).toBe(36000); // 3L × ₹120 = ₹360.00
      expect(result.discountAmount).toBe(6000); // ₹60.00
      expect(result.deliveryOccurrences).toBe(1);
      expect(result.quoteId).toBeDefined();
    });

    it('quantity=1 accepted', async () => {
      const result = await service.createBuyOnceQuote(USER, {
        quantityLitres: 1,
      });
      expect(result.totalLitres).toBe(1);
    });

    it('quantity=5 accepted', async () => {
      const result = await service.createBuyOnceQuote(USER, {
        quantityLitres: 5,
      });
      expect(result.totalLitres).toBe(5);
    });

    it('quantity=0 rejected', async () => {
      await expect(
        service.createBuyOnceQuote(USER, { quantityLitres: 0 }),
      ).rejects.toThrow(BadRequestException);
    });

    it('quantity=6 rejected', async () => {
      await expect(
        service.createBuyOnceQuote(USER, { quantityLitres: 6 }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects when customer is ineligible (Trial used)', async () => {
      mockPrisma.planSelection.count
        .mockResolvedValueOnce(1) // trial check = used
        .mockResolvedValueOnce(0); // buy-once count
      await expect(
        service.createBuyOnceQuote(USER, { quantityLitres: 2 }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('8th use is rejected (eligibility check)', async () => {
      mockPrisma.planSelection.count
        .mockResolvedValueOnce(0) // trial check
        .mockResolvedValueOnce(7); // buy-once count = max
      await expect(
        service.createBuyOnceQuote(USER, { quantityLitres: 2 }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('frontend amount cannot override server calculation', async () => {
      const result = await service.createBuyOnceQuote(USER, {
        quantityLitres: 2,
      });
      // The service always uses config price, never a body-supplied amount.
      expect(result.totalSellingAmount).toBe(20000); // 2L × ₹100 = ₹200.00
      expect(result.sellingPricePerLitre).toBe(10000);
    });
  });

  // ══════════════════════════════════════════════════════════════
  //  TRIAL — ELIGIBILITY
  // ══════════════════════════════════════════════════════════════

  describe('getTrialEligibility', () => {
    it('new customer is eligible', async () => {
      const result = await service.getTrialEligibility(USER);
      expect(result.eligible).toBe(true);
      expect(result.used).toBe(false);
      expect(result.trialDurationDays).toBe(7);
    });

    it('after Buy Once used, Trial is unavailable', async () => {
      mockPrisma.planSelection.count.mockResolvedValueOnce(1); // buy once used
      const result = await service.getTrialEligibility(USER);
      expect(result.eligible).toBe(false);
      expect(result.blockedReason).toBe('BUY_ONCE_ALREADY_USED');
    });

    it('after Trial used, Trial is unavailable', async () => {
      mockPrisma.planSelection.count
        .mockResolvedValueOnce(0) // buy once check
        .mockResolvedValueOnce(1); // trial used
      const result = await service.getTrialEligibility(USER);
      expect(result.eligible).toBe(false);
      expect(result.used).toBe(true);
      expect(result.blockedReason).toBe('TRIAL_ALREADY_USED');
    });
  });

  // ══════════════════════════════════════════════════════════════
  //  TRIAL — QUOTE
  // ══════════════════════════════════════════════════════════════

  describe('createTrialQuote', () => {
    it('calculates 7-day trial amount server-side', async () => {
      const result = await service.createTrialQuote(USER, {
        quantityLitres: 2,
      });
      expect(result.plan).toBe(PlanType.SEVEN_DAY_TRIAL);
      expect(result.durationDays).toBe(7);
      expect(result.deliveryOccurrences).toBe(7);
      expect(result.quantity).toBe(2);
      expect(result.totalLitres).toBe(14);
      expect(result.totalSellingAmount).toBe(14 * 9500); // paise
      expect(result.discountAmount).toBe(14 * 11000 - 14 * 9500);
    });

    it('quantity=1 accepted', async () => {
      const result = await service.createTrialQuote(USER, {
        quantityLitres: 1,
      });
      expect(result.totalLitres).toBe(7);
    });

    it('quantity=5 accepted', async () => {
      const result = await service.createTrialQuote(USER, {
        quantityLitres: 5,
      });
      expect(result.totalLitres).toBe(35);
    });

    it('quantity=0 rejected', async () => {
      await expect(
        service.createTrialQuote(USER, { quantityLitres: 0 }),
      ).rejects.toThrow(BadRequestException);
    });

    it('quantity=6 rejected', async () => {
      await expect(
        service.createTrialQuote(USER, { quantityLitres: 6 }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects when ineligible (Buy Once used)', async () => {
      mockPrisma.planSelection.count.mockResolvedValueOnce(1); // buy once used
      await expect(
        service.createTrialQuote(USER, { quantityLitres: 2 }),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  // ══════════════════════════════════════════════════════════════
  //  MONTHLY — INFO
  // ══════════════════════════════════════════════════════════════

  describe('getMonthlyInfo', () => {
    it('returns monthly configuration', async () => {
      const result = await service.getMonthlyInfo();
      expect(result.available).toBe(true);
      expect(result.frequencies).toEqual(['DAILY', 'ALTERNATE_DAYS']);
      expect(result.quantityModes).toEqual(['FIXED', 'ALTERNATING']);
      expect(result.quantityMin).toBe(1);
      expect(result.quantityMax).toBe(5);
      expect(result.sellingPricePerLitre).toBe(9000); // paise
    });
  });

  // ══════════════════════════════════════════════════════════════
  //  MONTHLY — QUOTE
  // ══════════════════════════════════════════════════════════════

  describe('createMonthlyQuote', () => {
    it('DAILY + FIXED works', async () => {
      const result = await service.createMonthlyQuote(USER, {
        frequency: DeliveryFrequency.DAILY,
        quantityMode: QuantityMode.FIXED,
        quantity: 2,
      });
      expect(result.plan).toBe(PlanType.MONTHLY);
      expect(result.frequency).toBe(DeliveryFrequency.DAILY);
      expect(result.quantityMode).toBe(QuantityMode.FIXED);
      expect(result.quantity).toBe(2);
      expect(result.deliveryOccurrences).toBeGreaterThan(0);
      expect(result.totalLitres).toBe(result.deliveryOccurrences * 2);
      expect(result.totalSellingAmount).toBe(result.totalLitres * 9000); // paise
    });

    it('DAILY + ALTERNATING works', async () => {
      const result = await service.createMonthlyQuote(USER, {
        frequency: DeliveryFrequency.DAILY,
        quantityMode: QuantityMode.ALTERNATING,
        quantityA: 1,
        quantityB: 2,
      });
      expect(result.quantityA).toBe(1);
      expect(result.quantityB).toBe(2);
      expect(result.deliveryOccurrences).toBeGreaterThan(0);
      // Alternating: ceil(occ/2)*1 + floor(occ/2)*2
      const occ = result.deliveryOccurrences;
      const expectedLitres = Math.ceil(occ / 2) * 1 + Math.floor(occ / 2) * 2;
      expect(result.totalLitres).toBe(expectedLitres);
    });

    it('ALTERNATE_DAYS + FIXED works', async () => {
      const result = await service.createMonthlyQuote(USER, {
        frequency: DeliveryFrequency.ALTERNATE_DAYS,
        quantityMode: QuantityMode.FIXED,
        quantity: 3,
      });
      expect(result.frequency).toBe(DeliveryFrequency.ALTERNATE_DAYS);
      // Alternate days ~= ceil(days/2) occurrences
      expect(result.deliveryOccurrences).toBeGreaterThan(0);
      expect(result.totalLitres).toBe(result.deliveryOccurrences * 3);
    });

    it('rejects ALTERNATE_DAYS + ALTERNATING', async () => {
      await expect(
        service.createMonthlyQuote(USER, {
          frequency: DeliveryFrequency.ALTERNATE_DAYS,
          quantityMode: QuantityMode.ALTERNATING,
          quantityA: 1,
          quantityB: 2,
        }),
      ).rejects.toThrow(/ALTERNATING quantity mode is not supported for ALTERNATE_DAYS frequency/);
    });

    it('quantity range 1-5 for fixed', async () => {
      // min
      const r1 = await service.createMonthlyQuote(USER, {
        frequency: DeliveryFrequency.DAILY,
        quantityMode: QuantityMode.FIXED,
        quantity: 1,
      });
      expect(r1.quantity).toBe(1);

      // max
      const r5 = await service.createMonthlyQuote(USER, {
        frequency: DeliveryFrequency.DAILY,
        quantityMode: QuantityMode.FIXED,
        quantity: 5,
      });
      expect(r5.quantity).toBe(5);
    });

    it('quantity=0 rejected for fixed', async () => {
      await expect(
        service.createMonthlyQuote(USER, {
          frequency: DeliveryFrequency.DAILY,
          quantityMode: QuantityMode.FIXED,
          quantity: 0,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('quantity=6 rejected for fixed', async () => {
      await expect(
        service.createMonthlyQuote(USER, {
          frequency: DeliveryFrequency.DAILY,
          quantityMode: QuantityMode.FIXED,
          quantity: 6,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('quantityA=0 rejected for alternating', async () => {
      await expect(
        service.createMonthlyQuote(USER, {
          frequency: DeliveryFrequency.DAILY,
          quantityMode: QuantityMode.ALTERNATING,
          quantityA: 0,
          quantityB: 2,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('quantityB=6 rejected for alternating', async () => {
      await expect(
        service.createMonthlyQuote(USER, {
          frequency: DeliveryFrequency.DAILY,
          quantityMode: QuantityMode.ALTERNATING,
          quantityA: 2,
          quantityB: 6,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('missing quantity for FIXED mode rejected', async () => {
      await expect(
        service.createMonthlyQuote(USER, {
          frequency: DeliveryFrequency.DAILY,
          quantityMode: QuantityMode.FIXED,
        } as any),
      ).rejects.toThrow(BadRequestException);
    });

    it('missing quantityA for ALTERNATING mode rejected', async () => {
      await expect(
        service.createMonthlyQuote(USER, {
          frequency: DeliveryFrequency.DAILY,
          quantityMode: QuantityMode.ALTERNATING,
          quantityB: 2,
        } as any),
      ).rejects.toThrow(BadRequestException);
    });

    it('missing quantityB for ALTERNATING mode rejected', async () => {
      await expect(
        service.createMonthlyQuote(USER, {
          frequency: DeliveryFrequency.DAILY,
          quantityMode: QuantityMode.ALTERNATING,
          quantityA: 1,
        } as any),
      ).rejects.toThrow(BadRequestException);
    });

    it('amount calculated server-side, not from frontend', async () => {
      const result = await service.createMonthlyQuote(USER, {
        frequency: DeliveryFrequency.DAILY,
        quantityMode: QuantityMode.FIXED,
        quantity: 2,
      });
      // Always uses config price.
      expect(result.sellingPricePerLitre).toBe(9000); // paise
    });
  });

  // ══════════════════════════════════════════════════════════════
  //  DELIVERY OCCURRENCE CALCULATION
  // ══════════════════════════════════════════════════════════════

  describe('calculateMonthlyDeliveryOccurrences (fixed 30 days rolling schedule)', () => {
    it('Start of month: DAILY = 30 across 30 days', () => {
      expect(
        calculateMonthlyDeliveryOccurrences(
          DeliveryFrequency.DAILY,
          new Date(2027, 0, 1),
        ),
      ).toBe(30);
    });

    it('Start of month: ALTERNATE_DAYS = 15 across 30 days', () => {
      expect(
        calculateMonthlyDeliveryOccurrences(
          DeliveryFrequency.ALTERNATE_DAYS,
          new Date(2027, 0, 1),
        ),
      ).toBe(15);
    });

    it('MID-MONTH: Oct 15 DAILY = 30 (Oct 15 to Nov 13, rolling 30 days)', () => {
      expect(
        calculateMonthlyDeliveryOccurrences(
          DeliveryFrequency.DAILY,
          new Date(2026, 9, 15),
        ),
      ).toBe(30);
    });

    it('MID-MONTH: Oct 15 ALTERNATE_DAYS = 15 across rolling 30 days', () => {
      expect(
        calculateMonthlyDeliveryOccurrences(
          DeliveryFrequency.ALTERNATE_DAYS,
          new Date(2026, 9, 15),
        ),
      ).toBe(15);
    });

    it('NEAR MONTH-END: Jan 31 DAILY = 30 (Jan 31 to Mar 1, rolling 30 days)', () => {
      expect(
        calculateMonthlyDeliveryOccurrences(
          DeliveryFrequency.DAILY,
          new Date(2027, 0, 31),
        ),
      ).toBe(30);
    });

    it('NEAR MONTH-END: Jan 30 ALTERNATE_DAYS = 15 across rolling 30 days', () => {
      expect(
        calculateMonthlyDeliveryOccurrences(
          DeliveryFrequency.ALTERNATE_DAYS,
          new Date(2027, 0, 30),
        ),
      ).toBe(15);
    });

    it('FEB mid-month: Feb 27 DAILY = 30 across rolling 30 days', () => {
      expect(
        calculateMonthlyDeliveryOccurrences(
          DeliveryFrequency.DAILY,
          new Date(2028, 1, 27),
        ),
      ).toBe(30);
    });

    it('FEB mid-month: Feb 27 ALTERNATE_DAYS = 15 across rolling 30 days', () => {
      expect(
        calculateMonthlyDeliveryOccurrences(
          DeliveryFrequency.ALTERNATE_DAYS,
          new Date(2028, 1, 27),
        ),
      ).toBe(15);
    });
  });

  describe('mid-month materialization (generateDeliveryDates from the start date)', () => {
    it('DAILY from Oct 15 produces NO deliveries on Oct 1-14', () => {
      const dates = generateDeliveryDates(
        DeliveryFrequency.DAILY,
        new Date(2026, 9, 15),
        new Date(2026, 9, 31),
      );
      expect(dates[0].toISOString().slice(0, 10)).toBe('2026-10-15');
      expect(dates[dates.length - 1].toISOString().slice(0, 10)).toBe(
        '2026-10-31',
      );
      expect(dates).toHaveLength(17);
      expect(dates.every((d) => d.getUTCDate() >= 15)).toBe(true); // never before the start date
    });

    it('ALTERNATE_DAYS from Oct 15 delivers 15,17,...,31', () => {
      const dates = generateDeliveryDates(
        DeliveryFrequency.ALTERNATE_DAYS,
        new Date(2026, 9, 15),
        new Date(2026, 9, 31),
      );
      expect(dates.map((d) => d.getUTCDate())).toEqual([
        15, 17, 19, 21, 23, 25, 27, 29, 31,
      ]);
    });

    it('respects the end boundary (never past end of month)', () => {
      const dates = generateDeliveryDates(
        DeliveryFrequency.DAILY,
        new Date(2027, 1, 27), // Feb 27 2027 (non-leap)
        new Date(2027, 1, 28),
      );
      expect(dates.map((d) => d.toISOString().slice(0, 10))).toEqual([
        '2027-02-27',
        '2027-02-28',
      ]);
    });
  });

  describe('money is exact integer paise (no float drift)', () => {
    it('fractional-rupee price × litres stays an exact integer in paise', () => {
      // ₹99.50/L = 9950 paise. 3L selling = 29850 paise = ₹298.50 exactly.
      const pricePaise = 9950;
      const litres = 3;
      const total = pricePaise * litres;
      expect(total).toBe(29850);
      expect(Number.isInteger(total)).toBe(true);
    });

    it('the classic 0.1+0.2 float trap does not occur with paise', () => {
      // ₹0.10 + ₹0.20 in paise = 10 + 20 = 30 paise exactly (float would be 0.30000000000000004).
      expect(10 + 20).toBe(30);
    });

    it('quote amounts from the service are whole integers (paise)', async () => {
      const r = await service.createBuyOnceQuote(USER, { quantityLitres: 3 });
      for (const v of [
        r.totalSellingAmount,
        r.totalActualAmount,
        r.discountAmount,
        r.sellingPricePerLitre,
        r.actualPricePerLitre,
      ]) {
        expect(Number.isInteger(v)).toBe(true);
      }
    });
  });

  describe('calculateTotalLitres', () => {
    it('DAILY + FIXED: 30 occ × 2L = 60', () => {
      expect(
        calculateTotalLitres(
          DeliveryFrequency.DAILY,
          QuantityMode.FIXED,
          30,
          2,
        ),
      ).toBe(60);
    });

    it('DAILY + ALTERNATING: 30 occ, 1L/2L = 15×1+15×2 = 45', () => {
      expect(
        calculateTotalLitres(
          DeliveryFrequency.DAILY,
          QuantityMode.ALTERNATING,
          30,
          undefined,
          1,
          2,
        ),
      ).toBe(45);
    });

    it('ALTERNATE_DAYS + FIXED: 15 occ × 2L = 30', () => {
      expect(
        calculateTotalLitres(
          DeliveryFrequency.ALTERNATE_DAYS,
          QuantityMode.FIXED,
          15,
          2,
        ),
      ).toBe(30);
    });

    it('ALTERNATE_DAYS + ALTERNATING: 15 occ, 1L/2L = 8×1+7×2 = 22', () => {
      expect(
        calculateTotalLitres(
          DeliveryFrequency.ALTERNATE_DAYS,
          QuantityMode.ALTERNATING,
          15,
          undefined,
          1,
          2,
        ),
      ).toBe(22);
    });

    it('odd occurrences: 31 DAILY ALTERNATING 3L/5L = 16×3+15×5 = 123', () => {
      expect(
        calculateTotalLitres(
          DeliveryFrequency.DAILY,
          QuantityMode.ALTERNATING,
          31,
          undefined,
          3,
          5,
        ),
      ).toBe(123);
    });
  });

  // ══════════════════════════════════════════════════════════════
  //  CONFIRM PLAN
  // ══════════════════════════════════════════════════════════════

  describe('generateDeliveryDates (shared delivery helper)', () => {
    it('DAILY yields every calendar day in the inclusive range', () => {
      const dates = generateDeliveryDates(
        DeliveryFrequency.DAILY,
        new Date(2026, 0, 1),
        new Date(2026, 0, 5),
      );
      expect(dates.map((d) => d.toISOString().slice(0, 10))).toEqual([
        '2026-01-01',
        '2026-01-02',
        '2026-01-03',
        '2026-01-04',
        '2026-01-05',
      ]);
    });

    it('ALTERNATE_DAYS delivers on day 1, 3, 5 (every other day from start)', () => {
      const dates = generateDeliveryDates(
        DeliveryFrequency.ALTERNATE_DAYS,
        new Date(2026, 0, 1),
        new Date(2026, 0, 6),
      );
      expect(dates.map((d) => d.toISOString().slice(0, 10))).toEqual([
        '2026-01-01',
        '2026-01-03',
        '2026-01-05',
      ]);
    });

    it('spans month boundaries without assuming 30 days (Feb 2028 leap)', () => {
      const dates = generateDeliveryDates(
        DeliveryFrequency.DAILY,
        new Date(2028, 1, 1),
        new Date(2028, 1, 29),
      );
      expect(dates).toHaveLength(29); // 2028 is a leap year
    });
  });

  // ══════════════════════════════════════════════════════════════
  //  IST BUSINESS CALENDAR & 23:00 ORDER CUT-OFF
  // ══════════════════════════════════════════════════════════════

  /**
   * Builds the instant at which it is `hh:mm` IST on the given Indian
   * calendar date, expressed as a UTC instant.
   *
   * Constructed from an explicit UTC epoch minus the +05:30 offset, so these
   * tests assert the same thing no matter what TZ the runner has — which is
   * the whole point of the helpers under test.
   */
  function istInstant(
    year: number,
    month1: number,
    day: number,
    hh: number,
    mm = 0,
  ): Date {
    return new Date(
      Date.UTC(year, month1 - 1, day, hh, mm) - IST_UTC_OFFSET_MINUTES * 60_000,
    );
  }

  function isoDate(d: Date): string {
    return d.toISOString().slice(0, 10);
  }

  describe('toIstDateOnly (business calendar date)', () => {
    it("returns the Indian calendar date, not the server's", () => {
      // 20:00 UTC on 10 Oct is already 01:30 IST on 11 Oct.
      expect(isoDate(toIstDateOnly(new Date('2026-10-10T20:00:00Z')))).toBe(
        '2026-10-11',
      );
      // 18:29 UTC is still 23:59 IST on the 10th.
      expect(isoDate(toIstDateOnly(new Date('2026-10-10T18:29:00Z')))).toBe(
        '2026-10-10',
      );
      // 18:30 UTC is exactly 00:00 IST on the 11th.
      expect(isoDate(toIstDateOnly(new Date('2026-10-10T18:30:00Z')))).toBe(
        '2026-10-11',
      );
    });

    it('leaves an already date-only value (Postgres DATE) untouched', () => {
      // Prisma hands DATE columns back as midnight UTC; shifting into IST must
      // not move the calendar day.
      expect(isoDate(toIstDateOnly(new Date('2026-10-15T00:00:00Z')))).toBe(
        '2026-10-15',
      );
      expect(isoDate(toIstDateOnly(new Date('2026-01-01T00:00:00Z')))).toBe(
        '2026-01-01',
      );
    });

    it('normalises to midnight UTC', () => {
      const d = toIstDateOnly(new Date('2026-10-10T20:00:00Z'));
      expect(d.getUTCHours()).toBe(0);
      expect(d.getUTCMinutes()).toBe(0);
      expect(d.getUTCSeconds()).toBe(0);
      expect(d.getUTCMilliseconds()).toBe(0);
    });

    it('toDateOnly delegates to the IST helper', () => {
      const instant = new Date('2026-10-10T20:00:00Z');
      expect(toDateOnly(instant)).toEqual(toIstDateOnly(instant));
    });
  });

  describe('istMinutesSinceMidnight (business wall clock)', () => {
    it('reads IST, so the cut-off never follows the server clock', () => {
      expect(istMinutesSinceMidnight(istInstant(2026, 10, 10, 22, 59))).toBe(
        22 * 60 + 59,
      );
      expect(istMinutesSinceMidnight(istInstant(2026, 10, 10, 23, 0))).toBe(
        ORDER_CUTOFF_MINUTES_IST,
      );
      expect(istMinutesSinceMidnight(istInstant(2026, 10, 10, 0, 0))).toBe(0);
    });
  });

  describe('getOrderCutoffPolicy', () => {
    it('reports 23:00 Asia/Kolkata with its lead days', () => {
      expect(getOrderCutoffPolicy()).toEqual({
        time: '23:00',
        timeLabel: '11:00 PM',
        timezone: 'Asia/Kolkata',
        leadDaysBeforeCutoff: 1,
        leadDaysAfterCutoff: 2,
      });
    });
  });

  describe('isAfterOrderCutoff', () => {
    it('is false before 23:00 IST and true from 23:00 IST onwards', () => {
      expect(isAfterOrderCutoff(istInstant(2026, 10, 10, 22, 59))).toBe(false);
      expect(isAfterOrderCutoff(istInstant(2026, 10, 10, 23, 0))).toBe(true);
      expect(isAfterOrderCutoff(istInstant(2026, 10, 10, 23, 1))).toBe(true);
    });
  });

  describe('resolveFirstDeliveryDate (23:00 IST cut-off)', () => {
    it('22:59 IST on 10 Oct schedules 11 Oct', () => {
      expect(
        isoDate(resolveFirstDeliveryDate(istInstant(2026, 10, 10, 22, 59))),
      ).toBe('2026-10-11');
    });

    it("exactly 23:00 IST on 10 Oct schedules 12 Oct (the cut-off instant is 'after')", () => {
      expect(
        isoDate(resolveFirstDeliveryDate(istInstant(2026, 10, 10, 23, 0))),
      ).toBe('2026-10-12');
    });

    it('23:01 IST on 10 Oct schedules 12 Oct', () => {
      expect(
        isoDate(resolveFirstDeliveryDate(istInstant(2026, 10, 10, 23, 1))),
      ).toBe('2026-10-12');
    });

    it('is never same-day, even at 00:01 IST', () => {
      expect(
        isoDate(resolveFirstDeliveryDate(istInstant(2026, 10, 10, 0, 1))),
      ).toBe('2026-10-11');
    });

    it('gives the same answer for a UTC-clock server as for an IST one', () => {
      // 17:29 UTC == 22:59 IST (before the cut-off).
      expect(
        isoDate(resolveFirstDeliveryDate(new Date('2026-10-10T17:29:00Z'))),
      ).toBe('2026-10-11');
      // 17:30 UTC == 23:00 IST (at the cut-off).
      expect(
        isoDate(resolveFirstDeliveryDate(new Date('2026-10-10T17:30:00Z'))),
      ).toBe('2026-10-12');
    });

    it('handles the IST midnight crossing without skipping a day', () => {
      // 18:29 UTC is 23:59 IST on the 10th -> after cut-off -> 12 Oct.
      expect(
        isoDate(resolveFirstDeliveryDate(new Date('2026-10-10T18:29:00Z'))),
      ).toBe('2026-10-12');
      // One minute later it is 00:00 IST on the 11th -> before cut-off -> 12 Oct.
      expect(
        isoDate(resolveFirstDeliveryDate(new Date('2026-10-10T18:30:00Z'))),
      ).toBe('2026-10-12');
      // And 00:01 IST on the 11th is still 12 Oct.
      expect(
        isoDate(resolveFirstDeliveryDate(new Date('2026-10-10T18:31:00Z'))),
      ).toBe('2026-10-12');
    });

    it('rolls over a month end', () => {
      expect(
        isoDate(resolveFirstDeliveryDate(istInstant(2026, 10, 31, 10, 0))),
      ).toBe('2026-11-01');
      expect(
        isoDate(resolveFirstDeliveryDate(istInstant(2026, 10, 31, 23, 30))),
      ).toBe('2026-11-02');
    });

    it('rolls over a year end', () => {
      expect(
        isoDate(resolveFirstDeliveryDate(istInstant(2026, 12, 31, 10, 0))),
      ).toBe('2027-01-01');
      expect(
        isoDate(resolveFirstDeliveryDate(istInstant(2026, 12, 31, 23, 30))),
      ).toBe('2027-01-02');
    });

    it('rolls over a February end in a leap year', () => {
      expect(
        isoDate(resolveFirstDeliveryDate(istInstant(2028, 2, 28, 23, 30))),
      ).toBe('2028-03-01');
      expect(
        isoDate(resolveFirstDeliveryDate(istInstant(2028, 2, 29, 10, 0))),
      ).toBe('2028-03-01');
    });

    it('ignores the delivery window entirely', () => {
      // The window used to double as the cut-off. It takes no argument now, so
      // a plan delivering 06:00-11:00 and one delivering 16:00-18:00 schedule
      // identically — only the clock matters.
      const beforeCutoff = istInstant(2026, 10, 10, 12, 0);
      expect(isoDate(resolveFirstDeliveryDate(beforeCutoff))).toBe(
        '2026-10-11',
      );
      expect(resolveFirstDeliveryDate.length).toBe(0);
    });
  });

  describe('resolveScheduleFromQuote under the cut-off', () => {
    const buyOnceQuote = {
      planType: PlanType.BUY_ONCE,
      frequency: null,
      quantityMode: null,
      quantity: 2,
      quantityA: null,
      quantityB: null,
      deliveryOccurrences: 1,
      billingPeriodStart: null,
      billingPeriodEnd: null,
    };

    const trialQuote = {
      ...buyOnceQuote,
      planType: PlanType.SEVEN_DAY_TRIAL,
      deliveryOccurrences: TRIAL_DURATION_DAYS,
    };

    it('BUY_ONCE lands on the next day before the cut-off', () => {
      const schedule = service.resolveScheduleFromQuote(
        buyOnceQuote,
        istInstant(2026, 10, 10, 22, 59),
      );
      expect(isoDate(schedule.start)).toBe('2026-10-11');
      // A single delivery: start and end are the same day.
      expect(schedule.end).toEqual(schedule.start);
    });

    it('BUY_ONCE lands two days out at/after the cut-off', () => {
      expect(
        isoDate(
          service.resolveScheduleFromQuote(
            buyOnceQuote,
            istInstant(2026, 10, 10, 23, 0),
          ).start,
        ),
      ).toBe('2026-10-12');
      expect(
        isoDate(
          service.resolveScheduleFromQuote(
            buyOnceQuote,
            istInstant(2026, 10, 10, 23, 1),
          ).start,
        ),
      ).toBe('2026-10-12');
    });

    it('SEVEN_DAY_TRIAL keeps its 7-day duration before the cut-off', () => {
      const schedule = service.resolveScheduleFromQuote(
        trialQuote,
        istInstant(2026, 10, 10, 22, 59),
      );
      expect(isoDate(schedule.start)).toBe('2026-10-11');
      expect(isoDate(schedule.end)).toBe('2026-10-17');
      expect(
        generateDeliveryDates(schedule.frequency, schedule.start, schedule.end),
      ).toHaveLength(TRIAL_DURATION_DAYS);
    });

    it('SEVEN_DAY_TRIAL keeps its 7-day duration after the cut-off, just shifted', () => {
      const schedule = service.resolveScheduleFromQuote(
        trialQuote,
        istInstant(2026, 10, 10, 23, 1),
      );
      expect(isoDate(schedule.start)).toBe('2026-10-12');
      expect(isoDate(schedule.end)).toBe('2026-10-18');
      expect(
        generateDeliveryDates(schedule.frequency, schedule.start, schedule.end),
      ).toHaveLength(TRIAL_DURATION_DAYS);
    });

    it('SEVEN_DAY_TRIAL spans a month end correctly', () => {
      const schedule = service.resolveScheduleFromQuote(
        trialQuote,
        istInstant(2026, 10, 28, 23, 30),
      );
      expect(isoDate(schedule.start)).toBe('2026-10-30');
      expect(isoDate(schedule.end)).toBe('2026-11-05');
      expect(
        generateDeliveryDates(schedule.frequency, schedule.start, schedule.end),
      ).toHaveLength(TRIAL_DURATION_DAYS);
    });

    it('MONTHLY uses the immutable quoted billing period when it is still future', () => {
      const billingStart = new Date(Date.UTC(2026, 9, 11));
      const billingEnd = new Date(Date.UTC(2026, 9, 31));
      const schedule = service.resolveScheduleFromQuote(
        {
          ...buyOnceQuote,
          planType: PlanType.MONTHLY,
          frequency: DeliveryFrequency.DAILY,
          quantityMode: QuantityMode.FIXED,
          deliveryOccurrences: 21,
          billingPeriodStart: billingStart,
          billingPeriodEnd: billingEnd,
        },
        istInstant(2026, 10, 10, 22, 59),
      );
      expect(schedule.start).toEqual(billingStart);
      expect(schedule.end).toEqual(billingEnd);
    });
  });

  describe('MONTHLY stale-quote policy (late cash confirmation)', () => {
    function monthlyQuote(
      billingStart: Date,
      billingEnd: Date,
      occurrences: number,
      frequency: DeliveryFrequency = DeliveryFrequency.DAILY,
    ) {
      return {
        planType: PlanType.MONTHLY,
        frequency,
        quantityMode: QuantityMode.FIXED,
        quantity: 2,
        quantityA: null,
        quantityB: null,
        deliveryOccurrences: occurrences,
        billingPeriodStart: billingStart,
        billingPeriodEnd: billingEnd,
      };
    }

    it('never materialises a start date in the past', () => {
      // Quoted for 5 Oct, confirmed on 10 Oct.
      const schedule = service.resolveScheduleFromQuote(
        monthlyQuote(
          new Date(Date.UTC(2026, 9, 5)),
          new Date(Date.UTC(2026, 9, 31)),
          27,
        ),
        istInstant(2026, 10, 10, 10, 0),
      );
      expect(isoDate(schedule.start)).toBe('2026-10-11');
      expect(schedule.start.getTime()).toBeGreaterThan(
        istInstant(2026, 10, 10, 10, 0).getTime(),
      );
    });

    it('preserves the paid occurrence count when it shifts the window', () => {
      const schedule = service.resolveScheduleFromQuote(
        monthlyQuote(
          new Date(Date.UTC(2026, 9, 5)),
          new Date(Date.UTC(2026, 9, 31)),
          27,
        ),
        istInstant(2026, 10, 10, 10, 0),
      );
      expect(
        generateDeliveryDates(schedule.frequency, schedule.start, schedule.end),
      ).toHaveLength(27);
    });

    it('preserves the occurrence count for an ALTERNATE_DAYS plan too', () => {
      const schedule = service.resolveScheduleFromQuote(
        monthlyQuote(
          new Date(Date.UTC(2026, 9, 5)),
          new Date(Date.UTC(2026, 9, 31)),
          14,
          DeliveryFrequency.ALTERNATE_DAYS,
        ),
        istInstant(2026, 10, 10, 10, 0),
      );
      expect(isoDate(schedule.start)).toBe('2026-10-11');
      expect(
        generateDeliveryDates(schedule.frequency, schedule.start, schedule.end),
      ).toHaveLength(14);
    });

    it('does not touch the quote, so the price the customer paid is unchanged', () => {
      const quote = monthlyQuote(
        new Date(Date.UTC(2026, 9, 5)),
        new Date(Date.UTC(2026, 9, 31)),
        27,
      );
      const before = JSON.stringify(quote);
      service.resolveScheduleFromQuote(quote, istInstant(2026, 10, 10, 10, 0));
      expect(JSON.stringify(quote)).toBe(before);
    });
  });

  describe('delivery window validation', () => {
    const base = {
      actualPricePerLitre: 9500,
      sellingPricePerLitre: 8500,
      quantityMin: 1,
      quantityMax: 5,
      dailyEnabled: true,
      alternateDaysEnabled: true,
      fixedQuantityEnabled: true,
      alternatingQuantityEnabled: true,
    };

    it('accepts a window whose start precedes its end', () => {
      expect(() =>
        service.validateAdminPlanConfiguration(PlanType.BUY_ONCE, {
          ...base,
          deliveryStartTime: '06:00',
          deliveryEndTime: '11:00',
        }),
      ).not.toThrow();
    });

    it('accepts a window unrelated to the order cut-off', () => {
      // The cut-off is 23:00 IST; an afternoon window is perfectly valid.
      expect(() =>
        service.validateAdminPlanConfiguration(PlanType.BUY_ONCE, {
          ...base,
          deliveryStartTime: '16:00',
          deliveryEndTime: '18:00',
        }),
      ).not.toThrow();
    });

    it('rejects an inverted window', () => {
      expect(() =>
        service.validateAdminPlanConfiguration(PlanType.BUY_ONCE, {
          ...base,
          deliveryStartTime: '11:00',
          deliveryEndTime: '06:00',
        }),
      ).toThrow(BadRequestException);
    });

    it('rejects a zero-length window', () => {
      expect(() =>
        service.validateAdminPlanConfiguration(PlanType.BUY_ONCE, {
          ...base,
          deliveryStartTime: '06:00',
          deliveryEndTime: '06:00',
        }),
      ).toThrow(BadRequestException);
    });

    it('skips the rule when either side is unset (PATCH of one field only)', () => {
      expect(() =>
        service.validateAdminPlanConfiguration(PlanType.BUY_ONCE, {
          ...base,
          deliveryStartTime: '06:00',
          deliveryEndTime: null,
        }),
      ).not.toThrow();
    });
  });

  describe('delivery window is never fabricated', () => {
    it('plans overview reports null for an unconfigured window', async () => {
      mockPrisma.planConfig.findFirst.mockResolvedValue(null);
      mockPrisma.planConfig.findMany.mockResolvedValue([]);
      mockPrisma.planSelection.count.mockResolvedValue(0);

      const res = await service.getPlansOverview(USER);
      for (const plan of res.plans) {
        expect(plan.deliveryStartTime ?? null).toBeNull();
        expect(plan.deliveryEndTime ?? null).toBeNull();
      }
    });

    it('plans overview exposes the cut-off policy', async () => {
      mockPrisma.planConfig.findFirst.mockResolvedValue(null);
      mockPrisma.planSelection.count.mockResolvedValue(0);

      const res = await service.getPlansOverview(USER);
      expect(res.orderCutoff).toEqual(getOrderCutoffPolicy());
    });
  });

  describe('quantityForOccurrence (alternating by occurrence, not day)', () => {
    it('FIXED returns the constant quantity', () => {
      expect(quantityForOccurrence(QuantityMode.FIXED, 1, 3)).toBe(3);
      expect(quantityForOccurrence(QuantityMode.FIXED, 4, 3)).toBe(3);
    });

    it('ALTERNATING maps odd occurrence -> A, even -> B', () => {
      expect(
        quantityForOccurrence(QuantityMode.ALTERNATING, 1, null, 1, 2),
      ).toBe(1);
      expect(
        quantityForOccurrence(QuantityMode.ALTERNATING, 2, null, 1, 2),
      ).toBe(2);
      expect(
        quantityForOccurrence(QuantityMode.ALTERNATING, 3, null, 1, 2),
      ).toBe(1);
      expect(
        quantityForOccurrence(QuantityMode.ALTERNATING, 4, null, 1, 2),
      ).toBe(2);
    });
  });

  describe('confirmPlan', () => {
    const validQuote = {
      id: 'quote-1',
      userId: USER,
      planType: PlanType.BUY_ONCE,
      status: PlanQuoteStatus.PENDING,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000), // 1h future
      totalSellingAmount: 300,
    };

    beforeEach(() => {
      // Wire up the transaction mock to execute the callback with the same
      // mock prisma so inner queries work.
      mockPrisma.$transaction.mockImplementation(async (fn: any) => {
        return fn({
          planQuote: mockPrisma.planQuote,
          planSelection: mockPrisma.planSelection,
          planDelivery: mockPrisma.planDelivery,
          planConfig: mockPrisma.planConfig,
          order: mockPrisma.order,
          invoice: mockPrisma.invoice,
          customerAddress: mockPrisma.customerAddress,
          wallet: mockPrisma.wallet,
          walletTransaction: mockPrisma.walletTransaction,
          walletCreditRequest: mockPrisma.walletCreditRequest,
          cashCollection: mockPrisma.cashCollection,
          $executeRaw: mockPrisma.$executeRaw,
        });
      });
      // materializeDeliveries loads the plan config to price orders and lists
      // the just-created deliveries. Returning [] keeps these unit tests focused
      // on confirmPlan; full order materialisation is covered by the
      // cash-plan-wallet integration spec.
      mockPrisma.planConfig.findUnique.mockImplementation(({ where }: any) => {
        switch (where.planType) {
          case PlanType.BUY_ONCE:
            return buyOnceConfig;
          case PlanType.SEVEN_DAY_TRIAL:
            return trialConfig;
          case PlanType.MONTHLY:
            return monthlyConfig;
          default:
            return null;
        }
      });
      mockPrisma.planDelivery.findMany.mockResolvedValue([]);
      mockPrisma.planQuote.findUnique.mockResolvedValue(validQuote);
      mockPrisma.planQuote.update.mockResolvedValue({
        ...validQuote,
        status: PlanQuoteStatus.CONFIRMED,
      });
      mockPrisma.planQuote.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.planSelection.create.mockImplementation(({ data }: any) => ({
        id: 'sel-1',
        ...data,
      }));
      mockPrisma.planSelection.update.mockImplementation(({ data }: any) => ({
        id: 'sel-1',
        ...data,
      }));
      mockPrisma.wallet.findUnique.mockResolvedValue({
        userId: USER,
        balancePaise: 999_999,
      });
    });

    // ── Per-delivery billing: a purchase is an enrolment, not a payment ──

    it('enrols via WALLET without debiting, scheduling or creating a cash collection', async () => {
      const result = await service.confirmPlan(USER, {
        quoteId: 'quote-1',
        paymentMethod: PlanPaymentMethod.WALLET,
      });

      expect(result.selectionId).toBe('sel-1');
      expect(result.status).toBe(PlanSelectionStatus.PENDING_APPROVAL);
      expect(result.billingModel).toBe('PER_DELIVERY');
      expect(result.paymentMethod).toBe(PlanPaymentMethod.WALLET);
      expect(result.paidAmountPaise).toBe(0);
      expect(result.expectedTotalPaise).toBe(300);
      expect(result.cashCollectionId).toBeUndefined();

      expect(mockPrisma.planSelection.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          status: PlanSelectionStatus.PENDING_APPROVAL,
          billingModel: 'PER_DELIVERY',
        }),
      });
      expect(mockWalletService.debitWalletWithin).not.toHaveBeenCalled();
      expect(mockPrisma.cashCollection.create).not.toHaveBeenCalled();
      expect(mockPrisma.planDelivery.createMany).not.toHaveBeenCalled();
      expect(mockPrisma.order.create).not.toHaveBeenCalled();
    });

    it('enrols via CASH creating a pending cash collection request for admin wallet', async () => {
      mockPrisma.cashCollection.create.mockResolvedValueOnce({
        id: 'cash-col-1',
        userId: USER,
        planSelectionId: 'sel-1',
        amountPaise: 300,
        status: 'PENDING',
      });

      const result = await service.confirmPlan(USER, {
        quoteId: 'quote-1',
        paymentMethod: PlanPaymentMethod.CASH,
      });

      expect(result.selectionId).toBe('sel-1');
      expect(result.status).toBe(PlanSelectionStatus.PENDING_APPROVAL);
      expect(result.billingModel).toBe('PER_DELIVERY');
      expect(result.paymentMethod).toBe(PlanPaymentMethod.CASH);
      expect(result.paidAmountPaise).toBe(0);
      expect(result.cashCollectionId).toBe('cash-col-1');

      expect(mockPrisma.cashCollection.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId: USER,
          planSelectionId: 'sel-1',
          amountPaise: 300,
          status: 'PENDING',
        }),
      });
      expect(mockWalletService.debitWalletWithin).not.toHaveBeenCalled();
      expect(mockPrisma.planDelivery.createMany).not.toHaveBeenCalled();
      expect(mockPrisma.order.create).not.toHaveBeenCalled();
    });

    it('enrols even when the wallet is empty, and reports funding as not confirmed', async () => {
      mockPrisma.wallet.findMany.mockResolvedValue([
        { id: 'w-1', userId: USER, balancePaise: 0 },
      ]);
      mockPrisma.walletCreditRequest.groupBy.mockResolvedValue([
        { walletId: 'w-1', _count: { _all: 1 }, _sum: { amountPaise: 200000 } },
      ]);

      const result = await service.confirmPlan(USER, {
        quoteId: 'quote-1',
        paymentMethod: PlanPaymentMethod.WALLET,
      });

      expect(result.status).toBe(PlanSelectionStatus.PENDING_APPROVAL);
      expect(result.funding).toEqual({
        status: 'PENDING_APPROVAL',
        walletBalancePaise: 0,
        hasCompletedCredit: true,
        pendingCreditCount: 1,
        pendingCreditPaise: 200000,
      });
      expect(mockWalletService.debitWalletWithin).not.toHaveBeenCalled();
    });

    it('leaves a funded wallet balance untouched at purchase', async () => {
      mockPrisma.wallet.findMany.mockResolvedValue([
        { id: 'w-1', userId: USER, balancePaise: 200000 },
      ]);
      mockPrisma.walletTransaction.groupBy.mockResolvedValue([
        { walletId: 'w-1', _count: { _all: 1 } },
      ]);

      const result = await service.confirmPlan(USER, {
        quoteId: 'quote-1',
        paymentMethod: PlanPaymentMethod.WALLET,
      });

      expect(result.funding?.status).toBe('CONFIRMED');
      expect(result.funding?.walletBalancePaise).toBe(200000);
      expect(mockWalletService.debitWalletWithin).not.toHaveBeenCalled();
    });

    it('rejects the purchase when the quote was confirmed by a concurrent request', async () => {
      mockPrisma.planQuote.updateMany.mockResolvedValue({ count: 0 });
      await expect(
        service.confirmPlan(USER, {
          quoteId: 'quote-1',
          paymentMethod: PlanPaymentMethod.WALLET,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws NotFound when quote does not exist', async () => {
      mockPrisma.planQuote.findUnique.mockResolvedValue(null);
      await expect(
        service.confirmPlan(USER, {
          quoteId: 'no-such',
          paymentMethod: PlanPaymentMethod.WALLET,
        }),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws NotFound when quote belongs to another user (IDOR)', async () => {
      mockPrisma.planQuote.findUnique.mockResolvedValue({
        ...validQuote,
        userId: OTHER,
      });
      await expect(
        service.confirmPlan(USER, {
          quoteId: 'quote-1',
          paymentMethod: PlanPaymentMethod.WALLET,
        }),
      ).rejects.toThrow(NotFoundException);
    });

    it('rejects already-confirmed quote', async () => {
      mockPrisma.planQuote.findUnique.mockResolvedValue({
        ...validQuote,
        status: PlanQuoteStatus.CONFIRMED,
      });
      await expect(
        service.confirmPlan(USER, {
          quoteId: 'quote-1',
          paymentMethod: PlanPaymentMethod.WALLET,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects expired quote', async () => {
      mockPrisma.planQuote.findUnique.mockResolvedValue({
        ...validQuote,
        expiresAt: new Date(Date.now() - 1000), // Past
      });
      await expect(
        service.confirmPlan(USER, {
          quoteId: 'quote-1',
          paymentMethod: PlanPaymentMethod.WALLET,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('re-checks Buy Once eligibility in the transaction (Trial used)', async () => {
      // First planSelection.count in transaction returns 1 (trial used).
      mockPrisma.planSelection.count.mockResolvedValueOnce(1);
      await expect(
        service.confirmPlan(USER, {
          quoteId: 'quote-1',
          paymentMethod: PlanPaymentMethod.WALLET,
        }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('re-checks Trial eligibility in the transaction (Buy Once used)', async () => {
      mockPrisma.planQuote.findUnique.mockResolvedValue({
        ...validQuote,
        planType: PlanType.SEVEN_DAY_TRIAL,
      });
      // First planSelection.count for buy-once check returns 1.
      mockPrisma.planSelection.count.mockResolvedValueOnce(1);
      await expect(
        service.confirmPlan(USER, {
          quoteId: 'quote-1',
          paymentMethod: PlanPaymentMethod.WALLET,
        }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('is race-safe: advisory lock serializes same-user confirmations', async () => {
      await service.confirmPlan(USER, {
        quoteId: 'quote-1',
        paymentMethod: PlanPaymentMethod.WALLET,
      });
      expect(mockPrisma.$executeRaw).toHaveBeenCalledTimes(1);
      const sql = mockPrisma.$executeRaw.mock.calls[0][0].join('?');
      expect(sql).toContain('pg_advisory_xact_lock');
    });

    it('acquires a per-user advisory lock to serialize confirmations (DB-level cross-quote race guard)', async () => {
      await service.confirmPlan(USER, {
        quoteId: 'quote-1',
        paymentMethod: PlanPaymentMethod.WALLET,
      });
      // The advisory lock must be taken inside the transaction.
      expect(mockPrisma.$executeRaw).toHaveBeenCalledTimes(1);
      const args = mockPrisma.$executeRaw.mock.calls[0];
      // Tagged-template: first arg is the SQL strings array, USER is interpolated.
      const sql = args[0].join('?');
      expect(sql).toContain('pg_advisory_xact_lock');
      expect(args).toContain(USER);
    });

    it('cross-quote race: a second TRIAL confirmation is rejected once a Trial selection exists', async () => {
      mockPrisma.planQuote.findUnique.mockResolvedValue({
        ...validQuote,
        planType: PlanType.SEVEN_DAY_TRIAL,
      });
      // Serialized re-check (buy-once=0, trial=1) sees the already-created Trial.
      mockPrisma.planSelection.count
        .mockResolvedValueOnce(0) // buy-once used?
        .mockResolvedValueOnce(1); // trial already used
      await expect(
        service.confirmPlan(USER, {
          quoteId: 'quote-1',
          paymentMethod: PlanPaymentMethod.WALLET,
        }),
      ).rejects.toThrow(ForbiddenException);
      expect(mockPrisma.planSelection.create).not.toHaveBeenCalled();
    });

    it('cross-quote race: a BUY_ONCE confirmation at the usage cap is rejected', async () => {
      // trial check = 0, buy-once count already at max (7).
      mockPrisma.planSelection.count
        .mockResolvedValueOnce(0)
        .mockResolvedValueOnce(7);
      await expect(
        service.confirmPlan(USER, {
          quoteId: 'quote-1',
          paymentMethod: PlanPaymentMethod.WALLET,
        }),
      ).rejects.toThrow(ForbiddenException);
      expect(mockPrisma.planSelection.create).not.toHaveBeenCalled();
    });

    it('uses a guarded PENDING-only transition for the winning confirmation', async () => {
      await service.confirmPlan(USER, {
        quoteId: 'quote-1',
        paymentMethod: PlanPaymentMethod.WALLET,
      });
      expect(mockPrisma.planQuote.updateMany).toHaveBeenCalledWith({
        where: { id: 'quote-1', status: PlanQuoteStatus.PENDING },
        data: { status: PlanQuoteStatus.CONFIRMED },
      });
    });

    it('seeds the schedule configuration for a MONTHLY plan but creates no deliveries until approval', async () => {
      const start = new Date(2026, 0, 1);
      const end = new Date(2026, 0, 5);
      mockPrisma.planQuote.findUnique.mockResolvedValue({
        ...validQuote,
        planType: PlanType.MONTHLY,
        frequency: DeliveryFrequency.DAILY,
        quantityMode: QuantityMode.FIXED,
        quantity: 2,
        quantityA: null,
        quantityB: null,
        deliveryOccurrences: 5,
        billingPeriodStart: start,
        billingPeriodEnd: end,
      });
      await service.confirmPlan(USER, {
        quoteId: 'quote-1',
        paymentMethod: PlanPaymentMethod.WALLET,
      });
      // The cadence and quantity are carried onto the selection so the admin
      // can schedule it; the delivery rows and orders are generated only when
      // the plan is approved with a first delivery date.
      expect(mockPrisma.planSelection.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          planType: PlanType.MONTHLY,
          frequency: DeliveryFrequency.DAILY,
          quantityMode: QuantityMode.FIXED,
          quantity: 2,
          status: PlanSelectionStatus.PENDING_APPROVAL,
        }),
      });
      expect(mockPrisma.planDelivery.createMany).not.toHaveBeenCalled();
      expect(mockPrisma.order.create).not.toHaveBeenCalled();
    });

    it('quoting does NOT mark Trial or Buy Once as used', async () => {
      // Generate a quote
      await service.createBuyOnceQuote(USER, { quantityLitres: 2 });
      // planSelection.create should NOT have been called by quote creation.
      expect(mockPrisma.planSelection.create).not.toHaveBeenCalled();
    });
  });

  describe('confirmPlanAfterCashPayment', () => {
    it('confirms a PENDING_PAYMENT selection, sets paidAt, but does NOT materialize deliveries', async () => {
      const mockTx: any = {
        planSelection: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'sel-1',
            userId: USER,
            status: PlanSelectionStatus.PENDING_PAYMENT,
            quoteId: 'quote-1',
            quote: {
              id: 'quote-1',
              planType: PlanType.BUY_ONCE,
              totalSellingAmount: 500,
              deliveryOccurrences: 1,
              quantity: 2,
              quantityMode: QuantityMode.FIXED,
              quantityA: null,
              quantityB: null,
              frequency: null,
              billingPeriodStart: new Date('2026-10-07'),
              billingPeriodEnd: new Date('2026-10-07'),
              status: PlanQuoteStatus.PENDING,
            },
          }),
          update: jest.fn(),
        },
        planQuote: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        planDelivery: {
          createMany: jest.fn(),
          findMany: jest.fn().mockResolvedValue([]),
        },
        planConfig: { findUnique: jest.fn().mockResolvedValue(buyOnceConfig) },
        order: { findUnique: jest.fn(), count: jest.fn(), create: jest.fn() },
        invoice: { count: jest.fn() },
        customerAddress: { findFirst: jest.fn() },
      };

      await service.confirmPlanAfterCashPayment(mockTx, 'sel-1', {
        id: 'cash-1',
        amountPaise: 500,
      });

      expect(mockWalletService.creditWalletWithin).toHaveBeenCalledWith(
        mockTx,
        USER,
        500,
        WalletTransactionReferenceType.CASH_COLLECTION,
        'cash-1',
        'Cash collection confirmed (plan payment)',
      );
      expect(mockWalletService.debitWalletWithin).toHaveBeenCalledWith(
        mockTx,
        USER,
        500,
        WalletTransactionReferenceType.PLAN_SELECTION,
        'sel-1',
        'Plan payment (BUY_ONCE)',
      );

      expect(mockTx.planSelection.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'sel-1' },
          data: expect.objectContaining({
            paidAmountPaise: 500,
          }),
        }),
      );
      expect(mockTx.planDelivery.createMany).not.toHaveBeenCalled();
    });

    it('throws if selection is not PENDING_PAYMENT', async () => {
      const mockTx: any = {
        planSelection: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'sel-1',
            status: PlanSelectionStatus.CONFIRMED,
          }),
        },
      };
      await expect(
        service.confirmPlanAfterCashPayment(mockTx, 'sel-1'),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws NotFound if selection does not exist', async () => {
      const mockTx: any = {
        planSelection: { findUnique: jest.fn().mockResolvedValue(null) },
      };
      await expect(
        service.confirmPlanAfterCashPayment(mockTx, 'sel-1'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('adminApproveSubscription', () => {
    /** Always in the future regardless of when the test suite runs. */
    const FUTURE_DELIVERY_DATE = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);
    /** A paid, schedulable BUY_ONCE subscription. */
    const selectionRow = {
      id: 'sub-100',
      userId: USER,
      planType: PlanType.BUY_ONCE,
      status: PlanSelectionStatus.PENDING_PAYMENT,
      paymentMethod: 'WALLET',
      paidAt: new Date(),
      cashCollection: null,
      quoteId: 'quote-100',
      quote: {
        id: 'quote-100',
        planType: PlanType.BUY_ONCE,
        totalSellingAmount: 10000,
        deliveryOccurrences: 1,
        quantity: 1,
        quantityMode: QuantityMode.FIXED,
        quantityA: null,
        quantityB: null,
        frequency: null,
        billingPeriodStart: null,
        billingPeriodEnd: null,
        status: PlanQuoteStatus.PENDING,
      },
    };

    it('approves a paid plan, sets start/end date, and materializes deliveries', async () => {
      mockPrisma.$transaction.mockImplementation(async (cb: any) => {
        const tx = {
          planSelection: {
            findUnique: jest.fn().mockResolvedValue(selectionRow),
            update: jest.fn().mockResolvedValue(selectionRow),
            updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          },
          planQuote: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
          planDelivery: {
            createMany: jest.fn(),
            findMany: jest.fn().mockResolvedValue([]),
            updateMany: jest.fn().mockResolvedValue({ count: 0 }),
          },
          order: {
            findMany: jest.fn().mockResolvedValue([]),
            findUnique: jest.fn().mockResolvedValue(null),
            updateMany: jest.fn().mockResolvedValue({ count: 0 }),
            create: jest.fn(),
          },
          planConfig: {
            findUnique: jest.fn().mockResolvedValue(buyOnceConfig),
          },
          customerAddress: { findFirst: jest.fn().mockResolvedValue(null) },
        };
        return cb(tx);
      });

      const res = await service.adminApproveSubscription('admin-1', 'sub-100', {
        firstDeliveryDate: FUTURE_DELIVERY_DATE,
      });

      expect(res.success).toBe(true);
      expect(res.startDate).toBe(FUTURE_DELIVERY_DATE);
    });

    it('does not write paidAt or paidAmountPaise when scheduling is approved', async () => {
      const captured: any = { update: null, updateMany: null };
      mockPrisma.$transaction.mockImplementation(async (cb: any) => {
        const tx = {
          planSelection: {
            findUnique: jest.fn().mockResolvedValue(selectionRow),
            update: jest.fn().mockImplementation((args: any) => {
              captured.update = args;
              return selectionRow;
            }),
            updateMany: jest.fn().mockImplementation((args: any) => {
              captured.updateMany = args;
              return { count: 1 };
            }),
          },
          planQuote: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
          planDelivery: {
            createMany: jest.fn(),
            findMany: jest.fn().mockResolvedValue([]),
            updateMany: jest.fn().mockResolvedValue({ count: 0 }),
          },
          order: {
            findMany: jest.fn().mockResolvedValue([]),
            findUnique: jest.fn().mockResolvedValue(null),
            updateMany: jest.fn().mockResolvedValue({ count: 0 }),
            create: jest.fn(),
          },
          planConfig: {
            findUnique: jest.fn().mockResolvedValue(buyOnceConfig),
          },
          customerAddress: { findFirst: jest.fn().mockResolvedValue(null) },
        };
        return cb(tx);
      });

      await service.adminApproveSubscription('admin-1', 'sub-100', {
        firstDeliveryDate: FUTURE_DELIVERY_DATE,
      });

      // Scheduling approval is not a payment event.
      const written = captured.updateMany?.data ?? captured.update?.data ?? {};
      expect(Object.keys(written)).not.toContain('paidAt');
      expect(Object.keys(written)).not.toContain('paidAmountPaise');
    });

    it('refuses to approve a subscription with no confirmed payment, whatever the method', async () => {
      for (const paymentMethod of ['WALLET', null, undefined]) {
        mockPrisma.$transaction.mockImplementation(async (cb: any) =>
          cb({
            planSelection: {
              findUnique: jest.fn().mockResolvedValue({
                id: 'sub-x',
                userId: USER,
                planType: PlanType.MONTHLY,
                status: PlanSelectionStatus.PENDING_PAYMENT,
                paymentMethod,
                paidAt: null,
                cashCollection: null,
                quote: {
                  planType: PlanType.MONTHLY,
                  deliveryOccurrences: 30,
                  quantity: 1,
                  frequency: DeliveryFrequency.DAILY,
                },
              }),
            },
          }),
        );

        // The old guard was gated on paymentMethod === "CASH", so every other
        // method slipped through unpaid.
        await expect(
          service.adminApproveSubscription('admin-1', 'sub-x', {
            firstDeliveryDate: FUTURE_DELIVERY_DATE,
          }),
        ).rejects.toThrow(BadRequestException);
      }
    });

    it('refuses to schedule a CANCELLED subscription', async () => {
      mockPrisma.$transaction.mockImplementation(async (cb: any) =>
        cb({
          planSelection: {
            findUnique: jest.fn().mockResolvedValue({
              ...selectionRow,
              status: PlanSelectionStatus.CANCELLED,
            }),
          },
        }),
      );

      await expect(
        service.adminApproveSubscription('admin-1', 'sub-100', {
          firstDeliveryDate: FUTURE_DELIVERY_DATE,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('returns a conflict when another request already claimed the subscription', async () => {
      mockPrisma.$transaction.mockImplementation(async (cb: any) =>
        cb({
          planSelection: {
            findUnique: jest.fn().mockResolvedValue(selectionRow),
            updateMany: jest.fn().mockResolvedValue({ count: 0 }),
          },
        }),
      );

      await expect(
        service.adminApproveSubscription('admin-1', 'sub-100', {
          firstDeliveryDate: FUTURE_DELIVERY_DATE,
        }),
      ).rejects.toThrow(ConflictException);
    });

    it('rejects approving an unpaid CASH plan whose cash collection is not confirmed', async () => {
      const unpaidSelectionRow = {
        id: 'sub-unpaid',
        userId: USER,
        planType: PlanType.MONTHLY,
        paymentMethod: 'CASH',
        paidAt: null,
        cashCollection: { status: 'PENDING' },
        quote: {
          planType: PlanType.MONTHLY,
          deliveryOccurrences: 30,
          quantity: 1,
          frequency: DeliveryFrequency.DAILY,
        },
      };

      mockPrisma.$transaction.mockImplementation(async (cb: any) => {
        const tx = {
          planSelection: {
            findUnique: jest.fn().mockResolvedValue(unpaidSelectionRow),
          },
        };
        return cb(tx);
      });

      await expect(
        service.adminApproveSubscription('admin-1', 'sub-unpaid', {
          firstDeliveryDate: FUTURE_DELIVERY_DATE,
        }),
      ).rejects.toThrow('Physical cash receipt has not been confirmed yet');
    });

    it('approves a per-delivery plan even when wallet funding has not been confirmed or is 0 balance', async () => {
      const perDeliverySelectionRow = {
        id: 'sub-per-delivery',
        userId: USER,
        planType: PlanType.MONTHLY,
        status: PlanSelectionStatus.PENDING_APPROVAL,
        billingModel: PlanBillingModel.PER_DELIVERY,
        paymentMethod: 'WALLET',
        paidAt: null,
        cashCollection: null,
        quoteId: 'quote-100',
        quote: {
          id: 'quote-100',
          planType: PlanType.MONTHLY,
          totalSellingAmount: 10000,
          sellingPricePerLitre: 8000,
          actualPricePerLitre: 8500,
          deliveryOccurrences: 30,
          quantity: 1,
          quantityMode: QuantityMode.FIXED,
          quantityA: null,
          quantityB: null,
          frequency: DeliveryFrequency.DAILY,
          billingPeriodStart: null,
          billingPeriodEnd: null,
          status: PlanQuoteStatus.PENDING,
        },
      };

      mockPrisma.$transaction.mockImplementation(async (cb: any) => {
        const tx = {
          planSelection: {
            findUnique: jest.fn().mockResolvedValue(perDeliverySelectionRow),
            update: jest.fn().mockResolvedValue(perDeliverySelectionRow),
            updateMany: jest.fn().mockResolvedValue({ count: 1 }),
            findMany: jest.fn().mockResolvedValue([]),
          },
          planQuote: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
          planDelivery: {
            createMany: jest.fn(),
            findMany: jest.fn().mockResolvedValue([]),
            updateMany: jest.fn().mockResolvedValue({ count: 0 }),
          },
          order: {
            findMany: jest.fn().mockResolvedValue([]),
            findUnique: jest.fn().mockResolvedValue(null),
            updateMany: jest.fn().mockResolvedValue({ count: 0 }),
            create: jest.fn(),
          },
          planConfig: {
            findUnique: jest.fn().mockResolvedValue(monthlyConfig),
          },
          customerAddress: { findFirst: jest.fn().mockResolvedValue(null) },
          wallet: {
            findMany: jest.fn().mockResolvedValue([]),
          },
        };
        return cb(tx);
      });

      const res = await service.adminApproveSubscription(
        'admin-1',
        'sub-per-delivery',
        {
          firstDeliveryDate: FUTURE_DELIVERY_DATE,
        },
      );

      expect(res.success).toBe(true);
      expect(res.startDate).toBe(FUTURE_DELIVERY_DATE);
    });

    it('approves a per-delivery plan even when paymentMethod is CASH and cashCollection is PENDING', async () => {
      const perDeliveryCashRow = {
        id: 'sub-per-delivery-cash',
        userId: USER,
        planType: PlanType.MONTHLY,
        status: PlanSelectionStatus.PENDING_APPROVAL,
        billingModel: PlanBillingModel.PER_DELIVERY,
        paymentMethod: 'CASH',
        paidAt: null,
        cashCollection: { id: 'col-1', status: 'PENDING' },
        quoteId: 'quote-100',
        quote: {
          id: 'quote-100',
          planType: PlanType.MONTHLY,
          totalSellingAmount: 10000,
          sellingPricePerLitre: 8000,
          actualPricePerLitre: 8500,
          deliveryOccurrences: 30,
          quantity: 1,
          quantityMode: QuantityMode.FIXED,
          quantityA: null,
          quantityB: null,
          frequency: DeliveryFrequency.DAILY,
          billingPeriodStart: null,
          billingPeriodEnd: null,
          status: PlanQuoteStatus.PENDING,
        },
      };

      mockPrisma.$transaction.mockImplementation(async (cb: any) => {
        const tx = {
          planSelection: {
            findUnique: jest.fn().mockResolvedValue(perDeliveryCashRow),
            update: jest.fn().mockResolvedValue(perDeliveryCashRow),
            updateMany: jest.fn().mockResolvedValue({ count: 1 }),
            findMany: jest.fn().mockResolvedValue([]),
          },
          planQuote: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
          planDelivery: {
            createMany: jest.fn(),
            findMany: jest.fn().mockResolvedValue([]),
            updateMany: jest.fn().mockResolvedValue({ count: 0 }),
          },
          order: {
            findMany: jest.fn().mockResolvedValue([]),
            findUnique: jest.fn().mockResolvedValue(null),
            updateMany: jest.fn().mockResolvedValue({ count: 0 }),
            create: jest.fn(),
          },
          planConfig: {
            findUnique: jest.fn().mockResolvedValue(monthlyConfig),
          },
          customerAddress: { findFirst: jest.fn().mockResolvedValue(null) },
          wallet: {
            findMany: jest.fn().mockResolvedValue([]),
          },
        };
        return cb(tx);
      });

      const res = await service.adminApproveSubscription(
        'admin-1',
        'sub-per-delivery-cash',
        {
          firstDeliveryDate: FUTURE_DELIVERY_DATE,
        },
      );

      expect(res.success).toBe(true);
      expect(res.startDate).toBe(FUTURE_DELIVERY_DATE);
    });
  });

  // ── Admin: plan configuration ─────────────────────────────────────

  describe('Admin plan configuration', () => {
    const timestamps = {
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-02T00:00:00Z'),
    };
    const rows: Record<string, any> = {};

    beforeEach(() => {
      rows[PlanType.BUY_ONCE] = { ...buyOnceConfig, ...timestamps };
      rows[PlanType.SEVEN_DAY_TRIAL] = { ...trialConfig, ...timestamps };
      rows[PlanType.MONTHLY] = { ...monthlyConfig, ...timestamps };
      mockPrisma.$transaction.mockImplementation(async (fn: any) =>
        fn(mockPrisma),
      );
      mockPrisma.planConfig.findMany.mockImplementation(async () =>
        Object.values(rows),
      );
      mockPrisma.planConfig.findUnique.mockImplementation(
        async ({ where }: any) => rows[where.planType] ?? null,
      );
      mockPrisma.planConfig.update.mockImplementation(
        async ({ where, data }: any) => ({ ...rows[where.planType], ...data }),
      );
      mockPrisma.planConfig.create.mockImplementation(
        async ({ data }: any) => ({
          id: 'cfg-new',
          quantityMin: 1,
          quantityMax: 5,
          maxUsages: 7,
          trialDurationDays: 7,
          isActive: true,
          dailyEnabled: true,
          alternateDaysEnabled: true,
          fixedQuantityEnabled: true,
          alternatingQuantityEnabled: true,
          ...timestamps,
          ...data,
        }),
      );
    });

    describe('getAdminPlans', () => {
      it('returns all three plans in fixed order with plan-specific fields', async () => {
        const res = await service.getAdminPlans();
        expect(res.unconfigured).toEqual([]);
        expect(res.plans.map((p) => p.type)).toEqual([
          PlanType.BUY_ONCE,
          PlanType.SEVEN_DAY_TRIAL,
          PlanType.MONTHLY,
        ]);
        const [bo, tr, mo] = res.plans;
        expect(bo).toEqual({
          type: PlanType.BUY_ONCE,
          isActive: true,
          actualPricePerLitre: 12000,
          sellingPricePerLitre: 10000,
          quantityMin: 1,
          quantityMax: 5,
          maxUsages: 7,
          ...timestamps,
        });
        expect(tr).toMatchObject({ trialDurationDays: 7, maxUsages: 1 });
        expect(mo).toMatchObject({
          dailyEnabled: true,
          alternateDaysEnabled: true,
          fixedQuantityEnabled: true,
          alternatingQuantityEnabled: true,
          frequencies: [
            DeliveryFrequency.DAILY,
            DeliveryFrequency.ALTERNATE_DAYS,
          ],
          quantityModes: [QuantityMode.FIXED, QuantityMode.ALTERNATING],
        });
        // Fields irrelevant to Monthly are not leaked into its response.
        expect(mo).not.toHaveProperty('maxUsages');
        expect(mo).not.toHaveProperty('trialDurationDays');
        // Internal id is not part of the admin contract.
        expect(bo).not.toHaveProperty('id');
      });

      it('reports missing rows as unconfigured without creating them', async () => {
        delete rows[PlanType.MONTHLY];
        const res = await service.getAdminPlans();
        expect(res.plans).toHaveLength(2);
        expect(res.unconfigured).toEqual([PlanType.MONTHLY]);
        expect(mockPrisma.planConfig.create).not.toHaveBeenCalled();
      });
    });

    describe('getAdminPlan', () => {
      it('returns one plan', async () => {
        const res = await service.getAdminPlan(PlanType.SEVEN_DAY_TRIAL);
        expect(res.type).toBe(PlanType.SEVEN_DAY_TRIAL);
        expect(res.trialDurationDays).toBe(7);
      });

      it('404s when not configured and does not create a row', async () => {
        delete rows[PlanType.BUY_ONCE];
        await expect(service.getAdminPlan(PlanType.BUY_ONCE)).rejects.toThrow(
          NotFoundException,
        );
        expect(mockPrisma.planConfig.create).not.toHaveBeenCalled();
      });
    });

    describe('updateAdminPlan', () => {
      it('updates Buy Once and writes only the supplied fields', async () => {
        const res = await service.updateAdminPlan(PlanType.BUY_ONCE, {
          sellingPricePerLitre: 8500,
          maxUsages: 3,
        });
        expect(mockPrisma.planConfig.update).toHaveBeenCalledWith({
          where: { planType: PlanType.BUY_ONCE },
          data: { sellingPricePerLitre: 8500, maxUsages: 3 },
        });
        expect(res.sellingPricePerLitre).toBe(8500);
        expect(res.maxUsages).toBe(3);
      });

      it('updates Trial configuration', async () => {
        const res = await service.updateAdminPlan(PlanType.SEVEN_DAY_TRIAL, {
          actualPricePerLitre: 11500,
          sellingPricePerLitre: 9200,
        });
        expect(res.actualPricePerLitre).toBe(11500);
        expect(res.sellingPricePerLitre).toBe(9200);
        expect(res.trialDurationDays).toBe(7);
        expect(res.maxUsages).toBe(1);
      });

      it('updates Monthly toggles and derives the customer option lists', async () => {
        const res = await service.updateAdminPlan(PlanType.MONTHLY, {
          alternateDaysEnabled: false,
          alternatingQuantityEnabled: false,
        });
        expect(res.frequencies).toEqual([DeliveryFrequency.DAILY]);
        expect(res.quantityModes).toEqual([QuantityMode.FIXED]);
      });

      it.each([false, true])('sets isActive=%s', async (isActive) => {
        const res = await service.updateAdminPlan(PlanType.MONTHLY, {
          isActive,
        });
        expect(res.isActive).toBe(isActive);
      });

      it('serialises edits with a per-plan advisory lock inside a transaction', async () => {
        await service.updateAdminPlan(PlanType.BUY_ONCE, { isActive: false });
        expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
        const args = mockPrisma.$executeRaw.mock.calls[0];
        expect(args[0].join('?')).toContain('pg_advisory_xact_lock');
        expect(args).toContain(`plan_config:${PlanType.BUY_ONCE}`);
      });

      describe('field validation (400)', () => {
        it.each([
          ['string price', PlanType.BUY_ONCE, { sellingPricePerLitre: '8500' }],
          ['float price', PlanType.BUY_ONCE, { sellingPricePerLitre: 85.5 }],
          [
            'negative actual price',
            PlanType.BUY_ONCE,
            { actualPricePerLitre: -1 },
          ],
          [
            'negative selling price',
            PlanType.MONTHLY,
            { sellingPricePerLitre: -100 },
          ],
          [
            'price above ceiling',
            PlanType.MONTHLY,
            { actualPricePerLitre: 1_000_001 },
          ],
          ['quantityMax above 5', PlanType.BUY_ONCE, { quantityMax: 6 }],
          ['quantityMin below 1', PlanType.SEVEN_DAY_TRIAL, { quantityMin: 0 }],
          ['non-integer quantity', PlanType.MONTHLY, { quantityMax: 4.5 }],
          ['maxUsages 0', PlanType.BUY_ONCE, { maxUsages: 0 }],
          ['negative maxUsages', PlanType.BUY_ONCE, { maxUsages: -3 }],
          ['float maxUsages', PlanType.BUY_ONCE, { maxUsages: 1.5 }],
          [
            'trialDurationDays (fixed rule)',
            PlanType.SEVEN_DAY_TRIAL,
            { trialDurationDays: 5 },
          ],
          ['string isActive', PlanType.BUY_ONCE, { isActive: 'false' }],
          ['numeric toggle', PlanType.MONTHLY, { dailyEnabled: 1 }],
          [
            'adminId in body',
            PlanType.BUY_ONCE,
            { adminId: 'a-1', isActive: true },
          ],
          [
            'Trial maxUsages (fixed rule)',
            PlanType.SEVEN_DAY_TRIAL,
            { maxUsages: 3 },
          ],
          ['Buy Once field on Monthly', PlanType.MONTHLY, { maxUsages: 3 }],
          [
            'Monthly field on Buy Once',
            PlanType.BUY_ONCE,
            { dailyEnabled: true },
          ],
          [
            'planType in body',
            PlanType.BUY_ONCE,
            { planType: PlanType.MONTHLY },
          ],
          ['empty body', PlanType.BUY_ONCE, {}],
          ['array body', PlanType.BUY_ONCE, [{ isActive: true }]],
          ['null body', PlanType.BUY_ONCE, null],
        ])('rejects %s', async (_label, planType, body) => {
          await expect(service.updateAdminPlan(planType, body)).rejects.toThrow(
            BadRequestException,
          );
          expect(mockPrisma.planConfig.update).not.toHaveBeenCalled();
          expect(mockPrisma.planConfig.create).not.toHaveBeenCalled();
        });
      });

      describe('cross-field validation against the merged stored config (400)', () => {
        it('rejects quantityMin above the stored quantityMax', async () => {
          rows[PlanType.BUY_ONCE].quantityMax = 3;
          await expect(
            service.updateAdminPlan(PlanType.BUY_ONCE, { quantityMin: 4 }),
          ).rejects.toThrow(
            /quantityMin \(4\) cannot exceed quantityMax \(3\)/,
          );
        });

        it('rejects min > max in the same request', async () => {
          await expect(
            service.updateAdminPlan(PlanType.MONTHLY, {
              quantityMin: 5,
              quantityMax: 2,
            }),
          ).rejects.toThrow(BadRequestException);
        });

        it('rejects a selling price above the stored actual price', async () => {
          await expect(
            service.updateAdminPlan(PlanType.BUY_ONCE, {
              sellingPricePerLitre: 12001,
            }),
          ).rejects.toThrow(/cannot exceed actualPricePerLitre/);
        });

        it('rejects disabling every Monthly frequency', async () => {
          rows[PlanType.MONTHLY].alternateDaysEnabled = false;
          await expect(
            service.updateAdminPlan(PlanType.MONTHLY, { dailyEnabled: false }),
          ).rejects.toThrow(/frequency/);
        });

        it('rejects disabling every Monthly quantity mode', async () => {
          await expect(
            service.updateAdminPlan(PlanType.MONTHLY, {
              fixedQuantityEnabled: false,
              alternatingQuantityEnabled: false,
            }),
          ).rejects.toThrow(/quantity mode/);
        });

        it('accepts selling == actual (zero discount) and min == max', async () => {
          await expect(
            service.updateAdminPlan(PlanType.BUY_ONCE, {
              sellingPricePerLitre: 12000,
              quantityMin: 5,
              quantityMax: 5,
            }),
          ).resolves.toMatchObject({ sellingPricePerLitre: 12000 });
        });
      });

      describe('unconfigured plan', () => {
        beforeEach(() => delete rows[PlanType.MONTHLY]);

        it('404s when the body does not supply both prices', async () => {
          await expect(
            service.updateAdminPlan(PlanType.MONTHLY, { isActive: true }),
          ).rejects.toThrow(NotFoundException);
          expect(mockPrisma.planConfig.create).not.toHaveBeenCalled();
        });

        it('initialises the row when both prices are supplied', async () => {
          const res = await service.updateAdminPlan(PlanType.MONTHLY, {
            actualPricePerLitre: 10000,
            sellingPricePerLitre: 9000,
            alternateDaysEnabled: false,
          });
          expect(mockPrisma.planConfig.create).toHaveBeenCalledWith({
            data: {
              planType: PlanType.MONTHLY,
              actualPricePerLitre: 10000,
              sellingPricePerLitre: 9000,
              alternateDaysEnabled: false,
            },
          });
          expect(res.frequencies).toEqual([DeliveryFrequency.DAILY]);
        });

        it('still applies cross-field rules on initialisation', async () => {
          await expect(
            service.updateAdminPlan(PlanType.MONTHLY, {
              actualPricePerLitre: 9000,
              sellingPricePerLitre: 10000,
            }),
          ).rejects.toThrow(BadRequestException);
          expect(mockPrisma.planConfig.create).not.toHaveBeenCalled();
        });
      });
    });
  });

  // ── Customer flows honour admin configuration ─────────────────────

  describe('customer flows honour admin configuration', () => {
    function withConfig(planType: PlanType, overrides: Record<string, any>) {
      const base: Record<string, any> = {
        [PlanType.BUY_ONCE]: buyOnceConfig,
        [PlanType.SEVEN_DAY_TRIAL]: trialConfig,
        [PlanType.MONTHLY]: monthlyConfig,
      };
      mockPrisma.planConfig.findFirst.mockImplementation(({ where }: any) => {
        const cfg = { ...base[where.planType] };
        if (where.planType === planType) Object.assign(cfg, overrides);
        // Mirrors the real query's `isActive: true` filter.
        return where.isActive && !cfg.isActive ? null : cfg;
      });
    }

    it('Buy Once quote uses the admin-updated price', async () => {
      withConfig(PlanType.BUY_ONCE, { sellingPricePerLitre: 8500 });
      const q = await service.createBuyOnceQuote(USER, { quantityLitres: 2 });
      expect(q.sellingPricePerLitre).toBe(8500);
      expect(q.totalSellingAmount).toBe(17000);
      expect(q.discountAmount).toBe(24000 - 17000);
    });

    it('Buy Once honours an admin-lowered quantityMax', async () => {
      withConfig(PlanType.BUY_ONCE, { quantityMax: 3 });
      await expect(
        service.createBuyOnceQuote(USER, { quantityLitres: 4 }),
      ).rejects.toThrow(BadRequestException);
    });

    it('Buy Once eligibility honours an admin-lowered maxUsages', async () => {
      withConfig(PlanType.BUY_ONCE, { maxUsages: 2 });
      mockPrisma.planSelection.count
        .mockResolvedValueOnce(0) // trial used?
        .mockResolvedValueOnce(2); // buy-once uses
      const e = await service.getBuyOnceEligibility(USER);
      expect(e).toMatchObject({
        eligible: false,
        maxUses: 2,
        blockedReason: 'MAX_USES_REACHED',
      });
    });

    it('Trial quote honours the 7-day trial duration', async () => {
      const q = await service.createTrialQuote(USER, { quantityLitres: 2 });
      expect(q.deliveryOccurrences).toBe(7);
      expect(q.totalLitres).toBe(14);
    });

    it.each([
      [
        PlanType.BUY_ONCE,
        (s: PlansService) => s.createBuyOnceQuote(USER, { quantityLitres: 1 }),
        ForbiddenException,
      ],
      [
        PlanType.SEVEN_DAY_TRIAL,
        (s: PlansService) => s.createTrialQuote(USER, { quantityLitres: 1 }),
        ForbiddenException,
      ],
      [
        PlanType.MONTHLY,
        (s: PlansService) =>
          s.createMonthlyQuote(USER, {
            frequency: DeliveryFrequency.DAILY,
            quantityMode: QuantityMode.FIXED,
            quantity: 1,
          }),
        BadRequestException,
      ],
    ])(
      'disabled %s cannot produce a new quote',
      async (planType, call, err) => {
        withConfig(planType, { isActive: false });
        await expect(call(service)).rejects.toThrow(err);
        expect(mockPrisma.planQuote.create).not.toHaveBeenCalled();
      },
    );

    it('overview reports a disabled Monthly plan as unavailable', async () => {
      withConfig(PlanType.MONTHLY, { isActive: false });
      const res = await service.getPlansOverview(USER);
      expect(res.plans.find((p) => p.type === PlanType.MONTHLY)).toEqual({
        type: PlanType.MONTHLY,
        available: false,
        durationDays: 30,
        blockedReason: 'PLAN_NOT_CONFIGURED',
        deliveryStartTime: null,
        deliveryEndTime: null,
      });
    });

    it('monthly info lists only admin-enabled options', async () => {
      withConfig(PlanType.MONTHLY, {
        dailyEnabled: false,
        fixedQuantityEnabled: false,
      });
      const res = await service.getMonthlyInfo();
      expect(res.frequencies).toEqual([DeliveryFrequency.ALTERNATE_DAYS]);
      expect(res.quantityModes).toEqual([QuantityMode.ALTERNATING]);
    });

    it('rejects a Monthly quote using a disabled frequency', async () => {
      withConfig(PlanType.MONTHLY, { alternateDaysEnabled: false });
      await expect(
        service.createMonthlyQuote(USER, {
          frequency: DeliveryFrequency.ALTERNATE_DAYS,
          quantityMode: QuantityMode.FIXED,
          quantity: 2,
        }),
      ).rejects.toThrow(/Frequency ALTERNATE_DAYS is not currently available/);
      // The still-enabled frequency keeps working.
      await expect(
        service.createMonthlyQuote(USER, {
          frequency: DeliveryFrequency.DAILY,
          quantityMode: QuantityMode.FIXED,
          quantity: 2,
        }),
      ).resolves.toMatchObject({ frequency: DeliveryFrequency.DAILY });
    });

    it('rejects a Monthly quote using a disabled quantity mode', async () => {
      withConfig(PlanType.MONTHLY, { alternatingQuantityEnabled: false });
      await expect(
        service.createMonthlyQuote(USER, {
          frequency: DeliveryFrequency.DAILY,
          quantityMode: QuantityMode.ALTERNATING,
          quantityA: 1,
          quantityB: 2,
        }),
      ).rejects.toThrow(/Quantity mode ALTERNATING is not currently available/);
    });

    describe('confirmation after the admin disables something', () => {
      const pendingQuote = {
        id: 'quote-1',
        userId: USER,
        planType: PlanType.BUY_ONCE,
        status: PlanQuoteStatus.PENDING,
        quantity: 2,
        frequency: null,
        quantityMode: null,
        quantityA: null,
        quantityB: null,
        deliveryOccurrences: 1,
        billingPeriodStart: null,
        billingPeriodEnd: null,
        totalSellingAmount: 200,
        expiresAt: new Date(Date.now() + 10 * 60 * 1000),
      };

      beforeEach(() => {
        mockPrisma.$transaction.mockImplementation(async (fn: any) =>
          fn(mockPrisma),
        );
        mockPrisma.planQuote.updateMany.mockResolvedValue({ count: 1 });
        mockPrisma.planSelection.create.mockImplementation(({ data }: any) => ({
          id: 'sel-1',
          ...data,
        }));
        mockPrisma.planSelection.update.mockImplementation(({ data }: any) => ({
          id: 'sel-1',
          ...data,
        }));
        mockPrisma.wallet.findUnique.mockResolvedValue({
          userId: USER,
          balancePaise: 999_999,
        });
      });

      it.each([PlanType.BUY_ONCE, PlanType.SEVEN_DAY_TRIAL, PlanType.MONTHLY])(
        'a pending %s quote cannot be confirmed once the plan is disabled',
        async (planType) => {
          withConfig(planType, { isActive: false });
          mockPrisma.planQuote.findUnique.mockResolvedValue({
            ...pendingQuote,
            planType,
          });
          await expect(
            service.confirmPlan(USER, {
              quoteId: 'quote-1',
              paymentMethod: PlanPaymentMethod.WALLET,
            }),
          ).rejects.toThrow(ForbiddenException);
          expect(mockPrisma.planQuote.updateMany).not.toHaveBeenCalled();
          expect(mockPrisma.planSelection.create).not.toHaveBeenCalled();
        },
      );

      it('a pending Monthly quote cannot be confirmed once its frequency is disabled', async () => {
        withConfig(PlanType.MONTHLY, { alternateDaysEnabled: false });
        mockPrisma.planQuote.findUnique.mockResolvedValue({
          ...pendingQuote,
          planType: PlanType.MONTHLY,
          frequency: DeliveryFrequency.ALTERNATE_DAYS,
          quantityMode: QuantityMode.FIXED,
          billingPeriodStart: new Date(2026, 0, 1),
          billingPeriodEnd: new Date(2026, 0, 31),
        });
        await expect(
          service.confirmPlan(USER, {
            quoteId: 'quote-1',
            paymentMethod: PlanPaymentMethod.WALLET,
          }),
        ).rejects.toThrow(ForbiddenException);
        expect(mockPrisma.planSelection.create).not.toHaveBeenCalled();
      });

      it('an active plan still confirms normally', async () => {
        mockPrisma.planQuote.findUnique.mockResolvedValue(pendingQuote);
        await expect(
          service.confirmPlan(USER, {
            quoteId: 'quote-1',
            paymentMethod: PlanPaymentMethod.WALLET,
          }),
        ).resolves.toMatchObject({ selectionId: 'sel-1' });
      });
    });
  });

  // ── Issue #1: Trial duration uses constant, not DB ────────────────

  describe('Trial customer logic uses TRIAL_DURATION_DAYS constant, not DB value', () => {
    beforeEach(() => {
      mockPrisma.planConfig.findFirst.mockImplementation(({ where }: any) => {
        if (where.planType === PlanType.SEVEN_DAY_TRIAL) {
          return { ...trialConfig, trialDurationDays: 10 };
        }
        return buyOnceConfig;
      });
    });

    it('eligibility returns TRIAL_DURATION_DAYS (7) even when DB has 10', async () => {
      const result = await service.getTrialEligibility(USER);
      expect(result.trialDurationDays).toBe(TRIAL_DURATION_DAYS);
      expect(result.trialDurationDays).toBe(7);
    });

    it('Trial quote produces exactly TRIAL_DURATION_DAYS delivery occurrences despite DB=10', async () => {
      mockPrisma.planQuote.create.mockImplementation(({ data }: any) => ({
        id: 'q-trial',
        ...data,
      }));
      const q = await service.createTrialQuote(USER, { quantityLitres: 2 });
      expect(q.durationDays).toBe(TRIAL_DURATION_DAYS);
      expect(q.deliveryOccurrences).toBe(TRIAL_DURATION_DAYS);
      expect(q.deliveryOccurrences).toBe(7);
    });
  });

  // ── Issue #2: confirmPlan uses transaction client for PlanConfig ───

  describe('confirmPlan uses transaction client for PlanConfig lookups', () => {
    const pendingBuyOnce = {
      id: 'quote-tx',
      userId: USER,
      planType: PlanType.BUY_ONCE,
      status: PlanQuoteStatus.PENDING,
      totalSellingAmount: 10000,
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    };

    it('calls tx.planConfig.findFirst, not this.prisma.planConfig.findFirst', async () => {
      const txPlanConfig = {
        findFirst: jest.fn().mockResolvedValue(buyOnceConfig),
        findUnique: jest.fn().mockResolvedValue(buyOnceConfig),
      };
      mockPrisma.$transaction.mockImplementation(async (fn: any) =>
        fn({
          planQuote: mockPrisma.planQuote,
          planSelection: mockPrisma.planSelection,
          planDelivery: mockPrisma.planDelivery,
          planConfig: txPlanConfig,
          wallet: mockPrisma.wallet,
          cashCollection: mockPrisma.cashCollection,
          $executeRaw: mockPrisma.$executeRaw,
        }),
      );
      mockPrisma.planQuote.findUnique.mockResolvedValue(pendingBuyOnce);
      mockPrisma.planQuote.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.wallet.findUnique.mockResolvedValue({
        userId: USER,
        balancePaise: 999_999,
      });
      mockPrisma.planSelection.create.mockResolvedValue({
        id: 'sel-tx',
        status: PlanSelectionStatus.CONFIRMED,
      });

      await service.confirmPlan(USER, {
        quoteId: 'quote-tx',
        paymentMethod: PlanPaymentMethod.WALLET,
      });

      expect(txPlanConfig.findFirst).toHaveBeenCalledWith({
        where: { planType: PlanType.BUY_ONCE, isActive: true },
      });
    });
  });

  describe('Admin explicit firstDeliveryDate selection', () => {
    it('anchors BUY_ONCE on the admin-selected date regardless of order cut-off', () => {
      const quote = {
        planType: PlanType.BUY_ONCE,
        frequency: null,
        quantityMode: null,
        quantity: 1,
        quantityA: null,
        quantityB: null,
        deliveryOccurrences: 1,
        billingPeriodStart: null,
        billingPeriodEnd: null,
      };
      const now = new Date('2026-10-10T12:00:00.000Z'); // 17:30 IST
      const explicitDate = '2026-10-15';
      const schedule = service.resolveScheduleFromQuote(
        quote,
        now,
        explicitDate,
      );

      expect(schedule.start).toEqual(new Date('2026-10-15T00:00:00.000Z'));
      expect(schedule.end).toEqual(new Date('2026-10-15T00:00:00.000Z'));
      expect(schedule.frequency).toBe(DeliveryFrequency.DAILY);
    });

    it('anchors SEVEN_DAY_TRIAL on the admin-selected date and preserves 7-day duration', () => {
      const quote = {
        planType: PlanType.SEVEN_DAY_TRIAL,
        frequency: null,
        quantityMode: null,
        quantity: 1,
        quantityA: null,
        quantityB: null,
        deliveryOccurrences: 7,
        billingPeriodStart: null,
        billingPeriodEnd: null,
      };
      const now = new Date('2026-10-10T12:00:00.000Z');
      const explicitDate = '2026-10-14';
      const schedule = service.resolveScheduleFromQuote(
        quote,
        now,
        explicitDate,
      );

      expect(schedule.start).toEqual(new Date('2026-10-14T00:00:00.000Z'));
      expect(schedule.end).toEqual(new Date('2026-10-20T00:00:00.000Z'));
      expect(schedule.frequency).toBe(DeliveryFrequency.DAILY);
    });

    it('anchors MONTHLY on the admin-selected date with ALTERNATE_DAYS cadence', () => {
      const quote = {
        planType: PlanType.MONTHLY,
        frequency: DeliveryFrequency.ALTERNATE_DAYS,
        quantityMode: QuantityMode.FIXED,
        quantity: 2,
        quantityA: null,
        quantityB: null,
        deliveryOccurrences: 15,
        billingPeriodStart: null,
        billingPeriodEnd: null,
      };
      const now = new Date('2026-10-10T12:00:00.000Z');
      const explicitDate = '2026-10-12';
      const schedule = service.resolveScheduleFromQuote(
        quote,
        now,
        explicitDate,
      );

      expect(schedule.start).toEqual(new Date('2026-10-12T00:00:00.000Z'));
      // (15 - 1) * 2 = 28 days -> 12 Oct + 28 days = 09 Nov
      expect(schedule.end).toEqual(new Date('2026-11-09T00:00:00.000Z'));
      expect(schedule.frequency).toBe(DeliveryFrequency.ALTERNATE_DAYS);
    });

    it('rejects an invalid date format', () => {
      const quote = {
        planType: PlanType.BUY_ONCE,
        frequency: null,
        quantityMode: null,
        quantity: 1,
        quantityA: null,
        quantityB: null,
        deliveryOccurrences: 1,
        billingPeriodStart: null,
        billingPeriodEnd: null,
      };
      expect(() =>
        service.resolveScheduleFromQuote(quote, new Date(), 'invalid-date'),
      ).toThrow(BadRequestException);
    });

    it('rejects a past date relative to current IST date', () => {
      const quote = {
        planType: PlanType.BUY_ONCE,
        frequency: null,
        quantityMode: null,
        quantity: 1,
        quantityA: null,
        quantityB: null,
        deliveryOccurrences: 1,
        billingPeriodStart: null,
        billingPeriodEnd: null,
      };
      const now = new Date('2026-10-10T12:00:00.000Z'); // 10 Oct in IST
      expect(() =>
        service.resolveScheduleFromQuote(quote, now, '2026-10-09'),
      ).toThrow('First delivery date cannot be in the past');
    });

    it('rejects impossible calendar dates without rollover', () => {
      const quote = {
        planType: PlanType.BUY_ONCE,
        frequency: null,
        quantityMode: null,
        quantity: 1,
        quantityA: null,
        quantityB: null,
        deliveryOccurrences: 1,
        billingPeriodStart: null,
        billingPeriodEnd: null,
      };
      const now = new Date('2026-01-01T00:00:00.000Z');
      expect(() =>
        service.resolveScheduleFromQuote(quote, now, '2026-02-31'),
      ).toThrow(BadRequestException);
      expect(() =>
        service.resolveScheduleFromQuote(quote, now, '2026-04-31'),
      ).toThrow(BadRequestException);
      expect(() =>
        service.resolveScheduleFromQuote(quote, now, '2026-02-29'),
      ).toThrow(BadRequestException);
      expect(() =>
        service.resolveScheduleFromQuote(quote, now, '2026-13-10'),
      ).toThrow(BadRequestException);
    });

    it('preserves ISO YYYY-MM-DD calendar date without timezone drift', () => {
      const quote = {
        planType: PlanType.BUY_ONCE,
        frequency: null,
        quantityMode: null,
        quantity: 1,
        quantityA: null,
        quantityB: null,
        deliveryOccurrences: 1,
        billingPeriodStart: null,
        billingPeriodEnd: null,
      };
      const now = new Date('2026-10-10T23:59:00.000Z');
      const schedule = service.resolveScheduleFromQuote(quote, now, '2026-10-25');
      expect(schedule.start.toISOString()).toBe('2026-10-25T00:00:00.000Z');
    });
  });

  describe('reconcileOrphanedPlanQuotes (batched & throttled)', () => {
    it('batches lookups instead of querying per-quote and honors cooldown', async () => {
      const prevPlanSelFindMany = mockPrisma.planSelection.findMany;
      const prevWalletFindMany = mockPrisma.wallet.findMany;
      const prevPayment = mockPrisma.payment;
      const prevPlanQuote = mockPrisma.planQuote;

      try {
        const createdAt = new Date();
        mockPrisma.planQuote = {
          findMany: jest.fn().mockResolvedValue([
            { id: 'q-1', userId: 'u-1', totalSellingAmount: 66500, createdAt },
            { id: 'q-2', userId: 'u-2', totalSellingAmount: 270000, createdAt },
            { id: 'q-3', userId: 'u-1', totalSellingAmount: 10000, createdAt },
          ]),
        };
        mockPrisma.planSelection.findMany = jest
          .fn()
          .mockResolvedValue([{ userId: 'u-1' }]);
        mockPrisma.payment = {
          findMany: jest.fn().mockResolvedValue([]),
        };
        mockPrisma.wallet.findMany = jest
          .fn()
          .mockResolvedValue([{ userId: 'u-2', balancePaise: 0 }]);

        await service.reconcileOrphanedPlanQuotes(true);

        expect(mockPrisma.planQuote.findMany).toHaveBeenCalledTimes(1);
        expect(mockPrisma.planSelection.findMany).toHaveBeenCalledTimes(1);
        expect(mockPrisma.payment.findMany).toHaveBeenCalledTimes(1);
        expect(mockPrisma.wallet.findMany).toHaveBeenCalledTimes(1);

        // Second call within cooldown window must skip DB scans
        await service.reconcileOrphanedPlanQuotes();
        expect(mockPrisma.planQuote.findMany).toHaveBeenCalledTimes(1);
      } finally {
        mockPrisma.planSelection.findMany = prevPlanSelFindMany;
        mockPrisma.wallet.findMany = prevWalletFindMany;
        mockPrisma.payment = prevPayment;
        mockPrisma.planQuote = prevPlanQuote;
      }
    });
  });
});
