import { pool } from "@workspace/db";
import { logger } from "./logger";
import { describeDbError, type StartupTaskOutcome } from "./startup-tasks";

/**
 * Applies the additive, idempotent schema patches the bracket feature needs.
 *
 * These columns live in the drizzle schema and were shipped as standalone
 * migration files (lib/db/drizzle/0004_match_stage.sql, 0005_match_bracket_links.sql),
 * but deployments do not run `drizzle-kit push` automatically. If they are
 * missing, POST /admin/tournaments/:id/generate-matches fails immediately
 * because the match rows now persist `stage` and parent/next bracket links.
 *
 * Every statement uses `ADD COLUMN IF NOT EXISTS` so this is safe to run on
 * every boot and on every schema revision.
 */
export async function ensureMatchBracketSchema(): Promise<StartupTaskOutcome> {
  const statements = [
    `ALTER TABLE "matches" ADD COLUMN IF NOT EXISTS "stage" integer DEFAULT 1 NOT NULL;`,
    // Backfill: mark existing knockout matches (by knockout round names) as stage 2.
    `UPDATE "matches" SET "stage" = 2 WHERE "stage" = 1 AND "round_name" ~* '(Quarter Finals|Semi Finals|Grand Final|Final|Round of|Third Place)';`,
    `ALTER TABLE "matches" ADD COLUMN IF NOT EXISTS "parent_match1_id" integer;`,
    `ALTER TABLE "matches" ADD COLUMN IF NOT EXISTS "parent_match2_id" integer;`,
    `ALTER TABLE "matches" ADD COLUMN IF NOT EXISTS "next_match_id" integer;`,
    `ALTER TABLE "matches" ADD COLUMN IF NOT EXISTS "next_slot" integer;`,
    // Make tournament start_date nullable so active tournaments can be created without a date.
    `ALTER TABLE "tournaments" ALTER COLUMN "start_date" DROP NOT NULL;`,
  ];

  try {
    for (const sql of statements) {
      await pool.query(sql);
    }

    // Safe runtime verification — only presence/counts, never credentials.
    // Confirms the database actually connected to by the API has the bracket
    // columns and how many rows carry stable parent/next links.
    try {
      const matchColsRes = await pool.query(
        `SELECT column_name FROM information_schema.columns
         WHERE table_name = 'matches'
           AND column_name IN ('stage','parent_match1_id','parent_match2_id','next_match_id','next_slot')
         ORDER BY column_name`,
      );
      const countsRes = await pool.query(
        `SELECT
           count(*) FILTER (WHERE stage = 2) AS stage2,
           count(*) FILTER (WHERE stage = 2 AND (parent_match1_id IS NOT NULL OR parent_match2_id IS NOT NULL OR next_match_id IS NOT NULL)) AS linked
         FROM matches`,
      );
      const tourneyColRes = await pool.query(
        `SELECT is_nullable FROM information_schema.columns
         WHERE table_name = 'tournaments' AND column_name = 'start_date'`,
      );
      const matchColumns = matchColsRes.rows.map((r: { column_name: string }) => r.column_name);
      const counts = countsRes.rows[0] ?? { stage2: 0, linked: 0 };
      logger.info(
        {
          matchesColumns: matchColumns,
          stage2Rows: Number(counts.stage2 ?? 0),
          bracketLinkedRows: Number(counts.linked ?? 0),
          tournamentStartDateNullable: tourneyColRes.rows[0]?.is_nullable === "YES",
        },
        "Matches bracket schema verified",
      );
    } catch (verifyErr) {
      logger.warn({ err: verifyErr }, "Could not verify matches bracket schema");
    }
    return { ok: true };
  } catch (err) {
    // Startup distinguishes transient connectivity failures (retried) from
    // permanent SQL/schema errors (surfaced immediately) — see lib/startup-tasks.
    logger.warn({ err: describeDbError(err) }, "Could not ensure matches bracket schema");
    return { ok: false, error: err };
  }
}

/**
 * Creates the WG Academy posts table if it does not exist (additive, idempotent).
 * Replaces the old academy_sections table used by the previous Tournament Rules
 * style academy. Safe to run on every boot.
 */
export async function ensureAcademySchema(): Promise<StartupTaskOutcome> {
  const statements = [
    `CREATE TABLE IF NOT EXISTS "academy_posts" (
       "id" serial PRIMARY KEY,
       "category" text NOT NULL DEFAULT 'player_training',
       "title" text NOT NULL,
       "body" text NOT NULL DEFAULT '',
       "image_url" text,
       "sort_order" integer NOT NULL DEFAULT 0,
       "is_published" boolean NOT NULL DEFAULT true,
       "updated_by" text,
       "updated_at" timestamp NOT NULL DEFAULT now()
     );`,
  ];

  try {
    for (const sql of statements) {
      await pool.query(sql);
    }
    return { ok: true };
  } catch (err) {
    logger.warn({ err: describeDbError(err) }, "Could not ensure academy schema");
    return { ok: false, error: err };
  }
}

