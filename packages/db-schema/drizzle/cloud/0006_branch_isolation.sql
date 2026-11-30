-- Branch isolation: per-branch stock, bill prefixes and POS keys.
-- Hand-written to be idempotent (safe to run more than once).
CREATE TABLE IF NOT EXISTS "outlet_stock" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"outlet_id" uuid NOT NULL,
	"inventory_item_id" uuid NOT NULL,
	"current_stock" numeric(10, 3) DEFAULT '0' NOT NULL,
	"minimum_stock" numeric(10, 3) DEFAULT '0' NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "outlets" ADD COLUMN IF NOT EXISTS "bill_prefix" varchar(12);--> statement-breakpoint
ALTER TABLE "outlets" ADD COLUMN IF NOT EXISTS "pos_key_hash" varchar(64);--> statement-breakpoint
ALTER TABLE "outlets" ADD COLUMN IF NOT EXISTS "pos_key_created_at" timestamp;--> statement-breakpoint
ALTER TABLE "stock_transactions" ADD COLUMN IF NOT EXISTS "outlet_id" uuid;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "outlet_stock" ADD CONSTRAINT "outlet_stock_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "outlet_stock" ADD CONSTRAINT "outlet_stock_outlet_id_outlets_id_fk" FOREIGN KEY ("outlet_id") REFERENCES "public"."outlets"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "outlet_stock" ADD CONSTRAINT "outlet_stock_inventory_item_id_inventory_items_id_fk" FOREIGN KEY ("inventory_item_id") REFERENCES "public"."inventory_items"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "stock_transactions" ADD CONSTRAINT "stock_transactions_outlet_id_outlets_id_fk" FOREIGN KEY ("outlet_id") REFERENCES "public"."outlets"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "outlet_stock_outlet_item_idx" ON "outlet_stock" USING btree ("outlet_id","inventory_item_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "outlet_stock_org_idx" ON "outlet_stock" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_tx_outlet_idx" ON "stock_transactions" USING btree ("outlet_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "outlets_pos_key_hash_idx" ON "outlets" USING btree ("pos_key_hash");--> statement-breakpoint
-- Every existing branch gets a distinct bill prefix (B1, B2, … by age); the owner can rename it
UPDATE "outlets" o SET "bill_prefix" = n.prefix
FROM (
  SELECT "id", 'B' || row_number() OVER (PARTITION BY "organization_id" ORDER BY "created_at", "id") AS prefix
  FROM "outlets"
) n
WHERE o."id" = n."id" AND o."bill_prefix" IS NULL
  AND NOT EXISTS (SELECT 1 FROM "outlets" x WHERE x."organization_id" = o."organization_id" AND x."bill_prefix" = n.prefix);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "outlets_org_bill_prefix_idx" ON "outlets" USING btree ("organization_id","bill_prefix");--> statement-breakpoint
-- Stock movements caused by an order belong to that order's branch
UPDATE "stock_transactions" t SET "outlet_id" = o."outlet_id"
FROM "orders" o
WHERE t."order_id" = o."id" AND t."outlet_id" IS NULL;--> statement-breakpoint
-- Stock used to be one pool per organisation. It moves to the organisation's
-- first (oldest) branch; other branches start at zero and can receive a transfer.
INSERT INTO "outlet_stock" ("organization_id", "outlet_id", "inventory_item_id", "current_stock", "minimum_stock")
SELECT i."organization_id", main."id", i."id", i."current_stock", i."minimum_stock"
FROM "inventory_items" i
JOIN LATERAL (
  SELECT "id" FROM "outlets" WHERE "organization_id" = i."organization_id" ORDER BY "created_at", "id" LIMIT 1
) main ON true
ON CONFLICT ("outlet_id", "inventory_item_id") DO NOTHING;--> statement-breakpoint
UPDATE "stock_transactions" t SET "outlet_id" = main."id"
FROM (
  SELECT DISTINCT ON ("organization_id") "organization_id", "id" FROM "outlets" ORDER BY "organization_id", "created_at", "id"
) main
WHERE t."organization_id" = main."organization_id" AND t."outlet_id" IS NULL;
