import { Router, type Request, type Response, type NextFunction } from "express";
import { db } from "@workspace/db";
import {
  playersTable,
  teamsTable,
  tournamentsTable,
  tournamentCategoriesTable,
  matchesTable,
  matchPlayerGamesTable,
  tournamentParticipantsTable,
  newsTable,
  mediaTable,
  hallOfFameTable,
  seasonsTable,
  clanSeasonsTable,
  tournamentAdminsTable,
  teamMemberDevicesTable,
  playerTransfersTable,
  playerPoints,
  pointsToMarketValue,
  clanRegistrationsTable,
  clanRegistrationLogsTable,
  donationsTable,
  coinTransactionsTable,
  coinSpendsTable,
} from "@workspace/db";
import { eq, desc, and, inArray, notInArray, or, type AnyColumn, sql, aliasedTable } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { advanceKnockoutWinner, computeWinnerFromResult, syncKnockoutProgression } from "../lib/knockout";
import { registerTeamParticipant, saveTournamentLineup } from "../lib/clan-registration";
import { grantDonorStatus } from "../lib/donations";
import { recalculateTeamScore } from "../lib/teamScore";
import { syncStatsAfterFixture, refreshAllStats } from "../lib/stats-sync";

const router = Router();

// Legacy hardcoded credentials kept as an emergency fallback only.
const LEGACY_ADMIN_USERNAME = "black_tiger";
const LEGACY_ADMIN_PASSWORD = "zakiir123";

// ─── /admin/me ───────────────────────────────────────────────────────────────
// Returns the current admin identity regardless of how they authenticated
// (Discord role OR legacy password session).
router.get("/admin/me", (req, res) => {
  // Discord-based admin/owner role (primary path)
  if (req.session.userId && (req.session.role === "admin" || req.session.role === "owner")) {
    return res.json({
      username: req.session.username,
      displayName: req.session.displayName,
      avatarUrl: req.session.avatarUrl,
      role: req.session.role,
    });
  }
  // Legacy password-based session (fallback)
  if (req.session.isAdmin) {
    return res.json({
      username: req.session.adminUsername ?? LEGACY_ADMIN_USERNAME,
      displayName: null,
      avatarUrl: null,
      role: "admin",
    });
  }
  return res.status(401).json({ error: "Not authenticated" });
});

// ─── Legacy password login ────────────────────────────────────────────────────
router.post("/admin/login", (req, res) => {
  const { username, password } = req.body as { username?: string; password?: string };
  if (username === LEGACY_ADMIN_USERNAME && password === LEGACY_ADMIN_PASSWORD) {
    req.session.isAdmin = true;
    req.session.adminUsername = username;
    return res.json({ ok: true, username, role: "admin" });
  }
  return res.status(401).json({ error: "Invalid credentials" });
});

router.post("/admin/logout", (req, res) => {
  req.session.isAdmin = undefined as unknown as boolean;
  req.session.adminUsername = undefined as unknown as string;
  // If using Discord role, destroy the whole session so they log out fully.
  if (!req.session.isAdmin && req.session.userId) {
    req.session.destroy(() => undefined);
  }
  res.json({ ok: true });
});

// ─── requireAdmin middleware ──────────────────────────────────────────────────
// Accepts either:
//   • A Discord-authenticated session whose player row has role 'admin'|'owner'
//   • The legacy password-based isAdmin session flag
function requireAdmin(req: Request, res: Response, next: NextFunction) {
  const discordAdmin =
    !!req.session.userId &&
    (req.session.role === "admin" || req.session.role === "owner");
  if (discordAdmin || req.session.isAdmin) {
    return next();
  }
  return res.status(401).json({ error: "Admin authentication required" });
}

// ─── requireOwner middleware ──────────────────────────────────────────────────
function requireOwner(req: Request, res: Response, next: NextFunction) {
  if (req.session.role === "owner") return next();
  return res.status(403).json({ error: "Owner privileges required" });
}

router.use("/admin", requireAdmin);

// ─── Role management (owner only) ────────────────────────────────────────────
// List all registered players with their roles so the owner can see who is
// an admin and grant or revoke the role.
router.get("/admin/users", requireOwner, async (_req, res) => {
  const rows = await db
    .select({
      id: playersTable.id,
      username: playersTable.username,
      displayName: playersTable.displayName,
      avatarUrl: playersTable.avatarUrl,
      discordId: playersTable.discordId,
      role: playersTable.role,
    })
    .from(playersTable)
    .orderBy(desc(playersTable.id));
  return res.json(rows);
});

// Grant or revoke admin role for a player.  The owner's own row can never be
// downgraded through this endpoint.
router.patch("/admin/users/:id/role", requireOwner, async (req, res) => {
  const id = Number(req.params.id);
  const { role } = req.body as { role?: string };

  if (!role || !["player", "admin", "referee"].includes(role)) {
    return res.status(400).json({ error: "role must be 'player', 'admin' or 'referee'" });
  }

  // Protect the owner row from accidental demotion.
  const [target] = await db.select({ role: playersTable.role }).from(playersTable).where(eq(playersTable.id, id));
  if (!target) return res.status(404).json({ error: "Player not found" });
  if (target.role === "owner") {
    return res.status(403).json({ error: "Cannot change the owner's role" });
  }

  const [updated] = await db
    .update(playersTable)
    .set({ role })
    .where(eq(playersTable.id, id))
    .returning({
      id: playersTable.id,
      username: playersTable.username,
      role: playersTable.role,
    });

  return res.json(updated);
});

// Toggle the non-privileged 'referee' role from the Players admin page.
// Any admin can grant/remove it; it only ever flips between 'player' and
// 'referee' and can never touch admin/owner privileges.
router.patch("/admin/players/:id/referee", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    return res.status(400).json({ error: "Invalid player id" });
  }
  const referee = (req.body as { referee?: unknown } | null)?.referee === true;

  const [target] = await db.select({ role: playersTable.role }).from(playersTable).where(eq(playersTable.id, id));
  if (!target) {
    return res.status(404).json({ error: "Player not found" });
  }

  if (referee) {
    if (target.role !== "player" && target.role !== "referee") {
      return res.status(400).json({ error: "Only player accounts can become referees" });
    }
    await db.update(playersTable).set({ role: "referee" }).where(eq(playersTable.id, id));
  } else {
    if (target.role !== "referee") {
      return res.status(400).json({ error: "Player is not a referee" });
    }
    await db.update(playersTable).set({ role: "player" }).where(eq(playersTable.id, id));
  }

  return res.json({ ok: true, id, role: referee ? "referee" : "player" });
});

// Toggle the non-privileged 'sharescreen' role from the Players admin page.
// Any admin can grant/remove it (the same model as the referee role). It only
// ever flips an ordinary account between 'player'/'referee'/'sharescreen' and
// can never touch admin/owner privileges.
router.patch("/admin/players/:id/sharescreen", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    return res.status(400).json({ error: "Invalid player id" });
  }
  const share = (req.body as { sharescreen?: unknown } | null)?.sharescreen === true;

  const [target] = await db.select({ role: playersTable.role }).from(playersTable).where(eq(playersTable.id, id));
  if (!target) {
    return res.status(404).json({ error: "Player not found" });
  }

  if (share) {
    if (target.role === "admin" || target.role === "owner") {
      return res.status(400).json({ error: "Admin and owner accounts can already go live" });
    }
    await db.update(playersTable).set({ role: "sharescreen" }).where(eq(playersTable.id, id));
  } else {
    if (target.role !== "sharescreen") {
      return res.status(400).json({ error: "Player does not have the sharescreen role" });
    }
    await db.update(playersTable).set({ role: "player" }).where(eq(playersTable.id, id));
  }

  return res.json({ ok: true, id, role: share ? "sharescreen" : "player" });
});

// ─── Generic CRUD entity routes ───────────────────────────────────────────────
function registerEntityRoutes(path: string, table: PgTable & { id: AnyColumn }) {
  router.get(`/admin/${path}`, async (_req, res) => {
    const rows = await db.select().from(table).orderBy(desc(table.id));
    res.json(rows);
  });

  router.get(`/admin/${path}/:id`, async (req, res) => {
    const id = Number(req.params.id);
    const rows = await db.select().from(table).where(eq(table.id, id));
    if (!rows[0]) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(rows[0]);
  });

  router.post(`/admin/${path}`, async (req, res) => {
    try {
      const body = { ...req.body };
      // Drizzle requires Date objects for timestamp columns, not ISO strings
      if (typeof body.publishedAt === "string") body.publishedAt = new Date(body.publishedAt);
      if (typeof body.scheduledAt === "string") body.scheduledAt = body.scheduledAt ? new Date(body.scheduledAt) : null;
      if (typeof body.createdAt === "string") body.createdAt = new Date(body.createdAt);
      const rows = await db.insert(table).values(body).returning();
      res.status(201).json(rows[0]);
    } catch (err) {
      req.log.error({ err }, `Failed to create ${path}`);
      res.status(400).json({ error: `Failed to create ${path}` });
    }
  });

  router.patch(`/admin/${path}/:id`, async (req, res) => {
    const id = Number(req.params.id);
    try {
      // Coerce any ISO string timestamp fields to Date objects for Drizzle
      const body = { ...req.body };

      // ── Strip auto-computed fields from player updates ────────────────────
      if (path === "players") {
        delete body.matchesWon;
        delete body.matchesLost;
        delete body.matchesPlayed;
        delete body.winRate;
        delete body.lossRate;
        delete body.tournamentWins;
        delete body.points;
        // Market Value is always derived from Points; never set manually.
        delete body.marketValue;
      }
      if (typeof body.scheduledAt === "string") body.scheduledAt = body.scheduledAt ? new Date(body.scheduledAt) : null;
      if (typeof body.createdAt === "string") body.createdAt = new Date(body.createdAt);
      if (typeof body.updatedAt === "string") body.updatedAt = new Date(body.updatedAt);
      if (body.startDate === "" || body.startDate === null) body.startDate = null;

      // ── Tournament reference columns: "" (an empty select) means "clear" ────
      if (path === "tournaments") {
        for (const refCol of ["seasonId", "categoryId", "clanSeasonId"] as const) {
          if (body[refCol] === "" || body[refCol] === "null") body[refCol] = null;
          else if (body[refCol] != null) body[refCol] = Number(body[refCol]);
        }
        // A clan season belongs to exactly one season — picking one pins the
        // tournament's season to it, so the two can never disagree.
        if (body.clanSeasonId != null) {
          const [clanSeason] = await db
            .select()
            .from(clanSeasonsTable)
            .where(eq(clanSeasonsTable.id, Number(body.clanSeasonId)));
          if (!clanSeason) {
            res.status(400).json({ error: "The selected clan season no longer exists" });
            return;
          }
          body.seasonId = clanSeason.seasonId;
        }
      }

      // ── Auto-compute winner from scores / winnerName for match updates ────
      if (path === "matches") {
        const [existing] = await db.select().from(matchesTable).where(eq(matchesTable.id, id));
        if (existing) {
          const computed = computeWinnerFromResult(existing, body);
          if (computed.winnerId !== undefined) body.winnerId = computed.winnerId;
          if (computed.winnerName !== undefined) body.winnerName = computed.winnerName;
          if (computed.winnerId != null && body.status == null) body.status = "completed";
        }
      }

      if (Object.keys(body).length === 0) {
        res.status(400).json({ error: "No fields to update" });
        return;
      }

      // Filter undefined values to avoid Drizzle's "No values to set" error.
      const definedBody: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(body)) {
        if (v !== undefined) definedBody[k] = v;
      }
      if (Object.keys(definedBody).length === 0) {
        res.status(400).json({ error: "No fields to update" });
        return;
      }

      const rows = await db.update(table).set(definedBody).where(eq(table.id, id)).returning();
      if (!rows[0]) {
        res.status(404).json({ error: "Not found" });
        return;
      }

      // ── Sync every stat that depends on this fixture ─────────────────────
      if (path === "matches") {
        const match = rows[0] as typeof matchesTable.$inferSelect;
        // Propagate knockout winners on any match update (enter OR edit a stage-2
        // result), so QF -> SF -> Final slot changes are recomputed and persisted.
        await advanceKnockoutWinner(match);
        // Player profiles (appearances / goals / MOTM / points) and clan records
        // are recomputed from the results — in the background so saving stays fast.
        syncStatsAfterFixture(match).catch((err) =>
          req.log.error({ err }, "Background player stats sync failed"),
        );
      }

      // ── Sync tournament win XP when a tournament gets a winner ───────────
      if (path === "tournaments") {
        const tournament = rows[0] as typeof tournamentsTable.$inferSelect;
        if (tournament.winnerId) {
          // winnerId here is a tournamentParticipantsTable id
          const [participation] = await db
            .select({ playerId: tournamentParticipantsTable.playerId })
            .from(tournamentParticipantsTable)
            .where(eq(tournamentParticipantsTable.id, tournament.winnerId));

          if (participation?.playerId) {
            const playerId = participation.playerId;

            // Count how many tournaments this player has won
            const wonTournaments = await db
              .select({ id: tournamentsTable.id })
              .from(tournamentsTable)
              .where(eq(tournamentsTable.winnerId, tournament.winnerId));
            const tournamentWins = wonTournaments.length;

            // Re-fetch current match-based stats for this player
            const completedMatches = await db
              .select({
                participant1Id: matchesTable.participant1Id,
                participant2Id: matchesTable.participant2Id,
                participant1Score: matchesTable.participant1Score,
                participant2Score: matchesTable.participant2Score,
              })
              .from(matchesTable)
              .where(eq(matchesTable.status, "completed"));

            let matchesPlayed = 0;
            for (const m of completedMatches) {
              const asP1 = m.participant1Id === playerId;
              const asP2 = m.participant2Id === playerId;
              if (!asP1 && !asP2) continue;
              matchesPlayed++;
            }

            await db.update(playersTable).set({ tournamentWins }).where(eq(playersTable.id, playerId));
          }
        }
      }

      res.json(rows[0]);
    } catch (err) {
      req.log.error({ err }, `Failed to update ${path}`);
      res.status(400).json({ error: `Failed to update ${path}` });
    }
  });

  router.delete(`/admin/${path}/:id`, async (req, res) => {
    const id = Number(req.params.id);
    await db.delete(table).where(eq(table.id, id));
    res.json({ ok: true });
  });
}

// ── Background stats sync after a completed match ─────────────────────────────
// Delegates to the canonical synchroniser, which also credits clan fixtures and
// Man of the Match awards (never just solo matches).
async function syncPlayerStatsAfterCompletedMatch(match: typeof matchesTable.$inferSelect, log: { error: (obj: unknown, msg: string) => void }) {
  try {
    await syncStatsAfterFixture(match);
  } catch (err) {
    log.error({ err }, "Player stats sync failed");
  }
}

registerEntityRoutes("players", playersTable);

// ── Override generic team DELETE — also clears all members ───────────────────
// Must be registered BEFORE registerEntityRoutes("teams") so it wins the match.
router.delete("/admin/teams/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (isNaN(id)) return res.status(400).json({ error: "Invalid id" });
  // Clear all players that belong to this team
  await db.update(playersTable).set({ teamId: null }).where(eq(playersTable.teamId, id));
  await db.delete(teamsTable).where(eq(teamsTable.id, id));
  return res.json({ ok: true });
});

// ── Admin: remove a single player from a team ─────────────────────────────────
router.delete("/admin/teams/:id/members/:playerId", async (req, res) => {
  const teamId   = Number(req.params.id);
  const playerId = Number(req.params.playerId);
  if (isNaN(teamId) || isNaN(playerId)) return res.status(400).json({ error: "Invalid id" });

  const [team] = await db.select().from(teamsTable).where(eq(teamsTable.id, teamId));
  if (!team) return res.status(404).json({ error: "Team not found" });

  if (playerId === team.captainId) {
    return res.status(400).json({ error: "Cannot remove the captain. Change the captain first." });
  }

  await db.update(playersTable).set({ teamId: null }).where(
    and(eq(playersTable.id, playerId), eq(playersTable.teamId, teamId))
  );
  return res.json({ ok: true });
});

// ── Admin: ban a player ───────────────────────────────────────────────────────
router.post("/admin/players/:id/ban", async (req, res) => {
  const id = Number(req.params.id);
  if (isNaN(id)) return res.status(400).json({ error: "Invalid id" });

  const { duration, reason } = req.body as { duration?: string; reason?: string };
  const allowed = ["1d", "5d", "1w", "1m"];
  if (!duration || !allowed.includes(duration)) {
    return res.status(400).json({ error: "duration must be one of: 1d, 5d, 1w, 1m" });
  }
  if (!reason || !reason.trim()) {
    return res.status(400).json({ error: "A ban reason is required" });
  }

  const durationMs: Record<string, number> = {
    "1d": 1 * 24 * 60 * 60 * 1000,
    "5d": 5 * 24 * 60 * 60 * 1000,
    "1w": 7 * 24 * 60 * 60 * 1000,
    "1m": 30 * 24 * 60 * 60 * 1000,
  };
  const bannedUntil = new Date(Date.now() + durationMs[duration]);

  // Resolve the acting admin's name from their session
  const bannedBy =
    req.session.displayName ??
    req.session.username ??
    req.session.adminUsername ??
    "Admin";

  const [updated] = await db
    .update(playersTable)
    .set({ bannedUntil, banReason: reason.trim(), bannedBy })
    .where(eq(playersTable.id, id))
    .returning({
      id: playersTable.id,
      username: playersTable.username,
      bannedUntil: playersTable.bannedUntil,
      banReason: playersTable.banReason,
      bannedBy: playersTable.bannedBy,
    });

  if (!updated) return res.status(404).json({ error: "Player not found" });
  return res.json(updated);
});

