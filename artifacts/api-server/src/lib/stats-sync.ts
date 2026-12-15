import { db } from "@workspace/db";
import {
  playersTable,
  teamsTable,
  matchesTable,
  matchPlayerGamesTable,
  tournamentsTable,
  playerPoints,
  pointsToMarketValue,
} from "@workspace/db";
import { eq, and, or, isNull, isNotNull, inArray, desc, ne, not, sql } from "drizzle-orm";
/**
 * Canonical statistics synchronisation.
 *
 * A player's profile numbers (appearances, goals, clean sheets, MOTM, points and
 * market value) must be identical everywhere: player profile, rankings, team
 * squad lists and the player card. Both competition shapes therefore feed the
 * same recompute pass:
 *
 *   • Solo tournaments  → matches.participant1Id / participant2Id are PLAYER ids
 *   • Clan tournaments  → the fixture participants are TEAM ids, so each player's
 *                          numbers come from their match_player_games row
 *
 * MOTM is stored on the fixture (`matches.man_of_the_match_id`) and is always a
 * PLAYER id, regardless of the tournament type.
 */

function uniqueIds(ids: Array<number | null | undefined>): number[] {
  return Array.from(
    new Set(ids.filter((id): id is number => typeof id === "number" && Number.isInteger(id) && id > 0)),
  );
}

interface Tally {
  played: number;
  wins: number;
  draws: number;
  losses: number;
  goals: number;
  conceded: number;
  cleanSheets: number;
  motm: number;
  yellowCards: number;
  redCards: number;
}

function emptyTally(): Tally {
  return { played: 0, wins: 0, draws: 0, losses: 0, goals: 0, conceded: 0, cleanSheets: 0, motm: 0, yellowCards: 0, redCards: 0 };
}

/** Recompute winner/loser of one result row from its scores when needed. */
function resultOf(my: number, opp: number, recordedWinnerId: number | null, teamId: number): "win" | "draw" | "loss" {
  if (recordedWinnerId != null) return recordedWinnerId === teamId ? "win" : "loss";
  if (my > opp) return "win";
  if (my < opp) return "loss";
  return "draw";
}

type PlayerNameRow = { id: number; displayName: string | null; username: string | null };

/** Case-insensitive, trimmed name → player id lookup (the shared matching rule). */
function playerNameLookup(rows: PlayerNameRow[]): Map<string, number> {
  const keyOf = (value: string | null | undefined): string =>
    typeof value === "string" ? value.trim().toLowerCase() : "";
  const map = new Map<string, number>();
  for (const row of rows) {
    for (const key of [keyOf(row.displayName), keyOf(row.username)]) {
      if (key && !map.has(key)) map.set(key, row.id);
    }
  }
  return map;
}

/** Resolve the player behind one side of a duel, falling back to the stored name. */
function resolveGamePlayerId(
  playerId: number | null,
  playerName: string | null | undefined,
  idByName: Map<string, number>,
): number | null {
  if (playerId != null) return playerId;
  const key = typeof playerName === "string" ? playerName.trim().toLowerCase() : "";
  return key ? (idByName.get(key) ?? null) : null;
}

/**
 * SQL condition matching every CLAN (team-vs-team) tournament.
 *
 * The rest of the app (clan pages, admin matches, registrations) treats a
 * tournament as a clan competition when `is_clan_tournament` is true OR the
 * type is 'team' — the creation form can store a clan tournament with the
 * default type ("solo"), so BOTH flags must be honoured here. Without this the
 * clan fixtures' participants (TEAM ids) leak into the player statistics and
 * the player-vs-player duels are never credited.
 */
function clanTournamentCondition() {
  return or(eq(tournamentsTable.tournamentType, "team"), eq(tournamentsTable.isClanTournament, true));
}

/**
 * SQL condition matching every NON-clan tournament (solo player fixtures).
 * A NULL tournament type (legacy/manual rows) counts as solo, but a clan-flagged
 * tournament never does — its fixture participants are team ids, not players.
 */
