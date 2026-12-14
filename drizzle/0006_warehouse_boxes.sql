-- A fourth place to count in, for stock kept in boxes. Each shop that already has places gets it,
-- after the ones it has; a new shop gets it from the default places.
INSERT INTO "locations" ("shop_id", "name", "position")
SELECT "shops"."id", 'Warehouse boxes', (SELECT max("position") + 1 FROM "locations" WHERE "locations"."shop_id" = "shops"."id")
FROM "shops"
WHERE EXISTS (SELECT 1 FROM "locations" WHERE "locations"."shop_id" = "shops"."id")
ON CONFLICT ("shop_id", "name") DO NOTHING;