/**
 * Creates the WG-SHOP tables if they do not exist (additive, idempotent).
 * Mirrors lib/db/src/schema/shop.ts and lib/db/src/migrate-shop.mjs.
 * Safe to run on every boot so deployments without a migration step still
 * get the storefront tables.
 */
export async function ensureShopSchema(): Promise<StartupTaskOutcome> {
  const statements = [
    `CREATE TABLE IF NOT EXISTS "shop_products" (
       "id" serial PRIMARY KEY,
       "category" text NOT NULL,
       "subcategory" text,
       "title" text NOT NULL,
       "description" text NOT NULL DEFAULT '',
       "price_cents" integer NOT NULL,
       "web_fee_cents" integer NOT NULL DEFAULT 0,
       "total_price_cents" integer NOT NULL DEFAULT 0,
       "profile_image_path" text,
       "gallery_paths" text[] NOT NULL DEFAULT '{}',
       "team_strength" integer,
       "coin_amount" text,
       "coin_count" integer,
       "nitro_plan" text,
       "konami_id_linked" boolean NOT NULL DEFAULT false,
       "google_play_linked" boolean NOT NULL DEFAULT false,
       "game_center_linked" boolean NOT NULL DEFAULT false,
       "published" boolean NOT NULL DEFAULT false,
       "created_by" integer REFERENCES "players"("id") ON DELETE SET NULL,
       "created_at" timestamp NOT NULL DEFAULT now(),
       "updated_at" timestamp NOT NULL DEFAULT now()
     );`,
    `CREATE INDEX IF NOT EXISTS "shop_products_category_idx" ON "shop_products" ("category")`,
    `CREATE INDEX IF NOT EXISTS "shop_products_published_idx" ON "shop_products" ("published")`,
    `CREATE TABLE IF NOT EXISTS "shop_orders" (
       "id" serial PRIMARY KEY,
       "product_id" integer REFERENCES "shop_products"("id") ON DELETE SET NULL,
       "product_title" text NOT NULL,
       "category" text NOT NULL,
       "price_cents" integer NOT NULL,
       "web_fee_cents" integer NOT NULL DEFAULT 0,
       "total_price_cents" integer NOT NULL DEFAULT 0,
       "buyer_name" text NOT NULL,
       "buyer_contact" text NOT NULL,
       "note" text,
       "status" text NOT NULL DEFAULT 'pending',
       "client_id" text NOT NULL,
       "user_id" integer REFERENCES "players"("id") ON DELETE SET NULL,
       "created_at" timestamp NOT NULL DEFAULT now(),
       "updated_at" timestamp NOT NULL DEFAULT now()
     );`,
    `CREATE INDEX IF NOT EXISTS "shop_orders_client_idx" ON "shop_orders" ("client_id")`,
    `CREATE INDEX IF NOT EXISTS "shop_orders_user_idx" ON "shop_orders" ("user_id")`,
    // Aqoonsi (manager-only account ID on products)
    `ALTER TABLE "shop_products" ADD COLUMN IF NOT EXISTS "aqoonsi_id" text`,
    // Sell Your Account (user-submitted accounts awaiting manager review)
    `CREATE TABLE IF NOT EXISTS "shop_sell_submissions" (
       "id" serial PRIMARY KEY,
       "profile_image_path" text,
       "gallery_paths" text[] NOT NULL DEFAULT '{}',
       "price_cents" integer NOT NULL,
       "team_strength" integer,
       "konami_id_linked" boolean NOT NULL DEFAULT false,
       "google_play_linked" boolean NOT NULL DEFAULT false,
       "game_center_linked" boolean NOT NULL DEFAULT false,
       "phone" text NOT NULL,
       "seller_name" text NOT NULL,
       "seller_discord" text NOT NULL,
       "notes" text,
       "status" text NOT NULL DEFAULT 'pending',
       "rejection_reason" text,
       "aqoonsi_id" text,
       "published_product_id" integer,
       "client_id" text NOT NULL,
       "created_at" timestamp NOT NULL DEFAULT now(),
       "updated_at" timestamp NOT NULL DEFAULT now()
     );`,
    `CREATE INDEX IF NOT EXISTS "shop_sell_submissions_status_idx" ON "shop_sell_submissions" ("status")`,
    `CREATE INDEX IF NOT EXISTS "shop_sell_submissions_client_idx" ON "shop_sell_submissions" ("client_id")`,
    // Order checkout contact details + product image snapshot
    `ALTER TABLE "shop_orders" ADD COLUMN IF NOT EXISTS "buyer_phone" text`,
    `ALTER TABLE "shop_orders" ADD COLUMN IF NOT EXISTS "buyer_discord" text`,
    `ALTER TABLE "shop_orders" ADD COLUMN IF NOT EXISTS "product_image_path" text`,
    // Private per-order chat (customer ↔ WG-SHOP Manager)
    `CREATE TABLE IF NOT EXISTS "shop_order_chats" (
       "id" serial PRIMARY KEY,
       "order_id" integer NOT NULL UNIQUE REFERENCES "shop_orders"("id") ON DELETE CASCADE,
       "status" text NOT NULL DEFAULT 'open',
       "created_at" timestamp NOT NULL DEFAULT now(),
       "updated_at" timestamp NOT NULL DEFAULT now()
     );`,
    `CREATE TABLE IF NOT EXISTS "shop_chat_messages" (
       "id" serial PRIMARY KEY,
       "chat_id" integer NOT NULL REFERENCES "shop_order_chats"("id") ON DELETE CASCADE,
       "sender_role" text NOT NULL,
       "sender_user_id" integer REFERENCES "players"("id") ON DELETE SET NULL,
       "sender_name" text NOT NULL,
       "body" text,
       "image_path" text,
       "created_at" timestamp NOT NULL DEFAULT now()
     );`,
    `CREATE INDEX IF NOT EXISTS "shop_chat_messages_chat_idx" ON "shop_chat_messages" ("chat_id")`,
    // ── Web Fee system: automatically calculated fee + final customer price ──
    `ALTER TABLE "shop_products" ADD COLUMN IF NOT EXISTS "web_fee_cents" integer NOT NULL DEFAULT 0`,
    `ALTER TABLE "shop_products" ADD COLUMN IF NOT EXISTS "total_price_cents" integer NOT NULL DEFAULT 0`,
    `ALTER TABLE "shop_products" ADD COLUMN IF NOT EXISTS "coin_count" integer`,
    `ALTER TABLE "shop_orders" ADD COLUMN IF NOT EXISTS "web_fee_cents" integer NOT NULL DEFAULT 0`,
    `ALTER TABLE "shop_orders" ADD COLUMN IF NOT EXISTS "total_price_cents" integer NOT NULL DEFAULT 0`,
    // Backfill existing rows safely: legacy products/orders keep their current
    // customer price (no fee was charged historically), so total = price and
    // web fee stays 0.
    `UPDATE "shop_products" SET "total_price_cents" = "price_cents" WHERE "total_price_cents" = 0 AND "price_cents" > 0`,
    `UPDATE "shop_orders" SET "total_price_cents" = "price_cents" WHERE "total_price_cents" = 0 AND "price_cents" > 0`,
  ];

  try {
    for (const sql of statements) {
      await pool.query(sql);
    }
    return { ok: true };
  } catch (err) {
    logger.warn({ err: describeDbError(err) }, "Could not ensure WG-SHOP schema");
    return { ok: false, error: err };
  }
}

