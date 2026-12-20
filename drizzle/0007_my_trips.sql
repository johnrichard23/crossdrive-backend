CREATE TABLE "schedule_item" (
	"event_id" text NOT NULL,
	"id" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone,
	"title" text NOT NULL,
	"summary" text,
	"place" text,
	"latitude" double precision,
	"longitude" double precision,
	"role_id" text,
	"bring" text,
	"ask_name" text,
	"ask_phone" text,
	"moved_from" timestamp with time zone,
	CONSTRAINT "schedule_item_event_id_id_pk" PRIMARY KEY("event_id","id")
);
--> statement-breakpoint
ALTER TABLE "event" ADD COLUMN "pay_by" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "event" ADD COLUMN "lead_name" text;--> statement-breakpoint
ALTER TABLE "event" ADD COLUMN "lead_phone" text;--> statement-breakpoint
ALTER TABLE "event" ADD COLUMN "meetup_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "event" ADD COLUMN "meetup_latitude" double precision;--> statement-breakpoint
ALTER TABLE "event" ADD COLUMN "meetup_longitude" double precision;--> statement-breakpoint
ALTER TABLE "event" ADD COLUMN "schedule_published" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "event" ADD COLUMN "schedule_updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "registration" ADD COLUMN "packed" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "registration" ADD COLUMN "remind_night_before" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "schedule_item" ADD CONSTRAINT "schedule_item_event_id_event_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."event"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedule_item" ADD CONSTRAINT "schedule_item_event_id_role_id_event_role_event_id_id_fk" FOREIGN KEY ("event_id","role_id") REFERENCES "public"."event_role"("event_id","id") ON DELETE no action ON UPDATE no action;