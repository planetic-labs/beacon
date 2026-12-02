CREATE TABLE "system_profile" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "system_profile_operator" (
	"profile_id" uuid NOT NULL,
	"operator_id" uuid NOT NULL,
	"granted_by" uuid NOT NULL,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "system_profile_operator_profile_id_operator_id_pk" PRIMARY KEY("profile_id","operator_id"),
	CONSTRAINT "system_profile_operator_distinct" CHECK ("system_profile_operator"."profile_id" <> "system_profile_operator"."operator_id")
);
--> statement-breakpoint
ALTER TABLE "system_profile" ADD CONSTRAINT "system_profile_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "system_profile" ADD CONSTRAINT "system_profile_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "system_profile_operator" ADD CONSTRAINT "system_profile_operator_profile_id_system_profile_user_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."system_profile"("user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "system_profile_operator" ADD CONSTRAINT "system_profile_operator_operator_id_user_id_fk" FOREIGN KEY ("operator_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "system_profile_operator" ADD CONSTRAINT "system_profile_operator_granted_by_user_id_fk" FOREIGN KEY ("granted_by") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "system_profile_operator_user_idx" ON "system_profile_operator" USING btree ("operator_id");