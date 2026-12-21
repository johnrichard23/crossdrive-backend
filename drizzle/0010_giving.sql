CREATE TABLE "giving_channel" (
	"id" serial PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"number" text NOT NULL,
	"account_name" text DEFAULT 'CrossDrive Missions' NOT NULL,
	"bank_name" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"last_checked_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "giving_channel_kind_check" CHECK ("giving_channel"."kind" in ('gcash', 'bank')),
	CONSTRAINT "giving_channel_status_check" CHECK ("giving_channel"."status" in ('pending', 'verified', 'hidden')),
	CONSTRAINT "giving_channel_bank_check" CHECK (("giving_channel"."kind" = 'bank') = ("giving_channel"."bank_name" is not null)),
	CONSTRAINT "giving_channel_number_check" CHECK (length("giving_channel"."number") between 1 and 40)
);
--> statement-breakpoint
CREATE TABLE "giving_channel_audit" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "giving_channel_audit_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"channel_id" integer NOT NULL,
	"action" text NOT NULL,
	"actor" text NOT NULL,
	"before" jsonb,
	"after" jsonb,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pledge" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"reference" text DEFAULT 'CD-' || nextval('registration_reference_seq') NOT NULL,
	"user_id" text NOT NULL,
	"ministry_id" text NOT NULL,
	"frequency" text NOT NULL,
	"amount_minor" integer NOT NULL,
	"currency" text DEFAULT 'PHP' NOT NULL,
	"idempotency_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone,
	"remind_monthly" boolean DEFAULT false NOT NULL,
	CONSTRAINT "pledge_reference_unique" UNIQUE("reference"),
	CONSTRAINT "pledge_user_key_unique" UNIQUE("user_id","idempotency_key"),
	CONSTRAINT "pledge_frequency_check" CHECK ("pledge"."frequency" in ('once', 'monthly', 'yearly')),
	CONSTRAINT "pledge_amount_check" CHECK ("pledge"."amount_minor" between 30000 and 100000000 and "pledge"."amount_minor" % 100 = 0),
	CONSTRAINT "pledge_currency_check" CHECK ("pledge"."currency" = 'PHP')
);
--> statement-breakpoint
ALTER TABLE "pledge" ADD CONSTRAINT "pledge_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pledge" ADD CONSTRAINT "pledge_ministry_id_ministry_id_fk" FOREIGN KEY ("ministry_id") REFERENCES "public"."ministry"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "giving_channel_verified_kind_unique" ON "giving_channel" USING btree ("kind") WHERE "giving_channel"."status" = 'verified';--> statement-breakpoint
CREATE INDEX "pledge_ministry_idx" ON "pledge" USING btree ("ministry_id");