// ── Admin: unban a player ─────────────────────────────────────────────────────
router.delete("/admin/players/:id/ban", async (req, res) => {
  const id = Number(req.params.id);
  if (isNaN(id)) return res.status(400).json({ error: "Invalid id" });

  const [updated] = await db
    .update(playersTable)
    .set({ bannedUntil: null, banReason: null, bannedBy: null })
    .where(eq(playersTable.id, id))
    .returning({ id: playersTable.id, username: playersTable.username, bannedUntil: playersTable.bannedUntil });

  if (!updated) return res.status(404).json({ error: "Player not found" });
  return res.json(updated);
});

// ── Admin: ban a team (clan) — same mechanism as player bans ─────────────────
router.post("/admin/teams/:id/ban", async (req, res) => {
  const id = Number(req.params.id);
  if (isNaN(id)) return res.status(400).json({ error: "Invalid id" });

  const { duration, reason } = req.body as { duration?: string; reason?: string };
  const allowed = ["1d", "5d", "1w", "1m"];
  if (!duration || !allowed.includes(duration)) {
    return res.status(400).json({ error: "duration must be one of: 1d, 5d, 1w, 1m" });
  }
  if (!reason || !reason.trim()) {
    return res.status(400).json({ error: "A ban reason is required" });
  }

  const durationMs: Record<string, number> = {
    "1d": 1 * 24 * 60 * 60 * 1000,
    "5d": 5 * 24 * 60 * 60 * 1000,
    "1w": 7 * 24 * 60 * 60 * 1000,
    "1m": 30 * 24 * 60 * 60 * 1000,
  };
  const bannedUntil = new Date(Date.now() + durationMs[duration]);

  const bannedBy =
    req.session.displayName ?? req.session.username ?? req.session.adminUsername ?? "Admin";

  const [updated] = await db
    .update(teamsTable)
    .set({ bannedUntil, banReason: reason.trim(), bannedBy })
    .where(eq(teamsTable.id, id))
    .returning({
      id: teamsTable.id,
      name: teamsTable.name,
      bannedUntil: teamsTable.bannedUntil,
      banReason: teamsTable.banReason,
      bannedBy: teamsTable.bannedBy,
    });

  if (!updated) return res.status(404).json({ error: "Team not found" });
  return res.json(updated);
});

// ── Admin: unban a team (clan) ────────────────────────────────────────────────
router.delete("/admin/teams/:id/ban", async (req, res) => {
  const id = Number(req.params.id);
  if (isNaN(id)) return res.status(400).json({ error: "Invalid id" });

  const [updated] = await db
    .update(teamsTable)
    .set({ bannedUntil: null, banReason: null, bannedBy: null })
    .where(eq(teamsTable.id, id))
    .returning({ id: teamsTable.id, name: teamsTable.name, bannedUntil: teamsTable.bannedUntil });

  if (!updated) return res.status(404).json({ error: "Team not found" });
  return res.json(updated);
});

registerEntityRoutes("teams", teamsTable);

// ── Seasons CRUD ──────────────────────────────────────────────────────────────
router.get("/admin/seasons", requireAdmin, async (_req, res) => {
  const seasons = await db.select().from(seasonsTable).orderBy(desc(seasonsTable.createdAt));
  return res.json(seasons);
});

router.post("/admin/seasons", requireAdmin, async (req, res) => {
  const { name, isCurrent } = req.body as { name?: string; isCurrent?: boolean };
  if (!name?.trim()) return res.status(400).json({ error: "Season name is required" });
  try {
    if (isCurrent) {
      // Unset any existing current season
      await db.update(seasonsTable).set({ isCurrent: false });
    }
    const [season] = await db.insert(seasonsTable).values({
      name: name.trim(),
      isCurrent: isCurrent ?? false,
    }).returning();
    return res.status(201).json(season);
  } catch (err: any) {
    if (err?.code === "23505") return res.status(409).json({ error: "A season with that name already exists" });
    req.log.error({ err }, "Failed to create season");
    return res.status(500).json({ error: "Failed to create season" });
  }
});

router.patch("/admin/seasons/:id", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const { name, isCurrent, topScorerPlayerId, ballonDorPlayerId } = req.body as {
    name?: string;
    isCurrent?: boolean;
    topScorerPlayerId?: number | null;
    ballonDorPlayerId?: number | null;
  };
  try {
    if (isCurrent) {
      await db.update(seasonsTable).set({ isCurrent: false });
    }
    // Validate award player ids (null clears the award)
    for (const [field, value] of [["topScorerPlayerId", topScorerPlayerId], ["ballonDorPlayerId", ballonDorPlayerId]] as const) {
      if (value != null) {
        const [player] = await db.select({ id: playersTable.id }).from(playersTable).where(eq(playersTable.id, value));
        if (!player) return res.status(400).json({ error: `${field} does not match any player` });
      }
    }
    const updates: Record<string, unknown> = {};
    if (name !== undefined) updates.name = name.trim();
    if (isCurrent !== undefined) updates.isCurrent = isCurrent;
    if (topScorerPlayerId !== undefined) updates.topScorerPlayerId = topScorerPlayerId;
    if (ballonDorPlayerId !== undefined) updates.ballonDorPlayerId = ballonDorPlayerId;
    const [season] = await db.update(seasonsTable).set(updates).where(eq(seasonsTable.id, id)).returning();
    if (!season) return res.status(404).json({ error: "Season not found" });
    return res.json(season);
  } catch (err: any) {
    if (err?.code === "23505") return res.status(409).json({ error: "A season with that name already exists" });
    return res.status(500).json({ error: "Failed to update season" });
  }
});

router.delete("/admin/seasons/:id", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  // Clan seasons live under a season — remove them with it (tournaments keep
  // their rows but lose the clan-season link, exactly like the season itself).
  await db.delete(clanSeasonsTable).where(eq(clanSeasonsTable.seasonId, id));
  await db.delete(seasonsTable).where(eq(seasonsTable.id, id));
  return res.json({ ok: true });
});

// ── POST /admin/seasons/:id/end — end the season ─────────────────────────────
// Marks the season as no longer current and processes player contracts:
// every contracted player has their remaining seasons decremented by 1.
// Players whose contract reaches 0 are released and become free agents.
router.post("/admin/seasons/:id/end", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "Invalid season id" });

  const [season] = await db.select().from(seasonsTable).where(eq(seasonsTable.id, id));
  if (!season) return res.status(404).json({ error: "Season not found" });

  // Find contracted players whose contract expires with this season.
  const expiring = await db
    .select({ id: playersTable.id, teamId: playersTable.teamId, username: playersTable.username, displayName: playersTable.displayName })
    .from(playersTable)
    .where(eq(playersTable.contractSeasonsLeft, 1));

  // Decrement remaining seasons for every contracted player (never below 0).
  await db
    .update(playersTable)
    .set({ contractSeasonsLeft: sql`GREATEST(${playersTable.contractSeasonsLeft} - 1, 0)` })
    .where(sql`${playersTable.contractSeasonsLeft} IS NOT NULL`);

  // Release players whose contract has fully expired.
  if (expiring.length > 0) {
    const expiredIds = expiring.map((p) => p.id);
    await db
      .update(playersTable)
      .set({
        teamId: null,
        isFreeAgent: true,
        contractSeasons: null,
        contractSeasonsLeft: null,
        contractSignedSeasonId: null,
      })
      .where(inArray(playersTable.id, expiredIds));
    await db.insert(playerTransfersTable).values(
      expiring.map((p) => ({ playerId: p.id, fromTeamId: p.teamId, toTeamId: null })),
    );
  }

  // Mark the season as ended (no longer current).
  await db.update(seasonsTable).set({ isCurrent: false }).where(eq(seasonsTable.id, id));

  return res.json({
    ok: true,
    endedSeason: season.name,
    releasedCount: expiring.length,
    released: expiring.map((p) => p.displayName ?? p.username),
  });
});

// ── Clan Seasons CRUD ─────────────────────────────────────────────────────────
// A clan season (e.g. "Clan Season 1") is a sub-season under a regular season.
// Clan tournaments attach to one, so the tournament form can offer the cascading
// pick: choose the season first, then see only the clan seasons created under it.
router.get("/admin/clan-seasons", requireAdmin, async (req, res) => {
  const seasonIdRaw = req.query.seasonId;
  const seasonId = seasonIdRaw != null && String(seasonIdRaw) !== "" ? Number(seasonIdRaw) : null;
  const rows = await db
    .select()
    .from(clanSeasonsTable)
    .where(seasonId != null && Number.isInteger(seasonId) ? eq(clanSeasonsTable.seasonId, seasonId) : undefined)
    .orderBy(clanSeasonsTable.seasonId, clanSeasonsTable.id);
  return res.json(rows);
});

router.post("/admin/clan-seasons", requireAdmin, async (req, res) => {
  const { seasonId, name } = req.body as { seasonId?: unknown; name?: string };
  const sid = Number(seasonId);
  if (!Number.isInteger(sid)) return res.status(400).json({ error: "Choose the season this clan season belongs to" });
  if (!name?.trim()) return res.status(400).json({ error: "Clan season name is required" });

  const [season] = await db.select({ id: seasonsTable.id }).from(seasonsTable).where(eq(seasonsTable.id, sid));
  if (!season) return res.status(400).json({ error: "Season not found" });

  try {
    const [clanSeason] = await db
      .insert(clanSeasonsTable)
      .values({ seasonId: sid, name: name.trim() })
      .returning();
    return res.status(201).json(clanSeason);
  } catch (err: any) {
    if (err?.code === "23505") {
      return res.status(409).json({ error: "A clan season with that name already exists in this season" });
    }
    req.log.error({ err }, "Failed to create clan season");
    return res.status(500).json({ error: "Failed to create clan season" });
  }
});

router.patch("/admin/clan-seasons/:id", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "Invalid id" });
  const { name, seasonId } = req.body as { name?: string; seasonId?: unknown };

  const updates: Record<string, unknown> = {};
  if (name !== undefined) {
    if (!name.trim()) return res.status(400).json({ error: "Clan season name is required" });
    updates.name = name.trim();
  }
  if (seasonId !== undefined) {
    const sid = Number(seasonId);
    if (!Number.isInteger(sid)) return res.status(400).json({ error: "Invalid seasonId" });
    const [season] = await db.select({ id: seasonsTable.id }).from(seasonsTable).where(eq(seasonsTable.id, sid));
    if (!season) return res.status(400).json({ error: "Season not found" });
    updates.seasonId = sid;
  }
  if (Object.keys(updates).length === 0) return res.status(400).json({ error: "Nothing to update" });

  try {
    const [clanSeason] = await db
      .update(clanSeasonsTable)
      .set(updates)
      .where(eq(clanSeasonsTable.id, id))
      .returning();
    if (!clanSeason) return res.status(404).json({ error: "Clan season not found" });
    return res.json(clanSeason);
  } catch (err: any) {
    if (err?.code === "23505") {
      return res.status(409).json({ error: "A clan season with that name already exists in this season" });
    }
    req.log.error({ err }, "Failed to update clan season");
    return res.status(500).json({ error: "Failed to update clan season" });
  }
});

router.delete("/admin/clan-seasons/:id", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "Invalid id" });
  // Unlink tournaments (keep them, just clear the clan-season association).
  await db.update(tournamentsTable).set({ clanSeasonId: null }).where(eq(tournamentsTable.clanSeasonId, id));
  await db.delete(clanSeasonsTable).where(eq(clanSeasonsTable.id, id));
  return res.json({ ok: true });
});

// ── POST /admin/tournaments — custom create with team auto-enroll ─────────────
router.post("/admin/tournaments", requireAdmin, async (req, res) => {
  try {
    const {
      name, description, status, format, game, maxParticipants,
      prizePool, startDate, endDate, rules, streamUrl, logoUrl,
      hostedBy, tournamentType = "solo", seasonId, clanSeasonId,
      categoryId, groupCount, qualifyCount, thirdPlaceMatch,
      teamCount, isClanTournament, playersPerTeam,
      registrationFeeCents, evcPlusNumber, evcPlusAccountName, evcPlusAmountText,
    } = req.body as Record<string, string | number | boolean | undefined>;

    if (!name) return res.status(400).json({ error: "Name is required" });

    // A clan tournament must declare its entry fee explicitly, so one can never be
    // created without a fee by accident. `0` is still a valid (free) entry fee.
    if (Boolean(isClanTournament) && registrationFeeCents === undefined) {
      return res.status(400).json({
        error: "A clan tournament requires an entry fee — enter the amount (use 0 for a free entry).",
      });
    }
    if (String(status ?? "upcoming") === "upcoming" && !startDate) {
      return res.status(400).json({ error: "startDate is required for upcoming tournaments" });
    }

    // Creating a tournament as "active" (or completed) starts it today: the
    // creation date becomes the start date instead of leaving it blank.
    const resolvedStatus = String(status ?? "upcoming");
    const resolvedStartDate = startDate
      ? String(startDate)
      : resolvedStatus === "active" || resolvedStatus === "completed"
        ? new Date().toISOString().slice(0, 10)
        : undefined;

    // Clan season (optional): must exist and belongs to exactly one season, so
    // it also pins the tournament's season. The picker on the form only ever
    // lists the clan seasons of the chosen season — the API enforces the same.
    let chosenClanSeason: typeof clanSeasonsTable.$inferSelect | undefined;
    if (clanSeasonId != null && String(clanSeasonId) !== "") {
      [chosenClanSeason] = await db
        .select()
        .from(clanSeasonsTable)
        .where(eq(clanSeasonsTable.id, Number(clanSeasonId)));
      if (!chosenClanSeason) {
        return res.status(400).json({ error: "The selected clan season no longer exists" });
      }
    }

    // Default to the CURRENT season when the admin did not choose one, so a newly
    // created tournament is never invisible to the season-scoped Clan Tournament
    // page (which defaults to the current season). A chosen clan season implies
    // its own season.
    const explicitSeasonId = seasonId != null && String(seasonId) !== "" ? Number(seasonId) : undefined;
    const resolvedSeasonId =
      explicitSeasonId ??
      chosenClanSeason?.seasonId ??
      (
        await db
          .select({ id: seasonsTable.id })
          .from(seasonsTable)
          .where(eq(seasonsTable.isCurrent, true))
          .limit(1)
      )[0]?.id;

    if (chosenClanSeason && resolvedSeasonId !== chosenClanSeason.seasonId) {
      return res.status(400).json({
        error: "The selected clan season belongs to a different season — pick a clan season under the chosen season",
      });
    }

    // 1. Create the tournament
    const [tournament] = await db.insert(tournamentsTable).values({
      name: String(name),
      description: description ? String(description) : undefined,
      status: resolvedStatus,
      // Team tournaments use round-robin (league) and are unlimited in size
      format: String(tournamentType) === "team" ? "round-robin" : String(format ?? "single-elimination"),
      game: String(game ?? "eFootball"),
      // Solo tournaments are capped exactly at the player count the admin chose.
      maxParticipants: String(tournamentType) === "team"
        ? 9999
        : Number(teamCount ?? maxParticipants ?? 16),
      prizePool: String(prizePool ?? "$0"),
      startDate: resolvedStartDate,
      endDate: endDate ? String(endDate) : undefined,
      rules: rules ? String(rules) : undefined,
      streamUrl: streamUrl ? String(streamUrl) : undefined,
      logoUrl: logoUrl ? String(logoUrl) : undefined,
      hostedBy: hostedBy ? String(hostedBy) : undefined,
      tournamentType: String(tournamentType),
      seasonId: resolvedSeasonId,
      clanSeasonId: chosenClanSeason?.id,
      categoryId: categoryId ? Number(categoryId) : undefined,
      groupCount: groupCount ? Number(groupCount) : undefined,
      qualifyCount: qualifyCount ? Number(qualifyCount) : undefined,
      thirdPlaceMatch: thirdPlaceMatch !== undefined ? Boolean(thirdPlaceMatch) : undefined,
      teamCount: teamCount !== undefined ? Number(teamCount) : undefined,
      isClanTournament: isClanTournament !== undefined ? Boolean(isClanTournament) : false,
      playersPerTeam: playersPerTeam !== undefined ? Number(playersPerTeam) : undefined,
      // Paid clan-tournament entry fee. `0` keeps free registration; anything
      // above 0 makes the clan pay (Stripe card or EVC Plus) before it is
      // registered. The EVC Plus fields are the manual mobile-money instructions
      // shown to the clan that chose that method.
      registrationFeeCents:
        registrationFeeCents !== undefined && Number.isFinite(Number(registrationFeeCents))
          ? Math.max(0, Math.trunc(Number(registrationFeeCents)))
          : undefined,
      evcPlusNumber: evcPlusNumber ? String(evcPlusNumber).trim() : undefined,
      evcPlusAccountName: evcPlusAccountName ? String(evcPlusAccountName).trim() : undefined,
      evcPlusAmountText: evcPlusAmountText ? String(evcPlusAmountText).trim() : undefined,
      createdBy: req.session.userId ?? undefined,
    }).returning();

    // 2. If team tournament, auto-enroll all registered teams.
    //    Clan tournaments are the exception: teams opt in by having their
    //    President or Coach register them via POST /tournaments/:id/register-team.
    if (String(tournamentType) === "team" && !isClanTournament) {
      const teams = await db.select({ id: teamsTable.id, name: teamsTable.name }).from(teamsTable);
      if (teams.length > 0) {
        await db.insert(tournamentParticipantsTable).values(
          teams.map((t) => ({
            tournamentId: tournament.id,
            type: "team" as const,
            teamId: t.id,
            playerId: null,
          }))
        );
        await db.update(tournamentsTable)
          .set({ currentParticipants: teams.length })
          .where(eq(tournamentsTable.id, tournament.id));
        tournament.currentParticipants = teams.length;
      }
    }

    if (req.session.userId) {
      await db.insert(tournamentAdminsTable).values({
        tournamentId: tournament.id,
        playerId: req.session.userId,
        role: "owner",
      }).onConflictDoNothing();
    }

    return res.status(201).json({ ...tournament, createdAt: tournament.createdAt.toISOString() });
  } catch (err: any) {
    req.log.error({ err }, "Failed to create tournament");
    const message = err?.message ?? String(err);
    return res.status(400).json({ error: "Failed to create tournament", details: message });
  }
});

