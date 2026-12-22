-- Add VIP Membership Plans and Customer VIP Enrollments tables (non-destructive)
CREATE TABLE IF NOT EXISTS "vip_membership_plans" (
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "topupAmountPaise" INTEGER NOT NULL,
  "cashbackPaise" INTEGER NOT NULL DEFAULT 0,
  "benefits" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "vip_membership_plans_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "vip_membership_plans_isActive_sortOrder_idx"
  ON "vip_membership_plans"("isActive", "sortOrder");

CREATE TABLE IF NOT EXISTS "customer_vip_enrollments" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "vipPlanId" TEXT NOT NULL,
  "planSelectionId" TEXT,
  "topupAmountPaise" INTEGER NOT NULL,
  "cashbackPaise" INTEGER NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "cashbackCredited" BOOLEAN NOT NULL DEFAULT false,
  "cashbackCreditedAt" TIMESTAMP(3),
  "cashbackCreditedByAdminId" TEXT,
  "adminNote" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "customer_vip_enrollments_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "customer_vip_enrollments_planSelectionId_key" UNIQUE ("planSelectionId"),
  CONSTRAINT "customer_vip_enrollments_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "customer_vip_enrollments_vipPlanId_fkey"
    FOREIGN KEY ("vipPlanId") REFERENCES "vip_membership_plans"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "customer_vip_enrollments_planSelectionId_fkey"
    FOREIGN KEY ("planSelectionId") REFERENCES "plan_selections"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "customer_vip_enrollments_userId_createdAt_idx"
  ON "customer_vip_enrollments"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "customer_vip_enrollments_vipPlanId_idx"
  ON "customer_vip_enrollments"("vipPlanId");
CREATE INDEX IF NOT EXISTS "customer_vip_enrollments_status_idx"
  ON "customer_vip_enrollments"("status");
