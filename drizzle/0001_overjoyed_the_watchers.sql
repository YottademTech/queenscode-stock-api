CREATE TABLE "count_readings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"views" smallint NOT NULL,
	"claude_model" text NOT NULL,
	"claude" jsonb NOT NULL,
	"sam3" jsonb,
	"sam3_seconds" integer,
	"sam3_error" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "photo_counts" ADD COLUMN "reading_id" uuid;--> statement-breakpoint
ALTER TABLE "count_readings" ADD CONSTRAINT "count_readings_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "count_readings_shop" ON "count_readings" USING btree ("shop_id","created_at");