import { Router } from "express";
import { db } from "@workspace/db";
import { teamsTable, playersTable, newsTable, matchesTable, tournamentsTable, playerTransfersTable, clanSettingsTable, teamInvitesTable, seasonsTable, tournamentParticipantsTable, clanRegistrationsTable } from "@workspace/db";
import { transferSigningFeeCoins, signingFeeMillions } from "@workspace/db";
import { eq, and, ilike, isNotNull, inArray, desc, sql, or, aliasedTable } from "drizzle-orm";
import {
  ListTeamsQueryParams,
  GetTeamParams,
} from "@workspace/api-zod";

const router = Router();

// ── team role helpers ──────────────────────────────────────────────────────────
type TeamRole = "president" | "coach" | "captain" | "player";

// Admin/owner platform staff bypass ordinary member checks (kept from the old
// system) but the four team roles always come from the database, never the body.
function isPlatformStaff(req: import("express").Request) {
  if (req.session?.isAdmin) return true;
  const username = (req.session?.username ?? "").toLowerCase();
  return username === "black_tiger" || req.session?.role === "admin" || req.session?.role === "owner";
}

/** Read the single clan registration settings row (id = 1). */
async function getClanSettings() {
  const [settings] = await db.select().from(clanSettingsTable).where(eq(clanSettingsTable.id, 1));
  if (settings) return settings;
  // Row should exist via ensureClanSchema(); fall back to defaults if missing.
  const [created] = await db
    .insert(clanSettingsTable)
    .values({ id: 1, serieARegistrationOpen: true, serieBRegistrationOpen: false })
    .onConflictDoNothing()
    .returning();
  return created ?? {
    id: 1,
    serieARegistrationOpen: true,
    serieBRegistrationOpen: false,
  } as typeof clanSettingsTable.$inferSelect;
}

/** Which division a newly registering clan should join, or null when closed. */
async function resolveRegistrationDivision(): Promise<"serie_a" | "serie_b" | null> {
  const settings = await getClanSettings();
  if (settings.serieARegistrationOpen) return "serie_a";
  if (settings.serieBRegistrationOpen) return "serie_b";
  return null;
}

// Resolve the authenticated user's actual role in a team entirely from the DB.
async function resolveTeamRole(
  req: import("express").Request,
  team: typeof teamsTable.$inferSelect | null | undefined,
): Promise<TeamRole | null> {
  if (!team) return null;
  const uid = req.session?.userId;
  if (!uid) return null;
  if (team.presidentId === uid) return "president";
  if (team.coachId === uid) return "coach";
  if (team.captainId === uid) return "captain";
  const [m] = await db
    .select({ teamId: playersTable.teamId })
    .from(playersTable)
    .where(eq(playersTable.id, uid));
  return m?.teamId === team.id ? "player" : null;
}

async function resolveTeamWithCheck(req: import("express").Request, teamId: number) {
  const [team] = await db.select().from(teamsTable).where(eq(teamsTable.id, teamId));
  const role = await resolveTeamRole(req, team);
  return { team, role };
}

/** Error carrying an HTTP status, thrown from inside a transaction. */
function httpError(status: number, message: string): Error {
  const err = new Error(message) as Error & { status?: number };
  err.status = status;
  return err;
}

async function playerBrief(id: number | null) {
  if (id == null) return null;
  const [p] = await db
    .select({ id: playersTable.id, username: playersTable.username, displayName: playersTable.displayName, avatarUrl: playersTable.avatarUrl })
    .from(playersTable)
    .where(eq(playersTable.id, id));
  return p ? { id: p.id, username: p.username, name: p.displayName ?? p.username, displayName: p.displayName, avatarUrl: p.avatarUrl } : null;
}

// Enriched team payload shared by list / detail / mine endpoints.
// Each member is tagged with its role; leadership is exposed explicitly.
async function enrichTeam(t: typeof teamsTable.$inferSelect, selfId?: number) {
  const members = await db.select().from(playersTable).where(eq(playersTable.teamId, t.id));
  const withRoles = members.map((m) => {
    const teamRole: TeamRole =
      m.id === t.presidentId ? "president"
      : m.id === t.coachId ? "coach"
      : m.id === t.captainId ? "captain"
      : "player";
    return { ...m, teamName: t.name, teamRole, createdAt: m.createdAt.toISOString() };
  });
  let selfRole: TeamRole | null = null;
  if (selfId != null) {
    selfRole = withRoles.find((x) => x.id === selfId)?.teamRole ?? null;
  }
  const brief = (id: number | null) => withRoles.find((m) => m.id === id) ?? null;
  const leaderBrief = (id: number | null) => {
    const m = brief(id);
    return m ? { id: m.id, name: m.displayName ?? m.username, username: m.username, avatarUrl: m.avatarUrl } : null;
  };
  const president = leaderBrief(t.presidentId);
  const coach = leaderBrief(t.coachId);
  const captain = leaderBrief(t.captainId);
  return {
    ...t,
    president,
    coach,
    captain,
    captainName: captain?.name ?? "Unknown",
    presidentName: president?.name ?? "Unknown",
    memberCount: withRoles.length,
    members: withRoles,
    teammates: withRoles.filter((m) => m.teamRole === "player"),
    selfRole,
    createdAt: t.createdAt.toISOString(),
  };
}

// ── GET /teams ─────────────────────────────────────────────────────────────────
router.get("/teams", async (req, res) => {
  const query = ListTeamsQueryParams.safeParse(req.query);
  if (!query.success) return res.status(400).json({ error: "Invalid query" });

  const { search } = query.data;
  const teams = await db
    .select()
    .from(teamsTable)
    .where(search ? ilike(teamsTable.name, `%${search}%`) : undefined)
    .orderBy(teamsTable.points);

  const selfId = req.session?.userId;
  return res.json(await Promise.all(teams.map((t) => enrichTeam(t, selfId))));
});

// ── GET /teams/mine (current user's team, if any) ──────────────────────────────
router.get("/teams/mine", async (req, res) => {
  if (!req.session?.userId) return res.json(null);

  const userId = req.session.userId;
  const [team] = await db
    .select({ team: teamsTable })
    .from(teamsTable)
    .leftJoin(playersTable, eq(playersTable.teamId, teamsTable.id))
    .where(or(eq(teamsTable.coachId, userId), eq(teamsTable.captainId, userId), eq(teamsTable.presidentId, userId), eq(playersTable.id, userId)))
    .limit(1);

  return res.json(team?.team ? await enrichTeam(team.team, userId) : null);
});

// ── GET /teams/led-by-me (clans the current player leads) ─────────────────────
// Lightweight list used by the fixtures page: a clan fixture card shows the
// "Select Players" button only when the logged-in player is that clan's
// President or Coach. Returns `[]` for guests.
router.get("/teams/led-by-me", async (req, res) => {
  const userId = req.session?.userId;
  if (!userId) return res.json([]);

  const teams = await db
    .select({
      id: teamsTable.id,
      name: teamsTable.name,
      logoUrl: teamsTable.logoUrl,
      presidentId: teamsTable.presidentId,
      coachId: teamsTable.coachId,
    })
    .from(teamsTable)
    .where(or(eq(teamsTable.presidentId, userId), eq(teamsTable.coachId, userId)));

  return res.json(
    teams.map((t) => ({
      id: t.id,
      name: t.name,
      logoUrl: t.logoUrl,
      role: t.presidentId === userId ? "president" : "coach",
    })),
  );
});

// ── GET /players/discord-registered ───────────────────────────────────────────
// Returns all players who have logged in via Discord (have a discordId).
router.get("/players/discord-registered", async (_req, res) => {
  const players = await db
    .select({
      id: playersTable.id,
      username: playersTable.username,
      displayName: playersTable.displayName,
      avatarUrl: playersTable.avatarUrl,
      discordId: playersTable.discordId,
      teamId: playersTable.teamId,
    })
    .from(playersTable)
    .where(isNotNull(playersTable.discordId))
    .orderBy(playersTable.displayName);
  return res.json(players);
});

