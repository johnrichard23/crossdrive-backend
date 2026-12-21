CREATE TABLE "story" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"byline" text,
	"paragraphs" text[] DEFAULT '{}'::text[] NOT NULL,
	"quote" text,
	"quote_caption" text,
	"film_credit" text,
	"media" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"event_id" text,
	"published_at" timestamp with time zone,
	CONSTRAINT "story_id_check" CHECK (length("story"."id") between 1 and 100),
	CONSTRAINT "story_kind_check" CHECK ("story"."kind" in ('trip', 'camp', 'conference'))
);
--> statement-breakpoint
ALTER TABLE "story" ADD CONSTRAINT "story_event_id_event_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."event"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "story_published_idx" ON "story" USING btree ("published_at","id");--> statement-breakpoint
CREATE INDEX "story_event_idx" ON "story" USING btree ("event_id");