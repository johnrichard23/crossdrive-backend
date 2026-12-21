CREATE TABLE "ministry" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"schedule" text,
	"place" text,
	"summary" text DEFAULT '' NOT NULL,
	"partner" text,
	"image_url" text,
	"image_has_consent" boolean DEFAULT false NOT NULL,
	"photos" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"currency" text DEFAULT 'PHP' NOT NULL,
	"fund" jsonb,
	"need" jsonb,
	"position" integer DEFAULT 0 NOT NULL,
	"published_at" timestamp with time zone,
	CONSTRAINT "ministry_id_check" CHECK (length("ministry"."id") between 1 and 100),
	CONSTRAINT "ministry_kind_check" CHECK ("ministry"."kind" in ('bibleStudy', 'school', 'skill'))
);
--> statement-breakpoint
CREATE TABLE "ministry_prayed" (
	"ministry_id" text NOT NULL,
	"prayer_id" text NOT NULL,
	"user_id" text NOT NULL,
	"day" date NOT NULL,
	CONSTRAINT "ministry_prayed_ministry_id_prayer_id_user_id_day_pk" PRIMARY KEY("ministry_id","prayer_id","user_id","day")
);
--> statement-breakpoint
CREATE TABLE "ministry_prayer" (
	"ministry_id" text NOT NULL,
	"id" text NOT NULL,
	"body" text NOT NULL,
	"posted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ministry_prayer_ministry_id_id_pk" PRIMARY KEY("ministry_id","id")
);
--> statement-breakpoint
CREATE TABLE "ministry_update" (
	"ministry_id" text NOT NULL,
	"id" text NOT NULL,
	"text" text NOT NULL,
	"posted_at" timestamp with time zone NOT NULL,
	"image_url" text,
	"image_has_consent" boolean DEFAULT false NOT NULL,
	CONSTRAINT "ministry_update_ministry_id_id_pk" PRIMARY KEY("ministry_id","id")
);
--> statement-breakpoint
ALTER TABLE "ministry_prayed" ADD CONSTRAINT "ministry_prayed_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ministry_prayed" ADD CONSTRAINT "ministry_prayed_ministry_id_prayer_id_ministry_prayer_ministry_id_id_fk" FOREIGN KEY ("ministry_id","prayer_id") REFERENCES "public"."ministry_prayer"("ministry_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ministry_prayer" ADD CONSTRAINT "ministry_prayer_ministry_id_ministry_id_fk" FOREIGN KEY ("ministry_id") REFERENCES "public"."ministry"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ministry_update" ADD CONSTRAINT "ministry_update_ministry_id_ministry_id_fk" FOREIGN KEY ("ministry_id") REFERENCES "public"."ministry"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ministry_prayed_user_idx" ON "ministry_prayed" USING btree ("user_id");