// ── POST /teams/register (requires auth) ──────────────────────────────────────
// The authenticated user automatically becomes the team President, Captain and
// Coach. Clan registration only needs a name and a logo; roles and the roster can
// be arranged later from the clan management page.
router.post("/teams/register", async (req, res) => {
  const userId = req.session?.userId;
  if (!userId) {
    return res.status(401).json({ error: "You must be logged in to register a team" });
  }

  // ── Clan-role gate ─────────────────────────────────────────────────────────
  // Creating a clan is NOT open to everyone: it requires the Clan President role,
  // which is bought with WG Coins (POST /coins/clan-roles/buy). The entitlement is
  // re-checked and consumed inside the transaction below, so two tabs cannot use
  // one purchase to create two clans. Platform staff may still create clans for
  // support reasons.
  const staff = isPlatformStaff(req);
  if (!staff) {
    const [me] = await db
      .select({ clanRole: playersTable.clanRole, teamId: playersTable.teamId })
      .from(playersTable)
      .where(eq(playersTable.id, userId));
    if (!me) return res.status(404).json({ error: "Player not found" });
    if (me.teamId != null) return res.status(409).json({ error: "You are already in a clan" });
    if (me.clanRole !== "president") {
      return res.status(403).json({
        error: "Creating a clan needs the Clan President role — buy it with WG Coins from the Buy Coins page.",
        code: "clan_president_role_required",
      });
    }
  }

  const { name, tag, description, logoUrl, coachId: rawCoachId, captainId: rawCaptainId, playerIds } = req.body ?? {};

  if (!name || typeof name !== "string" || name.trim().length < 2) {
    return res.status(400).json({ error: "Team name must be at least 2 characters" });
  }

  // Captain/Coach are optional: a clan can be registered with just its name and
  // logo, so the founder takes every leadership role by default.
  const captainId = rawCaptainId == null ? userId : Number(rawCaptainId);
  const coachId = rawCoachId == null ? userId : Number(rawCoachId);
  if (!Number.isInteger(captainId) || !Number.isInteger(coachId) || captainId <= 0 || coachId <= 0) {
    return res.status(400).json({ error: "Invalid Coach or Captain selection" });
  }

  // Coach and Captain are distinct only when both are explicitly chosen; the
  // founder may hold all three roles (the default name+logo registration).
  if (coachId !== captainId && (coachId === userId || captainId === userId)) {
    return res.status(400).json({ error: "The President must not also hold another team role" });
  }

  const extraIds: number[] = Array.isArray(playerIds)
    ? Array.from(new Set(playerIds.filter((id: unknown): id is number => Number.isInteger(id) && (id as number) > 0)))
    : [];
  if (extraIds.includes(userId) || extraIds.includes(coachId) || extraIds.includes(captainId)) {
    return res.status(400).json({ error: "President, Coach and Captain cannot also be listed as Players" });
  }

  // Everyone in the new squad: President + Coach + Captain + Players.
  const allPlayerIds = Array.from(new Set([userId, coachId, captainId, ...extraIds]));

  // An explicitly chosen Coach must hold the bought Clan Coach role (the founder
  // holding every role by default does not need a second entitlement).
  let consumeCoachEntitlement = false;
  if (!staff && coachId !== userId) {
    const [coach] = await db
      .select({ clanRole: playersTable.clanRole, teamId: playersTable.teamId })
      .from(playersTable)
      .where(eq(playersTable.id, coachId));
    if (!coach) return res.status(400).json({ error: "The selected Coach does not exist" });
    if (coach.teamId != null) return res.status(409).json({ error: "The selected Coach is already in a clan" });
    if (coach.clanRole !== "coach") {
      return res.status(403).json({
        error: "That player does not hold the Clan Coach role — they must buy it with WG Coins first.",
        code: "clan_coach_role_required",
      });
    }
    consumeCoachEntitlement = true;
  }

  try {
    // New clans join the currently open division (Serie A first, then Serie B).
    const division = await resolveRegistrationDivision();
    if (!division) {
      return res.status(403).json({ error: "Clan registration is currently closed" });
    }

    const team = await db.transaction(async (tx) => {
      const [existing] = await tx.select({ id: teamsTable.id }).from(teamsTable).where(eq(teamsTable.name, name.trim()));
      if (existing) {
        const err = new Error("A team with that name already exists");
        (err as any).status = 409;
        throw err;
      }

      // Verify every selected user actually exists (President/Coach/Captain/Players).
      const idArray = sql`ARRAY[${sql.join(allPlayerIds.map((id) => sql`${id}`), sql`, `)}]::int[]`;
      const lockedPlayers = await tx.execute(
        sql`SELECT id, display_name, username, team_id FROM players WHERE id = ANY(${idArray}) ORDER BY id FOR UPDATE`
      );
      const rows = (lockedPlayers as any).rows as { id: number; display_name: string | null; username: string; team_id: number | null }[];

      // Every requested id must exist.
      if (rows.length !== allPlayerIds.length) {
        const found = new Set(rows.map((p) => p.id));
        const missing = allPlayerIds.filter((id) => !found.has(id));
        const err = new Error(`One or more selected players do not exist: ${missing.join(", ")}`);
        (err as any).status = 400;
        throw err;
      }

      // None may already belong to a team.
      const alreadyTeamed = rows.filter((p) => p.team_id !== null);
      if (alreadyTeamed.length > 0) {
        const names = alreadyTeamed.map((p) => p.display_name ?? p.username).join(", ");
        const err = new Error(`The following player(s) already belong to a team: ${names}`);
        (err as any).status = 409;
        throw err;
      }

      const [newTeam] = await tx.insert(teamsTable).values({
        name: name.trim(),
        tag: tag ?? null,
        description: description ?? null,
        logoUrl: logoUrl ?? null,
        division,
        presidentId: userId,
        captainId,
        coachId,
      }).returning();

      // Consume the bought entitlements: the President (and the Coach, when one
      // was chosen) now hold real seats on the team row, so the entitlement can
      // never be spent on a second clan.
      if (!staff) {
        await tx.update(playersTable).set({ clanRole: null }).where(eq(playersTable.id, userId));
        if (consumeCoachEntitlement) {
          await tx.update(playersTable).set({ clanRole: null }).where(eq(playersTable.id, coachId));
        }
      }

      const updated = await tx
        .update(playersTable)
        .set({ teamId: newTeam.id, isFreeAgent: false })
        .where(inArray(playersTable.id, allPlayerIds))
        .returning({ id: playersTable.id });

      if (updated.length !== allPlayerIds.length) {
        const err = new Error("One or more players could not be assigned — they may have just joined another team");
        (err as any).status = 409;
        throw err;
      }

      return newTeam;
    });

    return res.status(201).json(await enrichTeam(team, userId));
  } catch (err: any) {
    const status = err.status ?? 500;
    return res.status(status).json({ error: err.message ?? "Registration failed" });
  }
});

// ── POST /teams (legacy — platform staff only) ────────────────────────────────
// Kept for admin compatibility, but it creates a clan with no President, so it
// must never be reachable by an ordinary player. Clan creation for players goes
// through POST /teams/register, which requires the bought Clan President role.
router.post("/teams", async (req, res) => {
  if (!isPlatformStaff(req)) return res.status(403).json({ error: "Only a platform administrator can create a clan directly" });
  const { name, tag, description, captainId } = req.body ?? {};
  if (!name) return res.status(400).json({ error: "name is required" });
  const [team] = await db.insert(teamsTable).values({
    name, tag, description,
    captainId: captainId ?? req.session?.userId ?? 1,
    coachId: req.session?.userId ?? null,
  }).returning();
  return res.status(201).json(await enrichTeam(team));
});

// ── GET /teams/clan-settings ──────────────────────────────────────────────────
// Public: the Clans page needs to know whether registration is open.
router.get("/teams/clan-settings", async (_req, res) => {
  try {
    const settings = await getClanSettings();
    return res.json({
      serieARegistrationOpen: settings.serieARegistrationOpen,
      serieBRegistrationOpen: settings.serieBRegistrationOpen,
    });
  } catch {
    return res.status(500).json({ error: "Failed to load clan settings" });
  }
});

// ── PATCH /teams/clan-settings (admin/owner) ──────────────────────────────────
// Toggle each division's registration window.
router.patch("/teams/clan-settings", async (req, res) => {
  if (!isPlatformStaff(req)) return res.status(403).json({ error: "Admin access required" });

  const body = (req.body ?? {}) as Record<string, unknown>;
  await getClanSettings(); // ensure the single row exists before updating

  const updates: Partial<typeof clanSettingsTable.$inferInsert> = {};
  if (typeof body.serieARegistrationOpen === "boolean") {
    updates.serieARegistrationOpen = body.serieARegistrationOpen;
    // Closing Serie A automatically opens Serie B so clans keep registering.
    if (!body.serieARegistrationOpen) updates.serieBRegistrationOpen = true;
  }
  if (typeof body.serieBRegistrationOpen === "boolean") {
    updates.serieBRegistrationOpen = body.serieBRegistrationOpen;
  }

  const [settings] = await db
    .update(clanSettingsTable)
    .set(updates)
    .where(eq(clanSettingsTable.id, 1))
    .returning();

  return res.json({
    serieARegistrationOpen: settings?.serieARegistrationOpen ?? true,
    serieBRegistrationOpen: settings?.serieBRegistrationOpen ?? false,
  });
});

router.get("/teams/:id", async (req, res) => {
  const params = GetTeamParams.safeParse(req.params);
  if (!params.success) return res.status(400).json({ error: "Invalid params" });

  const [team] = await db.select().from(teamsTable).where(eq(teamsTable.id, params.data.id));
  if (!team) return res.status(404).json({ error: "Team not found" });

  return res.json(await enrichTeam(team, req.session?.userId));
});

// ── PATCH /teams/:id/logo (president or coach only) ───────────────────────────
router.patch("/teams/:id/logo", async (req, res) => {
  if (!req.session?.userId) return res.status(401).json({ error: "Login required" });

  const teamId = Number(req.params.id);
  const logoUrl = req.body?.logoUrl;
  if (isNaN(teamId)) return res.status(400).json({ error: "Invalid team id" });
  if (typeof logoUrl !== "string" || !logoUrl.trim()) {
    return res.status(400).json({ error: "A logo path is required" });
  }

  const { team, role } = await resolveTeamWithCheck(req, teamId);
  if (!team) return res.status(404).json({ error: "Team not found" });
  if (role !== "president" && role !== "coach" && !isPlatformStaff(req)) {
    return res.status(403).json({ error: "Only the President or Coach can change the team logo" });
  }

  await db.update(teamsTable).set({ logoUrl: logoUrl.trim() }).where(eq(teamsTable.id, teamId));
  return res.json({ ok: true, logoUrl: logoUrl.trim() });
});

// ── DELETE /teams/:id (team owner only) ───────────────────────────────────────
router.delete("/teams/:id", async (req, res) => {
  if (!req.session?.userId) return res.status(401).json({ error: "Login required" });

  const teamId = Number(req.params.id);
  if (isNaN(teamId)) return res.status(400).json({ error: "Invalid team id" });

  try {
    const { team } = await resolveTeamWithCheck(req, teamId);
    if (!team) return res.status(404).json({ error: "Team not found" });

    // Teams can only be deleted by platform administrators (owner/admin).
    // Presidents, coaches, captains and players can never delete a clan.
    if (!isPlatformStaff(req)) {
      return res.status(403).json({ error: "Only a platform administrator can delete a team" });
    }

    await db.transaction(async (tx) => {
      // Release the roster so players can join another team after deletion.
      await tx.update(playersTable)
        .set({ teamId: null, isFreeAgent: true })
        .where(eq(playersTable.teamId, teamId));

      // Keep historical records, but remove active references to the team.
      await tx.execute(sql`UPDATE news SET team_id = NULL WHERE team_id = ${teamId}`);
      await tx.execute(sql`UPDATE tournament_participants SET team_id = NULL WHERE team_id = ${teamId}`);
      const playerTransfersTable = await tx.execute(
        sql`SELECT to_regclass('public.player_transfers') AS table_name`,
      );
      if ((playerTransfersTable.rows[0] as { table_name?: string | null })?.table_name) {
        await tx.execute(sql`UPDATE player_transfers SET from_team_id = NULL WHERE from_team_id = ${teamId}`);
        await tx.execute(sql`UPDATE player_transfers SET to_team_id = NULL WHERE to_team_id = ${teamId}`);
      }

      // This table was added after the original schema and may not exist in
      // older databases. Deletion should not fail just because it is absent.
      const squadImagesTable = await tx.execute(
        sql`SELECT to_regclass('public.team_squad_images') AS table_name`,
      );
      if ((squadImagesTable.rows[0] as { table_name?: string | null })?.table_name) {
        await tx.execute(sql`DELETE FROM team_squad_images WHERE team_id = ${teamId}`);
      }

      await tx.delete(teamsTable).where(eq(teamsTable.id, teamId));
    });

    return res.json({ ok: true });
  } catch (error) {
    req.log.error({ err: error, teamId }, "Failed to delete team");
    return res.status(500).json({ error: "Unable to delete the team right now. Please try again." });
  }
});

// ── PATCH /teams/:id (edit team info; president or coach) ─────────────────────
router.patch("/teams/:id", async (req, res) => {
  if (!req.session?.userId) return res.status(401).json({ error: "Login required" });
  const teamId = Number(req.params.id);
  if (isNaN(teamId)) return res.status(400).json({ error: "Invalid team id" });

  const { name, tag, description } = req.body ?? {};
  if (name != null && (typeof name !== "string" || name.trim().length < 2)) {
    return res.status(400).json({ error: "Team name must be at least 2 characters" });
  }

  const { team, role } = await resolveTeamWithCheck(req, teamId);
  if (!team) return res.status(404).json({ error: "Team not found" });
  if (role !== "president" && role !== "coach" && !isPlatformStaff(req)) {
    return res.status(403).json({ error: "Only the President or Coach can edit team information" });
  }

  await db.update(teamsTable).set({
    name: name != null ? name.trim() : team.name,
    tag: tag != null ? (typeof tag === "string" ? tag.trim() : null) : team.tag,
    description: description != null ? (typeof description === "string" ? description : null) : team.description,
  }).where(eq(teamsTable.id, teamId));

  const [updated] = await db.select().from(teamsTable).where(eq(teamsTable.id, teamId));
  return res.json(await enrichTeam(updated, req.session?.userId));
});

