import { validateEnv } from './env.validation';

describe('validateEnv', () => {
  const base = {
    JWT_ACCESS_SECRET: 'a'.repeat(32),
    JWT_REFRESH_SECRET: 'b'.repeat(32),
    DATABASE_URL: 'postgresql://localhost/db',
    VALKEY_URL: 'rediss://localhost:6379',
    GEOAPIFY_API_KEY: 'test-geoapify-key',
    GEOAPIFY_BASE_URL: 'https://api.geoapify.com',
    CASHFREE_APP_ID: 'test-cashfree-app-id',
    CASHFREE_SECRET_KEY: 'test-cashfree-secret-key',
    PUBLIC_API_BASE_URL: 'https://api.example.com',
    PAYMENT_RESULT_REDIRECT_URL: 'https://app.example.com/payment/result',
  };

  it('accepts a complete, valid configuration', () => {
    expect(() => validateEnv({ ...base })).not.toThrow();
  });

  it('throws when JWT_ACCESS_SECRET is missing', () => {
    const { JWT_ACCESS_SECRET, ...rest } = base;
    expect(() => validateEnv(rest)).toThrow(/JWT_ACCESS_SECRET is required/);
  });

  it('throws when access and refresh secrets are identical', () => {
    expect(() =>
      validateEnv({
        ...base,
        JWT_REFRESH_SECRET: base.JWT_ACCESS_SECRET,
      }),
    ).toThrow(/must be different/);
  });

  it('throws when a secret is too short', () => {
    expect(() => validateEnv({ ...base, JWT_ACCESS_SECRET: 'short' })).toThrow(
      /at least 16 characters/,
    );
  });

  it('throws when DATABASE_URL or VALKEY_URL is missing', () => {
    const { VALKEY_URL, ...rest } = base;
    expect(() => validateEnv(rest)).toThrow(/VALKEY_URL is required/);
  });

  // ── Cashfree configuration (active gateway) ───────────────────────

  it('throws when CASHFREE_APP_ID is missing', () => {
    const { CASHFREE_APP_ID, ...rest } = base;
    expect(() => validateEnv(rest)).toThrow(/CASHFREE_APP_ID is required/);
  });

  it('throws when CASHFREE_SECRET_KEY is missing', () => {
    const { CASHFREE_SECRET_KEY, ...rest } = base;
    expect(() => validateEnv(rest)).toThrow(/CASHFREE_SECRET_KEY is required/);
  });

  it('accepts CASHFREE_ENV=PRODUCTION and CASHFREE_ENV=SANDBOX', () => {
    expect(() =>
      validateEnv({ ...base, CASHFREE_ENV: 'PRODUCTION' }),
    ).not.toThrow();
    expect(() =>
      validateEnv({ ...base, CASHFREE_ENV: 'SANDBOX' }),
    ).not.toThrow();
  });

  it('rejects an unrecognised CASHFREE_ENV rather than guessing', () => {
    expect(() => validateEnv({ ...base, CASHFREE_ENV: 'prod' })).toThrow(
      /CASHFREE_ENV must be one of/,
    );
  });

  it('does not echo the Cashfree secret key in the error message', () => {
    const { CASHFREE_APP_ID, ...rest } = base;
    try {
      validateEnv({
        ...rest,
        CASHFREE_SECRET_KEY: 'super-secret-cashfree-value',
      });
      throw new Error('expected validateEnv to throw');
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toMatch(/CASHFREE_APP_ID is required/);
      expect(message).not.toContain('super-secret-cashfree-value');
    }
  });

  it('throws when PUBLIC_API_BASE_URL is missing', () => {
    const { PUBLIC_API_BASE_URL, ...rest } = base;
    expect(() => validateEnv(rest)).toThrow(/PUBLIC_API_BASE_URL is required/);
  });

  it('throws when PAYMENT_RESULT_REDIRECT_URL is missing', () => {
    const { PAYMENT_RESULT_REDIRECT_URL, ...rest } = base;
    expect(() => validateEnv(rest)).toThrow(
      /PAYMENT_RESULT_REDIRECT_URL is required/,
    );
  });

  it('rejects a non-absolute PUBLIC_API_BASE_URL', () => {
    expect(() =>
      validateEnv({ ...base, PUBLIC_API_BASE_URL: '/api/v1' }),
    ).toThrow(/PUBLIC_API_BASE_URL must be an absolute URL/);
  });

  it('rejects a non-http scheme for the payment redirect', () => {
    expect(() =>
      validateEnv({
        ...base,
        PAYMENT_RESULT_REDIRECT_URL: 'javascript:alert(1)',
      }),
    ).toThrow(/PAYMENT_RESULT_REDIRECT_URL must use http or https/);
  });

  it('does not echo secret values in the error message', () => {
    const { CASHFREE_SECRET_KEY, ...rest } = base;
    try {
      validateEnv({ ...rest, CASHFREE_SECRET_KEY: '' });
      throw new Error('expected validateEnv to throw');
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toMatch(/CASHFREE_SECRET_KEY is required/);
    }
  });
});
