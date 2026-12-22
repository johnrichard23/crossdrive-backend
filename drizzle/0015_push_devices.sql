CREATE TABLE "device" (
	"token" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"session_id" text NOT NULL,
	"platform" text NOT NULL,
	"environment" text,
	"app_id" text NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "device_platform_check" CHECK ("device"."platform" in ('ios', 'android')),
	CONSTRAINT "device_environment_check" CHECK (("device"."platform" = 'ios' and "device"."environment" is not null and "device"."environment" in ('sandbox', 'production')) or ("device"."platform" = 'android' and "device"."environment" is null))
);
--> statement-breakpoint
ALTER TABLE "registration" ADD COLUMN "reminded_for" date;--> statement-breakpoint
ALTER TABLE "device" ADD CONSTRAINT "device_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device" ADD CONSTRAINT "device_session_id_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."session"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "device_user_idx" ON "device" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "device_session_idx" ON "device" USING btree ("session_id");