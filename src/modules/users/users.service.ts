import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { MembershipType, Prisma, Role, User } from '@prisma/client';

export type CustomerOnboardingStep =
  | 'profile_pending'
  | 'location_pending'
  | 'complete';

export interface CustomerOnboardingSummary {
  name: string | null;
  membershipType: MembershipType;
  hasProfile: boolean;
  hasAddress: boolean;
  hasActivePlan: boolean;
  onboardingStep: CustomerOnboardingStep;
}

function isPlaceholderCustomerName(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  return (
    normalized.length === 0 ||
    normalized.startsWith('customer (') ||
    normalized === 'customer' ||
    normalized === 'customer user'
  );
}

@Injectable()
export class UsersService {
  constructor(private readonly prisma: PrismaService) {}

  async findByMobile(mobile: string): Promise<User | null> {
    return this.prisma.user.findUnique({
      where: { mobile },
    });
  }

  async findById(id: string): Promise<User> {
    const user = await this.prisma.user.findUnique({
      where: { id },
    });
    if (!user) {
      throw new NotFoundException('User not found');
    }
    return user;
  }

  async createCustomer(mobile: string): Promise<User> {
    return this.prisma.user.create({
      data: {
        mobile,
        role: Role.CUSTOMER,
      },
    });
  }

  /**
   * Returns the customer for `mobile`, creating one if none exists.
   *
   * Concurrency-safe: if two requests race to create the same mobile, the
   * database unique constraint rejects the second create (P2002) and we
   * re-fetch the winner's record instead of surfacing an internal error.
   */
  async findOrCreateByMobile(mobile: string): Promise<User> {
    const { user } = await this.findOrCreateByMobileWithStatus(mobile);
    return user;
  }

  /**
   * Returns `{ user, isNewUser }` for `mobile`, creating a customer if none
   * exists while distinguishing brand-new signups from returning accounts.
   */
  async findOrCreateByMobileWithStatus(
    mobile: string,
  ): Promise<{ user: User; isNewUser: boolean }> {
    const existing = await this.findByMobile(mobile);
    if (existing) {
      return { user: existing, isNewUser: false };
    }

    try {
      const created = await this.createCustomer(mobile);
      return { user: created, isNewUser: true };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const raced = await this.findByMobile(mobile);
        if (raced) {
          return { user: raced, isNewUser: false };
        }
      }
      throw error;
    }
  }

  /**
   * Computes a customer's onboarding status and display name in one lightweight query.
   */
  async getOnboardingSummary(
    userId: string,
  ): Promise<CustomerOnboardingSummary> {
    const record = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        customerProfile: {
          select: {
            firstName: true,
            lastName: true,
            membershipType: true,
          },
        },
        _count: {
          select: {
            addresses: true,
            planSelections: true,
            orders: true,
          },
        },
      },
    });

    const profile = record?.customerProfile ?? null;
    const rawName = profile
      ? `${profile.firstName || ''} ${profile.lastName || ''}`.trim()
      : '';
    const hasProfile = Boolean(profile && !isPlaceholderCustomerName(rawName));
    const hasAddress = (record?._count.addresses ?? 0) > 0;
    const hasActivePlan =
      (record?._count.planSelections ?? 0) + (record?._count.orders ?? 0) > 0;

    let onboardingStep: CustomerOnboardingStep = 'complete';
    if (!hasProfile) {
      onboardingStep = 'profile_pending';
    } else if (!hasAddress && !hasActivePlan) {
      onboardingStep = 'location_pending';
    }

    return {
      name: hasProfile ? rawName : null,
      membershipType: profile?.membershipType ?? MembershipType.NORMAL,
      hasProfile,
      hasAddress,
      hasActivePlan,
      onboardingStep,
    };
  }

  /**
   * Fetches user account fields and onboarding summary in a single DB query.
   * Avoids querying the `users` table twice on GET /auth/customer/get-me.
   */
  async getCustomerMeSnapshot(userId: string) {
    const record = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        mobile: true,
        email: true,
        emailVerified: true,
        role: true,
        mpinHash: true,
        createdAt: true,
        updatedAt: true,
        customerProfile: {
          select: {
            firstName: true,
            lastName: true,
            membershipType: true,
          },
        },
        _count: {
          select: {
            addresses: true,
            planSelections: true,
            orders: true,
          },
        },
      },
    });
    if (!record) {
      throw new NotFoundException('User not found');
    }

    const profile = record.customerProfile ?? null;
    const rawName = profile
      ? `${profile.firstName || ''} ${profile.lastName || ''}`.trim()
      : '';
    const hasProfile = Boolean(profile && !isPlaceholderCustomerName(rawName));
    const hasAddress = record._count.addresses > 0;
    const hasActivePlan =
      record._count.planSelections + record._count.orders > 0;

    let onboardingStep: CustomerOnboardingStep = 'complete';
    if (!hasProfile) {
      onboardingStep = 'profile_pending';
    } else if (!hasAddress && !hasActivePlan) {
      onboardingStep = 'location_pending';
    }

    return {
      id: record.id,
      mobile: record.mobile,
      name: hasProfile ? rawName : null,
      email: record.email,
      emailVerified: record.emailVerified,
      role: record.role,
      isMpinSet: !!record.mpinHash,
      membershipType: profile?.membershipType ?? MembershipType.NORMAL,
      onboardingStep,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  async updateEmail(
    userId: string,
    email: string,
    emailVerified = true,
  ): Promise<User> {
    return this.prisma.user.update({
      where: { id: userId },
      data: {
        email,
        emailVerified,
      },
    });
  }

  async findByEmail(email: string): Promise<User | null> {
    return this.prisma.user.findUnique({
      where: { email },
    });
  }
}
