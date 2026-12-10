CREATE TABLE `companion_webhooks` (
	`id` text PRIMARY KEY,
	`recipient_environment_id` text NOT NULL,
	`recipient_thread_id` text NOT NULL,
	`name` text,
	`token_encrypted` blob NOT NULL,
	`verify_mode` text NOT NULL,
	`secret_encrypted` blob,
	`access` text NOT NULL,
	`once` integer DEFAULT false NOT NULL,
	`wake_mode` text DEFAULT 'queue' NOT NULL,
	`on_settled` text DEFAULT 'skip' NOT NULL,
	`retention_seconds` integer NOT NULL,
	`coalesce_key` text,
	`batch_debounce_seconds` integer,
	`batch_max` integer,
	`created_at` text NOT NULL,
	`expires_at` text,
	CONSTRAINT `fk_companion_webhooks_recipient_environment_id_environments_environment_id_fk` FOREIGN KEY (`recipient_environment_id`) REFERENCES `environments`(`environment_id`) ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE `companion_follows` ADD `wake_mode` text DEFAULT 'queue' NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_companion_webhooks_recipient` ON `companion_webhooks` (`recipient_environment_id`,`recipient_thread_id`);