// ── POST /teams/:id/players (add players; president or coach) ─────────────────
router.post("/teams/:id/players", async (req, res) => {
  if (!req.session?.userId) return res.status(401).json({ error: "Login required" });
  const teamId = Number(req.params.id);
  const { playerIds } = req.body ?? {};
  if (isNaN(teamId)) return res.status(400).json({ error: "Invalid team id" });

  const ids = Array.isArray(playerIds)
    ? Array.from(new Set(playerIds.filter((id: unknown): id is number => Number.isInteger(id) && (id as number) > 0)))
    : [];
  if (ids.length === 0) return res.status(400).json({ error: "At least one player id is required" });

  const { team, role } = await resolveTeamWithCheck(req, teamId);
  if (!team) return res.status(404).json({ error: "Team not found" });
  if (role !== "president" && role !== "coach" && !isPlatformStaff(req)) {
    return res.status(403).json({ error: "Only the President or Coach can add players" });
  }

  // Legacy direct add: this used to put players straight on the roster with no
  // consent and no fee, which both the invitation-only rule and the paid-signing
  // rule forbid. Platform staff keep it as a support override; everyone else
  // signs players through the chat contract flow.
  if (!isPlatformStaff(req)) {
    return res.status(409).json({
      error: "Players are signed from the chat: open \"Add Player\", pick the player and send the contract offer.",
      code: "paid_transfer_required",
    });
  }

  const conflictIds = [team.presidentId, team.coachId, team.captainId];
  if (ids.some((id) => conflictIds.includes(id))) {
    return res.status(400).json({ error: "Cannot add a player who already holds a team role" });
  }

  try {
    await db.transaction(async (tx) => {
      const idArray = sql`ARRAY[${sql.join(ids.map((id) => sql`${id}`), sql`, `)}]::int[]`;
      const locked = await tx.execute(sql`SELECT id, team_id FROM players WHERE id = ANY(${idArray}) ORDER BY id FOR UPDATE`);
      const rows = (locked as any).rows as { id: number; team_id: number | null }[];
      if (rows.length !== ids.length) {
        const found = new Set(rows.map((p) => p.id));
        const missing = ids.filter((id) => !found.has(id));
        const err = new Error(`One or more players do not exist: ${missing.join(", ")}`);
        (err as any).status = 400;
        throw err;
      }
      const alreadyTeamed = rows.filter((p) => p.team_id !== null);
      if (alreadyTeamed.length > 0) {
        const err = new Error("One or more selected players already belong to a team");
        (err as any).status = 409;
        throw err;
      }
      await tx.update(playersTable).set({ teamId, isFreeAgent: false }).where(inArray(playersTable.id, ids));
      await tx.insert(playerTransfersTable).values(ids.map((pid) => ({ playerId: pid, toTeamId: teamId, fromTeamId: teamId })));
    });
  } catch (err: any) {
    return res.status(err.status ?? 500).json({ error: err.message ?? "Could not add players" });
  }

  const [updated] = await db.select().from(teamsTable).where(eq(teamsTable.id, teamId));
  return res.json(await enrichTeam(updated, req.session?.userId));
});

// ── POST /teams/:id/direct-add  (platform staff only) ─────────────────────────
// The free direct signing is a platform-staff tool again: a President/Coach
// signs players through the PAID agent-chat flow (WG Coins) — open "Add Player",
// pick the player, send the contract offer and pay the fee exactly like on the
// Transfer Market. This endpoint keeps the same bookkeeping as the invite-accept
// flow (roster move, transfer row, contract signature, pending-invite cleanup)
// for administrators who need to place a player by hand.
router.post("/teams/:id/direct-add", async (req, res) => {
  const me = req.session?.userId;
  if (!me) return res.status(401).json({ error: "Login required" });

  const teamId = Number(req.params.id);
  if (isNaN(teamId)) return res.status(400).json({ error: "Invalid team id" });

  const body = (req.body ?? {}) as { playerId?: unknown; seasons?: unknown };
  const playerId = Number(body.playerId);
  if (!Number.isInteger(playerId) || playerId <= 0) {
    return res.status(400).json({ error: "playerId is required" });
  }
  const seasons = Number(body.seasons) === 2 ? 2 : 1;

  const [team] = await db.select().from(teamsTable).where(eq(teamsTable.id, teamId));
  if (!team) return res.status(404).json({ error: "Team not found" });

  const role = await resolveTeamRole(req, team);
  if (role !== "president" && role !== "coach" && !isPlatformStaff(req))
    return res.status(403).json({ error: "Only the President or Coach can add players" });

  // President/Coach sign players with WG Coins through the agent chat — the free
  // path is reserved for platform staff.
  if (!isPlatformStaff(req)) {
    return res.status(409).json({
      error: 'Players are signed from the chat: open "Add Player", pick the player and send the contract offer.',
      code: "paid_transfer_required",
    });
  }

  if (playerId === me) return res.status(400).json({ error: "You cannot add yourself" });

  try {
    const result = await db.transaction(async (tx) => {
      // Lock the player row so a double click (or a competing invitation accept)
      // can never add the same player to two clans at once.
      const locked = await tx.execute(
        sql`SELECT id, team_id, username FROM players WHERE id = ${playerId} FOR UPDATE`,
      );
      const player = ((locked as unknown as { rows: { id: number; team_id: number | null; username: string }[] }).rows ?? [])[0];
      if (!player) throw httpError(404, "Player not found");
      if (player.team_id !== null) {
        throw httpError(409, "That player is already in a clan — only players without a clan can be added here");
      }

      await tx.update(playersTable).set({ teamId: team.id, isFreeAgent: false }).where(eq(playersTable.id, playerId));
      await tx.insert(playerTransfersTable).values({ playerId, fromTeamId: null, toTeamId: team.id });

      // Sign the contract for the chosen length, stamped with the season it was
      // signed in (the same rules the invitation flow uses).
      const [currentSeason] = await tx
        .select({ id: seasonsTable.id })
        .from(seasonsTable)
        .where(eq(seasonsTable.isCurrent, true))
        .limit(1);
      await tx
        .update(playersTable)
        .set({
          contractSeasons: seasons,
          contractSeasonsLeft: seasons,
          contractSignedSeasonId: currentSeason?.id ?? null,
        })
        .where(eq(playersTable.id, playerId));

      // One clan per player: every other pending invitation is now moot.
      await tx
        .update(teamInvitesTable)
        .set({ status: "cancelled", respondedAt: new Date() })
        .where(and(eq(teamInvitesTable.invitedPlayerId, playerId), eq(teamInvitesTable.status, "pending")));

      return { playerId, username: player.username, seasons };
    });

    return res.json({ ok: true, joined: true, ...result });
  } catch (err) {
    const status = (err as { status?: number }).status ?? 500;
    if (status === 500) console.error("[teams] direct add failed", err);
    return res.status(status).json({ error: err instanceof Error ? err.message : "Could not add the player" });
  }
});

// ── DELETE /teams/:id/players/:playerId (remove a player; president or coach) ─
router.delete("/teams/:id/players/:playerId", async (req, res) => {
  if (!req.session?.userId) return res.status(401).json({ error: "Login required" });
  const teamId = Number(req.params.id);
  const playerId = Number(req.params.playerId);
  if (isNaN(teamId) || isNaN(playerId)) return res.status(400).json({ error: "Invalid id" });

  const { team, role } = await resolveTeamWithCheck(req, teamId);
  if (!team) return res.status(404).json({ error: "Team not found" });
  // President, Coach and Captain can all manage the roster.
  if (role !== "president" && role !== "coach" && role !== "captain" && !isPlatformStaff(req)) {
    return res.status(403).json({ error: "Only the President, Coach or Captain can remove players" });
  }

  const leaders = [team.presidentId, team.coachId, team.captainId];
  if (leaders.includes(playerId)) {
    return res.status(400).json({ error: "Leadership roles cannot be removed from the roster — change the role first" });
  }

  const [member] = await db.select({ teamId: playersTable.teamId }).from(playersTable).where(eq(playersTable.id, playerId));
  if (!member || member.teamId !== teamId) {
    return res.status(404).json({ error: "Player is not a member of this team" });
  }

  await db.transaction(async (tx) => {
    await tx.update(playersTable).set({ teamId: null, isFreeAgent: true }).where(eq(playersTable.id, playerId));
    await tx.insert(playerTransfersTable).values({ playerId, fromTeamId: teamId, toTeamId: null });
  });

  const [updated] = await db.select().from(teamsTable).where(eq(teamsTable.id, teamId));
  return res.json(await enrichTeam(updated, req.session?.userId));
});

// ── PATCH /teams/:id/captain (change captain; president or coach) ─────────────
router.patch("/teams/:id/captain", async (req, res) => {
  if (!req.session?.userId) return res.status(401).json({ error: "Login required" });
  const teamId = Number(req.params.id);
  const { captainId } = req.body ?? {};
  const targetId = captainId ?? req.body?.playerId;
  if (isNaN(teamId) || !Number.isInteger(targetId) || targetId <= 0) {
    return res.status(400).json({ error: "Invalid captain id" });
  }

  const { team, role } = await resolveTeamWithCheck(req, teamId);
  if (!team) return res.status(404).json({ error: "Team not found" });
  if (role !== "president" && role !== "coach" && !isPlatformStaff(req)) {
    return res.status(403).json({ error: "Only the President or Coach can change the Captain" });
  }
  if (targetId === team.presidentId || targetId === team.coachId) {
    return res.status(400).json({ error: "The Captain must be a regular team member, not the President or Coach" });
  }
  const [candidate] = await db.select({ teamId: playersTable.teamId }).from(playersTable).where(eq(playersTable.id, targetId));
  if (!candidate || candidate.teamId !== teamId) {
    return res.status(400).json({ error: "The new Captain must already be a member of this team" });
  }

  await db.update(teamsTable).set({ captainId: targetId }).where(eq(teamsTable.id, teamId));
  const [updated] = await db.select().from(teamsTable).where(eq(teamsTable.id, teamId));
  return res.json(await enrichTeam(updated, req.session?.userId));
});

