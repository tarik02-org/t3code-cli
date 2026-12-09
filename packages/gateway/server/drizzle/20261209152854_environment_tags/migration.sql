CREATE TABLE `environment_tag_assignments` (
	`environment_id` text NOT NULL,
	`tag` text NOT NULL,
	CONSTRAINT `environment_tag_assignments_pk` PRIMARY KEY(`environment_id`, `tag`),
	CONSTRAINT `fk_environment_tag_assignments_environment_id_environments_environment_id_fk` FOREIGN KEY (`environment_id`) REFERENCES `environments`(`environment_id`) ON DELETE CASCADE,
	CONSTRAINT `fk_environment_tag_assignments_tag_environment_tags_name_fk` FOREIGN KEY (`tag`) REFERENCES `environment_tags`(`name`) ON UPDATE CASCADE ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `environment_tags` (
	`name` text PRIMARY KEY,
	`access` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
