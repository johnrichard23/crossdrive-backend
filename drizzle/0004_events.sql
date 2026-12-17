CREATE TABLE "event" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"place" text,
	"travel_time" text,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone,
	"fee_minor" integer,
	"fee_currency" text DEFAULT 'PHP' NOT NULL,
	"capacity" integer,
	"closed" boolean DEFAULT false NOT NULL,
	"hero_image_url" text,
	"summary" text DEFAULT '' NOT NULL,
	"background" text DEFAULT '' NOT NULL,
	"people" integer,
	"location_name" text,
	"location_area" text,
	"latitude" double precision,
	"longitude" double precision,
	"covers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"not_covered" text,
	"bring_list" text[] DEFAULT '{}'::text[] NOT NULL,
	"photos" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"meetup_point" text,
	"meetup_time" text,
	"waiver_text" text,
	"waiver_pdf_url" text,
	"published_at" timestamp with time zone,
	CONSTRAINT "event_id_check" CHECK (length("event"."id") between 1 and 100),
	CONSTRAINT "event_kind_check" CHECK ("event"."kind" in ('trip', 'camp')),
	CONSTRAINT "event_capacity_check" CHECK ("event"."capacity" >= 0),
	CONSTRAINT "event_fee_check" CHECK ("event"."fee_minor" >= 0),
	CONSTRAINT "event_latitude_check" CHECK ("event"."latitude" between -90 and 90),
	CONSTRAINT "event_longitude_check" CHECK ("event"."longitude" between -180 and 180),
	CONSTRAINT "event_dates_check" CHECK ("event"."ends_at" >= "event"."starts_at")
);
--> statement-breakpoint
CREATE TABLE "event_role" (
	"event_id" text NOT NULL,
	"id" text NOT NULL,
	"name" text NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"icon" text,
	"slots" integer,
	"position" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "event_role_event_id_id_pk" PRIMARY KEY("event_id","id"),
	CONSTRAINT "event_role_slots_check" CHECK ("event_role"."slots" >= 0)
);
--> statement-breakpoint
CREATE TABLE "registration" (
	"id" text PRIMARY KEY NOT NULL,
	"event_id" text NOT NULL,
	"user_id" text NOT NULL,
	"role_id" text,
	"status" text NOT NULL,
	"waiver_signed" boolean DEFAULT false NOT NULL,
	"paid" boolean DEFAULT false NOT NULL,
	"cancel_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "registration_event_user_unique" UNIQUE("event_id","user_id"),
	CONSTRAINT "registration_status_check" CHECK ("registration"."status" in ('pending', 'going', 'waitlisted', 'cancelled'))
);
--> statement-breakpoint
ALTER TABLE "event_role" ADD CONSTRAINT "event_role_event_id_event_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."event"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "registration" ADD CONSTRAINT "registration_event_id_event_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."event"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "registration" ADD CONSTRAINT "registration_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "registration" ADD CONSTRAINT "registration_event_id_role_id_event_role_event_id_id_fk" FOREIGN KEY ("event_id","role_id") REFERENCES "public"."event_role"("event_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "event_published_starts_idx" ON "event" USING btree ("published_at","starts_at");--> statement-breakpoint
CREATE INDEX "registration_user_idx" ON "registration" USING btree ("user_id");