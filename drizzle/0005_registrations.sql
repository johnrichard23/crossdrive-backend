CREATE SEQUENCE "public"."registration_reference_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1001 CACHE 1;--> statement-breakpoint
CREATE TABLE "registration_details" (
	"registration_id" text PRIMARY KEY NOT NULL,
	"phone" text NOT NULL,
	"messenger" text,
	"emergency_name" text NOT NULL,
	"emergency_phone" text NOT NULL,
	"notes" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "registration" ADD COLUMN "idempotency_key" text;--> statement-breakpoint
ALTER TABLE "registration" ADD COLUMN "reference" text DEFAULT 'CD-' || nextval('registration_reference_seq') NOT NULL;--> statement-breakpoint
ALTER TABLE "registration" ADD COLUMN "payment_sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "registration_details" ADD CONSTRAINT "registration_details_registration_id_registration_id_fk" FOREIGN KEY ("registration_id") REFERENCES "public"."registration"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "registration" ADD CONSTRAINT "registration_reference_unique" UNIQUE("reference");--> statement-breakpoint
ALTER TABLE "registration" ADD CONSTRAINT "registration_user_key_unique" UNIQUE("user_id","idempotency_key");