function soloTournamentCondition() {
  return or(
    isNull(matchesTable.tournamentId),
    and(
      or(isNull(tournamentsTable.tournamentType), ne(tournamentsTable.tournamentType, "team")),
      not(eq(tournamentsTable.isClanTournament, true)),
    ),
  );
}

/**
 * Recompute the stored statistics of the given players from every completed
 * fixture they took part in (solo matches + clan player-vs-player games).
 * Updates the players table, then re-ranks the whole ladder by points.
 */
export async function recomputePlayerStats(
  playerIds: Array<number | null | undefined>,
  options: { rerank?: boolean } = {},
): Promise<void> {
  const ids = uniqueIds(playerIds);
  if (ids.length === 0) return;

  // Load the requested profiles once: they decide whether a statistic can be
  // persisted at all, provide the display/username aliases used to credit
  // pairings that were saved with a name only, and carry tournamentWins.
  const profiles = await db
    .select({
      id: playersTable.id,
      displayName: playersTable.displayName,
      username: playersTable.username,
      tournamentWins: playersTable.tournamentWins,
    })
    .from(playersTable)
    .where(inArray(playersTable.id, ids));
  const profileById = new Map(profiles.map((p) => [p.id, p]));
  const idByName = playerNameLookup(profiles);

  const tallies = new Map<number, Tally>();
  for (const id of ids) tallies.set(id, emptyTally());

  // ── 1. Solo tournament matches (participant columns hold player ids) ──────
  const soloRows = await db
    .select({
      participant1Id: matchesTable.participant1Id,
      participant2Id: matchesTable.participant2Id,
      participant1Score: matchesTable.participant1Score,
      participant2Score: matchesTable.participant2Score,
      winnerId: matchesTable.winnerId,
      participant1YellowCards: matchesTable.participant1YellowCards,
      participant1RedCards: matchesTable.participant1RedCards,
      participant2YellowCards: matchesTable.participant2YellowCards,
      participant2RedCards: matchesTable.participant2RedCards,
    })
    .from(matchesTable)
    .leftJoin(tournamentsTable, eq(matchesTable.tournamentId, tournamentsTable.id))
    .where(
      and(
        eq(matchesTable.status, "completed"),
        // Every fixture that is not a clan competition is a player-vs-player
        // result. Clan tournaments (type 'team' OR the clan flag — the creation
        // form can store a clan tournament with the default "solo" type) hold
        // TEAM ids in the participant columns and must never feed this pass.
        soloTournamentCondition(),
        or(inArray(matchesTable.participant1Id, ids), inArray(matchesTable.participant2Id, ids)),
      ),
    );

  for (const m of soloRows) {
    for (const playerId of ids) {
      const asP1 = m.participant1Id === playerId;
      const asP2 = m.participant2Id === playerId;
      if (!asP1 && !asP2) continue;

      const tally = tallies.get(playerId)!;
      const my = (asP1 ? m.participant1Score : m.participant2Score) ?? 0;
      const opp = (asP1 ? m.participant2Score : m.participant1Score) ?? 0;

      tally.played++;
      tally.goals += my;
      tally.conceded += opp;
      if (opp === 0) tally.cleanSheets++;
      if (asP1) {
        tally.yellowCards += m.participant1YellowCards ?? 0;
        tally.redCards += m.participant1RedCards ?? 0;
      } else {
        tally.yellowCards += m.participant2YellowCards ?? 0;
        tally.redCards += m.participant2RedCards ?? 0;
      }

      const outcome = resultOf(my, opp, m.winnerId ?? null, playerId);
      if (outcome === "win") tally.wins++;
      else if (outcome === "draw") tally.draws++;
      else tally.losses++;
    }
  }


  // ── 2. Clan tournaments — player-vs-player games inside a fixture ─────────
  // A duel counts as soon as its own scoreline exists, even when other duels of
  // the same fixture are still pending, so profiles update immediately.
  // Pairings saved with a name only (the profile id could not be resolved when
  // the pairing was created) are credited through their stored name, exactly
  // like the player profile's own duel feed does.
  const gameRows = await db
    .select({
      homePlayerId: matchPlayerGamesTable.homePlayerId,
      homePlayerName: matchPlayerGamesTable.homePlayerName,
      awayPlayerId: matchPlayerGamesTable.awayPlayerId,
      awayPlayerName: matchPlayerGamesTable.awayPlayerName,
      homeScore: matchPlayerGamesTable.homeScore,
      awayScore: matchPlayerGamesTable.awayScore,
    })
    .from(matchPlayerGamesTable)
    .innerJoin(matchesTable, eq(matchPlayerGamesTable.matchId, matchesTable.id))
    .innerJoin(tournamentsTable, eq(matchesTable.tournamentId, tournamentsTable.id))
    .where(
      and(
        clanTournamentCondition(),
        isNotNull(matchPlayerGamesTable.homeScore),
        isNotNull(matchPlayerGamesTable.awayScore),
        or(
          inArray(matchPlayerGamesTable.homePlayerId, ids),
          inArray(matchPlayerGamesTable.awayPlayerId, ids),
          // Name-only sides: the id is unknown in SQL, so select every unlinked
          // named side and resolve it against the profiles below.
          and(isNull(matchPlayerGamesTable.homePlayerId), isNotNull(matchPlayerGamesTable.homePlayerName)),
          and(isNull(matchPlayerGamesTable.awayPlayerId), isNotNull(matchPlayerGamesTable.awayPlayerName)),
        ),
      ),
    );

  for (const g of gameRows) {
    const homeId = resolveGamePlayerId(g.homePlayerId, g.homePlayerName, idByName);
    const awayId = resolveGamePlayerId(g.awayPlayerId, g.awayPlayerName, idByName);

    for (const playerId of ids) {
      const isHome = homeId === playerId;
      const isAway = awayId === playerId;
      if (!isHome && !isAway) continue;

      const tally = tallies.get(playerId)!;
      const my = (isHome ? g.homeScore : g.awayScore) ?? 0;
      const opp = (isHome ? g.awayScore : g.homeScore) ?? 0;

      tally.played++;
      tally.goals += my;
      tally.conceded += opp;
      if (opp === 0) tally.cleanSheets++;
      if (my > opp) tally.wins++;
      else if (my === opp) tally.draws++;
      else tally.losses++;
    }
  }

  // ── 3. Man of the Match (one award per completed fixture) ────────────────
  const motmRows = await db
    .select({ manOfTheMatchId: matchesTable.manOfTheMatchId })
    .from(matchesTable)
    .where(and(eq(matchesTable.status, "completed"), inArray(matchesTable.manOfTheMatchId, ids)));

  for (const row of motmRows) {
    if (row.manOfTheMatchId == null) continue;
    const tally = tallies.get(row.manOfTheMatchId);
    if (tally) tally.motm++;
  }


  // ── 4. Persist the recomputed numbers ────────────────────────────────────
  for (const playerId of ids) {
    const tally = tallies.get(playerId)!;
    const profile = profileById.get(playerId);
    if (!profile) continue;

    const matchesLost = Math.max(0, tally.played - tally.wins - tally.draws);
    const points = playerPoints({
      appearances: tally.played,
      wins: tally.wins,
      cleanSheets: tally.cleanSheets,
      goals: tally.goals,
      motm: tally.motm,
      draws: tally.draws,
    });

    await db
      .update(playersTable)
      .set({
        points,
        marketValue: pointsToMarketValue(points),
        matchesPlayed: tally.played,
        matchesWon: tally.wins,
        matchesLost,
        draws: tally.draws,
        goalsScored: tally.goals,
        goalsConceded: tally.conceded,
        cleanSheets: tally.cleanSheets,
        manOfTheMatch: tally.motm,
        yellowCards: tally.yellowCards,
        redCards: tally.redCards,
        winRate: tally.wins * 0.4,
        lossRate: matchesLost * 0.4,
        tournamentWins: profile.tournamentWins ?? 0,
      })
      .where(eq(playersTable.id, playerId));
  }

  if (options.rerank !== false) await rerankPlayers();
}

