-- Recurring monthly subscriptions and admin-approved delivery on credit.
-- Additive only.

ALTER TABLE "plan_selections"
  ADD COLUMN "autoRenew" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "renewalCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "lastRenewedAt" TIMESTAMP(3),
  ADD COLUMN "creditApprovedUntil" DATE,
  ADD COLUMN "creditApprovedAt" TIMESTAMP(3),
  ADD COLUMN "creditApprovedByAdminId" TEXT;

-- Existing plans only recur if they are still running. Without this, every
-- plan that finished in the past would start delivering (and charging) again
-- the first time the renewal job runs. An admin can switch one back on.
UPDATE "plan_selections"
SET "autoRenew" = false
WHERE NOT (
  "planType" = 'MONTHLY'
  AND "billingModel" = 'PER_DELIVERY'
  AND (
    "status"::text IN ('PENDING_APPROVAL', 'PENDING_PAYMENT', 'PAUSED')
    OR (
      "status"::text IN ('CONFIRMED', 'ACTIVE')
      AND "endDate" >= (NOW() AT TIME ZONE 'Asia/Kolkata')::date
    )
  )
);

-- NULL endDate makes the predicate above NULL rather than true.
UPDATE "plan_selections"
SET "autoRenew" = false
WHERE "endDate" IS NULL AND "status"::text IN ('CONFIRMED', 'ACTIVE');

CREATE INDEX "plan_selections_autoRenew_status_endDate_idx"
  ON "plan_selections"("autoRenew", "status", "endDate");