// ── PATCH /teams/:id/coach (change coach; president only) ─────────────────────
router.patch("/teams/:id/coach", async (req, res) => {
  if (!req.session?.userId) return res.status(401).json({ error: "Login required" });
  const teamId = Number(req.params.id);
  const { coachId } = req.body ?? {};
  const targetId = coachId ?? req.body?.playerId;
  if (isNaN(teamId) || !Number.isInteger(targetId) || targetId <= 0) {
    return res.status(400).json({ error: "Invalid coach id" });
  }

  const { team, role } = await resolveTeamWithCheck(req, teamId);
  if (!team) return res.status(404).json({ error: "Team not found" });
  if (role !== "president" && !isPlatformStaff(req)) {
    return res.status(403).json({ error: "Only the President can change the Coach" });
  }
  if (targetId === team.presidentId || targetId === team.captainId) {
    return res.status(400).json({ error: "The Coach must be a regular team member, not the President or Captain" });
  }
  const [candidate] = await db.select({ teamId: playersTable.teamId }).from(playersTable).where(eq(playersTable.id, targetId));
  if (!candidate || candidate.teamId !== teamId) {
    return res.status(400).json({ error: "The new Coach must already be a member of this team" });
  }

  await db.update(teamsTable).set({ coachId: targetId }).where(eq(teamsTable.id, teamId));
  const [updated] = await db.select().from(teamsTable).where(eq(teamsTable.id, teamId));
  return res.json(await enrichTeam(updated, req.session?.userId));
});

// ── POST /teams/:id/transfer (transfer President; president only) ─────────────
router.post("/teams/:id/transfer", async (req, res) => {
  if (!req.session?.userId) return res.status(401).json({ error: "Login required" });
  const teamId = Number(req.params.id);
  const { newPresidentId } = req.body ?? {};
  if (isNaN(teamId) || !Number.isInteger(newPresidentId) || newPresidentId <= 0) {
    return res.status(400).json({ error: "Invalid member id" });
  }

  const { team, role } = await resolveTeamWithCheck(req, teamId);
  if (!team) return res.status(404).json({ error: "Team not found" });
  if (role !== "president" && !isPlatformStaff(req)) {
    return res.status(403).json({ error: "Only the current President can transfer ownership" });
  }

  const [candidate] = await db.select({ teamId: playersTable.teamId }).from(playersTable).where(eq(playersTable.id, newPresidentId));
  if (!candidate || candidate.teamId !== teamId) {
    return res.status(400).json({ error: "The new President must already be a member of this team" });
  }
  if (newPresidentId === team.presidentId) {
    return res.status(400).json({ error: "That member is already the President" });
  }

  await db.update(teamsTable).set({
    presidentId: newPresidentId,
    coachId: team.coachId === newPresidentId ? null : team.coachId,
    captainId: team.captainId === newPresidentId ? null : team.captainId,
  } as any).where(eq(teamsTable.id, teamId));

  const [updated] = await db.select().from(teamsTable).where(eq(teamsTable.id, teamId));
  return res.json(await enrichTeam(updated, req.session?.userId));
});

// ── POST /teams/:id/leave (any member) ────────────────────────────────────────
// Leaving a clan is disabled — players cannot leave their clan.
router.post("/teams/:id/leave", async (_req, res) => {
  return res.status(403).json({ error: "Leaving a clan is not allowed." });
});

// ── GET /teams/:id/squad-images ───────────────────────────────────────────────
router.get("/teams/:id/squad-images", async (req, res) => {
  const teamId = Number(req.params.id);
  if (isNaN(teamId)) return res.status(400).json({ error: "Invalid team id" });

  const rows = await db.execute(
    sql`SELECT id, team_id, object_path, caption, uploaded_by, created_at FROM team_squad_images WHERE team_id = ${teamId} ORDER BY created_at DESC`
  );
  return res.json(rows.rows.map((r: any) => ({
    ...r,
    createdAt: r.created_at,
    teamId: r.team_id,
    objectPath: r.object_path,
    uploadedBy: r.uploaded_by,
  })));
});

// ── GET /teams/:id/transfers (player movement history for this team) ───────────
router.get("/teams/:id/transfers", async (req, res) => {
  const teamId = Number(req.params.id);
  if (isNaN(teamId)) return res.status(400).json({ error: "Invalid team id" });

  const fromTeams = aliasedTable(teamsTable, "from_team");
  const toTeams = aliasedTable(teamsTable, "to_team");
  const rows = await db
    .select({
      id: playerTransfersTable.id,
      playerId: playerTransfersTable.playerId,
      playerName: playersTable.displayName,
      playerUsername: playersTable.username,
      avatarUrl: playersTable.avatarUrl,
      fromTeamId: playerTransfersTable.fromTeamId,
      fromTeamName: fromTeams.name,
      toTeamId: playerTransfersTable.toTeamId,
      toTeamName: toTeams.name,
      transferredAt: playerTransfersTable.transferredAt,
    })
    .from(playerTransfersTable)
    .innerJoin(playersTable, eq(playersTable.id, playerTransfersTable.playerId))
    .leftJoin(fromTeams, eq(fromTeams.id, playerTransfersTable.fromTeamId))
    .leftJoin(toTeams, eq(toTeams.id, playerTransfersTable.toTeamId))
    .where(or(eq(playerTransfersTable.fromTeamId, teamId), eq(playerTransfersTable.toTeamId, teamId)))
    .orderBy(desc(playerTransfersTable.transferredAt));

  return res.json(rows.map((row) => ({
    ...row,
    transferredAt: row.transferredAt.toISOString(),
  })));
});

// ── POST /teams/:id/squad-images (coach or captain only) ──────────────────────
router.post("/teams/:id/squad-images", async (req, res) => {
  if (!req.session?.userId) return res.status(401).json({ error: "Login required" });

  const teamId = Number(req.params.id);
  if (isNaN(teamId)) return res.status(400).json({ error: "Invalid team id" });

  const [team] = await db.select().from(teamsTable).where(eq(teamsTable.id, teamId));
  if (!team) return res.status(404).json({ error: "Team not found" });

  const uid = req.session.userId;
  if (uid !== team.coachId && uid !== team.captainId && uid !== team.presidentId)
    return res.status(403).json({ error: "Only a team leader can manage squad images" });

  const { objectPath, caption } = req.body ?? {};
  if (!objectPath || typeof objectPath !== "string")
    return res.status(400).json({ error: "objectPath is required" });

  const [row] = await db.execute(
    sql`INSERT INTO team_squad_images (team_id, object_path, caption, uploaded_by) VALUES (${teamId}, ${objectPath}, ${caption ?? null}, ${uid}) RETURNING id, team_id, object_path, caption, uploaded_by, created_at`
  ) as any;
  const r = (row as any).rows?.[0] ?? row;
  return res.status(201).json({
    id: r.id, teamId: r.team_id, objectPath: r.object_path,
    caption: r.caption, uploadedBy: r.uploaded_by, createdAt: r.created_at,
  });
});

// ── DELETE /teams/:id/squad-images/:imageId (coach or captain only) ───────────
router.delete("/teams/:id/squad-images/:imageId", async (req, res) => {
  if (!req.session?.userId) return res.status(401).json({ error: "Login required" });

  const teamId = Number(req.params.id);
  const imageId = Number(req.params.imageId);
  if (isNaN(teamId) || isNaN(imageId)) return res.status(400).json({ error: "Invalid id" });

  const [team] = await db.select().from(teamsTable).where(eq(teamsTable.id, teamId));
  if (!team) return res.status(404).json({ error: "Team not found" });

  const uid = req.session.userId;
  if (uid !== team.coachId && uid !== team.captainId && uid !== team.presidentId)
    return res.status(403).json({ error: "Only a team leader can delete squad images" });

  await db.execute(sql`DELETE FROM team_squad_images WHERE id = ${imageId} AND team_id = ${teamId}`);
  return res.json({ ok: true });
});

// ── GET /teams/:id/news ────────────────────────────────────────────────────────
router.get("/teams/:id/news", async (req, res) => {
  const teamId = Number(req.params.id);
  if (isNaN(teamId)) return res.status(400).json({ error: "Invalid team id" });

  const articles = await db
    .select()
    .from(newsTable)
    .where(eq(newsTable.teamId, teamId))
    .orderBy(desc(newsTable.publishedAt));

  return res.json(articles.map((a) => ({
    ...a,
    publishedAt: a.publishedAt.toISOString(),
    createdAt: a.createdAt.toISOString(),
  })));
});

// ── POST /teams/:id/news (coach or captain only) ───────────────────────────────
router.post("/teams/:id/news", async (req, res) => {
  if (!req.session?.userId) return res.status(401).json({ error: "Login required" });

  const teamId = Number(req.params.id);
  if (isNaN(teamId)) return res.status(400).json({ error: "Invalid team id" });

  const [team] = await db.select().from(teamsTable).where(eq(teamsTable.id, teamId));
  if (!team) return res.status(404).json({ error: "Team not found" });

  const uid = req.session.userId;
  if (uid !== team.coachId && uid !== team.captainId && uid !== team.presidentId) {
    return res.status(403).json({ error: "Only a team leader can post team news" });
  }

  const { title, content, excerpt } = req.body ?? {};
  if (!title || typeof title !== "string" || title.trim().length < 3)
    return res.status(400).json({ error: "Title must be at least 3 characters" });
  if (!content || typeof content !== "string" || content.trim().length < 10)
    return res.status(400).json({ error: "Content must be at least 10 characters" });

  const [author] = await db
    .select({ displayName: playersTable.displayName, username: playersTable.username })
    .from(playersTable)
    .where(eq(playersTable.id, uid));

  const base = title.toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "").substring(0, 60);
  const slug = `${base}-${Date.now()}`;

  const [article] = await db
    .insert(newsTable)
    .values({
      title: title.trim(),
      content: content.trim(),
      excerpt: excerpt?.trim() ?? title.trim().substring(0, 120),
      slug,
      category: "club",
      teamId,
      authorId: uid,
      authorName: author?.displayName ?? author?.username ?? "Unknown",
      isFeatured: false,
    })
    .returning();

  return res.status(201).json({
    ...article,
    publishedAt: article.publishedAt.toISOString(),
    createdAt: article.createdAt.toISOString(),
  });
});

// ── GET /teams/:id/fixtures (every match drawn for the clan) ──────────────────
// Returns ALL of the clan's team-tournament fixtures — scheduled, live AND
// completed — so the clan profile's Fixtures tab shows the full draw grouped by
// round ("Round 1", "Round 2", …) and keeps showing results after they come in.
// Clan tournaments may be stored with the default "solo" type, so the clan flag
// counts too (same rule as everywhere else in the app).
router.get("/teams/:id/fixtures", async (req, res) => {
  const teamId = Number(req.params.id);
  if (isNaN(teamId)) return res.status(400).json({ error: "Invalid team id" });

  const matches = await db
    .select({
      id: matchesTable.id,
      tournamentId: matchesTable.tournamentId,
      tournamentName: tournamentsTable.name,
      round: matchesTable.round,
      roundName: matchesTable.roundName,
      stage: matchesTable.stage,
      status: matchesTable.status,
      participant1Id: matchesTable.participant1Id,
      participant1Name: matchesTable.participant1Name,
      participant1Score: matchesTable.participant1Score,
      participant2Id: matchesTable.participant2Id,
      participant2Name: matchesTable.participant2Name,
      participant2Score: matchesTable.participant2Score,
      winnerId: matchesTable.winnerId,
      winnerName: matchesTable.winnerName,
      scheduledAt: matchesTable.scheduledAt,
      streamUrl: matchesTable.streamUrl,
      manOfTheMatchName: matchesTable.manOfTheMatchName,
    })
    .from(matchesTable)
    .leftJoin(tournamentsTable, eq(matchesTable.tournamentId, tournamentsTable.id))
    .where(
      sql`(${matchesTable.participant1Id} = ${teamId} OR ${matchesTable.participant2Id} = ${teamId})
          AND ${matchesTable.status} IN ('scheduled', 'live', 'completed')
          AND (COALESCE(${tournamentsTable.tournamentType}, '') = 'team'
               OR COALESCE(${tournamentsTable.isClanTournament}, false) = true)`
    )
    // Round order so the profile renders "Round 1, Round 2, …" chronologically.
    .orderBy(matchesTable.stage, matchesTable.round, matchesTable.scheduledAt, matchesTable.id);

  return res.json(matches);
});

