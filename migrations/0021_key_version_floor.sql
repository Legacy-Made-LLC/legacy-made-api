-- Hand-added. Migrations run at API boot, inside one transaction. The ALTER
-- below needs a brief exclusive lock on "users". If another session holds a
-- lock on that table, fail this boot after 5 seconds instead of waiting: a
-- waiting ALTER makes every other "users" query queue behind it. The previous
-- deploy keeps serving and the platform retries the boot.
-- SET LOCAL lasts until the end of the migration transaction.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "key_version_floor" integer DEFAULT 0 NOT NULL;
