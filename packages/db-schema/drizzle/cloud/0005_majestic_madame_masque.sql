CREATE TABLE IF NOT EXISTS "deletion_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"outlet_id" uuid NOT NULL,
	"local_request_id" varchar(64),
	"order_id" uuid NOT NULL,
	"order_number" varchar(50) NOT NULL,
	"action" varchar(30) NOT NULL,
	"target_id" varchar(64),
	"target_label" varchar(255),
	"quantity" integer,
	"amount" numeric(12, 2) DEFAULT '0' NOT NULL,
	"payment_mode" varchar(20),
	"reason" text NOT NULL,
	"requested_by_name" varchar(255),
	"requested_by_role" varchar(30),
	"requested_at" timestamp DEFAULT now() NOT NULL,
	"status" varchar(20) DEFAULT 'PENDING' NOT NULL,
	"decided_by_id" uuid,
	"decided_by_name" varchar(255),
	"decision_note" text,
	"decided_at" timestamp,
	"execution_status" varchar(20),
	"execution_message" text,
	"executed_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "deletion_requests_local_request_id_unique" UNIQUE("local_request_id")
);
--> statement-breakpoint
ALTER TABLE "outlets" ADD COLUMN IF NOT EXISTS "require_deletion_approval" boolean DEFAULT false NOT NULL;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "deletion_requests" ADD CONSTRAINT "deletion_requests_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "deletion_requests" ADD CONSTRAINT "deletion_requests_outlet_id_outlets_id_fk" FOREIGN KEY ("outlet_id") REFERENCES "public"."outlets"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "deletion_requests_org_status_idx" ON "deletion_requests" USING btree ("organization_id","status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "deletion_requests_order_idx" ON "deletion_requests" USING btree ("order_id");