/** Recompute the ladder positions (1 = best) from the stored points. */
export async function rerankPlayers(): Promise<void> {
  const all = await db
    .select({ id: playersTable.id, points: playersTable.points, rank: playersTable.rank })
    .from(playersTable)
    .orderBy(desc(playersTable.points), playersTable.id);

  await Promise.all(
    all.map((p, i) =>
      db
        .update(playersTable)
        .set({ previousRank: p.rank > 0 && p.rank < 9999 ? p.rank : i + 1, rank: i + 1 })
        .where(eq(playersTable.id, p.id)),
    ),
  );
}

/**
 * Recompute a clan's win/loss/points record from its completed clan-tournament
 * fixtures so the team profile and clan rankings always match the results.
 */
export async function recalculateTeamStats(teamIds: Array<number | null | undefined>): Promise<void> {
  const ids = uniqueIds(teamIds);
  if (ids.length === 0) return;

  const rows = await db
    .select({
      participant1Id: matchesTable.participant1Id,
      participant2Id: matchesTable.participant2Id,
      participant1Score: matchesTable.participant1Score,
      participant2Score: matchesTable.participant2Score,
      winnerId: matchesTable.winnerId,
    })
    .from(matchesTable)
    .innerJoin(tournamentsTable, eq(tournamentsTable.id, matchesTable.tournamentId))
    .where(
      and(
        eq(matchesTable.status, "completed"),
        clanTournamentCondition(),
        or(inArray(matchesTable.participant1Id, ids), inArray(matchesTable.participant2Id, ids)),
      ),
    );

  for (const teamId of ids) {
    let wins = 0;
    let losses = 0;
    let draws = 0;

    for (const m of rows) {
      const isHome = m.participant1Id === teamId;
      const isAway = m.participant2Id === teamId;
      if (!isHome && !isAway) continue;

      const my = (isHome ? m.participant1Score : m.participant2Score) ?? 0;
      const opp = (isHome ? m.participant2Score : m.participant1Score) ?? 0;
      const outcome = resultOf(my, opp, m.winnerId ?? null, teamId);
      if (outcome === "win") wins++;
      else if (outcome === "draw") draws++;
      else losses++;
    }

    await db
      .update(teamsTable)
      .set({ wins, losses, points: wins * 3 + draws })
      .where(eq(teamsTable.id, teamId));
  }
}

