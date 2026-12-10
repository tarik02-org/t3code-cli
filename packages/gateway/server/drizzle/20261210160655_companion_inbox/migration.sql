CREATE TABLE `companion_inbox_notices` (
	`id` text PRIMARY KEY,
	`recipient_environment_id` text NOT NULL,
	`recipient_thread_id` text NOT NULL,
	`source` text NOT NULL,
	`source_id` text NOT NULL,
	`source_label` text,
	`kind` text NOT NULL,
	`dedupe_key` text,
	`coalesce_key` text,
	`payload_json` text NOT NULL,
	`access` text NOT NULL,
	`wake_mode` text DEFAULT 'queue' NOT NULL,
	`on_settled` text DEFAULT 'deliver' NOT NULL,
	`delivery_state` text DEFAULT 'pending' NOT NULL,
	`request_id` text NOT NULL,
	`available_at` text NOT NULL,
	`created_at` text NOT NULL,
	`expires_at` text,
	`delivered_at` text,
	CONSTRAINT `fk_companion_inbox_notices_recipient_environment_id_environments_environment_id_fk` FOREIGN KEY (`recipient_environment_id`) REFERENCES `environments`(`environment_id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `idx_companion_inbox_notices_recipient_state` ON `companion_inbox_notices` (`recipient_environment_id`,`recipient_thread_id`,`delivery_state`);--> statement-breakpoint
CREATE INDEX `idx_companion_inbox_notices_state_expires` ON `companion_inbox_notices` (`delivery_state`,`expires_at`);--> statement-breakpoint
CREATE INDEX `idx_companion_inbox_notices_dedupe` ON `companion_inbox_notices` (`recipient_environment_id`,`recipient_thread_id`,`dedupe_key`);