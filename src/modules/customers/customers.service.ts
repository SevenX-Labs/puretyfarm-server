import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { ProfileStorageService } from '../profile/storage/profile-storage.service';
import { SIGNED_URL_EXPIRY_SECONDS } from '../profile/profile.service';
import { AddressService } from '../address/address.service';
import { WalletService } from '../wallet/wallet.service';
import { PlansService } from '../plans/plans.service';
import { PlanPaymentMethod } from '../plans/dto/customer/confirm-plan.dto';
import { DeliveryFrequency, QuantityMode } from '../plans/plans.constants';
import { VipPlansService } from '../vip-plans/vip-plans.service';
import { normalizeMobile } from '../../common/utils/phone.util';
import { QueryCustomersDto } from './dto/query-customers.dto';
import { AdminOnboardCustomerDto } from './dto/admin-onboard-customer.dto';
import { Gender, MembershipType, Prisma, Role } from '@prisma/client';

export interface CustomerProfileSummary {
  id: string;
  firstName: string;
  lastName: string;
  gender: string;
  dateOfBirth: string;
  membershipType: MembershipType;
  profileImageUrl: string | null;
  whatsappNumber?: string | null;
}

export interface CustomerProfileDetail extends CustomerProfileSummary {
  createdAt?: Date;
  updatedAt?: Date;
}

export interface CustomerCounts {
  addresses: number;
  planSelections: number;
}

export interface CustomerListItem {
  id: string;
  mobile: string;
  email: string | null;
  emailVerified: boolean;
  createdAt: Date;
  updatedAt: Date;
  profile: CustomerProfileSummary | null;
  counts: CustomerCounts;
}

