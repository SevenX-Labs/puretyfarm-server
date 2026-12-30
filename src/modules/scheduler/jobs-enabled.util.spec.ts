jest.mock('@nestjs/schedule', () => ({
  Cron: () => () => {},
  CronExpression: { EVERY_10_MINUTES: '*/10 * * * *' },
  ScheduleModule: { forRoot: () => ({ module: class {} }) },
}));
jest.mock('../payments/payments.service', () => ({
  PaymentsService: class {},
}));
jest.mock('../subscriptions/subscriptions.service', () => ({
  SubscriptionsService: class {},
}));

import { areJobsEnabled } from './jobs-enabled.util';
import { PaymentExpiryJob } from './jobs/payment-expiry.job';
import { SubscriptionCycleJob } from './jobs/subscription-cycle.job';

describe('JOBS_ENABLED switch', () => {
  const original = process.env.JOBS_ENABLED;

  afterEach(() => {
    if (original === undefined) {
      delete process.env.JOBS_ENABLED;
    } else {
      process.env.JOBS_ENABLED = original;
    }
  });

  it('defaults to enabled when unset', () => {
    delete process.env.JOBS_ENABLED;
    expect(areJobsEnabled()).toBe(true);
  });

  it('returns false when JOBS_ENABLED is false, 0, or no', () => {
    for (const val of ['false', 'FALSE', ' 0 ', 'no']) {
      process.env.JOBS_ENABLED = val;
      expect(areJobsEnabled()).toBe(false);
    }
  });

  it('returns true when JOBS_ENABLED is true or 1', () => {
    for (const val of ['true', 'TRUE', '1']) {
      process.env.JOBS_ENABLED = val;
      expect(areJobsEnabled()).toBe(true);
    }
  });

  it('skips all 3 scheduled job handlers when JOBS_ENABLED=false', async () => {
    process.env.JOBS_ENABLED = 'false';

    const paymentsService = {
      expireStalePayments: jest.fn().mockResolvedValue({ expired: 0 }),
    };
    const subscriptionsService = {
      renewDueSubscriptions: jest.fn().mockResolvedValue({ renewed: 0, failed: 0 }),
      settleAllOutstanding: jest.fn().mockResolvedValue(0),
      notifyWalletAlerts: jest.fn().mockResolvedValue(0),
    };

    const expiryJob = new PaymentExpiryJob(paymentsService as any);
    const cycleJob = new SubscriptionCycleJob(subscriptionsService as any);

    await expiryJob.handleExpiry();
    await cycleJob.handleRenewals();
    await cycleJob.handleWalletCheck();

    expect(paymentsService.expireStalePayments).not.toHaveBeenCalled();
    expect(subscriptionsService.renewDueSubscriptions).not.toHaveBeenCalled();
    expect(subscriptionsService.settleAllOutstanding).not.toHaveBeenCalled();
    expect(subscriptionsService.notifyWalletAlerts).not.toHaveBeenCalled();
  });
});
