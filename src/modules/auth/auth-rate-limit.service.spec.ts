jest.mock('../../valkey/valkey.service', () => ({
  ValkeyService: class {},
}));

import { HttpException, HttpStatus } from '@nestjs/common';
import { extractTrustedClientIp, PROXY_CLIENT_IP_HEADER, PROXY_IP_SECRET_HEADER } from './client-ip.util';
import { AuthRateLimitService, AUTH_RATE_LIMITS } from './auth-rate-limit.service';

/** Simple in-memory mock matching ValkeyService methods used by AuthRateLimitService. */
function createMemoryValkeyMock(options?: { failRemote?: boolean }) {
  const store = new Map<string, { v: string; exp: number }>();
  const getLive = (k: string) => {
    const e = store.get(k);
    if (!e) return null;
    if (Date.now() > e.exp) {
      store.delete(k);
      return null;
    }
    return e;
  };
  return {
    getClient: jest.fn(() => (options?.failRemote ? null : null)),
    eval: jest.fn(async () => {
      throw new Error('Valkey unavailable');
    }),
    incr: jest.fn(async (k: string) => {
      const e = getLive(k);
      const next = (e ? Number(e.v) : 0) + 1;
      store.set(k, { v: String(next), exp: e ? e.exp : Date.now() + 3600_000 });
      return next;
    }),
    expire: jest.fn(async (k: string, ttl: number) => {
      const e = getLive(k);
      if (e) e.exp = Date.now() + ttl * 1000;
      return Boolean(e);
    }),
    get: jest.fn(async (k: string) => getLive(k)?.v ?? null),
    set: jest.fn(async (k: string, v: string, ttl = 3600) => {
      store.set(k, { v, exp: Date.now() + ttl * 1000 });
      return 'OK';
    }),
    delete: jest.fn(async (k: string) => (store.delete(k) ? 1 : 0)),
  };
}

