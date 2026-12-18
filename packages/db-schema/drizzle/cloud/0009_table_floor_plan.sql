ALTER TABLE "dining_tables" ADD COLUMN IF NOT EXISTS "pos_x" integer;--> statement-breakpoint
ALTER TABLE "dining_tables" ADD COLUMN IF NOT EXISTS "pos_y" integer;--> statement-breakpoint
ALTER TABLE "dining_tables" ADD COLUMN IF NOT EXISTS "width" integer DEFAULT 2 NOT NULL;--> statement-breakpoint
ALTER TABLE "dining_tables" ADD COLUMN IF NOT EXISTS "height" integer DEFAULT 2 NOT NULL;--> statement-breakpoint
ALTER TABLE "dining_tables" ADD COLUMN IF NOT EXISTS "shape" varchar(20) DEFAULT 'SQUARE' NOT NULL;