// ── GET /teams/:id/tournaments (every tournament the clan takes part in) ──────
// Union of: tournament_participants rows (registered clans), APPROVED clan
// registrations, and any match the clan appears in (covers legacy tournaments
// that never wrote participant rows). Feeds the clan profile's Table tab so the
// league table is visible even before the clan has played a single match.
router.get("/teams/:id/tournaments", async (req, res) => {
  const teamId = Number(req.params.id);
  if (isNaN(teamId)) return res.status(400).json({ error: "Invalid team id" });

  const [team] = await db.select({ id: teamsTable.id }).from(teamsTable).where(eq(teamsTable.id, teamId));
  if (!team) return res.status(404).json({ error: "Team not found" });

  const participantRows = await db
    .select({ tournamentId: tournamentParticipantsTable.tournamentId })
    .from(tournamentParticipantsTable)
    .where(eq(tournamentParticipantsTable.teamId, teamId));

  const registrationRows = await db
    .select({ tournamentId: clanRegistrationsTable.tournamentId })
    .from(clanRegistrationsTable)
    .where(
      and(
        eq(clanRegistrationsTable.teamId, teamId),
        sql`${clanRegistrationsTable.status} NOT IN ('rejected', 'cancelled')`,
      ),
    );

  const matchRows = await db
    .select({ tournamentId: matchesTable.tournamentId })
    .from(matchesTable)
    .where(
      and(
        isNotNull(matchesTable.tournamentId),
        or(eq(matchesTable.participant1Id, teamId), eq(matchesTable.participant2Id, teamId)),
      ),
    );

  const ids = [
    ...new Set(
      [...participantRows, ...registrationRows, ...matchRows]
        .map((r) => Number(r.tournamentId))
        .filter((n) => Number.isInteger(n) && n > 0),
    ),
  ];
  if (ids.length === 0) return res.json([]);

  const rows = await db
    .select({
      id: tournamentsTable.id,
      name: tournamentsTable.name,
      status: tournamentsTable.status,
      tournamentType: tournamentsTable.tournamentType,
      seasonId: tournamentsTable.seasonId,
      startDate: tournamentsTable.startDate,
    })
    .from(tournamentsTable)
    .where(inArray(tournamentsTable.id, ids))
    .orderBy(sql`COALESCE(${tournamentsTable.startDate}, '9999-12-31')`, tournamentsTable.id);

  return res.json(rows);
});

// ── GET /teams/:id/matches (completed match results) ──────────────────────────
router.get("/teams/:id/matches", async (req, res) => {
  const teamId = Number(req.params.id);
  if (isNaN(teamId)) return res.status(400).json({ error: "Invalid team id" });

  // Only return matches from clan/team tournaments (type 'team' OR the clan
  // flag — the creation form can store a clan tournament with the default
  // "solo" type). participant1Id/participant2Id store player IDs in solo
  // tournaments and team IDs in team tournaments — without this filter, a team
  // whose numeric ID collides with a player ID would absorb that player's
  // individual matches.
  const matches = await db
    .select({
      id: matchesTable.id,
      tournamentId: matchesTable.tournamentId,
      tournamentName: tournamentsTable.name,
      tournamentType: tournamentsTable.tournamentType,
      round: matchesTable.round,
      roundName: matchesTable.roundName,
      status: matchesTable.status,
      participant1Id: matchesTable.participant1Id,
      participant1Name: matchesTable.participant1Name,
      participant1Score: matchesTable.participant1Score,
      participant2Id: matchesTable.participant2Id,
      participant2Name: matchesTable.participant2Name,
      participant2Score: matchesTable.participant2Score,
      winnerId: matchesTable.winnerId,
      winnerName: matchesTable.winnerName,
      scheduledAt: matchesTable.scheduledAt,
      manOfTheMatchName: matchesTable.manOfTheMatchName,
    })
    .from(matchesTable)
    .leftJoin(tournamentsTable, eq(matchesTable.tournamentId, tournamentsTable.id))
    .where(
      sql`(${matchesTable.participant1Id} = ${teamId} OR ${matchesTable.participant2Id} = ${teamId})
          AND ${matchesTable.status} = 'completed'
          AND (COALESCE(${tournamentsTable.tournamentType}, '') = 'team'
               OR COALESCE(${tournamentsTable.isClanTournament}, false) = true)`
    )
    .orderBy(desc(matchesTable.scheduledAt));

  return res.json(matches);
});

// ── DELETE /teams/:id/members/:playerId  (coach only — kick a player) ─────────
router.delete("/teams/:id/members/:playerId", async (req, res) => {
  if (!req.session?.userId) return res.status(401).json({ error: "Login required" });

  const teamId   = Number(req.params.id);
  const playerId = Number(req.params.playerId);
  if (isNaN(teamId) || isNaN(playerId)) return res.status(400).json({ error: "Invalid id" });

  const [team] = await db.select().from(teamsTable).where(eq(teamsTable.id, teamId));
  if (!team) return res.status(404).json({ error: "Team not found" });

  const role = await resolveTeamRole(req, team);
  // President, Coach and Captain can all remove players from the roster.
  if (role !== "president" && role !== "coach" && role !== "captain" && !isPlatformStaff(req))
    return res.status(403).json({ error: "Only the President, Coach or Captain can remove players" });

  // Leadership roles cannot be removed from the roster — change the role first.
  if (playerId === team.captainId)
    return res.status(400).json({ error: "Cannot remove the captain. Change the captain first, then remove them." });
  if (playerId === team.presidentId || playerId === team.coachId)
    return res.status(400).json({ error: "The President and Coach cannot be removed from the roster." });

  const [player] = await db.select({ id: playersTable.id }).from(playersTable).where(
    sql`${playersTable.id} = ${playerId} AND ${playersTable.teamId} = ${teamId}`
  );
  if (!player) return res.status(404).json({ error: "Player is not a member of this team" });

  await db.update(playersTable).set({ teamId: null, isFreeAgent: true }).where(
    sql`${playersTable.id} = ${playerId} AND ${playersTable.teamId} = ${teamId}`
  );
  // The roster update is the user-facing operation. Keep it successful even
  // when an older production transfer-history constraint rejects a nullable
  // destination team, so the UI never reports a failure after removing a player.
  try {
    await db.insert(playerTransfersTable).values({ playerId, fromTeamId: teamId, toTeamId: null });
  } catch (err) {
    req.log.warn({ err, playerId, teamId }, "Player removed but transfer history could not be recorded");
  }
  return res.json({ ok: true });
});

// ── GET /teams/:id/recruit-candidates  (President/Coach — signing targets) ────
// Backs the "Add Player" browser: EVERY player is listed (not only free agents),
// searchable by name or username, each with the Market Value that signing him
// costs. The clan's own members are excluded, and the response says which clan a
// player belongs to and which seat he holds there — so a manager knows he is
// about to sign someone away from a rival, and that a clan President can only be
// signed after he hands his own club over.
router.get("/teams/:id/recruit-candidates", async (req, res) => {
  if (!req.session?.userId) return res.status(401).json({ error: "Login required" });

  const teamId = Number(req.params.id);
  if (isNaN(teamId)) return res.status(400).json({ error: "Invalid team id" });

  const [team] = await db.select().from(teamsTable).where(eq(teamsTable.id, teamId));
  if (!team) return res.status(404).json({ error: "Team not found" });

  const role = await resolveTeamRole(req, team);
  if (role !== "president" && role !== "coach" && !isPlatformStaff(req))
    return res.status(403).json({ error: "Only the President or Coach can sign players" });

  const rawSearch = typeof req.query.search === "string" ? req.query.search.trim() : "";
  const search = rawSearch.slice(0, 60);
  // `freeAgents=1` narrows the browser to players who are NOT in any clan — the
  // direct "Add Player" flow only ever signs clanless players.
  const freeAgentsOnly = req.query.freeAgents === "1" || req.query.freeAgents === "true";

  const rows = await db
    .select({
      id: playersTable.id,
      username: playersTable.username,
      displayName: playersTable.displayName,
      avatarUrl: playersTable.avatarUrl,
      country: playersTable.country,
      points: playersTable.points,
      rating: playersTable.rating,
      marketValue: playersTable.marketValue,
      teamId: playersTable.teamId,
      teamName: teamsTable.name,
      teamPresidentId: teamsTable.presidentId,
      teamCoachId: teamsTable.coachId,
      teamCaptainId: teamsTable.captainId,
    })
    .from(playersTable)
    .leftJoin(teamsTable, eq(teamsTable.id, playersTable.teamId))
    .where(
      and(
        eq(playersTable.isActive, true),
        // Never offer a clan its own player back.
        or(sql`${playersTable.teamId} IS NULL`, sql`${playersTable.teamId} <> ${teamId}`),
        freeAgentsOnly ? sql`${playersTable.teamId} IS NULL` : undefined,
        search
          ? or(ilike(playersTable.username, `%${search}%`), ilike(playersTable.displayName, `%${search}%`))
          : undefined,
      ),
    )
    .orderBy(desc(playersTable.points), desc(playersTable.marketValue))
    .limit(120);

  return res.json({
    candidates: rows.map((r) => {
      const theirClanRole =
        r.teamId == null
          ? null
          : r.teamPresidentId === r.id
            ? "president"
            : r.teamCoachId === r.id
              ? "coach"
              : r.teamCaptainId === r.id
                ? "captain"
                : "player";
      const marketValueM = Math.max(0, Number(r.marketValue ?? 0));
      // A player with no clan is a free agent, and a free agent is NOT a free
      // signing: the Transfer Market prices him at the flat free-agent fee. A
      // contracted player costs his Market Value.
      const isFreeAgent = r.teamId == null;
      const feeCoins = transferSigningFeeCoins(marketValueM, isFreeAgent);
      return {
        id: r.id,
        username: r.username,
        displayName: r.displayName,
        name: r.displayName ?? r.username,
        avatarUrl: r.avatarUrl,
        country: r.country,
        points: r.points,
        rating: r.rating,
        marketValue: marketValueM,
        // Actual price of the signing, in whole millions (5 for a free agent), so
        // the browser never shows a free agent as a free signing.
        signingFeeM: signingFeeMillions(marketValueM, isFreeAgent),
        // Signing fee in WG Coins (Market Value is quoted in millions).
        feeCoins,
        isFreeAgent,
        teamId: r.teamId,
        teamName: r.teamName,
        theirClanRole,
        canBeSigned: theirClanRole !== "president",
      };
    }),
  });
});

