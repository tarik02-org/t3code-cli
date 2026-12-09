CREATE TABLE `environment_peer_link_pairs` (
	`source_environment_id` text NOT NULL,
	`target_environment_id` text NOT NULL,
	`access` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT `environment_peer_link_pairs_pk` PRIMARY KEY(`source_environment_id`, `target_environment_id`),
	CONSTRAINT `fk_environment_peer_link_pairs_source_environment_id_environments_environment_id_fk` FOREIGN KEY (`source_environment_id`) REFERENCES `environments`(`environment_id`) ON DELETE CASCADE,
	CONSTRAINT `fk_environment_peer_link_pairs_target_environment_id_environments_environment_id_fk` FOREIGN KEY (`target_environment_id`) REFERENCES `environments`(`environment_id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `environment_peer_link_states` (
	`source_environment_id` text NOT NULL,
	`target_environment_id` text NOT NULL,
	`access` text,
	`linked_url` text,
	`linked_at` text,
	`expires_at` text,
	`peer_status` text,
	`last_attempt_at` text,
	`last_failure` text,
	CONSTRAINT `environment_peer_link_states_pk` PRIMARY KEY(`source_environment_id`, `target_environment_id`),
	CONSTRAINT `fk_environment_peer_link_states_source_environment_id_environments_environment_id_fk` FOREIGN KEY (`source_environment_id`) REFERENCES `environments`(`environment_id`) ON DELETE CASCADE
);
