-- 0019_clan_seasons.sql
-- Clan seasons: named sub-seasons ("Clan Season 1", …) grouped under a season,
-- selectable on clan tournaments (tournaments.clan_season_id).
-- Idempotent (IF NOT EXISTS) so it is safe to run on every deploy.

CREATE TABLE IF NOT EXISTS "clan_seasons" (
	"id" serial PRIMARY KEY NOT NULL,
	"season_id" integer NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "clan_seasons_season_name_unique" ON "clan_seasons" ("season_id","name");
CREATE INDEX IF NOT EXISTS "clan_seasons_season_idx" ON "clan_seasons" ("season_id");
ALTER TABLE "tournaments" ADD COLUMN IF NOT EXISTS "clan_season_id" integer;