// ── POST /teams/:id/members  (President/Coach — sends an INVITATION) ──────────
// This used to put a player straight on the roster. Membership is now
// invitation-only, so it creates a PENDING invite instead: the player joins only
// when they accept it (POST /teams/invites/:id/respond). The URL is kept so an
// older client cannot silently add anyone.
router.post("/teams/:id/members", async (req, res) => {
  if (!req.session?.userId) return res.status(401).json({ error: "Login required" });

  const teamId = Number(req.params.id);
  if (isNaN(teamId)) return res.status(400).json({ error: "Invalid team id" });

  const [team] = await db.select().from(teamsTable).where(eq(teamsTable.id, teamId));
  if (!team) return res.status(404).json({ error: "Team not found" });

  const role = await resolveTeamRole(req, team);
  if (role !== "president" && role !== "coach" && !isPlatformStaff(req))
    return res.status(403).json({ error: "Only the President or Coach can invite players" });

  const { playerId } = req.body ?? {};
  if (typeof playerId !== "number") return res.status(400).json({ error: "playerId is required" });

  return createTeamInvite(req, res, { teamId, playerId, role: "player", seasons: 1 });
});

/**
 * Create a PENDING clan invitation.
 *
 * Shared by POST /teams/:id/invites and the legacy POST /teams/:id/members.
 * Membership is invitation-only: nothing here touches `players.team_id` — the
 * player joins only when they accept (POST /teams/invites/:id/respond). A Coach
 * seat additionally requires the invited player to hold the bought Clan Coach
 * role, because that entitlement is exactly what the WG Coins purchase grants.
 */
async function createTeamInvite(
  req: import("express").Request,
  res: import("express").Response,
  opts: { teamId: number; playerId: number; role: "player" | "coach"; seasons: number; message?: string | null },
): Promise<import("express").Response> {
  const me = req.session?.userId;
  if (!me) return res.status(401).json({ error: "Login required" });

  const seasons = opts.seasons === 2 ? 2 : 1;
  const role: "player" | "coach" = opts.role === "coach" ? "coach" : "player";

  const [team] = await db.select().from(teamsTable).where(eq(teamsTable.id, opts.teamId));
  if (!team) return res.status(404).json({ error: "Team not found" });

  const myRole = await resolveTeamRole(req, team);
  if (myRole !== "president" && myRole !== "coach" && !isPlatformStaff(req))
    return res.status(403).json({ error: "Only the President or Coach can invite players" });

  if (opts.playerId === me) return res.status(400).json({ error: "You cannot invite yourself" });

  const [player] = await db.select().from(playersTable).where(eq(playersTable.id, opts.playerId));
  if (!player) return res.status(404).json({ error: "Player not found" });
  if (player.teamId != null) return res.status(409).json({ error: "That player is already in a clan" });

  // A player is signed for his Market Value in WG Coins, and that deal is closed
  // in the chat (offer → player agrees → the clan pays). An invitation that added
  // him for free would sidestep the fee, so a "player" invitation is refused here
  // and the manager is pointed at the contract offer. A Coach-seat invitation is
  // untouched: that seat is paid for by the player buying the Clan Coach role.
  if (role === "player" && !isPlatformStaff(req)) {
    const marketValueM = Math.max(0, Number(player.marketValue ?? 0));
    // Free agents are not free: they cost the flat free-agent fee, while a player
    // under contract costs his Market Value. Either way the signing must go
    // through the paid chat flow, never this free invitation.
    const isFreeAgent = player.teamId == null;
    const feeCoins = transferSigningFeeCoins(marketValueM, isFreeAgent);
    if (feeCoins > 0) {
      const feeM = signingFeeMillions(marketValueM, isFreeAgent);
      return res.status(409).json({
        error: `Signing ${player.displayName ?? player.username} costs ${feeM}M WG Coins${isFreeAgent ? " (free-agent fee)" : " (his Market Value)"}. Open the chat with him from "Add Player" and send the contract offer — he joins as soon as the fee is paid.`,
        code: "paid_transfer_required",
        feeCoins,
        marketValueM: feeM,
      });
    }
  }

  if (role === "coach" && player.clanRole !== "coach" && !isPlatformStaff(req)) {
    return res.status(403).json({
      error: "That player does not hold the Clan Coach role — they must buy it with WG Coins before they can coach a clan.",
      code: "clan_coach_role_required",
    });
  }

  const [invite] = await db
    .insert(teamInvitesTable)
    .values({
      teamId: opts.teamId,
      invitedPlayerId: opts.playerId,
      invitedById: me,
      role,
      seasons,
      message: opts.message ?? null,
    })
    .onConflictDoNothing()
    .returning();

  // No row means the partial unique index rejected it: a pending invitation for
  // this player already exists, so nothing was created twice.
  if (!invite) {
    return res.status(409).json({ error: "That player already has a pending invitation from your clan" });
  }

  return res.status(201).json({
    ok: true,
    pending: true,
    invite: { ...invite, createdAt: invite.createdAt.toISOString() },
  });
}

// ── POST /teams/:id/invites  (President/Coach — invite a player) ──────────────
router.post("/teams/:id/invites", async (req, res) => {
  const teamId = Number(req.params.id);
  if (isNaN(teamId)) return res.status(400).json({ error: "Invalid team id" });

  const body = (req.body ?? {}) as { playerId?: unknown; role?: unknown; seasons?: unknown; message?: unknown };
  if (typeof body.playerId !== "number") return res.status(400).json({ error: "playerId is required" });

  return createTeamInvite(req, res, {
    teamId,
    playerId: body.playerId,
    role: body.role === "coach" ? "coach" : "player",
    seasons: Number(body.seasons) === 2 ? 2 : 1,
    message: typeof body.message === "string" ? body.message.trim().slice(0, 300) : null,
  });
});

// ── GET /teams/:id/invites  (President/Coach — a clan's pending invitations) ──
router.get("/teams/:id/invites", async (req, res) => {
  const teamId = Number(req.params.id);
  if (isNaN(teamId)) return res.status(400).json({ error: "Invalid team id" });

  const [team] = await db.select().from(teamsTable).where(eq(teamsTable.id, teamId));
  if (!team) return res.status(404).json({ error: "Team not found" });

  const myRole = await resolveTeamRole(req, team);
  if (myRole !== "president" && myRole !== "coach" && !isPlatformStaff(req))
    return res.status(403).json({ error: "Only the President or Coach can view invitations" });

  const rows = await db
    .select({
      id: teamInvitesTable.id,
      role: teamInvitesTable.role,
      seasons: teamInvitesTable.seasons,
      message: teamInvitesTable.message,
      createdAt: teamInvitesTable.createdAt,
      playerId: playersTable.id,
      username: playersTable.username,
      displayName: playersTable.displayName,
      avatarUrl: playersTable.avatarUrl,
    })
    .from(teamInvitesTable)
    .innerJoin(playersTable, eq(playersTable.id, teamInvitesTable.invitedPlayerId))
    .where(and(eq(teamInvitesTable.teamId, teamId), eq(teamInvitesTable.status, "pending")))
    .orderBy(desc(teamInvitesTable.createdAt));

  return res.json({
    invites: rows.map((r) => ({ ...r, name: r.displayName ?? r.username, createdAt: r.createdAt.toISOString() })),
  });
});

// ── GET /teams/invites/mine  (invited player — my pending invitations) ────────
router.get("/teams/invites/mine", async (req, res) => {
  const me = req.session?.userId;
  if (!me) return res.status(401).json({ error: "Login required" });

  const rows = await db
    .select({
      id: teamInvitesTable.id,
      teamId: teamInvitesTable.teamId,
      role: teamInvitesTable.role,
      seasons: teamInvitesTable.seasons,
      message: teamInvitesTable.message,
      createdAt: teamInvitesTable.createdAt,
      teamName: teamsTable.name,
      teamLogoUrl: teamsTable.logoUrl,
    })
    .from(teamInvitesTable)
    .innerJoin(teamsTable, eq(teamsTable.id, teamInvitesTable.teamId))
    .where(and(eq(teamInvitesTable.invitedPlayerId, me), eq(teamInvitesTable.status, "pending")))
    .orderBy(desc(teamInvitesTable.createdAt));

  return res.json({ invites: rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })) });
});

// ── POST /teams/invites/:id/respond  (invited player — accept / decline) ──────
// Accepting is what performs the join. The invite row is locked and the whole
// thing runs in one transaction, so a double tap can never add the player twice
// and two pending invites can never both be accepted.
router.post("/teams/invites/:id/respond", async (req, res) => {
  const me = req.session?.userId;
  if (!me) return res.status(401).json({ error: "Login required" });

  const inviteId = Number(req.params.id);
  if (!Number.isInteger(inviteId)) return res.status(400).json({ error: "Invalid invitation id" });

  const decision = (req.body as { decision?: unknown } | null)?.decision;
  if (decision !== "accept" && decision !== "decline")
    return res.status(400).json({ error: "decision must be 'accept' or 'decline'" });

  try {
    const result = await db.transaction(async (tx) => {
      const locked = await tx.execute(
        sql`SELECT id, team_id, invited_player_id, role, seasons, status FROM team_invites WHERE id = ${inviteId} FOR UPDATE`,
      );
      type InviteRow = { id: number; team_id: number; invited_player_id: number; role: string; seasons: number; status: string };
      const invite = ((locked as unknown as { rows: InviteRow[] }).rows ?? [])[0];
      if (!invite) throw httpError(404, "Invitation not found");
      if (invite.invited_player_id !== me) throw httpError(403, "This invitation is not yours");
      if (invite.status !== "pending") throw httpError(409, "This invitation has already been answered");

      const [team] = await tx.select().from(teamsTable).where(eq(teamsTable.id, invite.team_id));
      if (!team) throw httpError(404, "The clan no longer exists");

      if (decision === "decline") {
        await tx
          .update(teamInvitesTable)
          .set({ status: "declined", respondedAt: new Date() })
          .where(eq(teamInvitesTable.id, inviteId));
        return { joined: false, teamId: team.id, teamName: team.name };
      }

      const [player] = await tx.select().from(playersTable).where(eq(playersTable.id, me));
      if (!player) throw httpError(404, "Player not found");
      if (player.teamId != null) throw httpError(409, "You are already in a clan");

      // A Coach seat consumes the bought Clan Coach role and takes the real seat.
      if (invite.role === "coach") {
        if (player.clanRole !== "coach") {
          throw httpError(403, "Taking the Coach seat needs the Clan Coach role — buy it with WG Coins first.");
        }
        await tx.update(teamsTable).set({ coachId: me }).where(eq(teamsTable.id, team.id));
        await tx.update(playersTable).set({ clanRole: null }).where(eq(playersTable.id, me));
      }

      await tx.update(playersTable).set({ teamId: team.id, isFreeAgent: false }).where(eq(playersTable.id, me));
      await tx.insert(playerTransfersTable).values({ playerId: me, fromTeamId: null, toTeamId: team.id });

      // Sign the contract: record the offered length and the season it was signed
      // in (the same rules the agent-chat invitation flow uses).
      const [currentSeason] = await tx
        .select({ id: seasonsTable.id })
        .from(seasonsTable)
        .where(eq(seasonsTable.isCurrent, true))
        .limit(1);
      await tx
        .update(playersTable)
        .set({
          contractSeasons: invite.seasons,
          contractSeasonsLeft: invite.seasons,
          contractSignedSeasonId: currentSeason?.id ?? null,
        })
        .where(eq(playersTable.id, me));

      await tx
        .update(teamInvitesTable)
        .set({ status: "accepted", respondedAt: new Date() })
        .where(eq(teamInvitesTable.id, inviteId));

      // One clan per player: every other pending invitation is now moot.
      await tx
        .update(teamInvitesTable)
        .set({ status: "cancelled", respondedAt: new Date() })
        .where(and(eq(teamInvitesTable.invitedPlayerId, me), eq(teamInvitesTable.status, "pending")));

      return { joined: true, teamId: team.id, teamName: team.name, role: invite.role, seasons: invite.seasons };
    });

    return res.json({ ok: true, ...result });
  } catch (err) {
    const status = (err as { status?: number }).status ?? 500;
    if (status === 500) console.error("[teams] invite response failed", err);
    return res.status(status).json({ error: err instanceof Error ? err.message : "Could not answer the invitation" });
  }
});

