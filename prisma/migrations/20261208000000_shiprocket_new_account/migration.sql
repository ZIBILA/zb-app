-- Second Shiprocket account. Additive only: existing rows stay NULL, which means "old account".
ALTER TABLE "Shop" ADD COLUMN IF NOT EXISTS "shiprocketNewEmail" TEXT;
ALTER TABLE "Shop" ADD COLUMN IF NOT EXISTS "shiprocketNewPassword" TEXT;
ALTER TABLE "Shop" ADD COLUMN IF NOT EXISTS "shiprocketNewToken" TEXT;

ALTER TABLE "Shipment" ADD COLUMN IF NOT EXISTS "shiprocketAccount" TEXT;
