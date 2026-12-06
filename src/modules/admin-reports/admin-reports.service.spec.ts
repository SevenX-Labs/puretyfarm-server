import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { AdminReportsService } from './admin-reports.service';

describe('AdminReportsService', () => {
  let service: AdminReportsService;

  const mockPrisma = {
    planDelivery: {
      findMany: jest.fn(),
    },
    planSelection: {
      findMany: jest.fn(),
    },
    order: {
      findMany: jest.fn(),
    },
    area: {
      findMany: jest.fn(),
    },
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AdminReportsService,
        { provide: PrismaService, useValue: mockPrisma },
      ],
    }).compile();

    service = module.get<AdminReportsService>(AdminReportsService);
  });

  const targetDate = new Date('2026-12-06T00:00:00.000Z');
  const nextDate = new Date('2026-12-07T00:00:00.000Z');
  const prevDate = new Date('2026-12-05T00:00:00.000Z');

  function makeUser(
    id: string,
    firstName: string,
    lastName: string,
    mobile: string,
    areaId: string,
    areaName: string,
  ) {
    return {
      id,
      mobile,
      customerProfile: { firstName, lastName },
      addresses: [
        { areaId, area: areaName, areaRef: { id: areaId, name: areaName } },
      ],
    };
  }

  it('computes accurate customer counts and daily milk requirement balance without double-counting', async () => {
    mockPrisma.area.findMany.mockResolvedValue([
      { id: 'area-1', name: 'Shankar Nagar' },
      { id: 'area-2', name: 'Civil Lines' },
    ]);

    // 1) Delivered customer (2L), 2) Scheduled active customer (3L, rescheduled IN from Dec 5),
    // 3) Skipped active customer (1L, linked order CANCELLED must NOT double-count as CANCELLED),
    // 4) Paused materialized row (2L)
    mockPrisma.planDelivery.findMany
      .mockResolvedValueOnce([
        {
          id: 'd-deliv',
          selectionId: 'sel-1',
          deliveryDate: targetDate,
          quantityLitres: 2,
          status: 'DELIVERED',
          rescheduledFrom: null,
          actionBy: 'ADMIN',
          adminNote: null,
          user: makeUser(
            'u-1',
            'Asha',
            'Patel',
            '+919000000001',
            'area-1',
            'Shankar Nagar',
          ),
          selection: { id: 'sel-1', planType: 'MONTHLY', status: 'CONFIRMED' },
          order: {
            id: 'ord-1',
            orderNumber: 'ORD-1',
            status: 'DELIVERED',
            addressSnapshot: { areaName: 'Shankar Nagar' },
          },
        },
        {
          id: 'd-sched-in',
          selectionId: 'sel-2',
          deliveryDate: targetDate,
          quantityLitres: 3,
          status: 'SCHEDULED',
          rescheduledFrom: prevDate,
          actionBy: 'CUSTOMER',
          adminNote: 'Shifted from yesterday',
          user: makeUser(
            'u-2',
            'Rohan',
            'Verma',
            '+919000000002',
            'area-1',
            'Shankar Nagar',
          ),
          selection: { id: 'sel-2', planType: 'MONTHLY', status: 'CONFIRMED' },
          order: {
            id: 'ord-2',
            orderNumber: 'ORD-2',
            status: 'CONFIRMED',
            addressSnapshot: { areaName: 'Shankar Nagar' },
          },
        },
        {
          id: 'd-skip',
          selectionId: 'sel-3',
          deliveryDate: targetDate,
          quantityLitres: 1,
          status: 'SKIPPED',
          rescheduledFrom: null,
          actionBy: 'CUSTOMER',
          adminNote: 'Out of station',
          user: makeUser(
            'u-3',
            'Neha',
            'Sharma',
            '+919000000003',
            'area-2',
            'Civil Lines',
          ),
          selection: {
            id: 'sel-3',
            planType: 'SEVEN_DAY_TRIAL',
            status: 'CONFIRMED',
          },
          order: {
            id: 'ord-3',
            orderNumber: 'ORD-3',
            status: 'CANCELLED',
            addressSnapshot: { areaName: 'Civil Lines' },
          },
        },
        {
          id: 'd-paused-mat',
          selectionId: 'sel-4',
          deliveryDate: targetDate,
          quantityLitres: 2,
          status: 'SKIPPED',
          rescheduledFrom: null,
          actionBy: 'ADMIN',
          adminNote: 'Plan paused',
          user: makeUser(
            'u-4',
            'Vikram',
            'Joshi',
            '+919000000004',
            'area-2',
            'Civil Lines',
          ),
          selection: { id: 'sel-4', planType: 'MONTHLY', status: 'PAUSED' },
          order: {
            id: 'ord-4',
            orderNumber: 'ORD-4',
            status: 'CANCELLED',
            addressSnapshot: { areaName: 'Civil Lines' },
          },
        },
      ])
      // Rescheduled OUT from targetDate -> nextDate (4L)
      .mockResolvedValueOnce([
        {
          id: 'd-resched-out',
          selectionId: 'sel-5',
          deliveryDate: nextDate,
          quantityLitres: 4,
          status: 'SCHEDULED',
          rescheduledFrom: targetDate,
          actionBy: 'ADMIN',
          adminNote: 'Requested tomorrow',
          user: makeUser(
            'u-5',
            'Kiran',
            'Sahu',
            '+919000000005',
            'area-1',
            'Shankar Nagar',
          ),
          selection: { id: 'sel-5', planType: 'MONTHLY', status: 'CONFIRMED' },
          order: { id: 'ord-5', orderNumber: 'ORD-5' },
        },
      ]);

    // Paused selections: sel-4 (already materialized above -> must NOT double-count!)
    // + sel-6 (unmaterialized PAUSED selection -> 2L)
    mockPrisma.planSelection.findMany.mockResolvedValue([
      {
        id: 'sel-4',
        planType: 'MONTHLY',
        status: 'PAUSED',
        quantityMode: 'FIXED',
        quantity: 2,
        quantityA: null,
        quantityB: null,
        startDate: prevDate,
        endDate: nextDate,
        user: makeUser(
          'u-4',
          'Vikram',
          'Joshi',
          '+919000000004',
          'area-2',
          'Civil Lines',
        ),
      },
      {
        id: 'sel-6',
        planType: 'MONTHLY',
        status: 'PAUSED',
        quantityMode: 'FIXED',
        quantity: 2,
        quantityA: null,
        quantityB: null,
        startDate: prevDate,
        endDate: nextDate,
        user: makeUser(
          'u-6',
          'Meera',
          'Rao',
          '+919000000006',
          'area-2',
          'Civil Lines',
        ),
      },
    ]);

    // Unlinked cancelled order (1L)
    mockPrisma.order.findMany.mockResolvedValue([
      {
        id: 'ord-7',
        orderNumber: 'ORD-7',
        orderType: 'SUBSCRIPTION',
        planType: 'BUY_ONCE',
        status: 'CANCELLED',
        deliveryDate: targetDate,
        addressSnapshot: { areaName: 'Shankar Nagar' },
        items: [{ quantity: 1 }],
        planSelection: { planType: 'BUY_ONCE', status: 'CANCELLED' },
        user: makeUser(
          'u-7',
          'Dev',
          'Sinha',
          '+919000000007',
          'area-1',
          'Shankar Nagar',
        ),
      },
    ]);

    const res = await service.getOverview({ date: '2026-12-06' });

    expect(res.period).toEqual({
      from: '2026-12-06',
      to: '2026-12-06',
      days: 1,
    });

    expect(res.customerReport.summary).toEqual({
      totalEvents: 7,
      uniqueCustomers: 7,
      deliveredCount: 1,
      deliveredCustomers: 1,
      deliveredLitres: 2,
      scheduledCount: 1,
      scheduledCustomers: 1,
      scheduledLitres: 3,
      skippedCount: 1,
      skippedCustomers: 1,
      skippedLitres: 1,
      pausedCount: 2,
      pausedCustomers: 2,
      pausedLitres: 4,
      cancelledCount: 1,
      cancelledCustomers: 1,
      cancelledLitres: 1,
      rescheduledInCount: 1,
      rescheduledInCustomers: 1,
      rescheduledInLitres: 3,
      rescheduledOutCount: 1,
      rescheduledOutCustomers: 1,
      rescheduledOutLitres: 4,
    });

    // Net required = Delivered (2L) + Remaining/Scheduled (3L) = 5L
    // Baseline = 5 + Skipped (1) + Paused (4) + Cancelled (1) + Rescheduled Out (4) = 15L
    expect(res.milkReport.summary).toMatchObject({
      netRequiredLitres: 5,
      deliveredLitres: 2,
      remainingLitres: 3,
      skippedLitres: 1,
      pausedLitres: 4,
      cancelledLitres: 1,
      rescheduledOutLitres: 4,
      rescheduledInLitres: 3,
      plannedBaselineLitres: 15,
      activeCustomersCount: 2,
    });

    expect(res.milkReport.dailyBreakdown).toHaveLength(1);
    expect(res.milkReport.dailyBreakdown[0].netRequiredLitres).toBe(5);
    expect(res.milkReport.areaBreakdown[0]).toMatchObject({
      areaName: 'Shankar Nagar',
      netRequiredLitres: 5,
    });
  });

  it('filters customer rows by status, areaId, and search text', async () => {
    mockPrisma.area.findMany.mockResolvedValue([
      { id: 'area-1', name: 'Shankar Nagar' },
    ]);
    mockPrisma.planDelivery.findMany
      .mockResolvedValueOnce([
        {
          id: 'd-1',
          selectionId: 'sel-1',
          deliveryDate: targetDate,
          quantityLitres: 2,
          status: 'SKIPPED',
          rescheduledFrom: null,
          actionBy: 'CUSTOMER',
          adminNote: 'Travel',
          user: makeUser(
            'u-1',
            'Asha',
            'Patel',
            '+919000000001',
            'area-1',
            'Shankar Nagar',
          ),
          selection: { id: 'sel-1', planType: 'MONTHLY', status: 'CONFIRMED' },
          order: null,
        },
        {
          id: 'd-2',
          selectionId: 'sel-2',
          deliveryDate: targetDate,
          quantityLitres: 1,
          status: 'DELIVERED',
          rescheduledFrom: null,
          actionBy: 'ADMIN',
          adminNote: null,
          user: makeUser(
            'u-2',
            'Rohan',
            'Verma',
            '+919000000002',
            'area-1',
            'Shankar Nagar',
          ),
          selection: { id: 'sel-2', planType: 'MONTHLY', status: 'CONFIRMED' },
          order: null,
        },
      ])
      .mockResolvedValueOnce([]);
    mockPrisma.planSelection.findMany.mockResolvedValue([]);
    mockPrisma.order.findMany.mockResolvedValue([]);

    const skippedOnly = await service.getCustomerDeliveryReport({
      date: '2026-12-06',
      status: 'SKIPPED',
      search: 'asha',
    });

    expect(skippedOnly.rows).toHaveLength(1);
    expect(skippedOnly.rows[0].customerName).toBe('Asha Patel');
    expect(skippedOnly.summary.skippedCount).toBe(1);
  });

  it('rejects reversed or oversized date ranges', () => {
    expect(() =>
      service.resolveRange({ from: '2026-12-10', to: '2026-12-05' }),
    ).toThrow(BadRequestException);

    expect(() =>
      service.resolveRange({ from: '2026-01-01', to: '2026-06-01' }),
    ).toThrow(BadRequestException);
  });
});
