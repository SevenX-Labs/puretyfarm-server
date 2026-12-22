-- Add CASHFREE value to PaymentProviderType enum (non-destructive; keeps PAYU and PHONEPE rows intact)
ALTER TYPE "PaymentProviderType" ADD VALUE IF NOT EXISTS 'CASHFREE';
