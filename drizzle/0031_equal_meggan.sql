CREATE TABLE "system_profile_draft" (
	"chat_id" uuid NOT NULL,
	"profile_id" uuid NOT NULL,
	"operator_id" uuid NOT NULL,
	"draft" jsonb NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "system_profile_draft_profile_id_operator_id_chat_id_pk" PRIMARY KEY("profile_id","operator_id","chat_id")
);
--> statement-breakpoint
ALTER TABLE "system_profile_draft" ADD CONSTRAINT "system_profile_draft_profile_id_system_profile_user_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."system_profile"("user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "system_profile_draft" ADD CONSTRAINT "system_profile_draft_operator_id_user_id_fk" FOREIGN KEY ("operator_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "system_profile_draft" ADD CONSTRAINT "system_profile_draft_chat_id_profile_id_chat_member_chat_id_user_id_fk" FOREIGN KEY ("chat_id","profile_id") REFERENCES "public"."chat_member"("chat_id","user_id") ON DELETE cascade ON UPDATE no action;