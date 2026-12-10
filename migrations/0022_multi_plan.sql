-- Hand-added. Migrations run at API boot, inside one transaction. The ALTERs
-- below need a brief exclusive lock on "plans" and "users". If another session
-- holds a lock on either table, fail this boot after 5 seconds instead of
-- waiting: a waiting ALTER makes every other "plans" query queue behind it.
-- The previous deploy keeps serving and the platform retries the boot.
-- SET LOCAL lasts until the end of the migration transaction.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "plans" ADD COLUMN "nickname" text;--> statement-breakpoint
ALTER TABLE "plans" ADD COLUMN "for_last_name" text;--> statement-breakpoint
ALTER TABLE "plans" ADD COLUMN "for_called_name" text;--> statement-breakpoint
ALTER TABLE "plans" ADD COLUMN "for_relationship" text;--> statement-breakpoint
ALTER TABLE "plans" ADD COLUMN "for_email" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "signup_intent" text;--> statement-breakpoint

-- Hand-edited from the generated statement. Migrations run at API boot, so a
-- failed CREATE UNIQUE INDEX would keep the API from starting. Two concurrent
-- first calls to GET /plans/me could have created two self plans for one user
-- before this release, so only create the index when no duplicates exist.
-- PlansService enforces the rule either way. If the warning fires, resolve the
-- duplicates by hand and create the index with the statement below.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "plans" WHERE "plan_type" = 'self'
    GROUP BY "user_id" HAVING count(*) > 1
  ) THEN
    RAISE WARNING 'plans_one_self_per_user_uniq not created: some users have more than one self plan';
  ELSE
    CREATE UNIQUE INDEX "plans_one_self_per_user_uniq" ON "plans" USING btree ("user_id") WHERE "plans"."plan_type" = 'self';
  END IF;
END $$;--> statement-breakpoint

-- NOT VALID (hand-added): new and updated rows are checked, existing rows are
-- not, so an unexpected old value can't fail the migration at boot.
ALTER TABLE "plans" ADD CONSTRAINT "plans_plan_type_check" CHECK ("plans"."plan_type" IN ('self', 'dependent')) NOT VALID;--> statement-breakpoint

-- Backfill why each existing user signed up, from the plans they already have:
-- 'self' if they own a self plan, 'other' if they only manage plans for others.
UPDATE "users" SET "signup_intent" = CASE
  WHEN EXISTS (
    SELECT 1 FROM "plans" WHERE "plans"."user_id" = "users"."id" AND "plans"."plan_type" = 'self'
  ) THEN 'self'
  ELSE 'other'
END
WHERE "signup_intent" IS NULL
  AND EXISTS (SELECT 1 FROM "plans" WHERE "plans"."user_id" = "users"."id");
