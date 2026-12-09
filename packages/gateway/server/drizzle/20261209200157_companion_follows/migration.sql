CREATE TABLE `companion_follows` (
	`follower_environment_id` text NOT NULL,
	`follower_thread_id` text NOT NULL,
	`target_environment_id` text NOT NULL,
	`target_thread_id` text NOT NULL,
	`access` text NOT NULL,
	`followed_at` text NOT NULL,
	`last_run_id` text,
	`last_request_id` text,
	CONSTRAINT `companion_follows_pk` PRIMARY KEY(`follower_environment_id`, `follower_thread_id`, `target_environment_id`, `target_thread_id`),
	CONSTRAINT `fk_companion_follows_follower_environment_id_environments_environment_id_fk` FOREIGN KEY (`follower_environment_id`) REFERENCES `environments`(`environment_id`) ON DELETE CASCADE,
	CONSTRAINT `fk_companion_follows_target_environment_id_environments_environment_id_fk` FOREIGN KEY (`target_environment_id`) REFERENCES `environments`(`environment_id`) ON DELETE CASCADE
);
