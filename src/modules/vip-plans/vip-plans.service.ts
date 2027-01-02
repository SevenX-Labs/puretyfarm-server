import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { MembershipType } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PlansService } from '../plans/plans.service';
import { PlanPaymentMethod } from '../plans/dto/customer/confirm-plan.dto';
import { WalletService } from '../wallet/wallet.service';
import { NotificationsService } from '../notifications/notifications.service';
import { buildVipActivatedMessage } from '../notifications/notification-templates';
import {
  CreateVipPlanDto,
  CreditVipCashbackDto,
  EnrollVipPlanDto,
  UpdateVipPlanDto,
} from './dto/vip-plan.dto';

const DEFAULT_VIP_BENEFITS = [
  'Flat cashback credited to wallet',
  'Exclusive VIP discounts on all other products',
  'Custom daily milk schedule (same as Monthly)',
];

@Injectable()
export class VipPlansService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly plansService: PlansService,
    private readonly walletService: WalletService,
    @Optional() private readonly notificationsService?: NotificationsService,
  ) {}

  // ── Admin APIs ────────────────────────────────────────────────────

  async listAdminVipPlans() {
    const plans = await this.prisma.vipMembershipPlan.findMany({
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
      include: {
        _count: { select: { enrollments: true } },
      },
    });
    return { plans };
  }

  async createVipPlan(dto: CreateVipPlanDto) {
    const benefits = (dto.benefits ?? DEFAULT_VIP_BENEFITS)
      .map((b) => b.trim())
      .filter(Boolean);
    const plan = await this.prisma.vipMembershipPlan.create({
      data: {
        name: dto.name.trim(),
        topupAmountPaise: dto.topupAmountPaise,
        cashbackPaise: dto.cashbackPaise,
        benefits: benefits.length > 0 ? benefits : DEFAULT_VIP_BENEFITS,
        isActive: dto.isActive ?? true,
        sortOrder: dto.sortOrder ?? 0,
      },
    });
    return { success: true, plan };
  }

  async updateVipPlan(id: string, dto: UpdateVipPlanDto) {
    const existing = await this.prisma.vipMembershipPlan.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException('VIP membership plan not found');
    }

    const data: Record<string, unknown> = {};
    if (dto.name !== undefined) data.name = dto.name.trim();
    if (dto.topupAmountPaise !== undefined)
      data.topupAmountPaise = dto.topupAmountPaise;
    if (dto.cashbackPaise !== undefined) data.cashbackPaise = dto.cashbackPaise;
    if (dto.isActive !== undefined) data.isActive = dto.isActive;
    if (dto.sortOrder !== undefined) data.sortOrder = dto.sortOrder;
    if (dto.benefits !== undefined) {
      const cleaned = dto.benefits.map((b) => b.trim()).filter(Boolean);
      data.benefits = cleaned.length > 0 ? cleaned : DEFAULT_VIP_BENEFITS;
    }

    const plan = await this.prisma.vipMembershipPlan.update({
      where: { id },
      data,
    });
    return { success: true, plan };
  }

  async deleteOrDeactivateVipPlan(id: string) {
    const existing = await this.prisma.vipMembershipPlan.findUnique({
      where: { id },
      include: { _count: { select: { enrollments: true } } },
    });
    if (!existing) {
      throw new NotFoundException('VIP membership plan not found');
    }

    if (existing._count.enrollments > 0) {
      const plan = await this.prisma.vipMembershipPlan.update({
        where: { id },
        data: { isActive: false },
      });
      return {
        success: true,
        deactivated: true,
        message: 'Plan has enrollments, so it was deactivated instead of deleted.',
        plan,
      };
    }

    await this.prisma.vipMembershipPlan.delete({ where: { id } });
    return { success: true, deleted: true };
  }

  async listEnrollments() {
    const enrollments = await this.prisma.customerVipEnrollment.findMany({
      orderBy: { createdAt: 'desc' },
      include: {
        vipPlan: {
          select: { id: true, name: true, topupAmountPaise: true, cashbackPaise: true },
        },
        user: {
          select: {
            id: true,
            mobile: true,
            customerProfile: {
              select: {
                firstName: true,
                lastName: true,
                membershipType: true,
              },
            },
          },
        },
        planSelection: {
          select: {
            id: true,
            planType: true,
            status: true,
            frequency: true,
            quantityMode: true,
            quantity: true,
            quantityA: true,
            quantityB: true,
            startDate: true,
            endDate: true,
          },
        },
      },
    });
    return { enrollments };
  }

  async creditCashbackAndActivate(
    enrollmentId: string,
    adminId: string,
    dto: CreditVipCashbackDto,
  ) {
    // Atomically lock cashbackCredited: false -> true so double-credit is impossible.
    const enrollment = await this.prisma.customerVipEnrollment.findUnique({
      where: { id: enrollmentId },
      include: { vipPlan: { select: { name: true } } },
    });
    if (!enrollment) {
      throw new NotFoundException('VIP enrollment not found');
    }
    if (enrollment.cashbackCredited) {
      throw new ConflictException(
        'Cashback has already been credited for this VIP enrollment.',
      );
    }

    const claim = await this.prisma.customerVipEnrollment.updateMany({
      where: { id: enrollmentId, cashbackCredited: false },
      data: {
        cashbackCredited: true,
        cashbackCreditedAt: new Date(),
        cashbackCreditedByAdminId: adminId,
        status: 'ACTIVE',
        adminNote: dto.note?.trim() || undefined,
      },
    });

    if (claim.count === 0) {
      throw new ConflictException(
        'Cashback has already been credited for this VIP enrollment.',
      );
    }

    try {
      // Credit flat cashback through existing atomic Wallet ledger helper.
      if (enrollment.cashbackPaise > 0) {
        const remark =
          dto.note?.trim() ||
          `VIP Membership cashback (${enrollment.vipPlan.name})`;
        await this.walletService.adminManualCredit(
          enrollment.userId,
          adminId,
          { amountPaise: enrollment.cashbackPaise, remark },
          `vip-cashback-${enrollment.id}`,
          { suppressPush: true },
        );
      }

      // Upgrade customer to VIP membership so product VIP pricing applies immediately.
      await this.prisma.customerProfile.updateMany({
        where: { userId: enrollment.userId },
        data: { membershipType: MembershipType.VIP },
      });
    } catch (err) {
      // Roll back the claim if wallet credit fails so admin can safely retry.
      await this.prisma.customerVipEnrollment.update({
        where: { id: enrollmentId },
        data: {
          cashbackCredited: false,
          cashbackCreditedAt: null,
          cashbackCreditedByAdminId: null,
          status: enrollment.status,
        },
      });
      throw err;
    }

    const updated = await this.prisma.customerVipEnrollment.findUnique({
      where: { id: enrollmentId },
    });
    try {
      const msg = buildVipActivatedMessage(enrollment.cashbackPaise);
      await this.notificationsService?.sendNotification({
        ...msg,
        userId: enrollment.userId,
        eventKey: `vip:${enrollmentId}:activated`,
        extraData: { enrollmentId, vipPlanId: enrollment.vipPlanId },
      });
    } catch {}
    return {
      success: true,
      message:
        enrollment.cashbackPaise > 0
          ? `VIP activated and ₹${(enrollment.cashbackPaise / 100).toFixed(0)} cashback credited to wallet.`
          : 'VIP membership activated.',
      enrollment: updated,
    };
  }

  // ── Customer APIs ─────────────────────────────────────────────────

  async getCustomerVipPlans(userId: string) {
    const [plans, profile, latestEnrollment] = await Promise.all([
      this.prisma.vipMembershipPlan.findMany({
        where: { isActive: true },
        orderBy: [{ sortOrder: 'asc' }, { topupAmountPaise: 'asc' }],
      }),
      this.prisma.customerProfile.findUnique({
        where: { userId },
        select: { membershipType: true },
      }),
      this.prisma.customerVipEnrollment.findFirst({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        include: {
          vipPlan: { select: { id: true, name: true } },
        },
      }),
    ]);

    return {
      plans,
      membershipType: profile?.membershipType ?? MembershipType.NORMAL,
      latestEnrollment,
    };
  }

  /**
   * Enrolls a customer into a VIP membership plan by reusing the exact Monthly
   * quote + confirm flow so daily quantity updates, alternate days, pause,
   * skip, reschedule, and per-delivery wallet billing all behave identically
   * to a Monthly plan.
   */
  async enrollInVipPlan(
    userId: string,
    vipPlanId: string,
    dto: EnrollVipPlanDto,
  ) {
    const vipPlan = await this.prisma.vipMembershipPlan.findUnique({
      where: { id: vipPlanId },
    });
    if (!vipPlan || !vipPlan.isActive) {
      throw new NotFoundException('VIP membership plan not available');
    }

    if (dto.quantityMode === 'FIXED' && !dto.quantity) {
      throw new BadRequestException('Quantity is required for FIXED mode');
    }
    if (
      dto.quantityMode === 'ALTERNATING' &&
      (!dto.quantityA || !dto.quantityB)
    ) {
      throw new BadRequestException(
        'Both Day A and Day B quantities are required for ALTERNATING mode',
      );
    }

    // 1. Create the underlying MONTHLY quote using existing PlansService logic.
    const quote = await this.plansService.createMonthlyQuote(userId, {
      frequency: dto.frequency,
      quantityMode: dto.quantityMode,
      quantity: dto.quantity,
      quantityA: dto.quantityA,
      quantityB: dto.quantityB,
    });

    // 2. Confirm the MONTHLY plan selection using existing PlansService logic.
    const confirmed = await this.plansService.confirmPlan(userId, {
      quoteId: quote.quoteId,
      paymentMethod: dto.paymentMethod as PlanPaymentMethod,
    });

    // 3. Record the VIP enrollment snapshot linked to that Monthly PlanSelection.
    const enrollment = await this.prisma.customerVipEnrollment.create({
      data: {
        userId,
        vipPlanId: vipPlan.id,
        planSelectionId: confirmed.selectionId,
        topupAmountPaise: vipPlan.topupAmountPaise,
        cashbackPaise: vipPlan.cashbackPaise,
        status: 'PENDING',
        cashbackCredited: false,
      },
      include: {
        vipPlan: {
          select: { id: true, name: true, topupAmountPaise: true, cashbackPaise: true },
        },
      },
    });

    return {
      success: true,
      enrollment,
      planSelection: confirmed,
      topupAmountPaise: vipPlan.topupAmountPaise,
      cashbackPaise: vipPlan.cashbackPaise,
      message:
        'VIP Membership Plan selected! Your milk schedule follows Monthly rules and cashback will be credited after confirmation.',
    };
  }
}
