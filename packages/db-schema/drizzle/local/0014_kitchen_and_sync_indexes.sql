CREATE INDEX IF NOT EXISTS `invoices_order_idx` ON `invoices` (`order_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `kot_status_created_idx` ON `kitchen_order_tickets` (`status`,`created_at`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `kot_order_idx` ON `kitchen_order_tickets` (`order_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `kot_items_kot_idx` ON `kot_items` (`kot_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `order_items_order_idx` ON `order_items` (`order_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `sync_outbox_status_created_idx` ON `sync_outbox` (`status`,`created_at`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `sync_outbox_payload_key_idx` ON `sync_outbox` (substr("payload", 1, 49));