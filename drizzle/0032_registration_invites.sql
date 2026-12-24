CREATE TABLE "invite_challenge" (
	"id" uuid PRIMARY KEY NOT NULL,
	"invite_id" uuid NOT NULL,
	"email" text NOT NULL,
	"digest" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"sent_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "invite_settings" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"default_group_id" uuid NOT NULL,
	"manager_group_id" uuid,
	CONSTRAINT "invite_settings_singleton" CHECK ("invite_settings"."id"=1)
);
--> statement-breakpoint
CREATE TABLE "invite" (
	"id" uuid PRIMARY KEY NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"use_limit" integer,
	"used" integer DEFAULT 0 NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "invite_usage_check" CHECK ("invite"."used">=0 and ("invite"."use_limit" is null or "invite"."used"<="invite"."use_limit"))
);
--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "invite_onboarding_pending" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "invite_challenge" ADD CONSTRAINT "invite_challenge_invite_id_invite_id_fk" FOREIGN KEY ("invite_id") REFERENCES "public"."invite"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invite_settings" ADD CONSTRAINT "invite_settings_default_group_id_membership_group_id_fk" FOREIGN KEY ("default_group_id") REFERENCES "public"."membership_group"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invite_settings" ADD CONSTRAINT "invite_settings_manager_group_id_membership_group_id_fk" FOREIGN KEY ("manager_group_id") REFERENCES "public"."membership_group"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invite" ADD CONSTRAINT "invite_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "invite_challenge_expiry_idx" ON "invite_challenge" USING btree ("expires_at");