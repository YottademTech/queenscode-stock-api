CREATE TABLE "shelf_counters" (
	"shop_id" uuid PRIMARY KEY NOT NULL,
	"url" text NOT NULL,
	"registered_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "shelf_counters" ADD CONSTRAINT "shelf_counters_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;