// ── DELETE /teams/invites/:id  (President/Coach — cancel a pending invite) ────
router.delete("/teams/invites/:id", async (req, res) => {
  const me = req.session?.userId;
  if (!me) return res.status(401).json({ error: "Login required" });

  const inviteId = Number(req.params.id);
  if (!Number.isInteger(inviteId)) return res.status(400).json({ error: "Invalid invitation id" });

  const [invite] = await db.select().from(teamInvitesTable).where(eq(teamInvitesTable.id, inviteId));
  if (!invite) return res.status(404).json({ error: "Invitation not found" });

  const [team] = await db.select().from(teamsTable).where(eq(teamsTable.id, invite.teamId));
  const myRole = await resolveTeamRole(req, team);
  if (myRole !== "president" && myRole !== "coach" && !isPlatformStaff(req))
    return res.status(403).json({ error: "Only the President or Coach can cancel invitations" });

  await db
    .update(teamInvitesTable)
    .set({ status: "cancelled", respondedAt: new Date() })
    .where(and(eq(teamInvitesTable.id, inviteId), eq(teamInvitesTable.status, "pending")));

  return res.json({ ok: true });
});

// ── PATCH /teams/:id/captain  (coach only — change the captain) ───────────────
router.patch("/teams/:id/captain", async (req, res) => {
  if (!req.session?.userId) return res.status(401).json({ error: "Login required" });

  const teamId = Number(req.params.id);
  if (isNaN(teamId)) return res.status(400).json({ error: "Invalid team id" });

  const [team] = await db.select().from(teamsTable).where(eq(teamsTable.id, teamId));
  if (!team) return res.status(404).json({ error: "Team not found" });

  const role = await resolveTeamRole(req, team);
  if (role !== "president" && role !== "coach" && !isPlatformStaff(req))
    return res.status(403).json({ error: "Only the President or Coach can change the captain" });

  const { playerId } = req.body ?? {};
  if (typeof playerId !== "number") return res.status(400).json({ error: "playerId is required" });

  const [player] = await db.select().from(playersTable)
    .where(sql`${playersTable.id} = ${playerId} AND ${playersTable.teamId} = ${teamId}`);
  if (!player) return res.status(400).json({ error: "Player is not a member of this team" });

  await db.update(teamsTable).set({ captainId: playerId }).where(eq(teamsTable.id, teamId));
  return res.json({ ok: true });
});

// ── PATCH /teams/:id/coach  (coach only — transfer the coach role) ────────────
router.patch("/teams/:id/coach", async (req, res) => {
  if (!req.session?.userId) return res.status(401).json({ error: "Login required" });

  const teamId = Number(req.params.id);
  if (isNaN(teamId)) return res.status(400).json({ error: "Invalid team id" });

  const [team] = await db.select().from(teamsTable).where(eq(teamsTable.id, teamId));
  if (!team) return res.status(404).json({ error: "Team not found" });

  const role = await resolveTeamRole(req, team);
  if (role !== "president" && !isPlatformStaff(req))
    return res.status(403).json({ error: "Only the President can change the Coach" });

  const { playerId } = req.body ?? {};
  if (typeof playerId !== "number") return res.status(400).json({ error: "playerId is required" });

  const [player] = await db.select().from(playersTable)
    .where(sql`${playersTable.id} = ${playerId} AND ${playersTable.teamId} = ${teamId}`);
  if (!player) return res.status(400).json({ error: "Player is not a member of this team" });

  await db.update(teamsTable).set({ coachId: playerId }).where(eq(teamsTable.id, teamId));
  return res.json({ ok: true });
});

// ── Match line-up  (President/Coach) ──────────────────────────────────────────
// A clan fixture is decided by player-vs-player games, but those games are paired
// BY THE ADMINISTRATOR BY HAND — never automatically. Before that pairing, each
// clan's President/Coach picks which of their players will play THIS match; the
// selection can contain at most 7 players (a tournament may lower that limit via
// its players-per-team setting, but never raise it) and only the clan's own
// members. The admin's pairing screen then offers exactly these players, so the
// administrator simply matches the two coaches' picks.

/** Hard cap on how many players a coach may select for one fixture. */
export const DEFAULT_MATCH_LINEUP_LIMIT = 7;

/** Read the rows out of a raw `db.execute` result (node-postgres returns `{ rows }`). */
function rawRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  return ((result as { rows?: T[] } | null)?.rows ?? []) as T[];
}

/** The numeric player ids stored in a raw `SELECT player_id` result. */
function playerIdColumn(result: unknown): number[] {
  return rawRows<{ player_id: number }>(result)
    .map((r) => Number(r.player_id))
    .filter((n) => Number.isInteger(n) && n > 0);
}

/**
 * Shared gate for the two line-up routes: confirms the caller leads the clan and
 * that the clan actually plays in the fixture. Sends the error itself and returns
 * null when the request must stop.
 */
async function resolveLineupContext(
  req: import("express").Request,
  res: import("express").Response,
): Promise<{ teamId: number; matchId: number; limit: number | null; match: typeof matchesTable.$inferSelect } | null> {
  if (!req.session?.userId) { res.status(401).json({ error: "Login required" }); return null; }

  const teamId = Number(req.params.id);
  const matchId = Number(req.params.matchId);
  if (!Number.isInteger(teamId) || !Number.isInteger(matchId)) {
    res.status(400).json({ error: "Invalid id" });
    return null;
  }

  const [team] = await db.select().from(teamsTable).where(eq(teamsTable.id, teamId));
  if (!team) { res.status(404).json({ error: "Team not found" }); return null; }

  const role = await resolveTeamRole(req, team);
  if (role !== "president" && role !== "coach" && !isPlatformStaff(req)) {
    res.status(403).json({ error: "Only the President or Coach can set this match's line-up" });
    return null;
  }

  const [match] = await db.select().from(matchesTable).where(eq(matchesTable.id, matchId));
  if (!match) { res.status(404).json({ error: "Match not found" }); return null; }
  if (match.participant1Id !== teamId && match.participant2Id !== teamId) {
    res.status(400).json({ error: "This clan is not playing in that match" });
    return null;
  }

  // Cap the selection at 7 players. A tournament's players-per-team setting may
  // LOWER the cap (e.g. a 5-a-side clan season) but never raises it above 7, so
  // the coach can always select at most 7 players for a match.
  let limit: number = DEFAULT_MATCH_LINEUP_LIMIT;
  if (match.tournamentId) {
    const [t] = await db
      .select({ playersPerTeam: tournamentsTable.playersPerTeam })
      .from(tournamentsTable)
      .where(eq(tournamentsTable.id, match.tournamentId));
    if (t?.playersPerTeam != null && t.playersPerTeam > 0 && t.playersPerTeam < DEFAULT_MATCH_LINEUP_LIMIT) {
      limit = t.playersPerTeam;
    }
  }

  return { teamId, matchId, limit, match };
}

// GET /teams/:id/matches/:matchId/lineup — the clan's squad, its registered
// tournament roster and the current selection for this match (drives the picker).
router.get("/teams/:id/matches/:matchId/lineup", async (req, res) => {
  const ctx = await resolveLineupContext(req, res);
  if (!ctx) return;
  const { teamId, matchId, limit, match } = ctx;

  const squad = await db
    .select({
      id: playersTable.id,
      username: playersTable.username,
      displayName: playersTable.displayName,
      avatarUrl: playersTable.avatarUrl,
    })
    .from(playersTable)
    .where(eq(playersTable.teamId, teamId))
    .orderBy(playersTable.id);

  const roster = match.tournamentId
    ? playerIdColumn(
        await db.execute(
          sql`SELECT "player_id" FROM "tournament_team_rosters"
              WHERE "tournament_id" = ${match.tournamentId} AND "team_id" = ${teamId}`,
        ),
      )
    : [];

  const lineup = playerIdColumn(
    await db.execute(
      sql`SELECT "player_id" FROM "match_team_rosters"
          WHERE "match_id" = ${matchId} AND "team_id" = ${teamId}`,
    ),
  );

  return res.json({
    limit,
    lineup,
    roster,
    squad: squad.map((p) => ({
      id: p.id,
      name: p.displayName ?? p.username,
      username: p.username,
      avatarUrl: p.avatarUrl,
    })),
  });
});

// PUT /teams/:id/matches/:matchId/lineup — set the players who will play this match.
router.put("/teams/:id/matches/:matchId/lineup", async (req, res) => {
  const ctx = await resolveLineupContext(req, res);
  if (!ctx) return;
  const { teamId, matchId, limit } = ctx;

  const raw = (req.body as { playerIds?: unknown } | null)?.playerIds;
  const playerIds = Array.isArray(raw)
    ? [...new Set(raw.filter((x): x is number => typeof x === "number" && Number.isInteger(x) && x > 0))]
    : [];

  if (limit != null && playerIds.length > limit) {
    return res.status(400).json({ error: `You can select at most ${limit} players for this match.` });
  }
  if (playerIds.length > 0) {
    const members = await db
      .select({ id: playersTable.id })
      .from(playersTable)
      .where(and(eq(playersTable.teamId, teamId), inArray(playersTable.id, playerIds)));
    if (members.length !== playerIds.length) {
      return res.status(403).json({ error: "Some selected players are not on your team." });
    }
  }

  await db.execute(
    sql`DELETE FROM "match_team_rosters" WHERE "match_id" = ${matchId} AND "team_id" = ${teamId}`,
  );
  for (const playerId of playerIds) {
    await db.execute(
      sql`INSERT INTO "match_team_rosters" ("match_id", "team_id", "player_id")
          VALUES (${matchId}, ${teamId}, ${playerId})
          ON CONFLICT ("match_id", "team_id", "player_id") DO NOTHING`,
    );
  }

  return res.json({ ok: true, lineup: playerIds });
});

