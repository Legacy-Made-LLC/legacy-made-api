-- Hand-added, as in 0021. Migrations run at API boot, inside one transaction.
-- The ALTERs below need a brief exclusive lock on "plans" and "users". If
-- another session holds a lock on either table, fail this boot after 5 seconds
-- instead of waiting: a waiting ALTER makes every other "plans" query queue
-- behind it. The previous deploy keeps serving and the platform retries the
-- boot. SET LOCAL lasts until the end of the migration transaction.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint

-- Both columns are nullable with no default, so adding them rewrites no rows
-- and can't fail on existing data.
ALTER TABLE "plans" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "plans_me_retired_at" timestamp with time zone;--> statement-breakpoint

-- Hand-edited from the generated DROP INDEX + CREATE UNIQUE INDEX. The
-- one-self-plan index now ignores deleted plans, so a user can start a new own
-- plan while the old one is in its recovery window.
--
-- A failed CREATE UNIQUE INDEX would keep the API from starting, so the index
-- is replaced only when no user has two live self plans:
--   * 0021 created the index: there are no duplicates, so it is replaced.
--   * 0021 skipped the index and the duplicates are still there: nothing is
--     dropped or created, and a warning is raised. DbService repeats it as an
--     error on every boot, and PlansService enforces the rule either way.
--   * 0021 skipped the index and the duplicates have since been resolved: the
--     index is created here.
-- "deleted_at" was added above, so it is NULL on every row at this point. The
-- ALTER TABLE on "plans" holds its exclusive lock until this transaction ends,
-- so no self plan can be inserted between the check and the CREATE.
-- If the warning fires, resolve the duplicates by hand and then run the two
-- statements in the ELSE branch.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "plans" WHERE "plan_type" = 'self' AND "deleted_at" IS NULL
    GROUP BY "user_id" HAVING count(*) > 1
  ) THEN
    RAISE WARNING 'plans_one_self_per_user_uniq not replaced: some users have more than one self plan';
  ELSE
    DROP INDEX IF EXISTS "plans_one_self_per_user_uniq";
    CREATE UNIQUE INDEX "plans_one_self_per_user_uniq" ON "plans" USING btree ("user_id") WHERE "plans"."plan_type" = 'self' AND "plans"."deleted_at" IS NULL;
  END IF;
END $$;
