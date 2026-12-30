import { timingSafeEqual } from 'crypto';
import { isIP } from 'net';

export const PROXY_CLIENT_IP_HEADER = 'x-puretyfarm-client-ip';
export const PROXY_IP_SECRET_HEADER = 'x-puretyfarm-proxy-secret';

export interface TrustedClientIp {
  ip: string;
  source: 'proxy' | 'direct' | 'unknown';
  proxySecretConfigured: boolean;
}

function normalizeIp(raw: string | undefined | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withoutMappedPrefix = trimmed.startsWith('::ffff:')
    ? trimmed.slice(7)
    : trimmed;
  return isIP(withoutMappedPrefix) !== 0 ? withoutMappedPrefix : null;
}

function secretsMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function readHeader(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const val = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(val)) return val[0];
  return typeof val === 'string' ? val : undefined;
}

/**
 * Resolves the caller's real IP address safely:
 * 1. Trusts `x-puretyfarm-client-ip` ONLY when `PROXY_IP_SECRET` is set and
 *    `x-puretyfarm-proxy-secret` matches in constant time (website Vercel proxy).
 * 2. Otherwise (mobile apps, direct callers, wrong/missing secret) uses Express's
 *    `req.ip` computed from Render's trusted proxy hop (`trust proxy = 1`),
 *    NEVER reading caller-supplied `X-Forwarded-For` directly.
 */
export function extractTrustedClientIp(req?: {
  ip?: string;
  socket?: { remoteAddress?: string };
  headers?: Record<string, string | string[] | undefined>;
}): TrustedClientIp {
  const configuredSecret = process.env.PROXY_IP_SECRET?.trim() || '';
  const proxySecretConfigured = configuredSecret.length > 0;

  if (proxySecretConfigured && req?.headers) {
    const providedSecret = readHeader(req.headers, PROXY_IP_SECRET_HEADER)?.trim();
    const forwardedIp = normalizeIp(
      readHeader(req.headers, PROXY_CLIENT_IP_HEADER),
    );
    if (
      providedSecret &&
      forwardedIp &&
      secretsMatch(providedSecret, configuredSecret)
    ) {
      return { ip: forwardedIp, source: 'proxy', proxySecretConfigured: true };
    }
  }

  const directIp =
    normalizeIp(req?.ip) ?? normalizeIp(req?.socket?.remoteAddress);
  if (directIp) {
    return { ip: directIp, source: 'direct', proxySecretConfigured };
  }

  return { ip: 'unknown', source: 'unknown', proxySecretConfigured };
}
