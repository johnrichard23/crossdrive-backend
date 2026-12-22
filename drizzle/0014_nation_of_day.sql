CREATE TABLE "nation_of_day" (
	"id" text PRIMARY KEY NOT NULL,
	"day" date NOT NULL,
	"name" text NOT NULL,
	"country" text NOT NULL,
	"population" integer DEFAULT 0 NOT NULL,
	"percent_evangelical" double precision DEFAULT 0 NOT NULL,
	"photo_url" text,
	"photo_credit" text,
	"read_more_url" text,
	"summary" text,
	"religion" text,
	"language" text,
	"bible_status" text,
	"prayer_points" text[] DEFAULT '{}'::text[] NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nation_prayed" (
	"nation_id" text NOT NULL,
	"user_id" text NOT NULL,
	CONSTRAINT "nation_prayed_nation_id_user_id_pk" PRIMARY KEY("nation_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "nation_prayed" ADD CONSTRAINT "nation_prayed_nation_id_nation_of_day_id_fk" FOREIGN KEY ("nation_id") REFERENCES "public"."nation_of_day"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nation_prayed" ADD CONSTRAINT "nation_prayed_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "nation_of_day_day_idx" ON "nation_of_day" USING btree ("day");--> statement-breakpoint
CREATE INDEX "nation_prayed_user_idx" ON "nation_prayed" USING btree ("user_id");