describe('extractTrustedClientIp & AuthRateLimitService', () => {
  const origSecret = process.env.PROXY_IP_SECRET;
  const origGlobalLimit = process.env.OTP_GLOBAL_DAILY_LIMIT;
  const origIp15m = process.env.OTP_SEND_PER_IP_15M;
  const origIpDay = process.env.OTP_SEND_PER_IP_DAY;

  afterEach(() => {
    if (origSecret === undefined) delete process.env.PROXY_IP_SECRET;
    else process.env.PROXY_IP_SECRET = origSecret;
    if (origGlobalLimit === undefined) delete process.env.OTP_GLOBAL_DAILY_LIMIT;
    else process.env.OTP_GLOBAL_DAILY_LIMIT = origGlobalLimit;
    if (origIp15m === undefined) delete process.env.OTP_SEND_PER_IP_15M;
    else process.env.OTP_SEND_PER_IP_15M = origIp15m;
    if (origIpDay === undefined) delete process.env.OTP_SEND_PER_IP_DAY;
    else process.env.OTP_SEND_PER_IP_DAY = origIpDay;
  });

  it('ignores spoofed X-Forwarded-For and wrong PROXY_IP_SECRET', () => {
    process.env.PROXY_IP_SECRET = 'test-shared-secret-123456';
    const ipInfo = extractTrustedClientIp({
      ip: '::ffff:203.0.113.9',
      headers: {
        'x-forwarded-for': '1.2.3.4',
        [PROXY_CLIENT_IP_HEADER]: '5.6.7.8',
        [PROXY_IP_SECRET_HEADER]: 'wrong-secret',
      },
    });
    expect(ipInfo).toEqual({
      ip: '203.0.113.9',
      source: 'direct',
      proxySecretConfigured: true,
    });
  });

  it('trusts x-puretyfarm-client-ip ONLY when PROXY_IP_SECRET matches', () => {
    process.env.PROXY_IP_SECRET = 'test-shared-secret-123456';
    const ipInfo = extractTrustedClientIp({
      ip: '76.76.21.21', // Vercel egress IP
      headers: {
        'x-forwarded-for': '1.2.3.4',
        [PROXY_CLIENT_IP_HEADER]: '49.36.120.45',
        [PROXY_IP_SECRET_HEADER]: 'test-shared-secret-123456',
      },
    });
    expect(ipInfo).toEqual({
      ip: '49.36.120.45',
      source: 'proxy',
      proxySecretConfigured: true,
    });
  });

  it('still allows customers to log in when PROXY_IP_SECRET is missing (skips per-IP limits)', async () => {
    delete process.env.PROXY_IP_SECRET;
    const valkey = createMemoryValkeyMock();
    const svc = new AuthRateLimitService(valkey as any);
    const sharedVercelIp = extractTrustedClientIp({
      ip: '76.76.21.21',
      headers: { [PROXY_CLIENT_IP_HEADER]: '49.36.120.1' },
    });
    expect(sharedVercelIp.proxySecretConfigured).toBe(false);

    // Even 100 requests from the same proxy IP are allowed while PROXY_IP_SECRET is unset
    for (let i = 0; i < 100; i++) {
      await expect(svc.assertOtpSendIpAllowed(sharedVercelIp)).resolves.toBeUndefined();
    }
  });

  it('blocks many phones sprayed from one IP while allowing a shared mobile IP under generous limit', async () => {
    process.env.PROXY_IP_SECRET = 'test-shared-secret-123456';
    const valkey = createMemoryValkeyMock();
    const svc = new AuthRateLimitService(valkey as any);

    const mobileNatIp = { ip: '106.210.44.12', source: 'proxy' as const, proxySecretConfigured: true };
    // Shared mobile network: 40 distinct customers within 15m all succeed
    for (let i = 0; i < AUTH_RATE_LIMITS.OTP_SEND_PER_IP_15M; i++) {
      await expect(svc.assertOtpSendIpAllowed(mobileNatIp)).resolves.toBeUndefined();
    }
    // Request #41 (spray attack) is blocked with 429
    await expect(svc.assertOtpSendIpAllowed(mobileNatIp)).rejects.toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
    });

    // A different customer's IP is unaffected
    const otherCustomerIp = { ip: '106.210.88.99', source: 'proxy' as const, proxySecretConfigured: true };
    await expect(svc.assertOtpSendIpAllowed(otherCustomerIp)).resolves.toBeUndefined();
  });

  it('enforces overall daily OTP cap and alerts admins at 80% and 100%', async () => {
    process.env.OTP_GLOBAL_DAILY_LIMIT = '10';
    const valkey = createMemoryValkeyMock();
    const realtime = { publishToAdmins: jest.fn() };
    const svc = new AuthRateLimitService(valkey as any, realtime as any);

    for (let i = 0; i < 10; i++) {
      await expect(svc.assertGlobalDailyOtpAllowed()).resolves.toBeUndefined();
    }
    // Warned once at 80% (8/10)
    expect(realtime.publishToAdmins).toHaveBeenCalledTimes(1);

    // #11 blocked with 429 and alerts admins
    await expect(svc.assertGlobalDailyOtpAllowed()).rejects.toBeInstanceOf(HttpException);
    expect(realtime.publishToAdmins).toHaveBeenCalledTimes(2);
  });

  it('limits admin wrong passwords per (email, ip) without locking out real admin on another IP', async () => {
    process.env.PROXY_IP_SECRET = 'test-shared-secret-123456';
    const valkey = createMemoryValkeyMock();
    const svc = new AuthRateLimitService(valkey as any);
    const attackerIp = { ip: '198.51.100.7', source: 'direct' as const, proxySecretConfigured: true };
    const realAdminIp = { ip: '49.36.99.2', source: 'proxy' as const, proxySecretConfigured: true };
    const email = 'admin@puretyfarm.in';

    for (let i = 0; i < AUTH_RATE_LIMITS.ADMIN_FAIL_PER_EMAIL_IP_15M; i++) {
      await svc.recordAdminLoginFailure(email, attackerIp);
    }

    // Attacker IP is blocked for 15 minutes
    await expect(svc.assertAdminLoginAllowed(email, attackerIp)).rejects.toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
    });
    // Real admin from their own IP is NOT locked out!
    await expect(svc.assertAdminLoginAllowed(email, realAdminIp)).resolves.toBeUndefined();

    // Successful login clears (email, ip) failure counter
    await svc.clearAdminLoginFailures(email, attackerIp);
    await expect(svc.assertAdminLoginAllowed(email, attackerIp)).resolves.toBeUndefined();
  });

  it('applies short soft cooldown on distributed admin password spray across many IPs', async () => {
    process.env.PROXY_IP_SECRET = 'test-shared-secret-123456';
    const valkey = createMemoryValkeyMock();
    const svc = new AuthRateLimitService(valkey as any);
    const email = 'admin@puretyfarm.in';

    for (let i = 0; i < AUTH_RATE_LIMITS.ADMIN_FAIL_PER_EMAIL_15M; i++) {
      await svc.recordAdminLoginFailure(email, {
        ip: `198.51.100.${i + 1}`,
        source: 'direct',
        proxySecretConfigured: true,
      });
    }
    await expect(
      svc.assertAdminLoginAllowed(email, {
        ip: '203.0.113.50',
        source: 'direct',
        proxySecretConfigured: true,
      }),
    ).rejects.toMatchObject({ status: HttpStatus.TOO_MANY_REQUESTS });
  });

  it('keeps working via in-memory fallback when remote Valkey is down', async () => {
    process.env.PROXY_IP_SECRET = 'test-shared-secret-123456';
    const valkey = createMemoryValkeyMock({ failRemote: true });
    const svc = new AuthRateLimitService(valkey as any);
    const ip = { ip: '103.10.20.30', source: 'direct' as const, proxySecretConfigured: true };

    for (let i = 0; i < AUTH_RATE_LIMITS.OTP_VERIFY_PER_IP_15M; i++) {
      await expect(svc.assertOtpVerifyAllowed(ip)).resolves.toBeUndefined();
    }
    await expect(svc.assertOtpVerifyAllowed(ip)).rejects.toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
    });
  });

  it('allows up to 600 token refreshes per 15 min per IP and returns 429 on #601', async () => {
    process.env.PROXY_IP_SECRET = 'test-shared-secret-123456';
    const valkey = createMemoryValkeyMock();
    const svc = new AuthRateLimitService(valkey as any);
    const sharedIp = { ip: '106.210.55.10', source: 'proxy' as const, proxySecretConfigured: true };

    expect(AUTH_RATE_LIMITS.REFRESH_PER_IP_15M).toBe(600);
    for (let i = 0; i < 600; i++) {
      await expect(svc.assertRefreshAllowed(sharedIp)).resolves.toBeUndefined();
    }
    await expect(svc.assertRefreshAllowed(sharedIp)).rejects.toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
    });
  });
});
