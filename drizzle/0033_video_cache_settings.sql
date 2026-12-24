CREATE TABLE "video_cache_settings" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"max_file_gib" integer DEFAULT 10 NOT NULL,
	"min_free_gib" integer DEFAULT 10 NOT NULL,
	CONSTRAINT "video_cache_settings_singleton" CHECK ("video_cache_settings"."id"=1),
	CONSTRAINT "video_cache_settings_limits" CHECK ("video_cache_settings"."max_file_gib" between 0 and 1000000 and "video_cache_settings"."min_free_gib" between 1 and 1000000)
);