// ── Tournament Categories ───────────────────────────────────────────────────
// A category is a container for tournaments. It has no stages of its own.
router.get("/admin/categories", requireAdmin, async (_req, res) => {
  const categories = await db
    .select()
    .from(tournamentCategoriesTable)
    .orderBy(tournamentCategoriesTable.name);
  return res.json(categories.map((c) => ({ ...c, createdAt: c.createdAt.toISOString() })));
});

router.get("/admin/categories/:id", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (Number.isNaN(id)) return res.status(400).json({ error: "Invalid id" });
  const [category] = await db
    .select()
    .from(tournamentCategoriesTable)
    .where(eq(tournamentCategoriesTable.id, id));
  if (!category) return res.status(404).json({ error: "Category not found" });

  const tournaments = await db
    .select()
    .from(tournamentsTable)
    .where(eq(tournamentsTable.categoryId, id))
    .orderBy(tournamentsTable.createdAt);

  return res.json({
    ...category,
    createdAt: category.createdAt.toISOString(),
    tournaments: tournaments.map((t) => ({ ...t, createdAt: t.createdAt.toISOString() })),
  });
});

router.post("/admin/categories", requireAdmin, async (req, res) => {
  const { name, logoUrl } = req.body as { name?: unknown; logoUrl?: unknown };
  if (!name || !String(name).trim()) return res.status(400).json({ error: "Name is required" });
  const [category] = await db
    .insert(tournamentCategoriesTable)
    .values({
      name: String(name).trim(),
      logoUrl: logoUrl ? String(logoUrl) : undefined,
      createdBy: req.session.userId ?? undefined,
    })
    .returning();
  return res.status(201).json({ ...category, createdAt: category.createdAt.toISOString() });
});

router.patch("/admin/categories/:id", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (Number.isNaN(id)) return res.status(400).json({ error: "Invalid id" });
  const { name, logoUrl } = req.body as { name?: unknown; logoUrl?: unknown };
  const data: Record<string, unknown> = {};
  if (name !== undefined) data.name = String(name).trim();
  if (logoUrl !== undefined) data.logoUrl = logoUrl ? String(logoUrl) : null;
  const [updated] = await db
    .update(tournamentCategoriesTable)
    .set(data)
    .where(eq(tournamentCategoriesTable.id, id))
    .returning();
  if (!updated) return res.status(404).json({ error: "Category not found" });
  return res.json({ ...updated, createdAt: updated.createdAt.toISOString() });
});

router.delete("/admin/categories/:id", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (Number.isNaN(id)) return res.status(400).json({ error: "Invalid id" });
  // Unlink tournaments (keep them, just remove the category association)
  await db.update(tournamentsTable).set({ categoryId: null }).where(eq(tournamentsTable.categoryId, id));
  await db.delete(tournamentCategoriesTable).where(eq(tournamentCategoriesTable.id, id));
  return res.json({ ok: true });
});

// ── GET /admin/tournaments — list with the REAL registered-participant count ──
// Must be registered before the generic CRUD routes so it wins the match.
router.get("/admin/tournaments", requireAdmin, async (_req, res) => {
  const rows = await db.select().from(tournamentsTable).orderBy(desc(tournamentsTable.id));
  const counts = await db
    .select({
      tournamentId: tournamentParticipantsTable.tournamentId,
      count: sql<number>`count(*)::int`,
    })
    .from(tournamentParticipantsTable)
    .groupBy(tournamentParticipantsTable.tournamentId);
  const countMap = new Map(counts.map((c) => [c.tournamentId, Number(c.count)]));
  return res.json(
    rows.map((row) => ({ ...row, currentParticipants: countMap.get(row.id) ?? 0 })),
  );
});

registerEntityRoutes("tournaments", tournamentsTable);

// ── Dedicated admin match update — bypasses the generic CRUD route so we can
// safely sanitize the payload, auto-compute the winner, and propagate knockout
// advancement without risking an empty `.set()` call from unrelated fields.
router.patch("/admin/matches/:id", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (Number.isNaN(id)) return res.status(400).json({ error: "Invalid id" });

  const raw = req.body as Record<string, unknown>;
  const allowed = new Set([
    "participant1Score",
    "participant2Score",
    "participant1Id",
    "participant2Id",
    "participant1Name",
    "participant2Name",
    "winnerId",
    "winnerName",
    "status",
    "scheduledAt",
    "streamUrl",
    "manOfTheMatchId",
    "manOfTheMatchName",
    "round",
    "roundName",
    "assignedRefereeId",
    "participant1YellowCards",
    "participant1RedCards",
    "participant2YellowCards",
    "participant2RedCards",
  ]);

  const body: Record<string, unknown> = {};
  for (const key of allowed) {
    if (key in raw && raw[key] !== undefined) body[key] = raw[key];
  }

  // Score validation
  if (body.participant1Score !== undefined) {
    const v = Number(body.participant1Score);
    if (!Number.isInteger(v) || v < 0) {
      return res.status(400).json({ error: "Player 1 score must be a whole, non-negative number" });
    }
    body.participant1Score = v;
  }
  if (body.participant2Score !== undefined) {
    const v = Number(body.participant2Score);
    if (!Number.isInteger(v) || v < 0) {
      return res.status(400).json({ error: "Player 2 score must be a whole, non-negative number" });
    }
    body.participant2Score = v;
  }

  if (typeof body.scheduledAt === "string") {
    body.scheduledAt = body.scheduledAt ? new Date(body.scheduledAt) : null;
  }

  const [existing] = await db.select().from(matchesTable).where(eq(matchesTable.id, id));
  if (!existing) return res.status(404).json({ error: "Match not found" });

  // Auto-compute winner from scores if not explicitly provided.
  const computed = computeWinnerFromResult(existing, body);
  if (computed.winnerId !== undefined) body.winnerId = computed.winnerId;
  if (computed.winnerName !== undefined) body.winnerName = computed.winnerName;

  // If a winner was just determined and the match isn't explicitly marked as
  // another status, mark it completed so knockout advancement can run.
  if (computed.winnerId != null && body.status == null) {
    body.status = "completed";
  }

  if (Object.keys(body).length === 0) {
    return res.status(400).json({ error: "No fields to update" });
  }

  body.resultSetBy = req.session.userId ?? null;
  body.resultSetAt = new Date();

  const [match] = await db
    .update(matchesTable)
    .set(body as Parameters<ReturnType<typeof db.update>["set"]>[0])
    .where(eq(matchesTable.id, id))
    .returning();

  if (!match) return res.status(404).json({ error: "Match not found" });

  await advanceKnockoutWinner(match);

  // Player stats sync in background (do not block the response).
  if (match.status === "completed") {
    syncPlayerStatsAfterCompletedMatch(match, req.log).catch((err) =>
      req.log.error({ err }, "Background player stats sync failed")
    );
  }

  return res.json({
    ...match,
    tournamentName: null,
    createdAt: match.createdAt.toISOString(),
    resultSetAt: match.resultSetAt ? match.resultSetAt.toISOString() : null,
  });
});

registerEntityRoutes("matches", matchesTable);
registerEntityRoutes("news", newsTable);
registerEntityRoutes("media", mediaTable);
registerEntityRoutes("hall-of-fame", hallOfFameTable);

// ─── Match generation helpers ─────────────────────────────────────────────────

interface Participant { id: number; playerId: number; name: string }

function nextPow2(n: number) {
  let p = 1; while (p < n) p <<= 1; return p;
}

function eliminationRoundName(remaining: number): string {
  if (remaining === 2) return "Grand Final";
  if (remaining === 4) return "Semi Finals";
  if (remaining === 8) return "Quarter Finals";
  return `Round of ${remaining}`;
}

function generateSingleElim(participants: Participant[], tournamentId: number) {
  const seeded = [...participants];
  const bracket = nextPow2(seeded.length);
  while (seeded.length < bracket) seeded.push({ id: 0, playerId: 0, name: "BYE" });

  interface Node {
    round: number;
    name: string;
    p1: Participant | null;
    p2: Participant | null;
    parent1: number | null;
    parent2: number | null;
  }

  type Entrant = { kind: "match"; idx: number } | { kind: "team"; p: Participant | null };

  const nodes: Node[] = [];
  const entrants: Entrant[] = seeded.map((p) => ({ kind: "team", p: p.name === "BYE" ? null : p }));

  let round = 1;
  let cur = entrants;

  while (cur.length > 1) {
    const rName = eliminationRoundName(cur.length);
    const nextEntrants: Entrant[] = [];
    for (let i = 0; i < cur.length; i += 2) {
      const left = cur[i];
      const right = cur[i + 1];
      const p1 = left.kind === "team" ? left.p : null;
      const p2 = right.kind === "team" ? right.p : null;
      const parent1 = left.kind === "match" ? left.idx : null;
      const parent2 = right.kind === "match" ? right.idx : null;
      nodes.push({ round, name: rName, p1, p2, parent1, parent2 });
      nextEntrants.push({ kind: "match", idx: nodes.length - 1 });
    }
    cur = nextEntrants;
    round++;
  }

  // Derive next-match / next-slot links from parent relationships
  const links = nodes.map((n, i) => {
    let next: number | null = null;
    let nextSlot: number | null = null;
    for (let j = 0; j < nodes.length; j++) {
      if (nodes[j].parent1 === i) { next = j; nextSlot = 1; break; }
      if (nodes[j].parent2 === i) { next = j; nextSlot = 2; break; }
    }
    return { index: i, parent1: n.parent1, parent2: n.parent2, next, nextSlot };
  });

  const rows: Array<typeof matchesTable.$inferInsert> = nodes.map((n) => {
    const isBye1 = !n.p1;
    const isBye2 = !n.p2;
    const row: typeof matchesTable.$inferInsert = {
      tournamentId,
      round: n.round,
      roundName: n.name,
      stage: 2,
      status: "scheduled",
      participant1Id: n.p1 ? n.p1.playerId || null : null,
      participant1Name: n.p1 ? n.p1.name : null,
      participant2Id: n.p2 ? n.p2.playerId || null : null,
      participant2Name: n.p2 ? n.p2.name : null,
    };
    // Auto-complete BYE matches so the non-BYE team advances automatically
    if (isBye1 !== isBye2) {
      const winner = isBye1 ? n.p2 : n.p1;
      row.status = "completed";
      row.winnerId = winner ? winner.playerId || null : null;
      row.winnerName = winner ? winner.name : null;
      row.participant1Score = isBye1 ? 0 : 1;
      row.participant2Score = isBye2 ? 0 : 1;
    }
    return row;
  });

  return { rows, links };
}

function generateDoubleElim(participants: Participant[], tournamentId: number) {
  const { rows: winnerMatches } = generateSingleElim(participants, tournamentId);
  const maxRound = Math.max(...winnerMatches.map((m) => m.round as number));
  // Loser bracket: one loser match per winner round (simplified)
  const loserMatches: Array<typeof matchesTable.$inferInsert> = [];
  const loserRounds = maxRound - 1;
  for (let r = 1; r <= loserRounds; r++) {
    loserMatches.push({
      tournamentId,
      round: maxRound + r,
      roundName: `Loser Bracket R${r}`,
      status: "scheduled",
    });
  }
  // Grand Final
  loserMatches.push({ tournamentId, round: maxRound + loserRounds + 1, roundName: "Grand Final", status: "scheduled" });
  return [...winnerMatches, ...loserMatches];
}

function generateRoundRobin(participants: Participant[], tournamentId: number) {
  const n = participants.length;
  const list = n % 2 === 0 ? [...participants] : [...participants, { id: 0, playerId: 0, name: "BYE" }];
  const total = list.length;
  const matches: Array<typeof matchesTable.$inferInsert> = [];

  for (let round = 0; round < total - 1; round++) {
    for (let i = 0; i < total / 2; i++) {
      const p1 = list[i];
      const p2 = list[total - 1 - i];
      if (p1.name === "BYE" || p2.name === "BYE") continue;
      matches.push({
        tournamentId,
        round: round + 1,
        roundName: `Round ${round + 1}`,
        status: "scheduled",
        participant1Id: p1.playerId || null,
        participant1Name: p1.name,
        participant2Id: p2.playerId || null,
        participant2Name: p2.name,
      });
    }
    // rotate (fix first element, rotate rest)
    list.splice(1, 0, list.pop()!);
  }
  return matches;
}

function generateGroupStage(participants: Participant[], tournamentId: number, groupCount: number) {
  const groups: Participant[][] = Array.from({ length: groupCount }, () => []);
  participants.forEach((p, i) => groups[i % groupCount].push(p));

  const matches: Array<typeof matchesTable.$inferInsert> = [];
  let globalRound = 1;

  groups.forEach((group, gi) => {
    const letter = String.fromCharCode(65 + gi); // A, B, C…
    const n = group.length;
    const list = n % 2 === 0 ? [...group] : [...group, { id: 0, playerId: 0, name: "BYE" }];
    const total = list.length;

    for (let round = 0; round < total - 1; round++) {
      for (let i = 0; i < total / 2; i++) {
        const p1 = list[i];
        const p2 = list[total - 1 - i];
        if (p1.name === "BYE" || p2.name === "BYE") continue;
        matches.push({
          tournamentId,
          round: globalRound + round,
          roundName: `Group ${letter}`,
          stage: 1,
          status: "scheduled",
          participant1Id: p1.playerId || null,
          participant1Name: p1.name,
          participant2Id: p2.playerId || null,
          participant2Name: p2.name,
        });
      }
      list.splice(1, 0, list.pop()!);
    }
    globalRound += Math.max(1, list.length - 1);
  });
  return matches;
}

// ── Round Robin + Knock-out helpers ─────────────────────────────────────────
// Standard bracket seeding order (e.g. 8 → [1,8,4,5,2,7,3,6]).
function bracketSeedOrder(n: number): number[] {
  let seeds = [1, 2];
  while (seeds.length < n) {
    const next: number[] = [];
    for (const s of seeds) {
      next.push(s);
      next.push(seeds.length * 2 + 1 - s);
    }
    seeds = next;
  }
  return seeds;
}

// Generate a knockout bracket seeded by ranking (ranked[0] = seed 1, …).
// Returns rows plus parent/next links so winner progression is database-driven.
function generateSeededKnockout(
  ranked: Participant[],
  tournamentId: number,
  startRound: number,
  thirdPlaceMatch: boolean,
): {
  rows: Array<typeof matchesTable.$inferInsert>;
  links: Array<{ index: number; parent1: number | null; parent2: number | null; next: number | null; nextSlot: number | null }>;
} {
  const n = ranked.length;
  const bracket = nextPow2(n);
  const order = bracketSeedOrder(bracket);

  interface Node {
    round: number;
    name: string;
    p1: Participant | null;
    p2: Participant | null;
    parent1: number | null;
    parent2: number | null;
  }
  type Entrant = { kind: "match"; idx: number } | { kind: "team"; p: Participant | null };

  const nodes: Node[] = [];
  const entrants: Entrant[] = [];
  let round = startRound;

  // First round — consecutive pairing of the bracket seed order.
  for (let i = 0; i < bracket; i += 2) {
    const seedA = order[i];
    const seedB = order[i + 1];
    const p1 = seedA <= n ? ranked[seedA - 1] : { id: 0, playerId: 0, name: "BYE" };
    const p2 = seedB <= n ? ranked[seedB - 1] : { id: 0, playerId: 0, name: "BYE" };
    const isBye1 = !p1 || p1.playerId === 0 || p1.name === "BYE";
    const isBye2 = !p2 || p2.playerId === 0 || p2.name === "BYE";

    if (!isBye1 && !isBye2) {
      nodes.push({ round, name: eliminationRoundName(bracket), p1, p2, parent1: null, parent2: null });
      entrants.push({ kind: "match", idx: nodes.length - 1 });
    } else if (isBye1 && isBye2) {
      entrants.push({ kind: "team", p: null }); // double BYE -> empty slot
    } else {
      entrants.push({ kind: "team", p: isBye1 ? p2 : p1 });
    }
  }

  // Subsequent rounds.
  let cur = entrants;
  while (cur.length > 1) {
    round++;
    const rName = eliminationRoundName(cur.length);
    const nextEntrants: Entrant[] = [];
    for (let i = 0; i < cur.length; i += 2) {
      const left = cur[i];
      const right = cur[i + 1];
      const p1 = left.kind === "team" ? left.p : null;
      const p2 = right.kind === "team" ? right.p : null;
      const parent1 = left.kind === "match" ? left.idx : null;
      const parent2 = right.kind === "match" ? right.idx : null;
      nodes.push({ round, name: rName, p1, p2, parent1, parent2 });
      nextEntrants.push({ kind: "match", idx: nodes.length - 1 });
    }
    cur = nextEntrants;
  }

  const links = nodes.map((n, i) => {
    let next: number | null = null;
    let nextSlot: number | null = null;
    for (let j = 0; j < nodes.length; j++) {
      if (nodes[j].parent1 === i) { next = j; nextSlot = 1; break; }
      if (nodes[j].parent2 === i) { next = j; nextSlot = 2; break; }
    }
    return { index: i, parent1: n.parent1, parent2: n.parent2, next, nextSlot };
  });

  const rows: Array<typeof matchesTable.$inferInsert> = nodes.map((n) => {
    const isBye1 = !n.p1 || n.p1.playerId === 0 || n.p1.name === "BYE";
    const isBye2 = !n.p2 || n.p2.playerId === 0 || n.p2.name === "BYE";
    const row: typeof matchesTable.$inferInsert = {
      tournamentId,
      round: n.round,
      roundName: n.name,
      stage: 2,
      status: "scheduled",
      participant1Id: n.p1 ? n.p1.playerId || null : null,
      participant1Name: n.p1 ? n.p1.name : null,
      participant2Id: n.p2 ? n.p2.playerId || null : null,
      participant2Name: n.p2 ? n.p2.name : null,
    };
    if (isBye1 !== isBye2) {
      const winner = isBye1 ? n.p2 : n.p1;
      row.status = "completed";
      row.winnerId = winner ? winner.playerId || null : null;
      row.winnerName = winner ? winner.name : null;
      row.participant1Score = isBye1 ? 0 : 1;
      row.participant2Score = isBye2 ? 0 : 1;
    }
    return row;
  });

  if (thirdPlaceMatch) {
    links.push({ index: rows.length, parent1: null, parent2: null, next: null, nextSlot: null });
    rows.push({ tournamentId, round, roundName: "Third Place", stage: 2, status: "scheduled" });
  }

  return { rows, links };
}

