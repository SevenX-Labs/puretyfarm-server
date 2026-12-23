-- Drop the hard non-negative CHECK constraint on wallets.balancePaise so
-- admin manual debits can record negative balances. Customer order/delivery
-- debits still enforce balance >= 0 inside WalletService.applyBalanceChange.
ALTER TABLE "wallets" DROP CONSTRAINT IF EXISTS "wallets_balancePaise_non_negative";
