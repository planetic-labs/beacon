CREATE TABLE "system_profile_audit" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"profile_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"operator_id" uuid,
	"action" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "system_profile_audit" ADD CONSTRAINT "system_profile_audit_profile_id_system_profile_user_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."system_profile"("user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "system_profile_audit" ADD CONSTRAINT "system_profile_audit_actor_id_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "system_profile_audit" ADD CONSTRAINT "system_profile_audit_operator_id_user_id_fk" FOREIGN KEY ("operator_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;