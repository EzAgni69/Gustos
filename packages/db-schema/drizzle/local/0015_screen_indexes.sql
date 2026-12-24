CREATE INDEX IF NOT EXISTS `event_log_order_idx` ON `event_log` (`order_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `invoices_created_idx` ON `invoices` (`created_at`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `kot_bumped_idx` ON `kitchen_order_tickets` (`expo_bumped_at`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `kot_items_order_item_idx` ON `kot_items` (`order_item_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `orders_table_status_idx` ON `orders` (`table_id`,`status`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `orders_status_created_idx` ON `orders` (`status`,`created_at`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `orders_created_idx` ON `orders` (`created_at`);