/**
 * Clan league divisions (Serie A / Serie B) + registration windows.
 * Existing teams keep their current registration and default to Serie A.
 */
export async function ensureClanSchema(): Promise<StartupTaskOutcome> {
  const statements = [
    // A clan can legitimately have no Captain (the Captain left, or ownership
    // was transferred to them). `captain_id` was created NOT NULL, which made
    // POST /teams/:id/leave fail with a not-null violation for Captains, so the
    // seat is dropped to nullable here for databases created before the change.
    `ALTER TABLE "teams" ALTER COLUMN "captain_id" DROP NOT NULL`,
    `ALTER TABLE "teams" ADD COLUMN IF NOT EXISTS "division" text NOT NULL DEFAULT 'serie_a'`,
    `UPDATE "teams" SET "division" = 'serie_a' WHERE "division" IS NULL OR "division" = ''`,
    `ALTER TABLE "teams" ADD COLUMN IF NOT EXISTS "banned_until" timestamp`,
    `ALTER TABLE "teams" ADD COLUMN IF NOT EXISTS "ban_reason" text`,
    `ALTER TABLE "teams" ADD COLUMN IF NOT EXISTS "banned_by" text`,
    `CREATE TABLE IF NOT EXISTS "clan_settings" (
       "id" serial PRIMARY KEY,
       "serie_a_registration_open" boolean NOT NULL DEFAULT true,
       "serie_b_registration_open" boolean NOT NULL DEFAULT false
     );`,
    `INSERT INTO "clan_settings" ("id", "serie_a_registration_open", "serie_b_registration_open")
     VALUES (1, true, false)
     ON CONFLICT ("id") DO NOTHING;`,
  ];

  try {
    for (const sql of statements) {
      await pool.query(sql);
    }
    return { ok: true };
  } catch (err) {
    logger.warn({ err: describeDbError(err) }, "Could not ensure clan schema");
    return { ok: false, error: err };
  }
}

/**
 * Player-editable social links (TikTok, Facebook, WhatsApp, Instagram, YouTube,
 * X). Additive and idempotent, so it is safe to run on every boot; the columns
 * live in the drizzle schema as `*_url` text columns.
 */