// ── Match substitutions  (President/Coach) ────────────────────────────────────
// A substitution swaps one of the clan's submitted line-up players for another
// squad member: the player coming OUT loses his `match_team_rosters` seat and
// the player coming IN takes it, so the admin pairing screen only ever offers
// the CURRENT line-up. Each swap is recorded in `match_substitutions` and is
// rendered under the line-up on the clan page (green arrow = in, red = out).

/** One recorded line-up substitution, with display names for both players. */
type MatchSubstitution = {
  id: number;
  matchId: number;
  teamId: number;
  playerOutId: number;
  playerOutName: string;
  playerOutAvatarUrl: string | null;
  playerInId: number;
  playerInName: string;
  playerInAvatarUrl: string | null;
  createdAt: string;
};

/** Load every substitution recorded for one clan's line-up in one fixture. */
async function loadMatchSubstitutions(matchId: number, teamId: number): Promise<MatchSubstitution[]> {
  const rows = rawRows<{
    id: number;
    match_id: number;
    team_id: number;
    player_out_id: number;
    player_out_name: string | null;
    player_out_avatar: string | null;
    player_in_id: number;
    player_in_name: string | null;
    player_in_avatar: string | null;
    created_at: Date | string;
  }>(
    await db.execute(sql`
      SELECT s."id", s."match_id", s."team_id",
             s."player_out_id",
             COALESCE(out_p."display_name", out_p."username", 'Unknown player') AS "player_out_name",
             out_p."avatar_url" AS "player_out_avatar",
             s."player_in_id",
             COALESCE(in_p."display_name", in_p."username", 'Unknown player')  AS "player_in_name",
             in_p."avatar_url"  AS "player_in_avatar",
             s."created_at"
        FROM "match_substitutions" s
        LEFT JOIN "players" out_p ON out_p."id" = s."player_out_id"
        LEFT JOIN "players" in_p  ON in_p."id"  = s."player_in_id"
       WHERE s."match_id" = ${matchId} AND s."team_id" = ${teamId}
       ORDER BY s."id" ASC
    `),
  );
  return rows.map((r) => ({
    id: Number(r.id),
    matchId: Number(r.match_id),
    teamId: Number(r.team_id),
    playerOutId: Number(r.player_out_id),
    playerOutName: r.player_out_name ?? "Unknown player",
    playerOutAvatarUrl: r.player_out_avatar ?? null,
    playerInId: Number(r.player_in_id),
    playerInName: r.player_in_name ?? "Unknown player",
    playerInAvatarUrl: r.player_in_avatar ?? null,
    createdAt: new Date(r.created_at).toISOString(),
  }));
}

// GET /teams/:id/matches/:matchId/substitutions — the swaps recorded for this
// clan's line-up in this fixture (listed under the line-up with the arrows).
router.get("/teams/:id/matches/:matchId/substitutions", async (req, res) => {
  const ctx = await resolveLineupContext(req, res);
  if (!ctx) return;
  const substitutions = await loadMatchSubstitutions(ctx.matchId, ctx.teamId);
  return res.json({ substitutions });
});

// POST /teams/:id/matches/:matchId/substitutions — swap one submitted line-up
// player (OUT) for a squad member who is not in the line-up (IN). Body:
// `{ playerOutId, playerInId }`. The line-up keeps its size, so the tournament's
// players-per-team cap is never affected.
router.post("/teams/:id/matches/:matchId/substitutions", async (req, res) => {
  const ctx = await resolveLineupContext(req, res);
  if (!ctx) return;
  const { teamId, matchId, match } = ctx;

  // Once the fixture is completed the result is settled — no more swaps.
  if (match.status === "completed") {
    return res.status(400).json({ error: "This match is already completed — substitutions are closed." });
  }

  const body = (req.body ?? {}) as { playerOutId?: unknown; playerInId?: unknown };
  const playerOutId = Number(body.playerOutId);
  const playerInId = Number(body.playerInId);
  if (!Number.isInteger(playerOutId) || !Number.isInteger(playerInId)) {
    return res.status(400).json({ error: "playerOutId and playerInId are required" });
  }
  if (playerOutId === playerInId) {
    return res.status(400).json({ error: "The incoming player must be different from the outgoing player" });
  }

  // The player coming OUT must be in the submitted line-up, and the player
  // coming IN must be a squad member who is not in the line-up yet.
  const lineup = playerIdColumn(
    await db.execute(
      sql`SELECT "player_id" FROM "match_team_rosters"
          WHERE "match_id" = ${matchId} AND "team_id" = ${teamId}`,
    ),
  );
  if (!lineup.includes(playerOutId)) {
    return res.status(400).json({ error: "That player is not in your line-up for this match" });
  }
  if (lineup.includes(playerInId)) {
    return res.status(400).json({ error: "That player is already in your line-up" });
  }
  const [incoming] = await db
    .select({ id: playersTable.id })
    .from(playersTable)
    .where(and(eq(playersTable.id, playerInId), eq(playersTable.teamId, teamId)));
  if (!incoming) {
    return res.status(403).json({ error: "The incoming player is not a member of your clan" });
  }

  const createdBy = req.session?.userId ?? null;
  await db.transaction(async (tx) => {
    // Swap the seats: the outgoing player loses his, the incoming one takes it.
    await tx.execute(
      sql`DELETE FROM "match_team_rosters"
           WHERE "match_id" = ${matchId} AND "team_id" = ${teamId} AND "player_id" = ${playerOutId}`,
    );
    await tx.execute(
      sql`INSERT INTO "match_team_rosters" ("match_id", "team_id", "player_id")
          VALUES (${matchId}, ${teamId}, ${playerInId})
          ON CONFLICT ("match_id", "team_id", "player_id") DO NOTHING`,
    );
    // Record the swap so it can be listed under the line-up afterwards.
    await tx.execute(
      sql`INSERT INTO "match_substitutions" ("match_id", "team_id", "player_out_id", "player_in_id", "created_by")
          VALUES (${matchId}, ${teamId}, ${playerOutId}, ${playerInId}, ${createdBy})`,
    );
  });

  const substitutions = await loadMatchSubstitutions(matchId, teamId);
  const updatedLineup = lineup.filter((id) => id !== playerOutId).concat(playerInId);
  return res.status(201).json({ ok: true, lineup: updatedLineup, substitutions });
});

// ── Tournament line-up  (President/Coach) ─────────────────────────────────────
// The clan's playing line-up for a WHOLE tournament (the players who will play it,
// player vs player), capped by the admin's players-per-team limit. The initial
// selection is made while registering; these routes let the President/Coach review
// and change it afterwards (e.g. when they were already registered).

/**
 * Shared gate for the clan's tournament line-up routes: confirms the caller leads
 * the clan. Sends the error itself and returns null when the request must stop.
 */
async function resolveTournamentLineupContext(
  req: import("express").Request,
  res: import("express").Response,
): Promise<{ teamId: number; tournamentId: number; limit: number | null } | null> {
  if (!req.session?.userId) { res.status(401).json({ error: "Login required" }); return null; }

  const teamId = Number(req.params.id);
  const tournamentId = Number(req.params.tournamentId);
  if (!Number.isInteger(teamId) || !Number.isInteger(tournamentId)) {
    res.status(400).json({ error: "Invalid id" });
    return null;
  }

  const [team] = await db.select().from(teamsTable).where(eq(teamsTable.id, teamId));
  if (!team) { res.status(404).json({ error: "Team not found" }); return null; }

  const role = await resolveTeamRole(req, team);
  if (role !== "president" && role !== "coach" && !isPlatformStaff(req)) {
    res.status(403).json({ error: "Only the President or Coach can set the line-up" });
    return null;
  }

  const [tournament] = await db
    .select({ id: tournamentsTable.id, playersPerTeam: tournamentsTable.playersPerTeam })
    .from(tournamentsTable)
    .where(eq(tournamentsTable.id, tournamentId));
  if (!tournament) { res.status(404).json({ error: "Tournament not found" }); return null; }

  const limit = tournament.playersPerTeam != null && tournament.playersPerTeam > 0 ? tournament.playersPerTeam : null;
  return { teamId, tournamentId, limit };
}

// GET /teams/:id/tournaments/:tournamentId/lineup — squad + current selection.
router.get("/teams/:id/tournaments/:tournamentId/lineup", async (req, res) => {
  const ctx = await resolveTournamentLineupContext(req, res);
  if (!ctx) return;
  const { teamId, tournamentId, limit } = ctx;

  const squad = await db
    .select({
      id: playersTable.id,
      username: playersTable.username,
      displayName: playersTable.displayName,
      avatarUrl: playersTable.avatarUrl,
    })
    .from(playersTable)
    .where(eq(playersTable.teamId, teamId))
    .orderBy(playersTable.id);

  const roster = playerIdColumn(
    await db.execute(
      sql`SELECT "player_id" FROM "tournament_team_rosters"
          WHERE "tournament_id" = ${tournamentId} AND "team_id" = ${teamId}`,
    ),
  );

  return res.json({
    limit,
    roster,
    squad: squad.map((p) => ({
      id: p.id,
      name: p.displayName ?? p.username,
      username: p.username,
      avatarUrl: p.avatarUrl,
    })),
  });
});

// PUT /teams/:id/tournaments/:tournamentId/lineup — set the players who will play.
router.put("/teams/:id/tournaments/:tournamentId/lineup", async (req, res) => {
  const ctx = await resolveTournamentLineupContext(req, res);
  if (!ctx) return;
  const { teamId, tournamentId, limit } = ctx;

  const raw = (req.body as { playerIds?: unknown } | null)?.playerIds;
  const playerIds = Array.isArray(raw)
    ? [...new Set(raw.filter((x): x is number => typeof x === "number" && Number.isInteger(x) && x > 0))]
    : [];

  if (limit != null && playerIds.length > limit) {
    return res.status(400).json({ error: `You can select at most ${limit} players for this tournament.` });
  }
  if (playerIds.length > 0) {
    const members = await db
      .select({ id: playersTable.id })
      .from(playersTable)
      .where(and(eq(playersTable.teamId, teamId), inArray(playersTable.id, playerIds)));
    if (members.length !== playerIds.length) {
      return res.status(403).json({ error: "Some selected players are not on your team." });
    }
  }

  await db.execute(
    sql`DELETE FROM "tournament_team_rosters" WHERE "tournament_id" = ${tournamentId} AND "team_id" = ${teamId}`,
  );
  for (const playerId of playerIds) {
    await db.execute(
      sql`INSERT INTO "tournament_team_rosters" ("tournament_id", "team_id", "player_id")
          VALUES (${tournamentId}, ${teamId}, ${playerId})
          ON CONFLICT ("tournament_id", "team_id", "player_id") DO NOTHING`,
    );
  }

  return res.json({ ok: true, roster: playerIds });
});

export default router;
