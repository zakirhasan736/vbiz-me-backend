-- Card owners can switch email, text and push alerts off and on (all on by default).
ALTER TABLE "User" ADD COLUMN "alertEmail" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "User" ADD COLUMN "alertSms" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "User" ADD COLUMN "alertPush" BOOLEAN NOT NULL DEFAULT true;
