-- Waiting for a lock would hold up every query on these tables, so give up soon.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "account_deletions" (
	"user_id" text PRIMARY KEY NOT NULL,
	"deleted_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "account_deletions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "files" DROP CONSTRAINT "files_entry_id_entries_id_fk";
--> statement-breakpoint
ALTER TABLE "files" DROP CONSTRAINT "files_wish_id_wishes_id_fk";
--> statement-breakpoint
ALTER TABLE "files" DROP CONSTRAINT "files_message_id_messages_id_fk";
--> statement-breakpoint
ALTER TABLE "files" DROP CONSTRAINT "files_parent_file_id_files_id_fk";
--> statement-breakpoint
ALTER TABLE "files" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_entry_id_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."entries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_wish_id_wishes_id_fk" FOREIGN KEY ("wish_id") REFERENCES "public"."wishes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_parent_file_id_files_id_fk" FOREIGN KEY ("parent_file_id") REFERENCES "public"."files"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_storage_key_unique" UNIQUE("storage_key");--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_parent_or_deleted_check" CHECK ("files"."deleted_at" IS NOT NULL OR num_nonnulls("files"."entry_id", "files"."wish_id", "files"."message_id") = 1);--> statement-breakpoint
CREATE POLICY "bypass_rls_policy" ON "account_deletions" AS PERMISSIVE FOR ALL TO public USING ('on' = current_setting('app.bypass_rls_status', true));