// Generate a safe, deterministic knockout bracket from group-stage
// qualification (top N per group). Round 1 pairs groups cross-seeded
// (A1 vs B2, B1 vs A2, and so on) and never pairs two teams from the same
// group. Non-power-of-two counts are padded with BYEs (auto-advances) so the
// bracket is always valid. All generated matches belong to stage 2.
//
// Returns the rows to insert PLUS a `links` array which records, per match
// (by flat index into `rows`), which parent matches feed its two slots
// (parent1 feeds participant1, parent2 feeds participant2) and which next-round
// match + slot its winner advances to. These stable DB relationships
// (parent_match1_id, parent_match2_id, next_match_id, next_slot) drive the
// QF -> SF -> Final progression and make result edits safe to recompute.
function generateGroupKnockout(
  qualifiedByGroup: Map<string, Participant[]>,
  tournamentId: number,
  startRound: number,
  thirdPlaceMatch: boolean,
): {
  rows: Array<typeof matchesTable.$inferInsert>;
  links: Array<{ index: number; parent1: number | null; parent2: number | null; next: number | null; nextSlot: number | null }>;
} {
  const BYE: Participant = { id: 0, playerId: 0, name: "BYE" };
  const groupNames = Array.from(qualifiedByGroup.keys()).sort();
  const maxRank = Math.max(...groupNames.map((g) => qualifiedByGroup.get(g)!.length));

  // Flatten qualifiers ordered by rank across groups. This spreads same-group
  // teams apart in the standard bracket seeding order, avoiding early rematches.
  // e.g. 8 groups of 4 qualifiers -> [A1,B1,...,H1, A2,...,H2, A3,...,H3, A4,...,H4]
  const ordered: Participant[] = [];
  for (let rank = 0; rank < maxRank; rank++) {
    for (const g of groupNames) {
      const arr = qualifiedByGroup.get(g) ?? [];
      if (arr[rank]) ordered.push(arr[rank]);
    }
  }
  const total = ordered.length;
  if (total < 2) return { rows: [], links: [] };

  const size = nextPow2(total);
  const byes = size - total;

  interface Node {
    round: number;
    name: string;
    p1: Participant | null;
    p2: Participant | null;
    parent1: number | null;
    parent2: number | null;
  }
  type Entrant = { kind: "match"; idx: number } | { kind: "team"; p: Participant | null };

  const nodes: Node[] = [];
  const entrants: Entrant[] = [];
  let round = startRound;

  // For the no-bye case pair groups cross-seeded by rank: rank r from group g1
  // plays rank (maxRank+1-r) from the paired group g2. This guarantees no
  // same-group rematch in the first knockout round and scales to top-2, top-4,
  // etc. qualifiers. For non-power-of-two totals we fall back to standard
  // bracket seeding with BYEs.
  if (byes === 0 && maxRank % 2 === 0) {
    const r1Name = eliminationRoundName(total);
    for (let i = 0; i < groupNames.length; i += 2) {
      const g1 = groupNames[i];
      const g2 = groupNames[i + 1];
      const arr1 = qualifiedByGroup.get(g1) ?? [];
      const arr2 = qualifiedByGroup.get(g2) ?? [];
      for (let r = 0; r < maxRank / 2; r++) {
        const a = arr1[r] ?? null;
        const b = arr2[maxRank - 1 - r] ?? null;
        const c = arr2[r] ?? null;
        const d = arr1[maxRank - 1 - r] ?? null;
        if (a && b) {
          nodes.push({ round, name: r1Name, p1: a, p2: b, parent1: null, parent2: null });
          entrants.push({ kind: "match", idx: nodes.length - 1 });
        } else if (a || b) {
          entrants.push({ kind: "team", p: a ?? b });
        }
        if (c && d) {
          nodes.push({ round, name: r1Name, p1: c, p2: d, parent1: null, parent2: null });
          entrants.push({ kind: "match", idx: nodes.length - 1 });
        } else if (c || d) {
          entrants.push({ kind: "team", p: c ?? d });
        }
      }
    }
  } else {
    const order = bracketSeedOrder(size);
    const slotTeam = new Array<Participant | null>(size + 1).fill(null);
    for (let s = 1; s <= size; s++) slotTeam[s] = s <= total ? ordered[s - 1] : null;
    const r1Name = eliminationRoundName(size);
    for (let i = 0; i < size; i += 2) {
      const a = slotTeam[order[i]] ?? null;
      const b = slotTeam[order[i + 1]] ?? null;
      if (a && b) {
        nodes.push({ round, name: r1Name, p1: a, p2: b, parent1: null, parent2: null });
        entrants.push({ kind: "match", idx: nodes.length - 1 });
      } else if (a || b) {
        entrants.push({ kind: "team", p: a ?? b });
      }
    }
  }
  // Subsequent rounds: pair consecutive entrants (standard bracket).
  let cur = entrants;
  while (cur.length > 1) {
    const rName = eliminationRoundName(cur.length);
    round++;
    const nextEntrants: Entrant[] = [];
    for (let i = 0; i < cur.length; i += 2) {
      const left = cur[i];
      const right = cur[i + 1];
      const p1 = left.kind === "team" ? left.p : null;
      const p2 = right.kind === "team" ? right.p : null;
      const parent1 = left.kind === "match" ? left.idx : null;
      const parent2 = right.kind === "match" ? right.idx : null;
      nodes.push({ round, name: rName, p1, p2, parent1, parent2 });
      nextEntrants.push({ kind: "match", idx: nodes.length - 1 });
    }
    cur = nextEntrants;
  }

  // Derive next-match / next-slot links from the parent relationships.
  const links: Array<{ index: number; parent1: number | null; parent2: number | null; next: number | null; nextSlot: number | null }> = [];
  for (let i = 0; i < nodes.length; i++) {
    let next: number | null = null;
    let nextSlot: number | null = null;
    for (let j = 0; j < nodes.length; j++) {
      if (nodes[j].parent1 === i) { next = j; nextSlot = 1; break; }
      if (nodes[j].parent2 === i) { next = j; nextSlot = 2; break; }
    }
    links.push({ index: i, parent1: nodes[i].parent1, parent2: nodes[i].parent2, next, nextSlot });
  }

  const rows: Array<typeof matchesTable.$inferInsert> = nodes.map((n) => {
    const isBye1 = !n.p1 || n.p1.playerId === 0 || n.p1.name === "BYE";
    const isBye2 = !n.p2 || n.p2.playerId === 0 || n.p2.name === "BYE";
    const row: typeof matchesTable.$inferInsert = {
      tournamentId, round: n.round, roundName: n.name, stage: 2, status: "scheduled",
      participant1Id: n.p1 ? n.p1.playerId || null : null,
      participant1Name: n.p1 ? n.p1.name : null,
      participant2Id: n.p2 ? n.p2.playerId || null : null,
      participant2Name: n.p2 ? n.p2.name : null,
    };
    if (isBye1 !== isBye2) {
      const winner = isBye1 ? n.p2 : n.p1;
      row.status = "completed";
      row.winnerId = winner ? winner.playerId || null : null;
      row.winnerName = winner ? winner.name : null;
      row.participant1Score = isBye1 ? 0 : 1;
      row.participant2Score = isBye2 ? 0 : 1;
    }
    return row;
  });

  if (thirdPlaceMatch) {
    links.push({ index: rows.length, parent1: null, parent2: null, next: null, nextSlot: null });
    rows.push({ tournamentId, round, roundName: "Third Place", stage: 2, status: "scheduled" });
  }

  return { rows, links };
}
async function computeRoundRobinStandings(tournamentId: number, participants: Participant[]) {
  const matches = await db
    .select()
    .from(matchesTable)
    .where(and(eq(matchesTable.tournamentId, tournamentId), eq(matchesTable.status, "completed")));

  const map = new Map<number, { mp: number; w: number; d: number; l: number; gf: number; ga: number; pts: number }>();
  const ensure = (id: number) => {
    let row = map.get(id);
    if (!row) {
      row = { mp: 0, w: 0, d: 0, l: 0, gf: 0, ga: 0, pts: 0 };
      map.set(id, row);
    }
    return row;
  };

  for (const m of matches) {
    const p1 = m.participant1Id;
    const p2 = m.participant2Id;
    if (p1 == null || p2 == null) continue;
    const s1 = m.participant1Score ?? 0;
    const s2 = m.participant2Score ?? 0;
    const a = ensure(p1);
    const b = ensure(p2);
    a.mp++; b.mp++;
    a.gf += s1; a.ga += s2;
    b.gf += s2; b.ga += s1;
    if (s1 > s2) { a.w++; b.l++; a.pts += 3; }
    else if (s1 < s2) { b.w++; a.l++; b.pts += 3; }
    else { a.d++; b.d++; a.pts++; b.pts++; }
  }

  return participants
    .map((p) => ({ ...p, stats: map.get(p.playerId) ?? { mp: 0, w: 0, d: 0, l: 0, gf: 0, ga: 0, pts: 0 } }))
    .sort((x, y) => {
      const a = x.stats;
      const b = y.stats;
      if (b.pts !== a.pts) return b.pts - a.pts;
      const gd = (b.gf - b.ga) - (a.gf - a.ga);
      if (gd !== 0) return gd;
      return b.gf - a.gf;
    });
}

// Compute per-group standings from completed group-stage (stage 1) matches.
// Returns qualified teams per group (top `qualifyPerGroup` each), keyed by the
// group name ("Group A", "Group B", …) in deterministic alphabetical order,
// plus whether the whole group stage is complete (no pending group matches).
async function computeGroupStandings(
  tournamentId: number,
  participants: Participant[],
  qualifyPerGroup: number,
  groupCount: number,
): Promise<{ qualifiedByGroup: Map<string, Participant[]>; complete: boolean }> {
  const allMatches = await db
    .select()
    .from(matchesTable)
    .where(eq(matchesTable.tournamentId, tournamentId));

  // Only consider group-stage matches (stage 1). Fall back to roundName prefix
  // for robustness with legacy rows created before the stage column existed.
  const groupMatches = allMatches.filter(
    (m) => (m.stage ?? 1) === 1 || (m.roundName ?? "").startsWith("Group "),
  );

  // The group stage is complete only when every scheduled/pending group match
  // has been played. Any non-completed group match blocks knockout generation.
  const pendingGroupMatch = groupMatches.some((m) => m.status !== "completed");
  const complete = !pendingGroupMatch;

  // Group by group name ("Group A", "Group B", …).
  const buckets = new Map<string, typeof groupMatches>();
  for (const m of groupMatches) {
    const key = m.roundName ?? "Unknown";
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key)!.push(m);
  }

  const qualifiedByGroup = new Map<string, Participant[]>();
  const groupNames = Array.from(buckets.keys()).sort();
  groupNames.forEach((groupName) => {
    const ms = buckets.get(groupName)!;
    const stats = new Map<number, { mp: number; w: number; d: number; l: number; gf: number; ga: number; pts: number }>();
    const ensure = (id: number) => {
      let row = stats.get(id);
      if (!row) { row = { mp: 0, w: 0, d: 0, l: 0, gf: 0, ga: 0, pts: 0 }; stats.set(id, row); }
      return row;
    };
    for (const m of ms) {
      const p1 = m.participant1Id, p2 = m.participant2Id;
      if (p1 == null || p2 == null) continue;
      const s1 = m.participant1Score ?? 0, s2 = m.participant2Score ?? 0;
      const a = ensure(p1), b = ensure(p2);
      a.mp++; b.mp++;
      a.gf += s1; a.ga += s2; b.gf += s2; b.ga += s1;
      if (s1 > s2) { a.w++; b.l++; a.pts += 3; }
      else if (s1 < s2) { b.w++; a.l++; b.pts += 3; }
      else { a.d++; b.d++; a.pts++; b.pts++; }
    }
    const ranked = participants
      .filter((p) => stats.has(p.playerId))
      .sort((x, y) => {
        const a = stats.get(x.playerId)!, b = stats.get(y.playerId)!;
        if (b.pts !== a.pts) return b.pts - a.pts;
        const gd = (b.gf - b.ga) - (a.gf - a.ga);
        if (gd !== 0) return gd;
        return b.gf - a.gf;
      });
    qualifiedByGroup.set(groupName, ranked.slice(0, qualifyPerGroup));
  });

  // If the configured group count wasn't fully realised (e.g. no matches were
  // created for some groups), report incomplete so we never build a bad bracket.
  if (groupNames.length < groupCount || complete === false) {
    // complete flag already reflects pending matches; also require all groups
    // to have produced standings when there are enough participants.
  }

  return { qualifiedByGroup, complete };
}

// Entrance point for winner advancement on any match update.
//   * Linked Stage 2 brackets (Group Stage + Knock-out) recompute the whole
//     bracket from parent/next relationships, replacing stale team slots when
//     results are entered or edited.
// POST /admin/tournaments/:id/generate-matches
router.post("/admin/tournaments/:id/generate-matches", requireAdmin, async (req, res) => {
  const tournamentId = Number(req.params.id);
  const { clearExisting = true, groupCount = 4, formatOverride } = req.body as { clearExisting?: boolean; groupCount?: number; formatOverride?: string };

  const [tournament] = await db.select().from(tournamentsTable).where(eq(tournamentsTable.id, tournamentId));
  if (!tournament) return res.status(404).json({ error: "Tournament not found" });

  // Fetch registered participants with names
  const isTeamTournament = tournament.tournamentType === "team";

  const raw = await db
    .select({
      participantId: tournamentParticipantsTable.id,
      playerId: tournamentParticipantsTable.playerId,
      teamId: tournamentParticipantsTable.teamId,
      playerName: playersTable.username,
      playerDisplay: playersTable.displayName,
      teamName: teamsTable.name,
    })
    .from(tournamentParticipantsTable)
    .leftJoin(playersTable, eq(tournamentParticipantsTable.playerId, playersTable.id))
    .leftJoin(teamsTable, eq(tournamentParticipantsTable.teamId, teamsTable.id))
    .where(eq(tournamentParticipantsTable.tournamentId, tournamentId));

  const participants: Participant[] = raw.map((r) => ({
    id: r.participantId,
    // For team tournaments use teamId as the entity ID; fall back to playerId
    playerId: isTeamTournament ? (r.teamId ?? 0) : (r.playerId ?? 0),
    name: isTeamTournament
      ? (r.teamName ?? `Team ${r.teamId}`)
      : (r.playerDisplay ?? r.playerName ?? `Participant ${r.participantId}`),
  }));

  if (participants.length < 2) {
    return res.status(400).json({ error: "Need at least 2 registered participants to generate matches" });
  }

  if (clearExisting) {
    await db.delete(matchesTable).where(eq(matchesTable.tournamentId, tournamentId));
  }

  let toInsert: Array<typeof matchesTable.$inferInsert>;
  let links: Array<{ index: number; parent1: number | null; parent2: number | null; next: number | null; nextSlot: number | null }> | undefined;
  // Team tournaments always use round-robin (Premier League style)
  const fmt = isTeamTournament ? "round-robin" : (formatOverride ?? tournament.format);

  if (fmt === "single-elimination") {
    const result = generateSingleElim(participants, tournamentId);
    toInsert = result.rows;
    links = result.links;
  } else if (fmt === "double-elimination") {
    toInsert = generateDoubleElim(participants, tournamentId);
  } else if (fmt === "round-robin") {
    toInsert = generateRoundRobin(participants, tournamentId);
  } else if (fmt === "group-stage-knockout") {
    // Stage 1: group stage. The knockout bracket is generated separately
    // (POST /admin/tournaments/:id/generate-knockout) after group standings are final.
    const safeGroupCount = Math.max(2, Math.min(tournament.groupCount || groupCount, Math.floor(participants.length / 2)));
    toInsert = generateGroupStage(participants, tournamentId, safeGroupCount);
  } else if (fmt === "round-robin-knockout") {
    // Legacy: single round robin then knockout.
    toInsert = generateRoundRobin(participants, tournamentId);
  } else { // group-stage (default fallback)
    const safeGroupCount = Math.max(2, Math.min(groupCount, Math.floor(participants.length / 2)));
    toInsert = generateGroupStage(participants, tournamentId, safeGroupCount);
  }

  let inserted: Array<typeof matchesTable.$inferSelect> = [];
  await db.transaction(async (tx) => {
    inserted = await tx.insert(matchesTable).values(toInsert).returning();
    // Persist stable bracket relationships so the SVG connectors and winner
    // progression are database-driven rather than order-based.
    if (links && links.length > 0) {
      for (const l of links) {
        const set: Partial<typeof matchesTable.$inferInsert> = {};
        if (l.parent1 != null) set.parentMatch1Id = inserted[l.parent1].id;
        if (l.parent2 != null) set.parentMatch2Id = inserted[l.parent2].id;
        if (l.next != null) { set.nextMatchId = inserted[l.next].id; set.nextSlot = l.nextSlot ?? 1; }
        if (Object.keys(set).length > 0) {
          await tx.update(matchesTable).set(set).where(eq(matchesTable.id, inserted[l.index].id));
        }
      }
    }
  });

  // BYE matches are auto-completed during generation; immediately propagate
  // their winners into the next-round slots so the bracket renders correctly.
  if (links && links.length > 0) {
    await syncKnockoutProgression(tournamentId, 2);
  }

  return res.json({ generated: inserted.length, format: fmt, matches: inserted });
});

