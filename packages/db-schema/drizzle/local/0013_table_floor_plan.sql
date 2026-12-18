ALTER TABLE `dining_tables` ADD `pos_x` integer;--> statement-breakpoint
ALTER TABLE `dining_tables` ADD `pos_y` integer;--> statement-breakpoint
ALTER TABLE `dining_tables` ADD `width` integer DEFAULT 2 NOT NULL;--> statement-breakpoint
ALTER TABLE `dining_tables` ADD `height` integer DEFAULT 2 NOT NULL;--> statement-breakpoint
ALTER TABLE `dining_tables` ADD `shape` text DEFAULT 'SQUARE' NOT NULL;