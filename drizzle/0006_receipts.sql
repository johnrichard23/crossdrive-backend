CREATE TABLE "payment_receipt" (
	"registration_id" text PRIMARY KEY NOT NULL,
	"content_type" text NOT NULL,
	"data" "bytea" NOT NULL,
	"sent_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_receipt_type_check" CHECK ("payment_receipt"."content_type" in ('image/jpeg', 'image/png', 'application/pdf')),
	CONSTRAINT "payment_receipt_size_check" CHECK (octet_length("payment_receipt"."data") between 1 and 10485760)
);
--> statement-breakpoint
ALTER TABLE "payment_receipt" ADD CONSTRAINT "payment_receipt_registration_id_registration_id_fk" FOREIGN KEY ("registration_id") REFERENCES "public"."registration"("id") ON DELETE cascade ON UPDATE no action;