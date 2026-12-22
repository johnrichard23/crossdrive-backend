ALTER TABLE "photo" ALTER COLUMN "story_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "photo" ADD COLUMN "event_id" text;--> statement-breakpoint
ALTER TABLE "photo" ADD COLUMN "ministry_id" text;--> statement-breakpoint
ALTER TABLE "photo" ADD CONSTRAINT "photo_event_id_event_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."event"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "photo" ADD CONSTRAINT "photo_ministry_id_ministry_id_fk" FOREIGN KEY ("ministry_id") REFERENCES "public"."ministry"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "photo_event_idx" ON "photo" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX "photo_ministry_idx" ON "photo" USING btree ("ministry_id");--> statement-breakpoint
ALTER TABLE "photo" ADD CONSTRAINT "photo_owner_check" CHECK (num_nonnulls("photo"."story_id", "photo"."event_id", "photo"."ministry_id") = 1);