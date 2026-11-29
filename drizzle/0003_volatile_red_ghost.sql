CREATE TABLE "vision_usage" (
	"shop_id" uuid NOT NULL,
	"day" date NOT NULL,
	"images" integer NOT NULL,
	CONSTRAINT "vision_usage_shop_id_day_pk" PRIMARY KEY("shop_id","day")
);
--> statement-breakpoint
ALTER TABLE "vision_usage" ADD CONSTRAINT "vision_usage_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;