export async function ensurePlayerSocialSchema(): Promise<StartupTaskOutcome> {
  const statements = [
    "tiktok_url",
    "facebook_url",
    "whatsapp_url",
    "instagram_url",
    "youtube_url",
    "twitter_url",
  ].map((column) => `ALTER TABLE "players" ADD COLUMN IF NOT EXISTS "${column}" text;`);

  try {
    for (const sql of statements) {
      await pool.query(sql);
    }
    return { ok: true };
  } catch (err) {
    logger.warn({ err: describeDbError(err) }, "Could not ensure player social schema");
    return { ok: false, error: err };
  }
}

/**
 * Clan tournament roster system: per-team player limits on tournaments plus
 * the roster table that stores which players each registered clan selected.
 */
export async function ensureClanTournamentSchema(): Promise<StartupTaskOutcome> {
  const statements = [
    `ALTER TABLE "tournaments" ADD COLUMN IF NOT EXISTS "players_per_team" integer;`,
    // Clan seasons: named sub-seasons ("Clan Season 1", …) grouped under a
    // season that clan tournaments can be attached to (see the admin
    // clan-seasons CRUD). The season_id FK is enforced by the API, not the DB,
    // matching the additive/idempotent style of the tables below.
    `CREATE TABLE IF NOT EXISTS "clan_seasons" (
       "id" serial PRIMARY KEY,
       "season_id" integer NOT NULL,
       "name" text NOT NULL,
       "created_at" timestamp NOT NULL DEFAULT now()
     );`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "clan_seasons_season_name_unique"
       ON "clan_seasons" ("season_id", "name");`,
    `CREATE INDEX IF NOT EXISTS "clan_seasons_season_idx" ON "clan_seasons" ("season_id");`,
    `ALTER TABLE "tournaments" ADD COLUMN IF NOT EXISTS "clan_season_id" integer;`,
    `CREATE TABLE IF NOT EXISTS "tournament_team_rosters" (
       "id" serial PRIMARY KEY,
       "tournament_id" integer NOT NULL,
       "team_id" integer NOT NULL,
       "player_id" integer NOT NULL,
       "created_at" timestamp NOT NULL DEFAULT now(),
       CONSTRAINT "ttr_unique" UNIQUE ("tournament_id", "team_id", "player_id")
     );`,
    // Per-match line-up: which of a clan's players the Coach/President selected
    // for one specific fixture (player vs player). The administrator pairs these
    // players manually — nothing is generated automatically.
    `CREATE TABLE IF NOT EXISTS "match_team_rosters" (
       "id" serial PRIMARY KEY,
       "match_id" integer NOT NULL,
       "team_id" integer NOT NULL,
       "player_id" integer NOT NULL,
       "created_at" timestamp NOT NULL DEFAULT now(),
       CONSTRAINT "mtr_unique" UNIQUE ("match_id", "team_id", "player_id")
     );`,
    // Match substitutions: every swap a President/Coach makes to an already
    // submitted per-match line-up (player OUT → player IN). The swap itself is
    // applied to `match_team_rosters` above; this table only records the history
    // rendered under the line-up on the clan page (green arrow = in, red = out).
    `CREATE TABLE IF NOT EXISTS "match_substitutions" (
       "id" serial PRIMARY KEY,
       "match_id" integer NOT NULL,
       "team_id" integer NOT NULL,
       "player_out_id" integer NOT NULL,
       "player_in_id" integer NOT NULL,
       "created_by" integer,
       "created_at" timestamp NOT NULL DEFAULT now()
     );`,
    `CREATE INDEX IF NOT EXISTS "match_substitutions_match_team_idx"
        ON "match_substitutions" ("match_id", "team_id");`,
  ];
  try {
    for (const sql of statements) {
      await pool.query(sql);
    }
    return { ok: true };
  } catch (err) {
    logger.warn({ err: describeDbError(err) }, "Could not ensure clan tournament schema");
    return { ok: false, error: err };
  }
}

/**
 * The canonical player-vs-player statistic columns, as `home_*`/`away_*` pairs.
 *
 * This is the single source of truth for the statistics list, shared by both the
 * submission rows and the per-matchup player-game rows. `Successful Passes` is ONE
 * column (`successful_passes`) — there is deliberately no separate `passes` or
 * `successful` column. `assists` is entered by the administrator: the result
 * screenshot has no assists row, so it is NULL until someone records it, and the
 * clan-tournament performance model treats NULL as zero.
 */
export const MATCH_RESULT_STAT_COLUMNS = [
  "assists",
  "possession",
  "shots",
  "shots_on_target",
  "corner_kicks",
  "offside",
  "free_kicks",
  "fouls",
  "successful_passes",
  "crosses",
  "interceptions",
  "tackles",
  "saves",
].flatMap((stat) => [`home_${stat}`, `away_${stat}`]);

/**
 * Per-player match stats for team-vs-team player games: possession, shots, shots
 * on target, corner kicks, offside, free kicks, fouls, successful passes, crosses,
 * interceptions, tackles and saves per player. Additive and idempotent so it is
 * safe to run on every boot.
 */
export async function ensurePlayerGameStatsSchema(): Promise<StartupTaskOutcome> {
  const statements = MATCH_RESULT_STAT_COLUMNS.map(
    (c) => `ALTER TABLE "match_player_games" ADD COLUMN IF NOT EXISTS "${c}" integer;`,
  );
  try {
    for (const sql of statements) {
      await pool.query(sql);
    }
    return { ok: true };
  } catch (err) {
    logger.warn({ err: describeDbError(err) }, "Could not ensure player-game match-stats schema");
    return { ok: false, error: err };
  }
}

/**
 * Fixture match-result image submission + audit-log tables (additive, idempotent).
 * Mirrors lib/db/src/schema/match_results.ts and lib/db/src/migrate-match-results.mjs.
 * Safe to run on every boot so deployments without a migration step still get the
 * upload/approval tables.
 */
export async function ensureMatchResultSchema(): Promise<StartupTaskOutcome> {
  const statements = [
    `CREATE TABLE IF NOT EXISTS "match_result_submissions" (
       "id" serial PRIMARY KEY,
       "fixture_id" integer NOT NULL REFERENCES "matches"("id") ON DELETE CASCADE,
       "submitted_by" integer NOT NULL REFERENCES "players"("id") ON DELETE CASCADE,
       "status" text NOT NULL DEFAULT 'pending',
       "image_path" text NOT NULL,
       "home_score" integer,
       "away_score" integer,
       "home_possession" integer,
       "away_possession" integer,
       "home_shots" integer,
       "away_shots" integer,
       "home_shots_on_target" integer,
       "away_shots_on_target" integer,
       "home_corner_kicks" integer,
       "away_corner_kicks" integer,
       "home_offside" integer,
       "away_offside" integer,
       "home_free_kicks" integer,
       "away_free_kicks" integer,
       "home_fouls" integer,
       "away_fouls" integer,
       "home_successful_passes" integer,
       "away_successful_passes" integer,
       "home_crosses" integer,
       "away_crosses" integer,
       "home_interceptions" integer,
       "away_interceptions" integer,
       "home_tackles" integer,
       "away_tackles" integer,
       "home_saves" integer,
       "away_saves" integer,
       "name_verification_status" text,
       "home_expected_name" text,
       "home_screenshot_name" text,
       "away_expected_name" text,
       "away_screenshot_name" text,
       "name_verification_notes" text,
       "rejection_reason" text,
       "ocr_metadata" text,
       "approved_by" integer,
       "approved_at" timestamp,
       "created_at" timestamp NOT NULL DEFAULT now(),
       "updated_at" timestamp NOT NULL DEFAULT now()
     );`,
    // ── Rename the legacy statistics without losing stored results ───────────
    // `Position` → `Possession`, `Corners` → `Corner Kicks`, `Yellow Cards` →
    // `Offside`, `Red Cards` → `Free Kicks`, for the submission rows. PostgreSQL
    // has no `RENAME COLUMN IF EXISTS`, so the catalog is inspected first. When
    // the legacy column and its replacement both exist, the legacy value is copied
    // across (only where the replacement is still NULL) and the legacy column is
    // dropped — nothing is silently lost and no duplicate column is left behind.
    `DO $$
     DECLARE
       side text;
       pair text[];
       legacy text;
       current_col text;
     BEGIN
       FOREACH side IN ARRAY ARRAY['home', 'away'] LOOP
         FOREACH pair SLICE 1 IN ARRAY ARRAY[
           ['position', 'possession'],
           ['corners', 'corner_kicks'],
           ['yellow_cards', 'offside'],
           ['red_cards', 'free_kicks']
         ] LOOP
           legacy := side || '_' || pair[1];
           current_col := side || '_' || pair[2];
           IF EXISTS (
             SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema()
               AND table_name = 'match_result_submissions'
               AND column_name = legacy
           ) THEN
             IF EXISTS (
               SELECT 1 FROM information_schema.columns
               WHERE table_schema = current_schema()
                 AND table_name = 'match_result_submissions'
                 AND column_name = current_col
             ) THEN
               EXECUTE format('UPDATE match_result_submissions SET %I = COALESCE(%I, %I)', current_col, current_col, legacy);
               EXECUTE format('ALTER TABLE match_result_submissions DROP COLUMN %I', legacy);
             ELSE
               EXECUTE format('ALTER TABLE match_result_submissions RENAME COLUMN %I TO %I', legacy, current_col);
             END IF;
           END IF;
         END LOOP;
       END LOOP;
     END $$;`,
    // The same rename for the per-matchup player-game statistics. Here the legacy
    // `position` columns were *already* duplicated by a `possession` pair, so the
    // two are merged (legacy value only fills a NULL possession) before the legacy
    // column is dropped.
    `DO $$
     DECLARE
       side text;
       pair text[];
       legacy text;
       current_col text;
     BEGIN
       FOREACH side IN ARRAY ARRAY['home', 'away'] LOOP
         FOREACH pair SLICE 1 IN ARRAY ARRAY[
           ['position', 'possession'],
           ['corners', 'corner_kicks'],
           ['yellow_cards', 'offside'],
           ['red_cards', 'free_kicks']
         ] LOOP
           legacy := side || '_' || pair[1];
           current_col := side || '_' || pair[2];
           IF EXISTS (
             SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema()
               AND table_name = 'match_player_games'
               AND column_name = legacy
           ) THEN
             IF EXISTS (
               SELECT 1 FROM information_schema.columns
               WHERE table_schema = current_schema()
                 AND table_name = 'match_player_games'
                 AND column_name = current_col
             ) THEN
               EXECUTE format('UPDATE match_player_games SET %I = COALESCE(%I, %I)', current_col, current_col, legacy);
               EXECUTE format('ALTER TABLE match_player_games DROP COLUMN %I', legacy);
             ELSE
               EXECUTE format('ALTER TABLE match_player_games RENAME COLUMN %I TO %I', legacy, current_col);
             END IF;
           END IF;
         END LOOP;
       END LOOP;
     END $$;`,
    // Add any statistic the database is still missing (fresh installs get them
    // from the CREATE above; upgraded installs get them here). `Successful Passes`
    // is deliberately ONE column — never a separate `passes` + `successful` pair.
    ...MATCH_RESULT_STAT_COLUMNS.map(
      (c) => `ALTER TABLE "match_result_submissions" ADD COLUMN IF NOT EXISTS "${c}" integer;`,
    ),
    ...MATCH_RESULT_STAT_COLUMNS.map(
      (c) => `ALTER TABLE "match_player_games" ADD COLUMN IF NOT EXISTS "${c}" integer;`,
    ),
    // Provenance of the OCR read, added after the submission table shipped.
    `ALTER TABLE "match_result_submissions" ADD COLUMN IF NOT EXISTS "ocr_metadata" text;`,
    // Player-name verification: the screenshot names are compared against the
    // players registered for the exact matchup, and the verdict plus the
    // expected/detected pairs are frozen on the submission for the admin review.
    `ALTER TABLE "match_result_submissions" ADD COLUMN IF NOT EXISTS "name_verification_status" text;`,
    `ALTER TABLE "match_result_submissions" ADD COLUMN IF NOT EXISTS "home_expected_name" text;`,
    `ALTER TABLE "match_result_submissions" ADD COLUMN IF NOT EXISTS "home_screenshot_name" text;`,
    `ALTER TABLE "match_result_submissions" ADD COLUMN IF NOT EXISTS "away_expected_name" text;`,
    `ALTER TABLE "match_result_submissions" ADD COLUMN IF NOT EXISTS "away_screenshot_name" text;`,
    `ALTER TABLE "match_result_submissions" ADD COLUMN IF NOT EXISTS "name_verification_notes" text;`,
    // Admin-controlled Home/Away player assignment, frozen at approval.
    `ALTER TABLE "match_result_submissions" ADD COLUMN IF NOT EXISTS "assigned_home_player_id" integer;`,
    `ALTER TABLE "match_result_submissions" ADD COLUMN IF NOT EXISTS "assigned_home_player_name" text;`,
    `ALTER TABLE "match_result_submissions" ADD COLUMN IF NOT EXISTS "assigned_away_player_id" integer;`,
    `ALTER TABLE "match_result_submissions" ADD COLUMN IF NOT EXISTS "assigned_away_player_name" text;`,
    // Links a submission to the exact player-vs-player game inside a team fixture.
    `ALTER TABLE "match_result_submissions" ADD COLUMN IF NOT EXISTS "player_game_id" integer REFERENCES "match_player_games"("id") ON DELETE CASCADE;`,
    `CREATE INDEX IF NOT EXISTS "match_result_submissions_player_game_idx" ON "match_result_submissions" ("player_game_id")`,
    `CREATE INDEX IF NOT EXISTS "match_result_submissions_status_idx" ON "match_result_submissions" ("status")`,
    `CREATE INDEX IF NOT EXISTS "match_result_submissions_fixture_idx" ON "match_result_submissions" ("fixture_id")`,
    `CREATE TABLE IF NOT EXISTS "match_result_audit_log" (
       "id" serial PRIMARY KEY,
       "admin_id" integer REFERENCES "players"("id") ON DELETE SET NULL,
       "admin_name" text,
       "action" text NOT NULL,
       "fixture_id" integer NOT NULL REFERENCES "matches"("id") ON DELETE CASCADE,
       "submission_id" integer NOT NULL REFERENCES "match_result_submissions"("id") ON DELETE CASCADE,
       "previous_status" text NOT NULL,
       "new_status" text NOT NULL,
       "rejection_reason" text,
       "created_at" timestamp NOT NULL DEFAULT now()
     );`,
    // Relax the constraint on databases created before legacy (password) admin
    // sessions — which have no player row — were supported.
    `ALTER TABLE "match_result_audit_log" ALTER COLUMN "admin_id" DROP NOT NULL;`,
    `CREATE INDEX IF NOT EXISTS "match_result_audit_log_fixture_idx" ON "match_result_audit_log" ("fixture_id")`,
  ];
  try {
    for (const sql of statements) {
      await pool.query(sql);
    }
    return { ok: true };
  } catch (err) {
    logger.warn({ err: describeDbError(err) }, "Could not ensure match-result schema");
    return { ok: false, error: err };
  }
}

/**
 * Stripe checkout support for WG Coins top-ups.
 *
 * `coin_transactions.stripe_session_id` records which Stripe Checkout Session
 * paid for a purchase and is unique — that is what makes the
 * `checkout.session.completed` webhook idempotent. Stripe delivers events at
 * least once, so without this guard a redelivery would credit the coins twice.
 * The column is nullable, so rows written by other flows are unaffected.
 *
 * Mirrors lib/db/src/schema/coins.ts and reuses the constraint name
 * drizzle-kit generates for that column, so a later `drizzle-kit push` sees it
 * as already applied. Additive and idempotent — safe to run on every boot.
 */
export async function ensureStripeSchema(): Promise<StartupTaskOutcome> {
  const statements = [
    `CREATE TABLE IF NOT EXISTS "coin_transactions" (
       "id" serial PRIMARY KEY,
       "player_id" integer NOT NULL REFERENCES "players"("id") ON DELETE CASCADE,
       "package_id" text NOT NULL,
       "coins" integer NOT NULL,
       "price_usd" integer NOT NULL,
       "stripe_session_id" text,
       "created_at" timestamp NOT NULL DEFAULT now(),
       CONSTRAINT "coin_transactions_stripe_session_id_unique" UNIQUE ("stripe_session_id")
     );`,
    `ALTER TABLE "coin_transactions" ADD COLUMN IF NOT EXISTS "stripe_session_id" text;`,
    `DO $$
     BEGIN
       IF NOT EXISTS (
         SELECT 1 FROM pg_constraint
         WHERE conname = 'coin_transactions_stripe_session_id_unique'
           AND conrelid = 'coin_transactions'::regclass
       ) THEN
         ALTER TABLE "coin_transactions"
           ADD CONSTRAINT "coin_transactions_stripe_session_id_unique" UNIQUE ("stripe_session_id");
       END IF;
     END
     $$;`,
  ];

  try {
    for (const sql of statements) {
      await pool.query(sql);
    }
    return { ok: true };
  } catch (err) {
    logger.warn({ err: describeDbError(err) }, "Could not ensure Stripe schema");
    return { ok: false, error: err };
  }
}

/**
 * Clan roles, coin spends and clan invitations.
 *
 * `players.clan_role` records a BOUGHT clan-role entitlement (`president` /
 * `coach`) — the only two things WG Coins can buy. `coin_spends` is the matching
 * ledger, and `team_invites` is the invitation a player must accept before they
 * can join a clan (there is no direct-add path any more).
 *
 * Mirrors lib/db/src/schema/{players,coins,team_invites}.ts. Additive and
 * idempotent — safe to run on every boot and on every schema revision.
 */
export async function ensureClanRoleSchema(): Promise<StartupTaskOutcome> {
  const statements = [
    `ALTER TABLE "players" ADD COLUMN IF NOT EXISTS "clan_role" text;`,
    `CREATE TABLE IF NOT EXISTS "coin_spends" (
       "id" serial PRIMARY KEY,
       "player_id" integer NOT NULL REFERENCES "players"("id") ON DELETE CASCADE,
       "item" text NOT NULL,
       "coins" integer NOT NULL,
       "created_at" timestamp NOT NULL DEFAULT now()
     );`,
    `CREATE TABLE IF NOT EXISTS "team_invites" (
       "id" serial PRIMARY KEY,
       "team_id" integer NOT NULL REFERENCES "teams"("id") ON DELETE CASCADE,
       "invited_player_id" integer NOT NULL REFERENCES "players"("id") ON DELETE CASCADE,
       "invited_by_id" integer REFERENCES "players"("id") ON DELETE SET NULL,
       "role" text NOT NULL DEFAULT 'player',
       "seasons" integer NOT NULL DEFAULT 1,
       "status" text NOT NULL DEFAULT 'pending',
       "message" text,
       "created_at" timestamp NOT NULL DEFAULT now(),
       "responded_at" timestamp
     );`,
    // At most ONE pending invitation per clan+player, so a President cannot spam
    // duplicates and an accept can never be applied twice.
    `CREATE UNIQUE INDEX IF NOT EXISTS "team_invites_pending_unique"
       ON "team_invites" ("team_id", "invited_player_id") WHERE "status" = 'pending';`,
    `CREATE INDEX IF NOT EXISTS "team_invites_player_idx"
       ON "team_invites" ("invited_player_id", "status");`,
  ];

  try {
    for (const sql of statements) {
      await pool.query(sql);
    }
    return { ok: true };
  } catch (err) {
    logger.warn({ err: describeDbError(err) }, "Could not ensure clan role schema");
    return { ok: false, error: err };
  }
}

/**
 * Paid clan-tournament registration: the entry fee on the tournament plus the
 * registration + audit tables. `registration_fee_cents = 0` keeps free entry.
 *
 * Mirrors lib/db/src/schema/clan_registrations.ts. Additive and idempotent.
 */
export async function ensureClanRegistrationSchema(): Promise<StartupTaskOutcome> {
  const statements = [
    `ALTER TABLE "tournaments" ADD COLUMN IF NOT EXISTS "registration_fee_cents" integer NOT NULL DEFAULT 0;`,
    `ALTER TABLE "tournaments" ADD COLUMN IF NOT EXISTS "evc_plus_number" text;`,
    `ALTER TABLE "tournaments" ADD COLUMN IF NOT EXISTS "evc_plus_account_name" text;`,
    `ALTER TABLE "tournaments" ADD COLUMN IF NOT EXISTS "evc_plus_amount_text" text;`,
    // The chosen playing line-up on a paid registration (see clan_registrations.ts).
    `ALTER TABLE "clan_tournament_registrations" ADD COLUMN IF NOT EXISTS "player_ids" integer[] NOT NULL DEFAULT '{}';`,
    `CREATE TABLE IF NOT EXISTS "clan_tournament_registrations" (
       "id" serial PRIMARY KEY,
       "tournament_id" integer NOT NULL REFERENCES "tournaments"("id") ON DELETE CASCADE,
       "team_id" integer NOT NULL REFERENCES "teams"("id") ON DELETE CASCADE,
       "requested_by_id" integer REFERENCES "players"("id") ON DELETE SET NULL,
       "method" text NOT NULL,
       "status" text NOT NULL DEFAULT 'awaiting_payment',
       "fee_cents" integer NOT NULL DEFAULT 0,
       "stripe_session_id" text,
       "payer_note" text,
       "reviewed_by_id" integer REFERENCES "players"("id") ON DELETE SET NULL,
       "reviewed_at" timestamp,
       "review_note" text,
       "created_at" timestamp NOT NULL DEFAULT now(),
       CONSTRAINT "clan_tournament_registrations_stripe_session_id_unique"
         UNIQUE ("stripe_session_id")
     );`,
    `CREATE INDEX IF NOT EXISTS "clan_registrations_tournament_idx"
       ON "clan_tournament_registrations" ("tournament_id", "status");`,
    `CREATE TABLE IF NOT EXISTS "clan_registration_logs" (
       "id" serial PRIMARY KEY,
       "registration_id" integer NOT NULL REFERENCES "clan_tournament_registrations"("id") ON DELETE CASCADE,
       "tournament_id" integer NOT NULL,
       "team_id" integer NOT NULL,
       "admin_id" integer REFERENCES "players"("id") ON DELETE SET NULL,
       "admin_name" text NOT NULL,
       "action" text NOT NULL,
       "note" text,
       "created_at" timestamp NOT NULL DEFAULT now()
     );`,
  ];

  try {
    for (const sql of statements) {
      await pool.query(sql);
    }
    return { ok: true };
  } catch (err) {
    logger.warn({ err: describeDbError(err) }, "Could not ensure clan registration schema");
    return { ok: false, error: err };
  }
}

/**
 * Waryaa Gaming donations (supporters) — the `donations` table plus the
 * `players.donor` / `players.donor_since` badge columns.
 *
 * Mirrors lib/db/src/schema/{donations,players}.ts. Additive and idempotent —
 * safe to run on every boot and on every schema revision.
 */
export async function ensureDonationsSchema(): Promise<StartupTaskOutcome> {
  const statements = [
    `ALTER TABLE "players" ADD COLUMN IF NOT EXISTS "donor" boolean NOT NULL DEFAULT false;`,
    `ALTER TABLE "players" ADD COLUMN IF NOT EXISTS "donor_since" timestamp;`,
    `CREATE TABLE IF NOT EXISTS "donations" (
       "id" serial PRIMARY KEY,
       "player_id" integer NOT NULL REFERENCES "players"("id") ON DELETE CASCADE,
       "method" text NOT NULL,
       "amount_cents" integer NOT NULL DEFAULT 0,
       "currency" text NOT NULL DEFAULT 'usd',
       "status" text NOT NULL DEFAULT 'awaiting_payment',
       "payer_name" text,
       "stripe_session_id" text UNIQUE,
       "note" text,
       "reviewed_by_id" integer REFERENCES "players"("id") ON DELETE SET NULL,
       "reviewed_at" timestamp,
       "paid_at" timestamp,
       "created_at" timestamp NOT NULL DEFAULT now()
     );`,
    `CREATE INDEX IF NOT EXISTS "donations_status_idx" ON "donations" ("status", "created_at");`,
    `CREATE INDEX IF NOT EXISTS "donations_player_idx" ON "donations" ("player_id");`,
  ];

  try {
    for (const sql of statements) {
      await pool.query(sql);
    }
    return { ok: true };
  } catch (err) {
    logger.warn({ err: describeDbError(err) }, "Could not ensure donations schema");
    return { ok: false, error: err };
  }
}