/**
 * Sync every stat that depends on one fixture after it was created/edited:
 * clan records for team matches, plus the involved players' profiles.
 */
export async function syncStatsAfterFixture(
  match: typeof matchesTable.$inferSelect,
): Promise<void> {
  // Always recompute: when a fixture is reopened or corrected its numbers simply
  // drop out of the totals, because only completed results are counted.
  const [tournament] = match.tournamentId
    ? await db
        .select({
          tournamentType: tournamentsTable.tournamentType,
          isClanTournament: tournamentsTable.isClanTournament,
        })
        .from(tournamentsTable)
        .where(eq(tournamentsTable.id, match.tournamentId))
    : [null];

  const isTeamMatch = tournament?.tournamentType === "team" || tournament?.isClanTournament === true;

  if (!isTeamMatch) {
    await recomputePlayerStats([match.participant1Id, match.participant2Id, match.manOfTheMatchId]);
    return;
  }

  // Clan fixture: credit the players who actually played a duel and the MOTM.
  const games = await db
    .select({
      homePlayerId: matchPlayerGamesTable.homePlayerId,
      homePlayerName: matchPlayerGamesTable.homePlayerName,
      awayPlayerId: matchPlayerGamesTable.awayPlayerId,
      awayPlayerName: matchPlayerGamesTable.awayPlayerName,
    })
    .from(matchPlayerGamesTable)
    .where(eq(matchPlayerGamesTable.matchId, match.id));

  // Pairings saved with a name only still belong to real profiles — resolve them
  // with the same case-insensitive rule the statistics engine applies, so a
  // name-only duel refreshes both players' numbers immediately.
  const unresolvedNames = new Set<string>();
  for (const g of games) {
    if (g.homePlayerId == null && g.homePlayerName) unresolvedNames.add(g.homePlayerName.trim().toLowerCase());
    if (g.awayPlayerId == null && g.awayPlayerName) unresolvedNames.add(g.awayPlayerName.trim().toLowerCase());
  }
  let resolvedByName: number[] = [];
  if (unresolvedNames.size > 0) {
    const aliases = await db
      .select({ id: playersTable.id, displayName: playersTable.displayName, username: playersTable.username })
      .from(playersTable);
    const idByName = playerNameLookup(aliases);
    resolvedByName = [...unresolvedNames]
      .map((key) => idByName.get(key))
      .filter((id): id is number => typeof id === "number");
  }

  const playerIds = games.flatMap((g) => [g.homePlayerId, g.awayPlayerId]);
  await recomputePlayerStats([...playerIds, ...resolvedByName, match.manOfTheMatchId]);
  await recalculateTeamStats([match.participant1Id, match.participant2Id]);
}

