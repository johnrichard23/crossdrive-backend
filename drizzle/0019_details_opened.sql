CREATE TABLE "registration_details_opened" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "registration_details_opened_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"registration_id" text NOT NULL,
	"opened_by" text,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "registration_details_opened" ADD CONSTRAINT "registration_details_opened_registration_id_registration_id_fk" FOREIGN KEY ("registration_id") REFERENCES "public"."registration"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "registration_details_opened" ADD CONSTRAINT "registration_details_opened_opened_by_user_id_fk" FOREIGN KEY ("opened_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "registration_details_opened_registration_idx" ON "registration_details_opened" USING btree ("registration_id");--> statement-breakpoint
CREATE INDEX "registration_details_opened_by_idx" ON "registration_details_opened" USING btree ("opened_by");