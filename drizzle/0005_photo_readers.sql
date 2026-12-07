CREATE TABLE "photo_readers" (
	"shop_id" uuid PRIMARY KEY NOT NULL,
	"reader" text NOT NULL,
	"claude_fallback" boolean DEFAULT false NOT NULL,
	"set_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "photo_readers_reader" CHECK ("photo_readers"."reader" in ('claude', 'local'))
);
--> statement-breakpoint
ALTER TABLE "photo_readers" ADD CONSTRAINT "photo_readers_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;