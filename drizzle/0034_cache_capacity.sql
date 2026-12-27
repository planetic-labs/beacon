ALTER TABLE "video_cache_settings" ADD COLUMN "max_total_gib" integer DEFAULT 20 NOT NULL;--> statement-breakpoint
ALTER TABLE "video_cache_settings" ADD CONSTRAINT "video_cache_settings_total" CHECK ("video_cache_settings"."max_total_gib" between 1 and 1000000);
