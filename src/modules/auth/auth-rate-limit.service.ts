import { HttpException, HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';
import { ValkeyService } from '../../valkey/valkey.service';
import { RealtimeEventsService } from '../realtime/realtime-events.service';
import {
  getIstDateString,
  getSecondsUntilIstMidnight,
} from '../../common/utils/ist-date.util';
import type { TrustedClientIp } from './client-ip.util';

export const AUTH_RATE_LIMITS = {
  // Generous per-IP limits so customers sharing mobile carrier NAT (CGNAT) are never blocked.
  OTP_SEND_PER_IP_15M: 40,
  OTP_SEND_PER_IP_DAY: 120,
  OTP_VERIFY_PER_IP_15M: 60,
  MPIN_PER_IP_15M: 60,
  REFRESH_PER_IP_15M: 600,
  // Admin login counts WRONG passwords only (successful login clears the (email, ip) counter).
  ADMIN_FAIL_PER_EMAIL_IP_15M: 5,
  ADMIN_FAIL_PER_IP_15M: 15,
  ADMIN_FAIL_PER_EMAIL_15M: 30,
  ADMIN_LOCK_EMAIL_IP_SECONDS: 15 * 60,
  ADMIN_LOCK_IP_SECONDS: 15 * 60,
  ADMIN_LOCK_EMAIL_SOFT_SECONDS: 5 * 60,
  WINDOW_15M_SECONDS: 15 * 60,
  DEFAULT_OTP_GLOBAL_DAILY_LIMIT: 500,
} as const;

const FIXED_WINDOW_INCR_SCRIPT = `
  local v = redis.call('INCR', KEYS[1])
  if v == 1 then
    redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
  end
  return v
`;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

@Injectable()
export class AuthRateLimitService {
  private readonly logger = new Logger(AuthRateLimitService.name);
  private warnedMissingProxySecret = false;

  constructor(
    private readonly valkey: ValkeyService,
    @Optional() private readonly realtimeService?: RealtimeEventsService,
  ) {}

  private get globalDailyOtpLimit(): number {
    return parsePositiveInt(
      process.env.OTP_GLOBAL_DAILY_LIMIT,
      AUTH_RATE_LIMITS.DEFAULT_OTP_GLOBAL_DAILY_LIMIT,
    );
  }

  private get otpSendPerIp15m(): number {
    return parsePositiveInt(
      process.env.OTP_SEND_PER_IP_15M,
      AUTH_RATE_LIMITS.OTP_SEND_PER_IP_15M,
    );
  }

  private get otpSendPerIpDay(): number {
    return parsePositiveInt(
      process.env.OTP_SEND_PER_IP_DAY,
      AUTH_RATE_LIMITS.OTP_SEND_PER_IP_DAY,
    );
  }

  /**
   * Increments a fixed-window counter atomically in Valkey when available,
   * falling back safely to ValkeyService's in-memory store if remote Valkey is down.
   */
  private async incrWithWindow(key: string, ttlSeconds: number): Promise<number> {
    const client =
      typeof this.valkey.getClient === 'function'
        ? this.valkey.getClient()
        : null;
    if (client && typeof this.valkey.eval === 'function') {
      try {
        const res = await this.valkey.eval(
          FIXED_WINDOW_INCR_SCRIPT,
          [key],
          [String(ttlSeconds)],
        );
        return Number(res);
      } catch {
        // Fall through to resilient incr/expire (in-memory fallback inside ValkeyService)
      }
    }
    const count = await this.valkey.incr(key);
    if (count === 1) {
      await this.valkey.expire(key, ttlSeconds);
    }
    return count;
  }

  private shouldEnforceIp(clientIp?: TrustedClientIp): clientIp is TrustedClientIp {
    if (!clientIp || clientIp.ip === 'unknown') return false;
    if (!clientIp.proxySecretConfigured) {
      if (!this.warnedMissingProxySecret) {
        this.warnedMissingProxySecret = true;
        this.logger.warn(
          'PROXY_IP_SECRET is not set; skipping per-IP auth rate limits so customers behind shared proxies can still log in.',
        );
      }
      return false;
    }
    return true;
  }

  private async checkFixedIpLimit(
    scope: string,
    clientIp: TrustedClientIp | undefined,
    limit: number,
    windowSeconds: number,
    message: string,
  ): Promise<void> {
    if (!this.shouldEnforceIp(clientIp)) return;
    const key = `auth:rl:${scope}:ip:${clientIp.ip}`;
    const count = await this.incrWithWindow(key, windowSeconds);
    if (count > limit) {
      throw new HttpException(message, HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  /**
   * Checks per-IP OTP send caps FIRST (before consuming global SMS budget or phone slot).
   * Existing per-phone cooldown / 5m / daily limits remain in AuthService.customerLogin.
   */
  async assertOtpSendIpAllowed(clientIp?: TrustedClientIp): Promise<void> {
    if (!this.shouldEnforceIp(clientIp)) return;
    const todayIst = getIstDateString();
    const ttlMidnight = getSecondsUntilIstMidnight();
    const ip15mKey = `auth:rl:otp:send:15m:ip:${clientIp.ip}`;
    const ipDayKey = `auth:rl:otp:send:day:${todayIst}:ip:${clientIp.ip}`;
    const [count15m, countDay] = await Promise.all([
      this.incrWithWindow(ip15mKey, AUTH_RATE_LIMITS.WINDOW_15M_SECONDS),
      this.incrWithWindow(ipDayKey, ttlMidnight),
    ]);

    if (count15m > this.otpSendPerIp15m) {
      throw new HttpException(
        'Too many OTP requests from this network. Please try again in a few minutes.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (countDay > this.otpSendPerIpDay) {
      throw new HttpException(
        'Daily OTP limit reached for this network. Please try again tomorrow.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /**
   * Enforces the overall daily OTP cap across all phones & IPs to protect SMS spend.
   * Called after per-IP and per-phone checks pass, so blocked retries never burn budget.
   */
  async assertGlobalDailyOtpAllowed(): Promise<void> {
    const todayIst = getIstDateString();
    const ttlMidnight = getSecondsUntilIstMidnight();
    const globalKey = `auth:rl:otp:global:daily:${todayIst}`;
    const globalLimit = this.globalDailyOtpLimit;
    const globalCount = await this.incrWithWindow(globalKey, ttlMidnight);

    const warnThreshold = Math.max(1, Math.floor(globalLimit * 0.8));
    if (globalCount === warnThreshold) {
      this.logger.warn(
        `[AUTH][ALERT] Global daily OTP usage reached 80% (${globalCount}/${globalLimit})`,
      );
      try {
        this.realtimeService?.publishToAdmins(['admin.dashboard.updated']);
      } catch {}
    }

    if (globalCount > globalLimit) {
      if (globalCount === globalLimit + 1) {
        this.logger.error(
          `[AUTH][ALERT] Global daily OTP cap reached (${globalLimit}/${globalLimit}). Blocking further OTP sends for today.`,
        );
        try {
          this.realtimeService?.publishToAdmins(['admin.dashboard.updated']);
        } catch {}
      }
      throw new HttpException(
        'OTP service is temporarily busy. Please try again later.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  async assertOtpVerifyAllowed(clientIp?: TrustedClientIp): Promise<void> {
    await this.checkFixedIpLimit(
      'otp:verify',
      clientIp,
      AUTH_RATE_LIMITS.OTP_VERIFY_PER_IP_15M,
      AUTH_RATE_LIMITS.WINDOW_15M_SECONDS,
      'Too many verification attempts from this network. Please try again shortly.',
    );
  }

  async assertMpinAllowed(clientIp?: TrustedClientIp): Promise<void> {
    await this.checkFixedIpLimit(
      'mpin',
      clientIp,
      AUTH_RATE_LIMITS.MPIN_PER_IP_15M,
      AUTH_RATE_LIMITS.WINDOW_15M_SECONDS,
      'Too many MPIN requests from this network. Please try again shortly.',
    );
  }

  async assertRefreshAllowed(clientIp?: TrustedClientIp): Promise<void> {
    await this.checkFixedIpLimit(
      'refresh',
      clientIp,
      AUTH_RATE_LIMITS.REFRESH_PER_IP_15M,
      AUTH_RATE_LIMITS.WINDOW_15M_SECONDS,
      'Too many session refresh requests from this network. Please try again shortly.',
    );
  }

  // ── Admin login wrong-password limits ──────────────────────────
  // Tracks failures per (email, ip) and per ip so an attacker cannot lock out
  // the real admin from another IP, plus a short soft ceiling per email.

  private adminEmailIpKey(email: string, ip: string): string {
    return `auth:rl:admin:fail:${email}:${ip}`;
  }

  private adminIpKey(ip: string): string {
    return `auth:rl:admin:fail:ip:${ip}`;
  }

  private adminEmailSoftKey(email: string): string {
    return `auth:rl:admin:fail:email:${email}`;
  }

  private adminEmailSoftLockKey(email: string): string {
    return `auth:rl:admin:lock:email:${email}`;
  }

  async assertAdminLoginAllowed(
    normalizedEmail: string,
    clientIp?: TrustedClientIp,
  ): Promise<void> {
    // 1. Short soft cooldown for distributed brute force across many IPs.
    const emailLocked = await this.valkey.get(
      this.adminEmailSoftLockKey(normalizedEmail),
    );
    if (emailLocked) {
      throw new HttpException(
        'Too many failed login attempts. Please wait a few minutes and try again.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    if (!this.shouldEnforceIp(clientIp)) return;

    const [emailIpFails, ipFails] = await Promise.all([
      this.valkey.get(this.adminEmailIpKey(normalizedEmail, clientIp.ip)),
      this.valkey.get(this.adminIpKey(clientIp.ip)),
    ]);

    if (
      emailIpFails &&
      Number(emailIpFails) >= AUTH_RATE_LIMITS.ADMIN_FAIL_PER_EMAIL_IP_15M
    ) {
      throw new HttpException(
        'Too many failed login attempts from this network. Please try again in 15 minutes.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (ipFails && Number(ipFails) >= AUTH_RATE_LIMITS.ADMIN_FAIL_PER_IP_15M) {
      throw new HttpException(
        'Too many failed admin login attempts from this network. Please try again in 15 minutes.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  async recordAdminLoginFailure(
    normalizedEmail: string,
    clientIp?: TrustedClientIp,
  ): Promise<void> {
    const emailCount = await this.incrWithWindow(
      this.adminEmailSoftKey(normalizedEmail),
      AUTH_RATE_LIMITS.WINDOW_15M_SECONDS,
    );
    if (emailCount >= AUTH_RATE_LIMITS.ADMIN_FAIL_PER_EMAIL_15M) {
      await this.valkey.set(
        this.adminEmailSoftLockKey(normalizedEmail),
        '1',
        AUTH_RATE_LIMITS.ADMIN_LOCK_EMAIL_SOFT_SECONDS,
      );
      this.logger.warn(
        '[AUTH][ALERT] High volume of failed admin logins; applied short 5-minute cooldown.',
      );
    }

    if (!this.shouldEnforceIp(clientIp)) return;
    await Promise.all([
      this.incrWithWindow(
        this.adminEmailIpKey(normalizedEmail, clientIp.ip),
        AUTH_RATE_LIMITS.ADMIN_LOCK_EMAIL_IP_SECONDS,
      ),
      this.incrWithWindow(
        this.adminIpKey(clientIp.ip),
        AUTH_RATE_LIMITS.ADMIN_LOCK_IP_SECONDS,
      ),
    ]);
  }

  async clearAdminLoginFailures(
    normalizedEmail: string,
    clientIp?: TrustedClientIp,
  ): Promise<void> {
    if (!this.shouldEnforceIp(clientIp)) return;
    await this.valkey.delete(
      this.adminEmailIpKey(normalizedEmail, clientIp.ip),
    );
  }
}