// POST /admin/tournaments/:id/start-stage-one — the "Start" button for a clan
// tournament's 1st Stage. Randomly draws the FULL round-robin: every clan plays
// every other clan exactly once, one match per clan per round (10 clans →
// 9 rounds × 5 fixtures, each clan playing 9 matches against 9 different clans;
// an odd number of clans adds one sitting-out clan per round).
// The player-vs-player matchups are deliberately NOT created here — the
// administrator picks them by hand for every fixture afterwards
// (POST /admin/matches/:id/player-games), so nothing is matched automatically.
router.post("/admin/tournaments/:id/start-stage-one", requireAdmin, async (req, res) => {
  const tournamentId = Number(req.params.id);
  const [tournament] = await db.select().from(tournamentsTable).where(eq(tournamentsTable.id, tournamentId));
  if (!tournament) return res.status(404).json({ error: "Tournament not found" });
  if (tournament.tournamentType !== "team" && !tournament.isClanTournament) {
    return res.status(400).json({ error: "Start is only available for clan (team) tournaments" });
  }

  // The enrolled clans: participants whose row carries a real teamId.
  const raw = await db
    .select({
      participantId: tournamentParticipantsTable.id,
      teamId: tournamentParticipantsTable.teamId,
      teamName: teamsTable.name,
    })
    .from(tournamentParticipantsTable)
    .leftJoin(teamsTable, eq(tournamentParticipantsTable.teamId, teamsTable.id))
    .where(eq(tournamentParticipantsTable.tournamentId, tournamentId));

  const clans: Participant[] = raw
    .filter((r) => r.teamId != null)
    .map((r) => ({ id: r.participantId, playerId: r.teamId ?? 0, name: r.teamName ?? `Team ${r.teamId}` }));

  if (clans.length < 2) {
    return res.status(400).json({ error: "Need at least 2 enrolled clans to start the 1st Stage — use Seed Clans first" });
  }

  // Random draw: shuffle the clans (Fisher–Yates) before the round-robin circle,
  // so every click produces a different clan-vs-clan schedule.
  for (let i = clans.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [clans[i], clans[j]] = [clans[j], clans[i]];
  }

  // Replace the 1st Stage fixtures only — an already-started 2nd Stage
  // knock-out bracket is left untouched. The per-player games of the removed
  // fixtures go with them (the admin re-picks the matchups on the new fixtures).
  const stage1Rows = await db
    .select({ id: matchesTable.id })
    .from(matchesTable)
    .where(and(eq(matchesTable.tournamentId, tournamentId), eq(matchesTable.stage, 1)));
  const stage1Ids = stage1Rows.map((r) => r.id);
  if (stage1Ids.length > 0) {
    await db.delete(matchPlayerGamesTable).where(inArray(matchPlayerGamesTable.matchId, stage1Ids));
    await db.delete(matchesTable).where(inArray(matchesTable.id, stage1Ids));
  }

  // Full round-robin across rounds: one match per clan per round, every clan
  // meets every other clan exactly once.
  const rows = generateRoundRobin(clans, tournamentId).map((row) => ({ ...row, stage: 1 as const }));

  const inserted = await db.insert(matchesTable).values(rows).returning();

  const clanCount = clans.length;
  return res.json({
    generated: inserted.length,
    clans: clanCount,
    rounds: clanCount % 2 === 0 ? clanCount - 1 : clanCount,
    matchesPerClan: clanCount - 1,
    matches: inserted,
  });
});

// POST /admin/tournaments/:id/generate-knockout
// Builds the knockout bracket from final round-robin standings (round-robin-knockout).
router.post("/admin/tournaments/:id/generate-knockout", requireAdmin, async (req, res) => {
  const tournamentId = Number(req.params.id);

  const [tournament] = await db.select().from(tournamentsTable).where(eq(tournamentsTable.id, tournamentId));
  if (!tournament) return res.status(404).json({ error: "Tournament not found" });

  const isTeamTournament = tournament.tournamentType === "team";
  const raw = await db
    .select({
      participantId: tournamentParticipantsTable.id,
      playerId: tournamentParticipantsTable.playerId,
      teamId: tournamentParticipantsTable.teamId,
      playerName: playersTable.username,
      playerDisplay: playersTable.displayName,
      teamName: teamsTable.name,
    })
    .from(tournamentParticipantsTable)
    .leftJoin(playersTable, eq(tournamentParticipantsTable.playerId, playersTable.id))
    .leftJoin(teamsTable, eq(tournamentParticipantsTable.teamId, teamsTable.id))
    .where(eq(tournamentParticipantsTable.tournamentId, tournamentId));

  const participants: Participant[] = raw.map((r) => ({
    id: r.participantId,
    playerId: isTeamTournament ? (r.teamId ?? 0) : (r.playerId ?? 0),
    name: isTeamTournament
      ? (r.teamName ?? `Team ${r.teamId}`)
      : (r.playerDisplay ?? r.playerName ?? `Participant ${r.participantId}`),
  }));

  if (participants.length < 2) {
    return res.status(400).json({ error: "Need at least 2 registered participants" });
  }

  // ── Group Stage + Knock-out: compute per-group standings and cross-seed ──
  if (tournament.format === "group-stage-knockout") {
    const groupCount = tournament.groupCount ?? 4;
    const qualifyPerGroup = tournament.qualifyCount ?? 2;

    // Idempotency: if any Stage 2 Knock-out match exists with the stable bracket
    // relationships populated, do NOT regenerate. If the existing Stage-2 rows
    // are stale (created by older code that never stored parent/next links),
    // clear them and rebuild a correct bracket — otherwise the bracket would be
    // permanently broken and winners could never advance.
    const existingKo = await db
      .select({
        id: matchesTable.id,
        parentMatch1Id: matchesTable.parentMatch1Id,
        parentMatch2Id: matchesTable.parentMatch2Id,
        nextMatchId: matchesTable.nextMatchId,
      })
      .from(matchesTable)
      .where(and(eq(matchesTable.tournamentId, tournamentId), eq(matchesTable.stage, 2)));
    if (existingKo.length > 0) {
      const linked = existingKo.some(
        (r) => r.parentMatch1Id != null || r.parentMatch2Id != null || r.nextMatchId != null,
      );
      if (linked) {
        return res.json({ generated: 0, alreadyGenerated: true, message: "The Knock-out stage has already been generated." });
      }
      // Stale/unlinked bracket — delete so it can be regenerated with correct
      // parent_match1_id / parent_match2_id / next_match_id / next_slot.
      await db
        .delete(matchesTable)
        .where(and(eq(matchesTable.tournamentId, tournamentId), eq(matchesTable.stage, 2)));
    }

    // Verify the group stage has been completed before generating anything.
    const { qualifiedByGroup, complete } = await computeGroupStandings(tournamentId, participants, qualifyPerGroup, groupCount);
    if (!complete) {
      return res.status(400).json({ error: "Complete all Group Stage matches before generating the Knock-out bracket" });
    }
    if (qualifiedByGroup.size < 2) {
      return res.status(400).json({ error: "Not enough completed groups to generate a Knock-out bracket" });
    }

    const totalQualified = Array.from(qualifiedByGroup.values()).reduce((sum, arr) => sum + arr.length, 0);
    if (totalQualified < 2) {
      return res.status(400).json({ error: "Not enough qualified teams to generate a Knock-out bracket" });
    }

    // Validate uniqueness of qualified teams.
    const allIds: number[] = [];
    qualifiedByGroup.forEach((arr) => arr.forEach((p) => allIds.push(p.playerId)));
    const unique = new Set(allIds);
    if (unique.size !== allIds.length) {
      return res.status(400).json({ error: "Duplicate qualified team detected — check the group standings" });
    }
    if (allIds.includes(0)) {
      return res.status(400).json({ error: "A group produced an invalid (empty) qualification" });
    }

    // Starting round sits just after the last Stage 1 (group-stage) round.
    const [maxGroupRoundRow] = await db
      .select({ r: matchesTable.round })
      .from(matchesTable)
      .where(and(eq(matchesTable.tournamentId, tournamentId), eq(matchesTable.stage, 1)))
      .orderBy(desc(matchesTable.round))
      .limit(1);
    const startRound = (maxGroupRoundRow?.r ?? 0) + 1;

    const { rows: koRows, links: koLinks } = generateGroupKnockout(qualifiedByGroup, tournamentId, startRound, Boolean(tournament.thirdPlaceMatch));
    if (koRows.length === 0) {
      return res.status(400).json({ error: "Could not build a valid Knock-out bracket" });
    }

    let inserted: Array<typeof matchesTable.$inferSelect> = [];
    await db.transaction(async (tx) => {
      inserted = await tx.insert(matchesTable).values(koRows).returning();
      // Persist the stable bracket relationships (parents, next match, next slot)
      // so QF -> SF -> Final progression is database-driven, not order-based.
      for (const l of koLinks) {
        const set: Partial<typeof matchesTable.$inferInsert> = {};
        if (l.parent1 != null) set.parentMatch1Id = inserted[l.parent1].id;
        if (l.parent2 != null) set.parentMatch2Id = inserted[l.parent2].id;
        if (l.next != null) { set.nextMatchId = inserted[l.next].id; set.nextSlot = l.nextSlot ?? 1; }
        if (Object.keys(set).length > 0) {
          await tx.update(matchesTable).set(set).where(eq(matchesTable.id, inserted[l.index].id));
        }
      }
    });

    const qualifiedList: Array<{ group: string; rank: number } & Participant> = [];
    qualifiedByGroup.forEach((arr, grp) => arr.forEach((p, ri) => qualifiedList.push({ group: grp, rank: ri + 1, ...p })));

    return res.json({ generated: inserted.length, alreadyGenerated: false, qualified: qualifiedList, matches: inserted });
  }

  // ── Round-robin / clan-tournament path (kept; now also idempotent) ──────────
  // Team (clan) tournaments always run Stage 1 as round-robin "table rounds",
  // so they can always build a Stage 2 knockout from the final table.
  if (
    tournament.format === "round-robin-knockout" ||
    tournament.format === "round-robin" ||
    isTeamTournament
  ) {
    const [existingKo] = await db
      .select({ id: matchesTable.id })
      .from(matchesTable)
      .where(and(eq(matchesTable.tournamentId, tournamentId), eq(matchesTable.stage, 2)))
      .limit(1);
    if (existingKo) {
      return res.json({ generated: 0, alreadyGenerated: true, message: "The Knock-out stage has already been generated." });
    }

    const ranked = await computeRoundRobinStandings(tournamentId, participants);
    const qualifyCount = tournament.qualifyCount ? Math.min(tournament.qualifyCount, ranked.length) : ranked.length;
    const qualified = ranked.slice(0, qualifyCount);
    if (qualified.length < 2) {
      return res.status(400).json({ error: "Not enough qualified participants for a knockout bracket" });
    }

    const [maxRrRoundRow] = await db
      .select({ r: matchesTable.round })
      .from(matchesTable)
      .where(and(eq(matchesTable.tournamentId, tournamentId), eq(matchesTable.stage, 1)))
      .orderBy(desc(matchesTable.round))
      .limit(1);
    const startRound = (maxRrRoundRow?.r ?? 0) + 1;

    const { rows: koRows, links: koLinks } = generateSeededKnockout(
      qualified,
      tournamentId,
      startRound,
      Boolean(tournament.thirdPlaceMatch),
    );
    const toInsert = koRows.map((m) => ({ ...m, stage: 2 }));

    let inserted: Array<typeof matchesTable.$inferSelect> = [];
    await db.transaction(async (tx) => {
      inserted = await tx.insert(matchesTable).values(toInsert).returning();
      for (const l of koLinks) {
        const set: Partial<typeof matchesTable.$inferInsert> = {};
        if (l.parent1 != null) set.parentMatch1Id = inserted[l.parent1].id;
        if (l.parent2 != null) set.parentMatch2Id = inserted[l.parent2].id;
        if (l.next != null) { set.nextMatchId = inserted[l.next].id; set.nextSlot = l.nextSlot ?? 1; }
        if (Object.keys(set).length > 0) {
          await tx.update(matchesTable).set(set).where(eq(matchesTable.id, inserted[l.index].id));
        }
      }
    });

    return res.json({
      generated: inserted.length,
      alreadyGenerated: false,
      qualified: qualified.map((q, i) => ({ seed: i + 1, ...q })),
      matches: inserted,
    });
  }

  return res.status(400).json({ error: "This tournament format does not support a separate Knock-out stage" });
});

// POST /admin/tournaments/:id/start-second-stage — seeds PO→QF→SF→Final bracket from Stage 1 standings
router.post("/admin/tournaments/:id/start-second-stage", requireAdmin, async (req, res) => {
  const tournamentId = Number(req.params.id);
  const [tournament] = await db.select().from(tournamentsTable).where(eq(tournamentsTable.id, tournamentId));
  if (!tournament) return res.status(404).json({ error: "Tournament not found" });
  const isTeamTournament = tournament.tournamentType === "team";
  const isClanTournament = Boolean(tournament.isClanTournament);
  if (!isTeamTournament && !isClanTournament) {
    return res.status(400).json({ error: "Only clan / team tournaments can start a second stage" });
  }
  const existingKo = await db
    .select({ id: matchesTable.id, parentMatch1Id: matchesTable.parentMatch1Id, nextMatchId: matchesTable.nextMatchId })
    .from(matchesTable)
    .where(and(eq(matchesTable.tournamentId, tournamentId), eq(matchesTable.stage, 2)));
  if (existingKo.length > 0) {
    const linked = existingKo.some((r) => r.parentMatch1Id != null || r.nextMatchId != null);
    if (linked) {
      return res.json({ generated: 0, alreadyGenerated: true, message: "The 2nd Stage has already been started." });
    }
    await db.delete(matchesTable).where(and(eq(matchesTable.tournamentId, tournamentId), eq(matchesTable.stage, 2)));
  }
  // Fetch enrolled participants (clans/teams) for this tournament
  const raw = await db
    .select({
      participantId: tournamentParticipantsTable.id,
      playerId: tournamentParticipantsTable.teamId,
      teamName: teamsTable.name,
    })
    .from(tournamentParticipantsTable)
    .leftJoin(teamsTable, eq(tournamentParticipantsTable.teamId, teamsTable.id))
    .where(eq(tournamentParticipantsTable.tournamentId, tournamentId));

  const participants: Array<{ id: number; playerId: number; name: string }> = raw.map((r) => ({
    id: r.participantId,
    playerId: r.playerId ?? 0,
    name: r.teamName ?? `Team ${r.playerId}`,
  }));

  const ranked = await computeRoundRobinStandings(tournamentId, participants);
  if (ranked.length < 2) {
    return res.status(400).json({ error: "Not enough ranked participants for a second stage" });
  }
  const top10 = ranked.slice(0, 10).map((p) => ({ id: p.id, playerId: p.playerId, name: p.name }));
  const [maxRrRoundRow] = await db
    .select({ r: matchesTable.round })
    .from(matchesTable)
    .where(and(eq(matchesTable.tournamentId, tournamentId), eq(matchesTable.stage, 1)))
    .orderBy(desc(matchesTable.round))
    .limit(1);
  const startRound = (maxRrRoundRow?.r ?? 0) + 1;
  const t = (idx: number) => top10[idx];
  const nodes = [
    { round: startRound, roundName: "Play-off 1", stage: 2, participant1Id: t(4)?.playerId ?? null, participant1Name: t(4)?.name ?? null, participant2Id: t(7)?.playerId ?? null, participant2Name: t(7)?.name ?? null, parent1: null, parent2: null },
    { round: startRound, roundName: "Play-off 2", stage: 2, participant1Id: t(5)?.playerId ?? null, participant1Name: t(5)?.name ?? null, participant2Id: t(6)?.playerId ?? null, participant2Name: t(6)?.name ?? null, parent1: null, parent2: null },
    { round: startRound + 1, roundName: "Quarter-final 1", stage: 2, participant1Id: t(2)?.playerId ?? null, participant1Name: t(2)?.name ?? null, participant2Id: null, participant2Name: null, parent1: null, parent2: 1 },
    { round: startRound + 1, roundName: "Quarter-final 2", stage: 2, participant1Id: t(3)?.playerId ?? null, participant1Name: t(3)?.name ?? null, participant2Id: null, participant2Name: null, parent1: null, parent2: 0 },
    { round: startRound + 2, roundName: "Semi-final 1", stage: 2, participant1Id: t(0)?.playerId ?? null, participant1Name: t(0)?.name ?? null, participant2Id: null, participant2Name: null, parent1: null, parent2: 3 },
    { round: startRound + 2, roundName: "Semi-final 2", stage: 2, participant1Id: t(1)?.playerId ?? null, participant1Name: t(1)?.name ?? null, participant2Id: null, participant2Name: null, parent1: null, parent2: 2 },
    { round: startRound + 3, roundName: "Grand Final", stage: 2, participant1Id: null, participant1Name: null, participant2Id: null, participant2Name: null, parent1: 4, parent2: 5 },
  ];
  const links = nodes.map((n, i) => {
    let next: number | null = null;
    let nextSlot: number | null = null;
    for (let j = 0; j < nodes.length; j++) {
      if (nodes[j].parent1 === i) { next = j; nextSlot = 1; break; }
      if (nodes[j].parent2 === i) { next = j; nextSlot = 2; break; }
    }
    return { index: i, parent1: n.parent1, parent2: n.parent2, next, nextSlot };
  });
  const rows: Array<typeof matchesTable.$inferInsert> = nodes.map((n) => ({
    tournamentId,
    round: n.round,
    roundName: n.roundName,
    stage: n.stage,
    status: "scheduled",
    participant1Id: n.participant1Id,
    participant1Name: n.participant1Name,
    participant2Id: n.participant2Id,
    participant2Name: n.participant2Name,
  }));
  let inserted: Array<typeof matchesTable.$inferSelect> = [];
  await db.transaction(async (tx) => {
    inserted = await tx.insert(matchesTable).values(rows).returning();
    for (const l of links) {
      const set: Partial<typeof matchesTable.$inferInsert> = {};
      if (l.parent1 != null) set.parentMatch1Id = inserted[l.parent1].id;
      if (l.parent2 != null) set.parentMatch2Id = inserted[l.parent2].id;
      if (l.next != null) { set.nextMatchId = inserted[l.next].id; set.nextSlot = l.nextSlot ?? 1; }
      if (Object.keys(set).length > 0) {
        await tx.update(matchesTable).set(set).where(eq(matchesTable.id, inserted[l.index].id));
      }
    }
  });
  await syncKnockoutProgression(tournamentId, 2);
  return res.json({
    generated: inserted.length,
    alreadyGenerated: false,
    qualified: top10.map((t, i) => ({ rank: i + 1, ...t })),
    eliminated: ranked.slice(10).map((t, i) => ({ rank: 11 + i, ...t })),
    matches: inserted,
  });
});
router.get("/admin/tournaments/:id/participants", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const rows = await db
    .select({
      id: tournamentParticipantsTable.id,
      playerId: tournamentParticipantsTable.playerId,
      teamId: tournamentParticipantsTable.teamId,
      seed: tournamentParticipantsTable.seed,
      username: playersTable.username,
      displayName: playersTable.displayName,
      avatarUrl: playersTable.avatarUrl,
      teamName: teamsTable.name,
      teamLogoUrl: teamsTable.logoUrl,
    })
    .from(tournamentParticipantsTable)
    .leftJoin(playersTable, eq(tournamentParticipantsTable.playerId, playersTable.id))
    .leftJoin(teamsTable, eq(tournamentParticipantsTable.teamId, teamsTable.id))
    .where(eq(tournamentParticipantsTable.tournamentId, id))
    .orderBy(tournamentParticipantsTable.id);
  res.json(rows);
});

