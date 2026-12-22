CREATE TABLE "photo" (
	"id" text PRIMARY KEY NOT NULL,
	"story_id" text NOT NULL,
	"large" "bytea" NOT NULL,
	"small" "bytea" NOT NULL,
	"consent_from" text,
	"added_by" text,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "photo_consent_check" CHECK (length("photo"."consent_from") between 1 and 200)
);
--> statement-breakpoint
ALTER TABLE "photo" ADD CONSTRAINT "photo_story_id_story_id_fk" FOREIGN KEY ("story_id") REFERENCES "public"."story"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "photo" ADD CONSTRAINT "photo_added_by_user_id_fk" FOREIGN KEY ("added_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "photo_story_idx" ON "photo" USING btree ("story_id");