export interface PlayerTally {
  played: number;
  wins: number;
  draws: number;
  losses: number;
  goals: number;
  conceded: number;
  cleanSheets: number;
  motm: number;
}

function emptyPlayerTally(): PlayerTally {
  return { played: 0, wins: 0, draws: 0, losses: 0, goals: 0, conceded: 0, cleanSheets: 0, motm: 0 };
}

export interface PlayerTallyFilter {
  /** Only count fixtures belonging to these tournaments (season scope). */
  tournamentIds?: number[];
  /** Only count results recorded on/after this moment (weekly/monthly scope). */
  since?: Date;
}

/**
 * Aggregate EVERY player's results in one pass: solo tournament fixtures plus
 * clan player-vs-player duels, and Man of the Match awards. Used by the public
 * player rankings so Match / Win / Draw / Rating always reflect real results
 * (including matches a player played for their clan).
 */
export async function computeAllPlayerTallies(
  filter: PlayerTallyFilter = {},
): Promise<Map<number, PlayerTally>> {
  const tallies = new Map<number, PlayerTally>();
  const forPlayer = (id: number): PlayerTally => {
    let tally = tallies.get(id);
    if (!tally) {
      tally = emptyPlayerTally();
      tallies.set(id, tally);
    }
    return tally;
  };

  const sinceExpr = filter.since
    ? sql`COALESCE(${matchesTable.resultSetAt}, ${matchesTable.createdAt}) >= ${filter.since}`
    : null;

  // ── Solo tournament fixtures (participant columns hold player ids) ────────
  const soloConditions = [
    eq(matchesTable.status, "completed"),
    // Every fixture that is not a clan competition counts as a player result.
    // Clan tournaments (type 'team' OR the clan flag) hold TEAM ids in the
    // participant columns and must never be aggregated here.
    soloTournamentCondition(),
  ];
  if (filter.tournamentIds) soloConditions.push(inArray(matchesTable.tournamentId, filter.tournamentIds));
  if (sinceExpr) soloConditions.push(sinceExpr);

  const soloRows = await db
    .select({
      participant1Id: matchesTable.participant1Id,
      participant2Id: matchesTable.participant2Id,
      participant1Score: matchesTable.participant1Score,
      participant2Score: matchesTable.participant2Score,
      winnerId: matchesTable.winnerId,
    })
    .from(matchesTable)
    .leftJoin(tournamentsTable, eq(matchesTable.tournamentId, tournamentsTable.id))
    .where(and(...soloConditions));

  for (const m of soloRows) {
    const s1 = m.participant1Score ?? 0;
    const s2 = m.participant2Score ?? 0;

    // A bye / walkover only records the side that actually turned up, so each
    // participant is credited individually — a null side simply scores nothing.
    // (This mirrors the profile's match history, which counts the same fixture.)
    const a = m.participant1Id != null ? forPlayer(m.participant1Id) : null;
    const b = m.participant2Id != null ? forPlayer(m.participant2Id) : null;
    if (!a && !b) continue;

    if (a) {
      a.played++;
      a.goals += s1; a.conceded += s2;
      if (s2 === 0) a.cleanSheets++;
    }
    if (b) {
      b.played++;
      b.goals += s2; b.conceded += s1;
      if (s1 === 0) b.cleanSheets++;
    }

    if (s1 === s2) {
      if (a) a.draws++;
      if (b) b.draws++;
    } else if (m.winnerId != null) {
      if (m.winnerId === m.participant1Id) { if (a) a.wins++; if (b) b.losses++; }
      else if (m.winnerId === m.participant2Id) { if (b) b.wins++; if (a) a.losses++; }
    } else if (s1 > s2) {
      if (a) a.wins++;
      if (b) b.losses++;
    } else {
      if (b) b.wins++;
      if (a) a.losses++;
    }
  }

  // ── Clan duels (each player-vs-player game inside a clan fixture) ─────────
  // Pairings saved with a name only are credited through their stored name —
  // the same rule the player profile's duel feed applies, so the rankings and
  // the profile can never disagree about the same duel.
  const allPlayers = await db
    .select({ id: playersTable.id, displayName: playersTable.displayName, username: playersTable.username })
    .from(playersTable);
  const idByName = playerNameLookup(allPlayers);

  const gameConditions = [
    clanTournamentCondition(),
    isNotNull(matchPlayerGamesTable.homeScore),
    isNotNull(matchPlayerGamesTable.awayScore),
  ];
  if (filter.tournamentIds) gameConditions.push(inArray(matchesTable.tournamentId, filter.tournamentIds));
  if (sinceExpr) gameConditions.push(sinceExpr);

  const games = await db
    .select({
      homePlayerId: matchPlayerGamesTable.homePlayerId,
      homePlayerName: matchPlayerGamesTable.homePlayerName,
      awayPlayerId: matchPlayerGamesTable.awayPlayerId,
      awayPlayerName: matchPlayerGamesTable.awayPlayerName,
      homeScore: matchPlayerGamesTable.homeScore,
      awayScore: matchPlayerGamesTable.awayScore,
    })
    .from(matchPlayerGamesTable)
    .innerJoin(matchesTable, eq(matchPlayerGamesTable.matchId, matchesTable.id))
    .innerJoin(tournamentsTable, eq(matchesTable.tournamentId, tournamentsTable.id))
    .where(and(...gameConditions));

  for (const g of games) {
    const homeId = resolveGamePlayerId(g.homePlayerId, g.homePlayerName, idByName);
    const awayId = resolveGamePlayerId(g.awayPlayerId, g.awayPlayerName, idByName);

    const s1 = g.homeScore ?? 0;
    const s2 = g.awayScore ?? 0;

    // Each side is credited independently: a duel with one unknown opponent
    // still counts for the player we could resolve.
    const a = homeId != null ? forPlayer(homeId) : null;
    const b = awayId != null ? forPlayer(awayId) : null;
    if (!a && !b) continue;

    if (a) {
      a.played++;
      a.goals += s1; a.conceded += s2;
      if (s2 === 0) a.cleanSheets++;
    }
    if (b) {
      b.played++;
      b.goals += s2; b.conceded += s1;
      if (s1 === 0) b.cleanSheets++;
    }
    if (s1 > s2) { if (a) a.wins++; if (b) b.losses++; }
    else if (s2 > s1) { if (b) b.wins++; if (a) a.losses++; }
    else { if (a) a.draws++; if (b) b.draws++; }
  }

  // ── Man of the Match (one award per completed fixture) ───────────────────
  const motmConditions = [
    eq(matchesTable.status, "completed"),
    isNotNull(matchesTable.manOfTheMatchId),
  ];
  if (filter.tournamentIds) motmConditions.push(inArray(matchesTable.tournamentId, filter.tournamentIds));
  if (sinceExpr) motmConditions.push(sinceExpr);

  const motmRows = await db
    .select({ manOfTheMatchId: matchesTable.manOfTheMatchId })
    .from(matchesTable)
    .where(and(...motmConditions));

  for (const row of motmRows) {
    if (row.manOfTheMatchId == null) continue;
    forPlayer(row.manOfTheMatchId).motm++;
  }

  return tallies;
}

