-- Public / Private listing switch. New cards start Private (not in community lists or the
-- sitemap) until the owner switches them to Public. Cards that already exist stay listed.
ALTER TABLE "Profile" ADD COLUMN "isListed" BOOLEAN NOT NULL DEFAULT false;
UPDATE "Profile" SET "isListed" = true;