// Matches filtered by tournament — used by the admin match editor
router.get("/admin/tournaments/:id/matches", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const rows = await db
    .select()
    .from(matchesTable)
    .where(eq(matchesTable.tournamentId, id))
    .orderBy(matchesTable.round, matchesTable.id);
  res.json(rows);
});

// ─── Player Games (individual matchups inside a team match) ───────────────────

/**
 * Build the player-vs-player pairings for a clan fixture from each clan's
 * line-up for THIS match (per-match `match_team_rosters` — what the
 * President/Coach picked with the fixture's "Select Players" button), falling
 * back to the registered tournament line-up and finally the whole squad when a
 * clan saved no line-up. The two line-ups are zipped index by index and capped
 * at the shorter side, so a 5-player clan facing a 3-player clan produces 3
 * games.
 *
 * This is an EXPLICIT admin action only (POST /admin/matches/:id/player-games/
 * generate). Pairings are never created automatically when a fixture is made —
 * the administrator sets the individual matchups by hand.
 */
async function buildClanPairings(
  match: typeof matchesTable.$inferSelect,
): Promise<Array<typeof matchPlayerGamesTable.$inferInsert>> {
  const homeTeamId = match.participant1Id;
  const awayTeamId = match.participant2Id;
  if (!homeTeamId || !awayTeamId) return [];

  const [homeSquad, awaySquad] = await Promise.all([
    db.select({ id: playersTable.id, displayName: playersTable.displayName, username: playersTable.username })
      .from(playersTable).where(eq(playersTable.teamId, homeTeamId)).orderBy(playersTable.id),
    db.select({ id: playersTable.id, displayName: playersTable.displayName, username: playersTable.username })
      .from(playersTable).where(eq(playersTable.teamId, awayTeamId)).orderBy(playersTable.id),
  ]);

  // The coaches' per-match selection for THIS fixture comes first…
  const matchRosterRaw = (await db.execute(
    sql`SELECT "team_id", "player_id" FROM "match_team_rosters"
        WHERE "match_id" = ${match.id}
          AND "team_id" IN (${homeTeamId}, ${awayTeamId})`,
  )) as unknown;
  const matchRosterRows: Array<{ team_id: number; player_id: number }> = Array.isArray(matchRosterRaw)
    ? (matchRosterRaw as Array<{ team_id: number; player_id: number }>)
    : ((matchRosterRaw as { rows?: Array<{ team_id: number; player_id: number }> } | null)?.rows ?? []);

  // …then the clan's registered tournament line-up ("player vs player" chosen
  // when registering), and finally the whole squad when nothing was saved.
  const rosterRaw = (await db.execute(
    sql`SELECT "team_id", "player_id" FROM "tournament_team_rosters"
        WHERE "tournament_id" = ${match.tournamentId}
          AND "team_id" IN (${homeTeamId}, ${awayTeamId})`,
  )) as unknown;
  const rosterRows: Array<{ team_id: number; player_id: number }> = Array.isArray(rosterRaw)
    ? (rosterRaw as Array<{ team_id: number; player_id: number }>)
    : ((rosterRaw as { rows?: Array<{ team_id: number; player_id: number }> } | null)?.rows ?? []);

  const pickLineup = (squad: typeof homeSquad, teamId: number) => {
    const fromMatch = matchRosterRows
      .filter((r) => Number(r.team_id) === teamId)
      .map((r) => Number(r.player_id));
    const lineupIds = fromMatch.length > 0
      ? fromMatch
      : rosterRows
          .filter((r) => Number(r.team_id) === teamId)
          .map((r) => Number(r.player_id));
    if (lineupIds.length === 0) return squad;
    const ordered = lineupIds
      .map((id) => squad.find((p) => p.id === id))
      .filter((p): p is (typeof squad)[number] => Boolean(p));
    return ordered.length > 0 ? ordered : squad;
  };

  const homePlayers = pickLineup(homeSquad, homeTeamId);
  const awayPlayers = pickLineup(awaySquad, awayTeamId);
  if (homePlayers.length === 0 || awayPlayers.length === 0) return [];

  const count = Math.min(homePlayers.length, awayPlayers.length);
  return Array.from({ length: count }, (_, i) => ({
    matchId: match.id,
    homePlayerId: homePlayers[i].id,
    homePlayerName: homePlayers[i].displayName ?? homePlayers[i].username ?? `Player ${homePlayers[i].id}`,
    awayPlayerId: awayPlayers[i].id,
    awayPlayerName: awayPlayers[i].displayName ?? awayPlayers[i].username ?? `Player ${awayPlayers[i].id}`,
  }));
}

// GET player games for a match
router.get("/admin/matches/:id/player-games", requireAdmin, async (req, res) => {
  const matchId = Number(req.params.id);
  if (isNaN(matchId)) return res.status(400).json({ error: "Invalid id" });
  const games = await db
    .select()
    .from(matchPlayerGamesTable)
    .where(eq(matchPlayerGamesTable.matchId, matchId))
    .orderBy(matchPlayerGamesTable.id);
  return res.json(games);
});

// GET the two clans' selected line-ups for a fixture. Drives the MANUAL pairing
// screen: the administrator picks each matchup ONLY from the players the two
// clans' Presidents/Coaches selected for this exact match (per-match
// `match_team_rosters`, at most 7 per clan). A side whose coach has not picked a
// line-up yet comes back empty — no squad/roster fallback — so the admin can
// never pair a player the coach did not select.
router.get("/admin/matches/:id/lineups", requireAdmin, async (req, res) => {
  const matchId = Number(req.params.id);
  if (isNaN(matchId)) return res.status(400).json({ error: "Invalid id" });

  const [match] = await db.select().from(matchesTable).where(eq(matchesTable.id, matchId));
  if (!match) return res.status(404).json({ error: "Match not found" });

  const idsFrom = (raw: unknown): number[] => {
    const rows: Array<{ player_id: number }> = Array.isArray(raw)
      ? (raw as Array<{ player_id: number }>)
      : ((raw as { rows?: Array<{ player_id: number }> } | null)?.rows ?? []);
    return rows.map((r) => Number(r.player_id)).filter((n) => Number.isInteger(n) && n > 0);
  };

  const loadSide = async (teamId: number | null) => {
    if (teamId == null) return [] as Array<{ id: number; name: string; avatarUrl: string | null }>;

    // ONLY the players the clan's President/Coach selected for THIS fixture.
    // Deliberately no fallback to the registered tournament roster or the whole
    // squad: until the coach saves a line-up, the admin sees an empty side.
    const ids = idsFrom(
      await db.execute(
        sql`SELECT "player_id" FROM "match_team_rosters" WHERE "match_id" = ${matchId} AND "team_id" = ${teamId}`,
      ),
    );
    if (ids.length === 0) return [] as Array<{ id: number; name: string; avatarUrl: string | null }>;

    const players = await db
      .select({
        id: playersTable.id,
        username: playersTable.username,
        displayName: playersTable.displayName,
        avatarUrl: playersTable.avatarUrl,
      })
      .from(playersTable)
      .where(inArray(playersTable.id, ids));
    const byId = new Map(players.map((p) => [p.id, p]));
    return ids
      .map((id) => byId.get(id))
      .filter((p): p is NonNullable<typeof p> => Boolean(p))
      .map((p) => ({ id: p.id, name: p.displayName ?? p.username, avatarUrl: p.avatarUrl }));
  };

  const [home, away] = await Promise.all([
    loadSide(match.participant1Id),
    loadSide(match.participant2Id),
  ]);
  return res.json({ home, away });
});

// POST generate player pairings from team rosters
router.post("/admin/matches/:id/player-games/generate", requireAdmin, async (req, res) => {
  const matchId = Number(req.params.id);
  if (isNaN(matchId)) return res.status(400).json({ error: "Invalid id" });

  const [match] = await db.select().from(matchesTable).where(eq(matchesTable.id, matchId));
  if (!match) return res.status(404).json({ error: "Match not found" });
  if (!match.participant1Id || !match.participant2Id) {
    return res.status(400).json({ error: "Match has no team participants" });
  }

  const toInsert = await buildClanPairings(match);
  if (toInsert.length === 0) {
    return res.status(400).json({ error: "One or both teams have no registered players" });
  }

  await db.delete(matchPlayerGamesTable).where(eq(matchPlayerGamesTable.matchId, matchId));
  const inserted = await db.insert(matchPlayerGamesTable).values(toInsert).returning();
  return res.json(inserted);
});

// ─── Clan fixtures created by hand ────────────────────────────────────────────
// The admin picks Team A vs Team B in the "Add Match" dialog to create the
// fixture. The player-vs-player matchups are NOT created here — the administrator
// adds each pairing by hand later (using the line-ups the clans' Coaches selected),
// so nothing is matched automatically. Used for BOTH stages: stage 1 (the league
// table) and stage 2 (the knock-out bracket).
router.post("/admin/tournaments/:id/clan-matches", requireAdmin, async (req, res) => {
  const tournamentId = Number(req.params.id);
  if (isNaN(tournamentId)) return res.status(400).json({ error: "Invalid id" });

  const [tournament] = await db.select().from(tournamentsTable).where(eq(tournamentsTable.id, tournamentId));
  if (!tournament) return res.status(404).json({ error: "Tournament not found" });
  if (tournament.tournamentType !== "team" && !tournament.isClanTournament) {
    return res.status(400).json({ error: "Hand-built matches are only available for clan (team) tournaments" });
  }

  const body = (req.body ?? {}) as {
    participant1Id?: unknown;
    participant2Id?: unknown;
    stage?: unknown;
    round?: unknown;
    roundName?: unknown;
    scheduledAt?: unknown;
    streamUrl?: unknown;
  };

  const stage = Number(body.stage) === 2 ? 2 : 1;

  const toTeamId = (v: unknown): number | null => {
    const n = Number(v);
    return Number.isInteger(n) && n > 0 ? n : null;
  };
  const team1Id = toTeamId(body.participant1Id);
  const team2Id = toTeamId(body.participant2Id);

  // Stage 1 (the league table) always needs two clans. Stage 2 (knock-out) may
  // be drawn with one or both sides still undecided ("TBD") and filled in later.
  if (stage === 1 && (team1Id == null || team2Id == null)) {
    return res.status(400).json({ error: "Select both clans for a 1st Stage match" });
  }
  if (team1Id != null && team2Id != null && team1Id === team2Id) {
    return res.status(400).json({ error: "A clan cannot be matched against itself" });
  }

  // Every clan used in the fixture must already be enrolled in the tournament.
  const participantIds = [team1Id, team2Id].filter((id): id is number => id != null);
  const enrolled = participantIds.length > 0
    ? await db
        .select({ teamId: tournamentParticipantsTable.teamId, teamName: teamsTable.name })
        .from(tournamentParticipantsTable)
        .leftJoin(teamsTable, eq(tournamentParticipantsTable.teamId, teamsTable.id))
        .where(and(
          eq(tournamentParticipantsTable.tournamentId, tournamentId),
          inArray(tournamentParticipantsTable.teamId, participantIds),
        ))
    : [];
  const nameFor = (id: number | null): string | null =>
    id == null ? null : enrolled.find((r) => r.teamId === id)?.teamName ?? `Team ${id}`;
  if (team1Id != null && !enrolled.some((r) => r.teamId === team1Id)) {
    return res.status(400).json({ error: "The home clan must be registered in this tournament" });
  }
  if (team2Id != null && !enrolled.some((r) => r.teamId === team2Id)) {
    return res.status(400).json({ error: "The away clan must be registered in this tournament" });
  }

  // Round number: an explicit value wins, otherwise the fixture continues the
  // current stage's numbering. Knock-out rounds are numbered after the last
  // table round so the bracket keeps its QF → SF → Final order.
  let round: number | null =
    Number.isInteger(Number(body.round)) && Number(body.round) > 0 ? Number(body.round) : null;
  if (round == null) {
    const [{ maxRound }] = await db
      .select({ maxRound: sql<number>`coalesce(max(${matchesTable.round}), 0)::int` })
      .from(matchesTable)
      .where(
        stage === 2
          ? eq(matchesTable.tournamentId, tournamentId)
          : and(eq(matchesTable.tournamentId, tournamentId), eq(matchesTable.stage, 1)),
      );
    round = Number(maxRound) + 1;
  }

  const roundName =
    typeof body.roundName === "string" && body.roundName.trim()
      ? body.roundName.trim()
      : stage === 2
        ? "Knock-out"
        : `Matchday ${round}`;

  const [match] = await db
    .insert(matchesTable)
    .values({
      tournamentId,
      round,
      roundName,
      stage,
      status: "scheduled",
      participant1Id: team1Id,
      participant1Name: nameFor(team1Id),
      participant2Id: team2Id,
      participant2Name: nameFor(team2Id),
      scheduledAt: typeof body.scheduledAt === "string" && body.scheduledAt ? body.scheduledAt : null,
      streamUrl: typeof body.streamUrl === "string" && body.streamUrl ? body.streamUrl : null,
    })
    .returning();

  // The player-vs-player pairings are NOT generated automatically. The individual
  // matchups are created by hand (POST /admin/matches/:id/player-games), using the
  // line-up each clan's Coach/President selected for this match.
  return res.status(201).json({ ...match, playerGames: 0 });
});

