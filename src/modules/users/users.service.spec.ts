import { Test, TestingModule } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { UsersService } from './users.service';
import { PrismaService } from '../../prisma/prisma.service';

describe('UsersService', () => {
  let service: UsersService;

  const mockPrismaService = {
    user: {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UsersService,
        {
          provide: PrismaService,
          useValue: mockPrismaService,
        },
      ],
    }).compile();

    service = module.get<UsersService>(UsersService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('findOrCreateByMobile', () => {
    it('returns the existing user without creating', async () => {
      mockPrismaService.user.findUnique.mockResolvedValue({
        id: 'u1',
        mobile: '+919876543210',
      });

      const user = await service.findOrCreateByMobile('+919876543210');

      expect(user.id).toBe('u1');
      expect(mockPrismaService.user.create).not.toHaveBeenCalled();
    });

    it('creates the user when none exists', async () => {
      mockPrismaService.user.findUnique.mockResolvedValue(null);
      mockPrismaService.user.create.mockResolvedValue({
        id: 'new',
        mobile: '+919876543210',
      });

      const user = await service.findOrCreateByMobile('+919876543210');

      expect(user.id).toBe('new');
      expect(mockPrismaService.user.create).toHaveBeenCalled();
    });

    it('recovers from a concurrent-create unique violation (P2002) by re-fetching', async () => {
      mockPrismaService.user.findUnique
        .mockResolvedValueOnce(null) // first lookup: not found
        .mockResolvedValueOnce({ id: 'winner', mobile: '+919876543210' }); // re-fetch
      mockPrismaService.user.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: 'test',
        }),
      );

      const user = await service.findOrCreateByMobile('+919876543210');

      expect(user.id).toBe('winner');
    });

    it('rethrows non-P2002 errors', async () => {
      mockPrismaService.user.findUnique.mockResolvedValue(null);
      mockPrismaService.user.create.mockRejectedValue(new Error('db down'));

      await expect(
        service.findOrCreateByMobile('+919876543210'),
      ).rejects.toThrow('db down');
    });
  });

  describe('findOrCreateByMobileWithStatus', () => {
    it('flags existing users with isNewUser=false and newly created users with isNewUser=true', async () => {
      mockPrismaService.user.findUnique.mockResolvedValueOnce({
        id: 'existing-1',
        mobile: '+919876543210',
      });
      const existing =
        await service.findOrCreateByMobileWithStatus('+919876543210');
      expect(existing.isNewUser).toBe(false);
      expect(existing.user.id).toBe('existing-1');

      mockPrismaService.user.findUnique.mockResolvedValueOnce(null);
      mockPrismaService.user.create.mockResolvedValueOnce({
        id: 'created-1',
        mobile: '+919999999999',
      });
      const created =
        await service.findOrCreateByMobileWithStatus('+919999999999');
      expect(created.isNewUser).toBe(true);
      expect(created.user.id).toBe('created-1');
    });
  });

  describe('getOnboardingSummary', () => {
    it('returns complete when profile and address exist', async () => {
      mockPrismaService.user.findUnique.mockResolvedValueOnce({
        customerProfile: {
          firstName: 'Sahil',
          lastName: 'Hode',
          membershipType: 'VIP',
        },
        _count: { addresses: 1, planSelections: 0, orders: 0 },
      });

      const summary = await service.getOnboardingSummary('u1');
      expect(summary).toEqual({
        name: 'Sahil Hode',
        membershipType: 'VIP',
        hasProfile: true,
        hasAddress: true,
        hasActivePlan: false,
        onboardingStep: 'complete',
      });
    });

    it('returns location_pending when profile exists without address or plans', async () => {
      mockPrismaService.user.findUnique.mockResolvedValueOnce({
        customerProfile: {
          firstName: 'Rakesh',
          lastName: 'Singh',
          membershipType: 'NORMAL',
        },
        _count: { addresses: 0, planSelections: 0, orders: 0 },
      });

      const summary = await service.getOnboardingSummary('u2');
      expect(summary.onboardingStep).toBe('location_pending');
      expect(summary.name).toBe('Rakesh Singh');
    });

    it('returns profile_pending when customerProfile is missing', async () => {
      mockPrismaService.user.findUnique.mockResolvedValueOnce({
        customerProfile: null,
        _count: { addresses: 0, planSelections: 0, orders: 0 },
      });

      const summary = await service.getOnboardingSummary('u3');
      expect(summary.onboardingStep).toBe('profile_pending');
      expect(summary.name).toBeNull();
    });
  });
});
