CREATE TABLE "communities" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"display_name" text NOT NULL,
	"tier" text DEFAULT 'family' NOT NULL,
	"accounts_per_apartment" integer DEFAULT 3 NOT NULL,
	"paid_through" timestamp with time zone NOT NULL,
	"first_paid_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "communities_tier_check" CHECK ("communities"."tier" IN ('individual', 'family')),
	CONSTRAINT "communities_accounts_per_apartment_check" CHECK ("communities"."accounts_per_apartment" > 0)
);
--> statement-breakpoint
ALTER TABLE "communities" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "community_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"apartment_id" uuid NOT NULL,
	"email" text NOT NULL,
	"user_id" text,
	"removed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "community_accounts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "community_apartments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"community_id" uuid NOT NULL,
	"code" text NOT NULL,
	"moved_out_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "community_apartments_code_unique" UNIQUE("code")
);
--> statement-breakpoint
ALTER TABLE "community_apartments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "community_accounts" ADD CONSTRAINT "community_accounts_apartment_id_community_apartments_id_fk" FOREIGN KEY ("apartment_id") REFERENCES "public"."community_apartments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "community_accounts" ADD CONSTRAINT "community_accounts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "community_apartments" ADD CONSTRAINT "community_apartments_community_id_communities_id_fk" FOREIGN KEY ("community_id") REFERENCES "public"."communities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "community_accounts_apartment_email_uniq" ON "community_accounts" USING btree ("apartment_id","email") WHERE removed_at IS NULL;--> statement-breakpoint
CREATE INDEX "community_accounts_user_id_idx" ON "community_accounts" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "community_accounts_email_idx" ON "community_accounts" USING btree ("email");--> statement-breakpoint
CREATE INDEX "community_apartments_community_id_idx" ON "community_apartments" USING btree ("community_id");--> statement-breakpoint
CREATE POLICY "bypass_rls_policy" ON "communities" AS PERMISSIVE FOR ALL TO public USING ('on' = current_setting('app.bypass_rls_status', true));--> statement-breakpoint
CREATE POLICY "communities_covered_read" ON "communities" AS PERMISSIVE FOR SELECT TO public USING (EXISTS (
        SELECT 1 FROM community_apartments
        WHERE community_apartments.community_id = "communities"."id"
      ));--> statement-breakpoint
CREATE POLICY "bypass_rls_policy" ON "community_accounts" AS PERMISSIVE FOR ALL TO public USING ('on' = current_setting('app.bypass_rls_status', true));--> statement-breakpoint
CREATE POLICY "community_accounts_own_read" ON "community_accounts" AS PERMISSIVE FOR SELECT TO public USING ("community_accounts"."user_id" = current_setting('app.user_id', true)
        OR ("community_accounts"."user_id" IS NULL AND "community_accounts"."email" = (
          SELECT lower(users.email) FROM users
          WHERE users.id = current_setting('app.user_id', true)
        )));--> statement-breakpoint
CREATE POLICY "bypass_rls_policy" ON "community_apartments" AS PERMISSIVE FOR ALL TO public USING ('on' = current_setting('app.bypass_rls_status', true));--> statement-breakpoint
CREATE POLICY "community_apartments_covered_read" ON "community_apartments" AS PERMISSIVE FOR SELECT TO public USING (EXISTS (
        SELECT 1 FROM community_accounts
        WHERE community_accounts.apartment_id = "community_apartments"."id"
      ));