/**
 * Older/manual player pairings only stored a display name. Link them to the
 * matching player profile so their goals/appearances/MOTM reach the profile and
 * the rankings. Runs as part of the boot refresh.
 *
 * Matching is case-insensitive and ignores surrounding whitespace — names were
 * typed by hand, so "oday bahal" must still link to "Oday Bahal". Without this
 * the duel stays invisible to every statistic even though the profile's own
 * duel feed would have credited it by name.
 */
export async function backfillPlayerGameIds(): Promise<number> {
  const rows = await db
    .select({
      id: matchPlayerGamesTable.id,
      homePlayerId: matchPlayerGamesTable.homePlayerId,
      homePlayerName: matchPlayerGamesTable.homePlayerName,
      awayPlayerId: matchPlayerGamesTable.awayPlayerId,
      awayPlayerName: matchPlayerGamesTable.awayPlayerName,
    })
    .from(matchPlayerGamesTable)
    .where(or(isNull(matchPlayerGamesTable.homePlayerId), isNull(matchPlayerGamesTable.awayPlayerId)));

  if (rows.length === 0) return 0;

  const keyOf = (value: string | null | undefined): string =>
    typeof value === "string" ? value.trim().toLowerCase() : "";

  const players = await db
    .select({ id: playersTable.id, displayName: playersTable.displayName, username: playersTable.username })
    .from(playersTable);
  const idByName = playerNameLookup(players);

  let updated = 0;
  for (const row of rows) {
    const patch: { homePlayerId?: number; awayPlayerId?: number } = {};
    if (row.homePlayerId == null) {
      const found = idByName.get(keyOf(row.homePlayerName));
      if (found) patch.homePlayerId = found;
    }
    if (row.awayPlayerId == null) {
      const found = idByName.get(keyOf(row.awayPlayerName));
      if (found) patch.awayPlayerId = found;
    }
    if (Object.keys(patch).length > 0) {
      await db.update(matchPlayerGamesTable).set(patch).where(eq(matchPlayerGamesTable.id, row.id));
      updated++;
    }
  }
  return updated;
}

/**
 * Rebuild every player's and clan's derived statistics from all completed
 * results. Run once at boot (and available through the admin endpoint) so
 * profiles/rankings self-heal after result imports, edits or legacy data.
 */
export async function refreshAllStats(): Promise<{ players: number; teams: number; linkedGames: number }> {
  const linkedGames = await backfillPlayerGameIds();

  const players = await db.select({ id: playersTable.id }).from(playersTable);
  const CHUNK = 100;
  for (let i = 0; i < players.length; i += CHUNK) {
    await recomputePlayerStats(
      players.slice(i, i + CHUNK).map((p) => p.id),
      { rerank: false },
    );
  }
  await rerankPlayers();

  const teams = await db.select({ id: teamsTable.id }).from(teamsTable);
  await recalculateTeamStats(teams.map((t) => t.id));

  return { players: players.length, teams: teams.length, linkedGames };
}
