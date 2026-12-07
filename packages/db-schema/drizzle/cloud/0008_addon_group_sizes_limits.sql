ALTER TABLE "addon_groups" ADD COLUMN "variant_names" text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "addon_groups" ADD COLUMN "max_selections" integer;