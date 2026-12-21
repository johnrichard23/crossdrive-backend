CREATE TABLE "prayer_item" (
	"id" text PRIMARY KEY NOT NULL,
	"body" text NOT NULL,
	"tag" text,
	"event_id" text,
	"today_on" date,
	"posted_at" timestamp with time zone,
	CONSTRAINT "prayer_item_id_check" CHECK (char_length("prayer_item"."id") between 1 and 100)
);
--> statement-breakpoint
CREATE TABLE "prayer_prayed" (
	"prayer_id" text NOT NULL,
	"user_id" text NOT NULL,
	"day" date NOT NULL,
	CONSTRAINT "prayer_prayed_prayer_id_user_id_day_pk" PRIMARY KEY("prayer_id","user_id","day")
);
--> statement-breakpoint
ALTER TABLE "prayer_item" ADD CONSTRAINT "prayer_item_event_id_event_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."event"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prayer_prayed" ADD CONSTRAINT "prayer_prayed_prayer_id_prayer_item_id_fk" FOREIGN KEY ("prayer_id") REFERENCES "public"."prayer_item"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prayer_prayed" ADD CONSTRAINT "prayer_prayed_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "prayer_item_today_idx" ON "prayer_item" USING btree ("today_on");--> statement-breakpoint
CREATE INDEX "prayer_item_posted_idx" ON "prayer_item" USING btree ("posted_at");--> statement-breakpoint
CREATE INDEX "prayer_item_event_idx" ON "prayer_item" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX "prayer_prayed_user_idx" ON "prayer_prayed" USING btree ("user_id");