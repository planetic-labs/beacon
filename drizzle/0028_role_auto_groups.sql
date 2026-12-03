CREATE TABLE "membership_group_auto_chat" (
	"group_id" uuid NOT NULL,
	"chat_id" uuid NOT NULL,
	CONSTRAINT "membership_group_auto_chat_group_id_chat_id_pk" PRIMARY KEY("group_id","chat_id")
);
--> statement-breakpoint
ALTER TABLE "membership_group_auto_chat" ADD CONSTRAINT "membership_group_auto_chat_group_id_membership_group_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."membership_group"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "membership_group_auto_chat" ADD CONSTRAINT "membership_group_auto_chat_chat_id_chat_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chat"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "membership_group_auto_chat_chat_idx" ON "membership_group_auto_chat" USING btree ("chat_id");