export interface CustomerListResponse {
  data: CustomerListItem[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

export interface CustomerAddressDetail {
  id: string;
  userId: string;
  fullName: string;
  mobile: string;
  houseNumber: string;
  buildingName: string | null;
  streetName: string | null;
  landmark: string | null;
  stateId: string;
  cityId: string;
  areaId: string;
  state: string;
  city: string;
  area: string;
  pincode: string | null;
  latitude: number | null;
  longitude: number | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CustomerPlanDetail {
  id: string;
  planType: string;
  status: string;
  frequency: string | null;
  quantity: number | null;
  quantityMode: string | null;
  quantityA: number | null;
  quantityB: number | null;
  startDate: Date | null;
  endDate: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CustomerDetailResponse {
  id: string;
  mobile: string;
  email: string | null;
  emailVerified: boolean;
  createdAt: Date;
  updatedAt: Date;
  profile: CustomerProfileDetail | null;
  addresses: CustomerAddressDetail[];
  plans: CustomerPlanDetail[];
}

@Injectable()
export class CustomersService {
  private readonly logger = new Logger(CustomersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storageService: ProfileStorageService,
    @Optional() private readonly addressService?: AddressService,
    @Optional() private readonly walletService?: WalletService,
    @Optional() private readonly plansService?: PlansService,
    @Optional() private readonly vipPlansService?: VipPlansService,
  ) {}

  /**
   * Retrieves a paginated list of customers with search and count metrics.
   * Only records with role=CUSTOMER are returned.
   */
  async getCustomers(query: QueryCustomersDto): Promise<CustomerListResponse> {
    const page = Math.max(1, Math.floor(Number(query.page) || 1));
    const limit = Math.min(
      100,
      Math.max(1, Math.floor(Number(query.limit) || 20)),
    );
    const skip = (page - 1) * limit;

    const trimmedSearch = query.search?.trim();

    const where: Prisma.UserWhereInput = {
      role: Role.CUSTOMER,
    };

    if (query.membershipType) {
      where.customerProfile = {
        membershipType: query.membershipType,
      };
    }

    if (trimmedSearch) {
      const orConditions: Prisma.UserWhereInput[] = [
        { mobile: { contains: trimmedSearch, mode: 'insensitive' } },
        { email: { contains: trimmedSearch, mode: 'insensitive' } },
        {
          customerProfile: {
            firstName: { contains: trimmedSearch, mode: 'insensitive' },
          },
        },
        {
          customerProfile: {
            lastName: { contains: trimmedSearch, mode: 'insensitive' },
          },
        },
      ];

      const parts = trimmedSearch.split(/\s+/).filter(Boolean);
      if (parts.length >= 2) {
        orConditions.push({
          customerProfile: {
            AND: [
              { firstName: { contains: parts[0], mode: 'insensitive' } },
              {
                lastName: {
                  contains: parts.slice(1).join(' '),
                  mode: 'insensitive',
                },
              },
            ],
          },
        });
      }

      where.OR = orConditions;
    }

    const [total, users] = await Promise.all([
      this.prisma.user.count({ where }),
      this.prisma.user.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          customerProfile: true,
          _count: {
            select: {
              addresses: true,
              planSelections: true,
            },
          },
        },
      }),
    ]);

    const data: CustomerListItem[] = await Promise.all(
      users.map(async (user) => {
        let profile: CustomerProfileSummary | null = null;

        if (user.customerProfile) {
          const profileImageUrl = await this.resolveProfileImageUrl(
            user.customerProfile.profileImagePath,
            user.id,
          );

          profile = {
            id: user.customerProfile.id,
            firstName: user.customerProfile.firstName,
            lastName: user.customerProfile.lastName,
            gender: user.customerProfile.gender,
            dateOfBirth: this.formatDate(user.customerProfile.dateOfBirth),
            membershipType: user.customerProfile.membershipType,
            profileImageUrl,
            whatsappNumber: user.customerProfile.whatsappNumber ?? null,
          };
        }

        return {
          id: user.id,
          mobile: user.mobile,
          email: user.email,
          emailVerified: user.emailVerified,
          createdAt: user.createdAt,
          updatedAt: user.updatedAt,
          profile,
          counts: {
            addresses: user._count?.addresses ?? 0,
            planSelections: user._count?.planSelections ?? 0,
          },
        };
      }),
    );

    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    return {
      data,
      pagination: {
        page,
        limit,
        total,
        totalPages,
      },
    };
  }

  /**
   * Retrieves full details for a single customer by User ID.
   * Throws 404 NotFoundException if the user does not exist or is not a CUSTOMER.
   */
  async getCustomerById(id: string): Promise<CustomerDetailResponse> {
    const user = await this.prisma.user.findFirst({
      where: {
        id,
        role: Role.CUSTOMER,
      },
      include: {
        customerProfile: true,
        addresses: {
          orderBy: { createdAt: 'desc' },
        },
        planSelections: {
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!user) {
      throw new NotFoundException(`Customer with ID ${id} not found`);
    }

    const profileImageUrl = await this.resolveProfileImageUrl(
      user.customerProfile?.profileImagePath,
      user.id,
    );

    const profile: CustomerProfileDetail | null = user.customerProfile
      ? {
          id: user.customerProfile.id,
          firstName: user.customerProfile.firstName,
          lastName: user.customerProfile.lastName,
          gender: user.customerProfile.gender,
          dateOfBirth: this.formatDate(user.customerProfile.dateOfBirth),
          membershipType: user.customerProfile.membershipType,
          profileImageUrl,
          whatsappNumber: user.customerProfile.whatsappNumber ?? null,
          createdAt: user.customerProfile.createdAt,
          updatedAt: user.customerProfile.updatedAt,
        }
      : null;

    return {
      id: user.id,
      mobile: user.mobile,
      email: user.email,
      emailVerified: user.emailVerified,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
      profile,
      addresses: (user.addresses ?? []).map((address) => ({
        id: address.id,
        userId: address.userId,
        fullName: address.fullName,
        mobile: address.mobile,
        houseNumber: address.houseNumber,
        buildingName: address.buildingName,
        streetName: address.streetName,
        landmark: address.landmark,
        stateId: address.stateId,
        cityId: address.cityId,
        areaId: address.areaId,
        state: address.state,
        city: address.city,
        area: address.area,
        pincode: address.pincode,
        latitude: address.latitude,
        longitude: address.longitude,
        createdAt: address.createdAt,
        updatedAt: address.updatedAt,
      })),
      plans: (user.planSelections ?? []).map((selection) => ({
        id: selection.id,
        planType: selection.planType,
        status: selection.status,
        frequency: selection.frequency,
        quantity: selection.quantity,
        quantityMode: selection.quantityMode,
        quantityA: selection.quantityA,
        quantityB: selection.quantityB,
        startDate: selection.startDate,
        endDate: selection.endDate,
        createdAt: selection.createdAt,
        updatedAt: selection.updatedAt,
      })),
    };
  }

  /**
   * Generates a temporary signed avatar URL if an image path is present.
   * Returns null if no image or if signing fails.
   */
  async updateMembership(
    userId: string,
    membershipType: MembershipType,
  ): Promise<{ id: string; membershipType: MembershipType }> {
    const user = await this.prisma.user.findFirst({
      where: { id: userId, role: Role.CUSTOMER },
      include: { customerProfile: true },
    });

    if (!user) {
      throw new NotFoundException(`Customer with ID ${userId} not found`);
    }

    if (!user.customerProfile) {
      throw new NotFoundException(
        `Customer profile for user ${userId} not found`,
      );
    }

    const updated = await this.prisma.customerProfile.update({
      where: { userId },
      data: { membershipType },
    });

    return { id: userId, membershipType: updated.membershipType };
  }

  async bulkUpdateMembership(
    customerIds: string[],
    membershipType: MembershipType,
  ): Promise<{ updatedCount: number; failedIds: string[] }> {
    const users = await this.prisma.user.findMany({
      where: {
        id: { in: customerIds },
        role: Role.CUSTOMER,
        customerProfile: { isNot: null },
      },
      select: { id: true },
    });

    const validIds = users.map((u) => u.id);
    const failedIds = customerIds.filter((id) => !validIds.includes(id));

    if (validIds.length > 0) {
      await this.prisma.customerProfile.updateMany({
        where: { userId: { in: validIds } },
        data: { membershipType },
      });
    }

    return { updatedCount: validIds.length, failedIds };
  }

  /**
   * Full admin-side customer onboarding: creates User + CustomerProfile,
   * optional CustomerAddress, optional initial Wallet credit, optional
   * Subscription Plan (BUY_ONCE / SEVEN_DAY_TRIAL / MONTHLY / VIP), and
   * optional auto-approval to generate all deliveries immediately.
   */
  async adminOnboardCustomer(adminId: string, dto: AdminOnboardCustomerDto) {
    const normalizedMobile = normalizeMobile(dto.mobile);
    const normalizedWhatsapp = dto.whatsappNumber
      ? normalizeMobile(dto.whatsappNumber)
      : normalizedMobile;
    const cleanEmail = dto.email?.trim().toLowerCase() || null;

    const existingMobile = await this.prisma.user.findUnique({
      where: { mobile: normalizedMobile },
      select: { id: true },
    });
    if (existingMobile) {
      throw new ConflictException(
        `A customer with mobile ${normalizedMobile} already exists.`,
      );
    }

    if (cleanEmail) {
      const existingEmail = await this.prisma.user.findUnique({
        where: { email: cleanEmail },
        select: { id: true },
      });
      if (existingEmail) {
        throw new ConflictException(
          `A customer with email ${cleanEmail} already exists.`,
        );
      }
    }

    const dob = dto.dateOfBirth
      ? new Date(`${dto.dateOfBirth}T00:00:00.000Z`)
      : new Date('2000-01-01T00:00:00.000Z');
    const membershipType =
      dto.plan?.planType === 'VIP'
        ? MembershipType.VIP
        : (dto.membershipType ?? MembershipType.NORMAL);

    // 1. Create User + CustomerProfile atomically
    const user = await this.prisma.user.create({
      data: {
        mobile: normalizedMobile,
        email: cleanEmail,
        emailVerified: Boolean(cleanEmail),
        role: Role.CUSTOMER,
        customerProfile: {
          create: {
            firstName: dto.firstName.trim(),
            lastName: dto.lastName.trim(),
            gender: dto.gender ?? Gender.OTHER,
            dateOfBirth: dob,
            whatsappNumber: normalizedWhatsapp,
            membershipType,
          },
        },
      },
      include: { customerProfile: true },
    });

    const warnings: string[] = [];

    // 2. Optional Delivery Address
    let address: unknown = null;
    if (dto.address && this.addressService) {
      try {
        address = await this.addressService.createAddress(user.id, {
          fullName: `${dto.firstName.trim()} ${dto.lastName.trim()}`.trim(),
          mobile: normalizedMobile,
          houseNumber: dto.address.houseNumber.trim(),
          buildingName: dto.address.buildingName?.trim() || undefined,
          streetName: dto.address.streetName?.trim() || undefined,
          landmark: dto.address.landmark?.trim() || undefined,
          stateId: dto.address.stateId,
          cityId: dto.address.cityId,
          areaId: dto.address.areaId,
          pincode: dto.address.pincode?.trim() || undefined,
        });
      } catch (err) {
        warnings.push(
          `Address could not be saved: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // 3. Optional Initial Wallet Credit
    let walletCredit: unknown = null;
    if (
      dto.initialWalletCreditPaise &&
      dto.initialWalletCreditPaise > 0 &&
      this.walletService
    ) {
      try {
        walletCredit = await this.walletService.adminManualCredit(
          user.id,
          adminId,
          {
            amountPaise: dto.initialWalletCreditPaise,
            remark:
              dto.walletRemark?.trim() ||
              'Opening wallet balance (admin onboarding)',
          },
          `admin-onboard-${user.id}`,
        );
      } catch (err) {
        warnings.push(
          `Wallet credit failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // 4. Optional Plan Assignment + Auto-Approval
    let subscription: {
      selectionId: string;
      status: string;
      planType: string;
      approved?: boolean;
      startDate?: string;
      endDate?: string;
    } | null = null;
    let vipEnrollment: unknown = null;

    if (dto.plan && this.plansService) {
      const p = dto.plan;
      try {
        if (p.planType === 'VIP') {
          if (!p.vipPlanId || !this.vipPlansService) {
            throw new BadRequestException(
              'vipPlanId is required when assigning a VIP plan',
            );
          }
          const enrolled = await this.vipPlansService.enrollInVipPlan(
            user.id,
            p.vipPlanId,
            {
              frequency: p.frequency ?? DeliveryFrequency.DAILY,
              quantityMode: p.quantityMode ?? QuantityMode.FIXED,
              quantity: p.quantity ?? 1,
              quantityA: p.quantityA,
              quantityB: p.quantityB,
              paymentMethod: p.paymentMethod,
            },
          );
          vipEnrollment = enrolled.enrollment;
          subscription = {
            selectionId: enrolled.planSelection.selectionId,
            status: enrolled.planSelection.status,
            planType: 'VIP',
          };
          if (p.creditVipCashback && enrolled.enrollment?.id) {
            await this.vipPlansService.creditCashbackAndActivate(
              enrolled.enrollment.id,
              adminId,
              { note: p.approvalNote || 'VIP cashback on admin onboarding' },
            );
          }
        } else {
          let quoteId: string;
          if (p.planType === 'BUY_ONCE') {
            const q = await this.plansService.createBuyOnceQuote(user.id, {
              quantityLitres: p.quantity ?? 1,
            });
            quoteId = q.quoteId;
          } else if (p.planType === 'SEVEN_DAY_TRIAL') {
            const q = await this.plansService.createTrialQuote(user.id, {
              quantityLitres: p.quantity ?? 1,
            });
            quoteId = q.quoteId;
          } else {
            const q = await this.plansService.createMonthlyQuote(user.id, {
              frequency: p.frequency ?? DeliveryFrequency.DAILY,
              quantityMode: p.quantityMode ?? QuantityMode.FIXED,
              quantity: p.quantity ?? 1,
              quantityA: p.quantityA,
              quantityB: p.quantityB,
            });
            quoteId = q.quoteId;
          }

          const confirmed = await this.plansService.confirmPlan(user.id, {
            quoteId,
            paymentMethod: p.paymentMethod as PlanPaymentMethod,
          });
          subscription = {
            selectionId: confirmed.selectionId,
            status: confirmed.status,
            planType: p.planType,
          };
        }

        if (subscription && p.autoApprove && p.firstDeliveryDate) {
          const approved = await this.plansService.adminApproveSubscription(
            adminId,
            subscription.selectionId,
            {
              firstDeliveryDate: p.firstDeliveryDate,
              note: p.approvalNote?.trim() || 'Auto-approved during admin onboarding',
            },
          );
          subscription.approved = true;
          subscription.status = 'CONFIRMED';
          subscription.startDate = approved.startDate;
          subscription.endDate = approved.endDate;
        }
      } catch (err) {
        warnings.push(
          `Plan assignment failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return {
      success: true,
      customer: {
        id: user.id,
        mobile: user.mobile,
        email: user.email,
        name: `${dto.firstName.trim()} ${dto.lastName.trim()}`.trim(),
        membershipType,
      },
      address,
      walletCredit,
      subscription,
      vipEnrollment,
      warnings,
      message:
        warnings.length > 0
          ? `Customer created with warnings: ${warnings.join(' | ')}`
          : 'Customer onboarded successfully! They can now log in via OTP and go straight to their account.',
    };
  }

  private async resolveProfileImageUrl(
    profileImagePath: string | null | undefined,
    userId: string,
  ): Promise<string | null> {
    if (!profileImagePath) {
      return null;
    }

    try {
      return await this.storageService.createSignedUrl(
        profileImagePath,
        SIGNED_URL_EXPIRY_SECONDS,
      );
    } catch (error) {
      this.logger.warn(
        `Failed to generate signed avatar URL for user ${userId}: ${String(error)}`,
      );
      return null;
    }
  }

  private formatDate(date: Date | string | null | undefined): string {
    if (!date) return '';
    if (date instanceof Date) {
      return date.toISOString().split('T')[0];
    }
    return new Date(date).toISOString().split('T')[0];
  }
}
