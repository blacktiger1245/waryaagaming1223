import { pgTable, serial, integer, text, timestamp, unique } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { seasonsTable } from "./seasons";

/**
 * Clan seasons — named sub-seasons that live under a regular season (e.g.
 * "Clan Season 1", "Clan Season 2" under "2026-2027"). A clan tournament can be
 * attached to one, so the tournament picker lists them season-first: the admin
 * chooses the season, then sees only the clan seasons created under it.
 */
export const clanSeasonsTable = pgTable(
  "clan_seasons",
  {
    id: serial("id").primaryKey(),
    /** Parent season — deleting a season removes its clan seasons. */
    seasonId: integer("season_id")
      .notNull()
      .references(() => seasonsTable.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  // One "Clan Season 1" per season — the same name may exist under another season.
  (t) => [unique("clan_seasons_season_name_unique").on(t.seasonId, t.name)],
);

export const insertClanSeasonSchema = createInsertSchema(clanSeasonsTable).omit({ id: true, createdAt: true });
export type InsertClanSeason = z.infer<typeof insertClanSeasonSchema>;
export type ClanSeason = typeof clanSeasonsTable.$inferSelect;