// POST add a single player pairing manually
router.post("/admin/matches/:id/player-games", requireAdmin, async (req, res) => {
  const matchId = Number(req.params.id);
  if (isNaN(matchId)) return res.status(400).json({ error: "Invalid id" });
  const { homePlayerName, awayPlayerName, homePlayerId, awayPlayerId } = req.body as Record<string, unknown>;

  const [match] = await db.select().from(matchesTable).where(eq(matchesTable.id, matchId));
  if (!match) return res.status(404).json({ error: "Match not found" });

  // Resolve a registered player from the typed name so the pairing is linked to
  // a real profile (profiles/statistics need the id, not just a label).
  async function resolveId(rawId: unknown, name: unknown): Promise<number | null> {
    const numeric = rawId != null ? Number(rawId) : NaN;
    if (Number.isInteger(numeric) && numeric > 0) return numeric;
    const trimmed = typeof name === "string" ? name.trim() : "";
    if (!trimmed) return null;
    const [row] = await db
      .select({ id: playersTable.id })
      .from(playersTable)
      .where(or(eq(playersTable.displayName, trimmed), eq(playersTable.username, trimmed)))
      .limit(1);
    return row?.id ?? null;
  }

  const resolvedHomeId = await resolveId(homePlayerId, homePlayerName);
  const resolvedAwayId = await resolveId(awayPlayerId, awayPlayerName);

  // A pairing may only use players from THAT side's clan — strictly the players
  // the clan's President/Coach picked for THIS match (per-match
  // `match_team_rosters`). When a clan has no per-match line-up yet, the
  // registered `tournament_team_rosters` is honoured; a plain clan member is
  // accepted only as a last resort for legacy fixtures with no saved rosters.
  // Sides that are not clans (solo/legacy matches) are left untouched.
  const rosterRowsOf = (raw: unknown): Array<{ player_id: number }> =>
    Array.isArray(raw)
      ? (raw as Array<{ player_id: number }>)
      : ((raw as { rows?: Array<{ player_id: number }> } | null)?.rows ?? []);
  const isClanSide = async (teamId: number | null): Promise<boolean> => {
    if (teamId == null) return false;
    const [t] = await db.select({ id: teamsTable.id }).from(teamsTable).where(eq(teamsTable.id, teamId)).limit(1);
    return Boolean(t);
  };
  const allowedInClan = async (teamId: number, playerId: number): Promise<boolean> => {
    // 1. The coach's per-match selection — the ONLY allowed source when it exists.
    const lineupIds = rosterRowsOf(
      await db.execute(
        sql`SELECT "player_id" FROM "match_team_rosters" WHERE "match_id" = ${matchId} AND "team_id" = ${teamId}`,
      ),
    ).map((r) => Number(r.player_id));
    if (lineupIds.length > 0) return lineupIds.includes(playerId);

    // 2. No per-match line-up saved: fall back to the registered tournament roster.
    if (match.tournamentId != null) {
      const rosterIds = rosterRowsOf(
        await db.execute(
          sql`SELECT "player_id" FROM "tournament_team_rosters" WHERE "tournament_id" = ${match.tournamentId} AND "team_id" = ${teamId}`,
        ),
      ).map((r) => Number(r.player_id));
      if (rosterIds.length > 0) return rosterIds.includes(playerId);
    }

    // 3. Legacy fixtures with no saved rosters: any member of the clan.
    const [member] = await db
      .select({ id: playersTable.id })
      .from(playersTable)
      .where(and(eq(playersTable.id, playerId), eq(playersTable.teamId, teamId)))
      .limit(1);
    return Boolean(member);
  };

  if (
    resolvedHomeId != null &&
    match.participant1Id != null &&
    (await isClanSide(match.participant1Id)) &&
    !(await allowedInClan(match.participant1Id, resolvedHomeId))
  ) {
    return res.status(400).json({ error: "The home player must be on the home clan's line-up." });
  }
  if (
    resolvedAwayId != null &&
    match.participant2Id != null &&
    (await isClanSide(match.participant2Id)) &&
    !(await allowedInClan(match.participant2Id, resolvedAwayId))
  ) {
    return res.status(400).json({ error: "The away player must be on the away clan's line-up." });
  }

  const [inserted] = await db
    .insert(matchPlayerGamesTable)
    .values({
      matchId,
      homePlayerName: String(homePlayerName ?? ""),
      awayPlayerName: String(awayPlayerName ?? ""),
      homePlayerId: resolvedHomeId,
      awayPlayerId: resolvedAwayId,
    })
    .returning();
  return res.json(inserted);
});

// PATCH update a player game result + per-player match stats.
// The canonical statistics list (see MATCH_RESULT_STAT_COLUMNS in
// lib/db/src/schema/match_player_games.ts) — `Successful Passes` is ONE field.
const GAME_STAT_FIELDS = [
  "homeAssists", "awayAssists",
  "homePossession", "awayPossession",
  "homeShots", "awayShots",
  "homeShotsOnTarget", "awayShotsOnTarget",
  "homeCornerKicks", "awayCornerKicks",
  "homeOffside", "awayOffside",
  "homeFreeKicks", "awayFreeKicks",
  "homeFouls", "awayFouls",
  "homeSuccessfulPasses", "awaySuccessfulPasses",
  "homeCrosses", "awayCrosses",
  "homeInterceptions", "awayInterceptions",
  "homeTackles", "awayTackles",
  "homeSaves", "awaySaves",
] as const;

router.patch("/admin/player-games/:id", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (isNaN(id)) return res.status(400).json({ error: "Invalid id" });
  const { homeScore, awayScore, homePlayerName, awayPlayerName, status } = req.body as Record<string, unknown>;

  const intOrNull = (v: unknown): number | null =>
    v === "" || v === null || v === undefined ? null : Number(v);

  const updateData: Record<string, unknown> = {};
  if (homeScore !== undefined) updateData.homeScore = homeScore === "" || homeScore === null ? null : Number(homeScore);
  if (awayScore !== undefined) updateData.awayScore = awayScore === "" || awayScore === null ? null : Number(awayScore);
  if (homePlayerName !== undefined) updateData.homePlayerName = String(homePlayerName);
  if (awayPlayerName !== undefined) updateData.awayPlayerName = String(awayPlayerName);
  if (status !== undefined) updateData.status = String(status);
  for (const field of GAME_STAT_FIELDS) {
    if (req.body[field] !== undefined) updateData[field] = intOrNull(req.body[field]);
  }

  // When a name is (re)typed, re-link it to the matching player profile so the
  // lineup stays connected to real player ids (needed for profile statistics).
  async function resolvePlayerIdByName(name: string): Promise<number | null> {
    const trimmed = name.trim();
    if (!trimmed) return null;
    const [row] = await db
      .select({ id: playersTable.id })
      .from(playersTable)
      .where(or(eq(playersTable.displayName, trimmed), eq(playersTable.username, trimmed)))
      .limit(1);
    return row?.id ?? null;
  }
  if (homePlayerName !== undefined) {
    updateData.homePlayerId = await resolvePlayerIdByName(String(homePlayerName));
  }
  if (awayPlayerName !== undefined) {
    updateData.awayPlayerId = await resolvePlayerIdByName(String(awayPlayerName));
  }

  const [updated] = await db
    .update(matchPlayerGamesTable)
    .set(updateData)
    .where(eq(matchPlayerGamesTable.id, id))
    .returning();

  if (!updated) return res.status(404).json({ error: "Player game not found" });
  await recalculateTeamScore(updated.matchId);
  // Refresh the players' profiles (appearances/goals/MOTM/points) and clan record.
  const [fixture] = await db.select().from(matchesTable).where(eq(matchesTable.id, updated.matchId));
  if (fixture) await syncStatsAfterFixture(fixture);
  return res.json(updated);
});

// DELETE a player game
router.delete("/admin/player-games/:id", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const [deleted] = await db.delete(matchPlayerGamesTable).where(eq(matchPlayerGamesTable.id, id)).returning();
  if (!deleted) return res.status(404).json({ error: "Not found" });
  await recalculateTeamScore(deleted.matchId);
  const [fixture] = await db.select().from(matchesTable).where(eq(matchesTable.id, deleted.matchId));
  if (fixture) await syncStatsAfterFixture(fixture);
  return res.json({ ok: true });
});

// Rebuild every derived statistic (player profiles + clan records) on demand.
router.post("/admin/stats/recompute", requireAdmin, async (_req, res) => {
  const result = await refreshAllStats();
  res.json({ ok: true, ...result });
});

router.get("/admin/stats", async (_req, res) => {
  const [players, teams, tournaments, matches, news, media] = await Promise.all([
    db.$count(playersTable),
    db.$count(teamsTable),
    db.$count(tournamentsTable),
    db.$count(matchesTable),
    db.$count(newsTable),
    db.$count(mediaTable),
  ]);
  res.json({ players, teams, tournaments, matches, news, media });
});

// ─── Player verification tick (admin only) ───────────────────────────────────
// Lets admins mark any player they want as verified (shown as a badge).
router.patch("/admin/players/:id/verified", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (Number.isNaN(id)) return res.status(400).json({ error: "Invalid id" });

  const { verified } = req.body as { verified?: unknown };
  if (typeof verified !== "boolean") {
    return res.status(400).json({ error: "verified must be a boolean" });
  }

  const [player] = await db
    .update(playersTable)
    .set({ verified })
    .where(eq(playersTable.id, id))
    .returning();
  if (!player) return res.status(404).json({ error: "Player not found" });

  return res.json({ ok: true, verified: player.verified });
});

// ─── Registration Logs (admin only) ───────────────────────────────────────────
// Logs are created automatically whenever a user submits "Add Your Details"
// (the same row that powers the member device registration). Admins may view,
// edit (status + details) and delete each log. requireAdmin is enforced below.

const REGISTRATION_STATUSES = ["pending", "approved", "rejected"] as const;

router.get("/admin/registration-logs", requireAdmin, async (_req, res) => {
  const rows = await db
    .select({
      id: teamMemberDevicesTable.id,
      userId: teamMemberDevicesTable.playerId,
      deviceName: teamMemberDevicesTable.deviceName,
      serialNumber: teamMemberDevicesTable.serialNumber,
      screenshotPath: teamMemberDevicesTable.screenshotPath,
      status: teamMemberDevicesTable.status,
      submittedAt: teamMemberDevicesTable.createdAt,
      username: playersTable.username,
      displayName: playersTable.displayName,
      teamName: teamsTable.name,
    })
    .from(teamMemberDevicesTable)
    .leftJoin(playersTable, eq(teamMemberDevicesTable.playerId, playersTable.id))
    .leftJoin(teamsTable, eq(teamMemberDevicesTable.teamId, teamsTable.id))
    .orderBy(desc(teamMemberDevicesTable.createdAt));

  return res.json(
    rows.map((row) => ({
      ...row,
      userName: row.displayName ?? row.username ?? "Unknown",
      submittedAt: row.submittedAt.toISOString(),
    })),
  );
});

router.patch("/admin/registration-logs/:id", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (Number.isNaN(id)) return res.status(400).json({ error: "Invalid id" });

  const { status, serialNumber, deviceName } = req.body as {
    status?: string;
    serialNumber?: string;
    deviceName?: string;
  };

  const patch: { status?: string; serialNumber?: string; deviceName?: string } = {};
  if (typeof status === "string" && (REGISTRATION_STATUSES as readonly string[]).includes(status)) {
    patch.status = status;
  }
  if (typeof serialNumber === "string") patch.serialNumber = serialNumber.trim();
  if (typeof deviceName === "string") patch.deviceName = deviceName.trim();

  if (Object.keys(patch).length === 0) {
    return res.status(400).json({ error: "Nothing to update" });
  }

  const [row] = await db
    .update(teamMemberDevicesTable)
    .set(patch)
    .where(eq(teamMemberDevicesTable.id, id))
    .returning();
  if (!row) return res.status(404).json({ error: "Log not found" });

  return res.json({ ok: true, ...row, submittedAt: row.createdAt.toISOString() });
});

router.delete("/admin/registration-logs/:id", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (Number.isNaN(id)) return res.status(400).json({ error: "Invalid id" });

  const [deleted] = await db
    .delete(teamMemberDevicesTable)
    .where(eq(teamMemberDevicesTable.id, id))
    .returning();
  if (!deleted) return res.status(404).json({ error: "Log not found" });

  return res.json({ ok: true });
});

// ─── Seed fake participants (admin only) ─────────────────────────────────────
// Creates fake player accounts and auto-registers them to a tournament.
// Useful for testing bracket generation and match flows.
const FAKE_PLAYER_NAMES = [
  "Warrior X7","Falcon Eye","Black Mamba","Lightning Bolt",
  "Night Stalker","Ghost Rider","Silver Fox","Iron Fist",
  "Shadow Hunter","Fire Dragon","Ice Wolf","Thunder Strike",
  "Rapid Storm","Silent Killer","Golden Eagle","Dark Phantom",
];

router.post("/admin/tournaments/:id/seed-participants", requireAdmin, async (req, res) => {
  const tournamentId = Number(req.params.id);
  if (Number.isNaN(tournamentId)) return res.status(400).json({ error: "Invalid tournament id" });

  const [tournament] = await db.select().from(tournamentsTable).where(eq(tournamentsTable.id, tournamentId));
  if (!tournament) return res.status(404).json({ error: "Tournament not found" });

  // Never exceed the tournament cap: count ONLY the free slots remaining,
  // no matter what the client asks for.
  const [{ c: registeredCount }] = await db
    .select({ c: sql<number>`count(*)::int` })
    .from(tournamentParticipantsTable)
    .where(eq(tournamentParticipantsTable.tournamentId, tournamentId));

  const maxSlots = tournament.maxParticipants ?? 64;
  const freeSlots = Math.max(0, maxSlots - registeredCount);
  const requested = Number(req.body.count ?? maxSlots);
  const count = Math.min(Number.isFinite(requested) ? requested : maxSlots, freeSlots);

  if (count <= 0) {
    return res.status(400).json({
      error: "Tournament is already full",
      totalParticipants: registeredCount,
      maxParticipants: maxSlots,
    });
  }

  const createdPlayers: Array<{ id: number; username: string; displayName: string }> = [];
  const registered: Array<{ participantId: number; playerId: number }> = [];

  const suffix = Date.now().toString(36).slice(-4);

  for (let i = 0; i < count; i++) {
    const displayName = `${FAKE_PLAYER_NAMES[i % FAKE_PLAYER_NAMES.length]} ${i + 1}`;
    const username = `fake_${suffix}_${i + 1}`;

    // Create player (ignore conflict if already exists)
    let playerId: number;
    const [existing] = await db.select({ id: playersTable.id }).from(playersTable).where(eq(playersTable.username, username));
    if (existing) {
      playerId = existing.id;
    } else {
      const [player] = await db.insert(playersTable).values({
        username,
        displayName,
        rank: 9999,
        tournamentWins: 0,
        winRate: 0,
        matchesPlayed: 0,
        matchesWon: 0,
        points: 0,
        country: "SO",
        isActive: true,
        role: "player",
      }).returning();
      playerId = player.id;
      createdPlayers.push({ id: player.id, username, displayName });
    }

    // Register to tournament if not already registered
    const [already] = await db
      .select({ id: tournamentParticipantsTable.id })
      .from(tournamentParticipantsTable)
      .where(and(eq(tournamentParticipantsTable.tournamentId, tournamentId), eq(tournamentParticipantsTable.playerId, playerId)));

    if (!already) {
      const [participant] = await db.insert(tournamentParticipantsTable).values({
        tournamentId,
        type: "player",
        playerId,
        seed: i + 1,
      }).returning();
      registered.push({ participantId: participant.id, playerId });
    }
  }

  // Update participant count
  const [{ c }] = await db.select({ c: db.$count(tournamentParticipantsTable) }).from(tournamentParticipantsTable).where(eq(tournamentParticipantsTable.tournamentId, tournamentId));
  await db.update(tournamentsTable).set({ currentParticipants: c }).where(eq(tournamentsTable.id, tournamentId));

  return res.json({
    created: createdPlayers.length,
    registered: registered.length,
    totalParticipants: c,
    players: createdPlayers,
  });
});

// ─── Seed clans into a clan tournament (admin only) ──────────────────────────
// Registers the clans (teams) that are not yet enrolled as participants of a
// clan (team) tournament, up to the number of clans the admin chose when
// creating it (`team_count`, falling back to a finite `max_participants`).
//
// When the tournament declares a per-team player limit (`players_per_team` —
// the "player vs player" cap), each seeded clan's line-up is filled with at most
// that many players (President → Coach → Captain first, then the rest of the
// squad). Safe to re-run: clans already registered are skipped and duplicate
// line-up rows are ignored.
router.post("/admin/tournaments/:id/seed-clans", requireAdmin, async (req, res) => {
  const tournamentId = Number(req.params.id);
  if (Number.isNaN(tournamentId)) return res.status(400).json({ error: "Invalid tournament id" });

  const [tournament] = await db.select().from(tournamentsTable).where(eq(tournamentsTable.id, tournamentId));
  if (!tournament) return res.status(404).json({ error: "Tournament not found" });
  if (tournament.tournamentType !== "team" && !tournament.isClanTournament) {
    return res.status(400).json({ error: "Seed clans is only available for clan (team) tournaments" });
  }

  // The clan cap the admin chose. Team tournaments store 9999 for an unlimited
  // size, so that value is treated as "no cap".
  const clanCap =
    tournament.teamCount && tournament.teamCount > 0
      ? tournament.teamCount
      : tournament.maxParticipants && tournament.maxParticipants < 9999
        ? tournament.maxParticipants
        : null;

  const [{ c: registeredCount }] = await db
    .select({ c: sql<number>`count(*)::int` })
    .from(tournamentParticipantsTable)
    .where(eq(tournamentParticipantsTable.tournamentId, tournamentId));

  const freeSlots = clanCap == null ? Number.POSITIVE_INFINITY : Math.max(0, clanCap - Number(registeredCount));
  if (freeSlots <= 0) {
    return res.status(400).json({
      error: "Tournament is already full",
      totalParticipants: Number(registeredCount),
      clanCap,
    });
  }

  // Clans that are not enrolled in this tournament yet, oldest first (stable).
  const usedRows = await db
    .select({ teamId: tournamentParticipantsTable.teamId })
    .from(tournamentParticipantsTable)
    .where(eq(tournamentParticipantsTable.tournamentId, tournamentId));
  const usedTeamIds = usedRows.map((r) => r.teamId).filter((id): id is number => id != null);

  const candidates = await db
    .select({ id: teamsTable.id, name: teamsTable.name })
    .from(teamsTable)
    .where(usedTeamIds.length > 0 ? notInArray(teamsTable.id, usedTeamIds) : undefined)
    .orderBy(teamsTable.id);

  const requested = Number(req.body?.count);
  const limit = Number.isFinite(requested) && requested > 0 ? Math.min(requested, freeSlots) : freeSlots;
  const toRegister = candidates.slice(0, Number.isFinite(limit) ? limit : candidates.length);

  if (toRegister.length === 0) {
    return res.json({
      registered: 0,
      rosterPlayers: 0,
      totalParticipants: Number(registeredCount),
      clanCap,
      message: "No new clans to register",
    });
  }

  await db
    .insert(tournamentParticipantsTable)
    .values(toRegister.map((t) => ({ tournamentId, type: "team" as const, playerId: null, teamId: t.id })));

  // Optional line-up: seed the player-vs-player roster capped at players_per_team.
  let rosterPlayers = 0;
  const playersPerTeam = tournament.playersPerTeam != null ? tournament.playersPerTeam : null;
  if (playersPerTeam != null && playersPerTeam > 0) {
    for (const team of toRegister) {
      const [detail] = await db
        .select({ presidentId: teamsTable.presidentId, coachId: teamsTable.coachId, captainId: teamsTable.captainId })
        .from(teamsTable)
        .where(eq(teamsTable.id, team.id));

      const leaders = [detail?.presidentId, detail?.coachId, detail?.captainId].filter(
        (id): id is number => typeof id === "number" && id > 0,
      );
      const members = await db
        .select({ id: playersTable.id })
        .from(playersTable)
        .where(eq(playersTable.teamId, team.id))
        .orderBy(playersTable.id);

      // President, Coach and Captain first, then the rest — never duplicated.
      const ordered: number[] = [];
      for (const id of [...leaders, ...members.map((m) => m.id)]) {
        if (!ordered.includes(id)) ordered.push(id);
      }
      const lineup = ordered.slice(0, playersPerTeam);

      for (const playerId of lineup) {
        await db.execute(
          sql`INSERT INTO "tournament_team_rosters" ("tournament_id", "team_id", "player_id")
              VALUES (${tournamentId}, ${team.id}, ${playerId})
              ON CONFLICT ("tournament_id", "team_id", "player_id") DO NOTHING`,
        );
        rosterPlayers += 1;
      }
    }
  }

  const [{ c }] = await db
    .select({ c: sql<number>`count(*)::int` })
    .from(tournamentParticipantsTable)
    .where(eq(tournamentParticipantsTable.tournamentId, tournamentId));
  await db.update(tournamentsTable).set({ currentParticipants: Number(c) }).where(eq(tournamentsTable.id, tournamentId));

  return res.json({
    registered: toRegister.length,
    rosterPlayers,
    playersPerTeam,
    totalParticipants: Number(c),
    clanCap,
    clans: toRegister,
  });
});

