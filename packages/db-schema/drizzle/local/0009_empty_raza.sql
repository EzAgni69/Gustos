CREATE TABLE `deletion_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`order_id` text NOT NULL,
	`order_number` text NOT NULL,
	`action` text NOT NULL,
	`target_id` text,
	`target_label` text,
	`quantity` integer,
	`amount` real DEFAULT 0 NOT NULL,
	`reason` text NOT NULL,
	`approved_by_local` text,
	`requested_by` text,
	`requested_by_name` text,
	`status` text DEFAULT 'PENDING' NOT NULL,
	`decision_note` text,
	`decided_by_name` text,
	`created_at` text NOT NULL,
	`decided_at` text
);
--> statement-breakpoint
ALTER TABLE `outlet_config` ADD `require_deletion_approval` integer DEFAULT false NOT NULL;