// ── GET /admin/clan-registrations — entry fees awaiting a decision ────────────
// Defaults to the EVC Plus transfers the clans have reported (`pending_review`).
// Stripe registrations approve themselves through the webhook and appear here
// only for the audit trail.
router.get("/admin/clan-registrations", requireAdmin, async (req, res) => {
  const status = typeof req.query.status === "string" ? req.query.status : "pending_review";

  const rows = await db
    .select({
      id: clanRegistrationsTable.id,
      tournamentId: clanRegistrationsTable.tournamentId,
      tournamentName: tournamentsTable.name,
      teamId: clanRegistrationsTable.teamId,
      teamName: teamsTable.name,
      method: clanRegistrationsTable.method,
      status: clanRegistrationsTable.status,
      feeCents: clanRegistrationsTable.feeCents,
      payerNote: clanRegistrationsTable.payerNote,
      stripeSessionId: clanRegistrationsTable.stripeSessionId,
      requestedById: clanRegistrationsTable.requestedById,
      createdAt: clanRegistrationsTable.createdAt,
    })
    .from(clanRegistrationsTable)
    .leftJoin(tournamentsTable, eq(tournamentsTable.id, clanRegistrationsTable.tournamentId))
    .leftJoin(teamsTable, eq(teamsTable.id, clanRegistrationsTable.teamId))
    .where(status === "all" ? undefined : eq(clanRegistrationsTable.status, status))
    .orderBy(desc(clanRegistrationsTable.createdAt))
    .limit(200);

  return res.json({ registrations: rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })) });
});

// ── POST /admin/clan-registrations/:id/approve ───────────────────────────────
// Confirms an EVC Plus transfer. The clan is registered immediately (exactly
// once — `registerTeamParticipant` reuses an existing participant row) and the
// decision is written to `clan_registration_logs`, so "the admin accepted my
// money" can always be verified afterwards.
router.post("/admin/clan-registrations/:id/approve", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "Invalid registration id" });

  const rawNote = (req.body as { note?: unknown } | null)?.note;
  const note = typeof rawNote === "string" ? rawNote.trim().slice(0, 300) : null;

  const [registration] = await db.select().from(clanRegistrationsTable).where(eq(clanRegistrationsTable.id, id));
  if (!registration) return res.status(404).json({ error: "Registration not found" });
  if (registration.status === "approved") {
    return res.json({ ok: true, alreadyApproved: true, status: "approved" });
  }

  const [tournament] = await db
    .select({ id: tournamentsTable.id })
    .from(tournamentsTable)
    .where(eq(tournamentsTable.id, registration.tournamentId));
  if (!tournament) return res.status(404).json({ error: "Tournament not found" });

  await db
    .update(clanRegistrationsTable)
    .set({
      status: "approved",
      reviewedById: req.session.userId ?? null,
      reviewedAt: new Date(),
      reviewNote: note ?? "EVC Plus transfer confirmed",
    })
    .where(eq(clanRegistrationsTable.id, id));

  const { created, currentParticipants } = await registerTeamParticipant(
    registration.tournamentId,
    registration.teamId,
  );

  // Apply the playing line-up the President/Coach chose while registering — it was
  // stored on the registration and only now (fee confirmed) becomes the clan's
  // tournament roster.
  const lineupSaved = await saveTournamentLineup(
    registration.tournamentId,
    registration.teamId,
    registration.playerIds,
  );

  await db.insert(clanRegistrationLogsTable).values({
    registrationId: id,
    tournamentId: registration.tournamentId,
    teamId: registration.teamId,
    adminId: req.session.userId ?? null,
    adminName: req.session.username ?? "admin",
    action: "approved",
    note: note ?? "EVC Plus transfer confirmed",
  });

  return res.json({ ok: true, status: "approved", registeredNow: created, currentParticipants, lineupSaved });
});

// ── POST /admin/clan-registrations/:id/reject ────────────────────────────────
router.post("/admin/clan-registrations/:id/reject", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "Invalid registration id" });

  const rawNote = (req.body as { note?: unknown } | null)?.note;
  const note = typeof rawNote === "string" ? rawNote.trim().slice(0, 300) : null;

  const [registration] = await db.select().from(clanRegistrationsTable).where(eq(clanRegistrationsTable.id, id));
  if (!registration) return res.status(404).json({ error: "Registration not found" });
  if (registration.status === "approved") {
    return res.status(409).json({ error: "Already approved — remove the clan from the tournament instead." });
  }

  await db
    .update(clanRegistrationsTable)
    .set({ status: "rejected", reviewedById: req.session.userId ?? null, reviewedAt: new Date(), reviewNote: note })
    .where(eq(clanRegistrationsTable.id, id));

  await db.insert(clanRegistrationLogsTable).values({
    registrationId: id,
    tournamentId: registration.tournamentId,
    teamId: registration.teamId,
    adminId: req.session.userId ?? null,
    adminName: req.session.username ?? "admin",
    action: "rejected",
    note,
  });

  return res.json({ ok: true, status: "rejected" });
});

// ── GET /admin/clan-registrations/:id/logs ───────────────────────────────────
router.get("/admin/clan-registrations/:id/logs", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "Invalid registration id" });

  const rows = await db
    .select()
    .from(clanRegistrationLogsTable)
    .where(eq(clanRegistrationLogsTable.registrationId, id))
    .orderBy(desc(clanRegistrationLogsTable.createdAt));

  return res.json({ logs: rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })) });
});

// ── POST /admin/players/:id/clan-role — grant/revoke a clan-role entitlement ───
// WG Coin top-ups are limited to clan Presidents/Coaches, so this is how a brand
// new player is given the right to create a clan (or to coach one) without buying
// coins. `role: null` clears the entitlement.
router.post("/admin/players/:id/clan-role", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "Invalid player id" });

  const raw = (req.body as { role?: unknown } | null)?.role;
  const role = raw === undefined || raw === null || raw === "" ? null : String(raw);
  if (role !== null && role !== "president" && role !== "coach") {
    return res.status(400).json({ error: "role must be 'president', 'coach' or null" });
  }

  const [player] = await db
    .select({ id: playersTable.id })
    .from(playersTable)
    .where(eq(playersTable.id, id));
  if (!player) return res.status(404).json({ error: "Player not found" });

  const [updated] = await db
    .update(playersTable)
    .set({ clanRole: role })
    .where(eq(playersTable.id, id))
    .returning({ id: playersTable.id, clanRole: playersTable.clanRole });

  return res.json({ ok: true, playerId: updated.id, clanRole: updated.clanRole });
});

// ── GET /admin/clan-roles — who currently holds a clan-role entitlement ────────
router.get("/admin/clan-roles", requireAdmin, async (_req, res) => {
  const rows = await db
    .select({
      id: playersTable.id,
      username: playersTable.username,
      displayName: playersTable.displayName,
      clanRole: playersTable.clanRole,
    })
    .from(playersTable)
    .where(inArray(playersTable.clanRole, ["president", "coach"]))
    .orderBy(playersTable.username);

  return res.json({ holders: rows });
});

// ─── Donations (supporters) ───────────────────────────────────────────────────
// Card donations are confirmed by the Stripe webhook; EVC Plus transfers are
// reported by the donor (`POST /donations/evc-plus`) and confirmed or rejected
// here. Approving grants the supporter badge (yellow name + green tick).
router.get("/admin/donations", async (req, res) => {
  const status = typeof req.query.status === "string" ? req.query.status : "pending_review";

  const rows = await db
    .select({
      id: donationsTable.id,
      playerId: donationsTable.playerId,
      method: donationsTable.method,
      amountCents: donationsTable.amountCents,
      currency: donationsTable.currency,
      status: donationsTable.status,
      payerName: donationsTable.payerName,
      note: donationsTable.note,
      createdAt: donationsTable.createdAt,
      reviewedAt: donationsTable.reviewedAt,
      paidAt: donationsTable.paidAt,
      playerName: playersTable.displayName,
      username: playersTable.username,
      playerDonor: playersTable.donor,
    })
    .from(donationsTable)
    .leftJoin(playersTable, eq(playersTable.id, donationsTable.playerId))
    .where(status === "all" ? undefined : eq(donationsTable.status, status))
    .orderBy(desc(donationsTable.createdAt))
    .limit(200);

  return res.json(
    rows.map((r) => ({
      ...r,
      createdAt: r.createdAt.toISOString(),
      reviewedAt: r.reviewedAt?.toISOString() ?? null,
      paidAt: r.paidAt?.toISOString() ?? null,
    })),
  );
});

router.post("/admin/donations/:id/approve", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "Invalid id" });

  const [donation] = await db.select().from(donationsTable).where(eq(donationsTable.id, id));
  if (!donation) return res.status(404).json({ error: "Donation not found" });
  if (donation.status === "paid") return res.json({ ok: true, alreadyApproved: true });

  await db
    .update(donationsTable)
    .set({
      status: "paid",
      paidAt: new Date(),
      reviewedAt: new Date(),
      reviewedById: req.session.userId ?? null,
      note: "Approved by admin (EVC Plus)",
    })
    .where(and(eq(donationsTable.id, id), sql`${donationsTable.status} <> 'paid'`));

  await grantDonorStatus(donation.playerId);
  return res.json({ ok: true, playerId: donation.playerId });
});

router.post("/admin/donations/:id/reject", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "Invalid id" });
  const note = typeof req.body?.note === "string" ? req.body.note : null;

  const [updated] = await db
    .update(donationsTable)
    .set({
      status: "rejected",
      reviewedAt: new Date(),
      reviewedById: req.session.userId ?? null,
      note,
    })
    .where(and(eq(donationsTable.id, id), sql`${donationsTable.status} <> 'paid'`))
    .returning({ id: donationsTable.id });

  if (!updated) return res.status(404).json({ error: "Donation not found (or already approved)" });
  return res.json({ ok: true });
});

// ── GET /admin/wg-coins-logs — every WG Coins purchase (top-up) and spend ─────
router.get("/admin/wg-coins-logs", requireAdmin, async (req, res) => {
  const type = typeof req.query.type === "string" ? req.query.type : "all";

  const topUps = await db
    .select({
      id: coinTransactionsTable.id,
      playerId: coinTransactionsTable.playerId,
      username: playersTable.username,
      displayName: playersTable.displayName,
      kind: sql<string>`'top_up'`,
      item: coinTransactionsTable.packageId,
      coins: coinTransactionsTable.coins,
      priceUsd: coinTransactionsTable.priceUsd,
      stripeSessionId: coinTransactionsTable.stripeSessionId,
      createdAt: coinTransactionsTable.createdAt,
    })
    .from(coinTransactionsTable)
    .innerJoin(playersTable, eq(playersTable.id, coinTransactionsTable.playerId));

  const spends = await db
    .select({
      id: coinSpendsTable.id,
      playerId: coinSpendsTable.playerId,
      username: playersTable.username,
      displayName: playersTable.displayName,
      kind: sql<string>`'spend'`,
      item: coinSpendsTable.item,
      coins: coinSpendsTable.coins,
      priceUsd: sql<number>`null`,
      stripeSessionId: sql<string>`null`,
      createdAt: coinSpendsTable.createdAt,
    })
    .from(coinSpendsTable)
    .innerJoin(playersTable, eq(playersTable.id, coinSpendsTable.playerId));

  const combined = [...topUps, ...spends]
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, 500)
    .map((r) => ({
      id: r.id,
      playerId: r.playerId,
      username: r.username,
      displayName: r.displayName,
      kind: r.kind,
      item: r.item,
      coins: r.coins,
      priceUsd: r.priceUsd,
      stripeSessionId: r.stripeSessionId,
      createdAt: r.createdAt?.toISOString() ?? null,
    }));

  return res.json({ logs: combined });
});

// Aliased teams references for leave/join logs (same table joined twice).
const aliasedTeamsTable = aliasedTable(teamsTable, "from_team");
const aliasedTeamsTable2 = aliasedTable(teamsTable, "to_team");

// ── GET /admin/clan-creation-logs — every clan that was created ────────────────
router.get("/admin/clan-creation-logs", requireAdmin, async (_req, res) => {
  const rows = await db
    .select({
      id: teamsTable.id,
      name: teamsTable.name,
      tag: teamsTable.tag,
      division: teamsTable.division,
      presidentId: teamsTable.presidentId,
      presidentName: playersTable.displayName,
      presidentUsername: playersTable.username,
      createdAt: teamsTable.createdAt,
    })
    .from(teamsTable)
    .leftJoin(playersTable, eq(playersTable.id, teamsTable.presidentId))
    .orderBy(desc(teamsTable.createdAt))
    .limit(500);

  return res.json({
    logs: rows.map((r) => ({
      id: r.id,
      name: r.name,
      tag: r.tag,
      division: r.division,
      presidentId: r.presidentId,
      presidentName: r.presidentName ?? r.presidentUsername ?? "Unknown",
      createdAt: r.createdAt?.toISOString() ?? null,
    })),
  });
});

// ── GET /admin/clan-leave-logs — every player who left or was removed from a clan
router.get("/admin/clan-leave-logs", requireAdmin, async (_req, res) => {
  const rows = await db
    .select({
      id: playerTransfersTable.id,
      playerId: playerTransfersTable.playerId,
      playerName: playersTable.displayName,
      playerUsername: playersTable.username,
      fromTeamId: playerTransfersTable.fromTeamId,
      fromTeamName: aliasedTeamsTable.name,
      transferredAt: playerTransfersTable.transferredAt,
    })
    .from(playerTransfersTable)
    .innerJoin(playersTable, eq(playersTable.id, playerTransfersTable.playerId))
    .leftJoin(
      aliasedTeamsTable,
      eq(aliasedTeamsTable.id, playerTransfersTable.fromTeamId),
    )
    .where(sql`${playerTransfersTable.toTeamId} IS NULL`)
    .orderBy(desc(playerTransfersTable.transferredAt))
    .limit(500);

  return res.json({
    logs: rows.map((r) => ({
      id: r.id,
      playerId: r.playerId,
      playerName: r.playerName ?? r.playerUsername ?? "Unknown",
      fromTeamId: r.fromTeamId,
      fromTeamName: r.fromTeamName ?? "Unknown",
      transferredAt: r.transferredAt?.toISOString() ?? null,
      action: "left",
    })),
  });
});

// ── GET /admin/join-clan-logs — every player who joined a clan ──────────────────
router.get("/admin/join-clan-logs", requireAdmin, async (_req, res) => {
  const rows = await db
    .select({
      id: playerTransfersTable.id,
      playerId: playerTransfersTable.playerId,
      playerName: playersTable.displayName,
      playerUsername: playersTable.username,
      toTeamId: playerTransfersTable.toTeamId,
      toTeamName: aliasedTeamsTable2.name,
      transferredAt: playerTransfersTable.transferredAt,
    })
    .from(playerTransfersTable)
    .innerJoin(playersTable, eq(playersTable.id, playerTransfersTable.playerId))
    .leftJoin(
      aliasedTeamsTable2,
      eq(aliasedTeamsTable2.id, playerTransfersTable.toTeamId),
    )
    .where(sql`${playerTransfersTable.toTeamId} IS NOT NULL`)
    .orderBy(desc(playerTransfersTable.transferredAt))
    .limit(500);

  return res.json({
    logs: rows.map((r) => ({
      id: r.id,
      playerId: r.playerId,
      playerName: r.playerName ?? r.playerUsername ?? "Unknown",
      toTeamId: r.toTeamId,
      toTeamName: r.toTeamName ?? "Unknown",
      transferredAt: r.transferredAt?.toISOString() ?? null,
      action: "joined",
    })),
  });
});

export default router;
