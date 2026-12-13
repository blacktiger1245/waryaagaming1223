import { useState, useMemo, useEffect, useRef } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { social } from "@/lib/social";
import { SOCIAL_LINKS, socialLinkLabel, type SocialField } from "@/lib/social-links";
import { SupporterName } from "@/components/supporter-name";
import { useAuth } from "@/hooks/use-auth";
import { useParams, Link } from "wouter";
import { countryNameToFlagUrl } from "@/lib/countries";
import { motion } from "framer-motion";
import {
  ArrowLeft, Star, ScrollText, Fingerprint, Activity, Building2, Swords, BookOpen, CreditCard,
  CalendarDays, MapPin, Droplets, Gamepad2, Shield, Trophy, Share2,
  TrendingUp, Zap, Target, ShieldCheck, Award, Coins, Handshake, XCircle, Square, User, BarChart2, Presentation, Medal,
  UserPlus, UserCheck, MessageSquare, UserCog,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Progress } from "@/components/ui/progress";
import { useGetPlayer, useGetPlayerMatchHistory } from "@workspace/api-client-react";
import { marketValueLabel, playerPoints, pointsToMarketValue } from "@/lib/player-stats";
import PlayerCard from "@/components/player-card";
import { BallonDorIcon, TopScorerIcon } from "@/components/award-icons";

// Fetch individual player games inside team-tournament matches
function usePlayerGames(playerId: number) {
  return useQuery({
    queryKey: ["player-games", playerId],
    queryFn: async () => {
      const res = await fetch(`/api/players/${playerId}/player-games`);
      if (!res.ok) throw new Error("Failed to fetch player games");
      return res.json() as Promise<Array<{
        id: number;
        matchId: number;
        homePlayerId: number | null;
        homePlayerName: string | null;
        awayPlayerId: number | null;
        awayPlayerName: string | null;
        homeScore: number | null;
        awayScore: number | null;
        status: string;
        round: number | null;
        roundName: string | null;
        matchStatus: string | null;
        manOfTheMatchId: number | null;
        tournamentId: number | null;
        tournamentName: string | null;
      }>>;
    },
    enabled: playerId > 0,
  });
}

// ── helpers ───────────────────────────────────────────────────────────────────
function starCount(points: number) {
  if (points >= 100) return 5;
  if (points >= 50) return 4;
  if (points >= 20) return 3;
  if (points >= 5) return 2;
  if (points > 0) return 1;
  return 0;
}

function Stars({ n }: { n: number }) {
  return (
    <div className="flex gap-0.5">
      {Array.from({ length: 5 }).map((_, i) => (
        <Star
          key={i}
          className={`w-4 h-4 ${i < n ? "fill-amber-400 text-amber-400" : "text-muted-foreground/30"}`}
        />
      ))}
    </div>
  );
}

const TABS = [
  { id: "contract", label: "Contract", icon: ScrollText },
  { id: "info",     label: "Info",     icon: Fingerprint },
  { id: "overall",  label: "Overall",  icon: Activity },
  { id: "club",     label: "Club",     icon: Building2 },
  { id: "solo",     label: "Solo",     icon: Swords },
  { id: "history",  label: "History",  icon: BookOpen },
  { id: "card",     label: "Player Card", icon: CreditCard },
] as const;

type TabId = (typeof TABS)[number]["id"] | "coach";

interface CoachStats {
  isCoach: boolean;
  team: { id: number; name: string; tag: string | null; logoUrl: string | null } | null;
  games: number;
  wins: number;
  draws: number;
  losses: number;
  unbeaten: number;
  points: number;
  tournamentWins: number;
  winRate: number;
}

// Real flag image (emoji flags render as plain letters, e.g. "SO", on Windows)
function CountryFlag({ country, className }: { country: string; className?: string }) {
  const src = countryNameToFlagUrl(country, "w80");
  if (!src) return null;
  return (
    <img
      src={src}
      alt={country}
      loading="lazy"
      className={`inline-block h-4 w-6 rounded-[2px] object-cover ring-1 ring-border/60 ${className ?? ""}`}
    />
  );
}

const matchStatusColors: Record<string, string> = {
  scheduled: "text-muted-foreground",
  live:       "text-red-400",
  completed:  "text-primary",
  cancelled:  "text-destructive",
};

// Shared stat aggregation shape (solo matches + team games)
interface AggStats {
  played: number; wins: number; draws: number; losses: number;
  goals: number; conceded: number; cleanSheets: number; motm: number; deciderWins: number;
}
const ZERO_AGG: AggStats = { played: 0, wins: 0, draws: 0, losses: 0, goals: 0, conceded: 0, cleanSheets: 0, motm: 0, deciderWins: 0 };

function aggSoloMatches(rows: any[], playerId: number): AggStats {
  const acc: AggStats = { ...ZERO_AGG };
  for (const m of rows) {
    if (m.status !== "completed") continue;
    const isP1 = m.participant1Id === playerId;
    const my  = (isP1 ? m.participant1Score : m.participant2Score) ?? 0;
    const opp = (isP1 ? m.participant2Score : m.participant1Score) ?? 0;
    acc.goals    += my;
    acc.conceded += opp;
    if (opp === 0) acc.cleanSheets++;
    if (m.manOfTheMatchId === playerId) acc.motm++;
    if (my > opp) { acc.wins++; if (my - opp === 1) acc.deciderWins++; }
    else if (my === opp) acc.draws++;
    else acc.losses++;
  }
  acc.played = rows.filter((m) => m.status === "completed").length;
  return acc;
}

function aggTeamGames(rows: any[], playerId: number): AggStats {
  const acc: AggStats = { ...ZERO_AGG };
  const played = rows.filter((g) => g.homeScore != null && g.awayScore != null);
  const motmMatches = new Set<number>();
  for (const g of rows) {
    if (g.manOfTheMatchId === playerId) motmMatches.add(g.matchId);
  }
  for (const g of played) {
    const isHome = g.homePlayerId === playerId;
    const my  = (isHome ? g.homeScore : g.awayScore) ?? 0;
    const opp = (isHome ? g.awayScore : g.homeScore) ?? 0;
    acc.goals    += my;
    acc.conceded += opp;
    if (opp === 0) acc.cleanSheets++;
    if (my > opp) { acc.wins++; if (my - opp === 1) acc.deciderWins++; }
    else if (my === opp) acc.draws++;
    else acc.losses++;
  }
  acc.motm = motmMatches.size;
  acc.played = played.length;
  return acc;
}

function combineAgg(a: AggStats, b: AggStats): AggStats {
  return {
    played: a.played + b.played,
    wins: a.wins + b.wins,
    draws: a.draws + b.draws,
    losses: a.losses + b.losses,
    goals: a.goals + b.goals,
    conceded: a.conceded + b.conceded,
    cleanSheets: a.cleanSheets + b.cleanSheets,
    motm: a.motm + b.motm,
    deciderWins: a.deciderWins + b.deciderWins,
  };
}

// ── page ──────────────────────────────────────────────────────────────────────
export default function PlayerDetailPage() {
  const params = useParams<{ id: string }>();
  const id = Number(params.id);
  const [activeTab, setActiveTab] = useState<TabId>("contract");

  const { data: player, isLoading } = useGetPlayer(id);
  const { data: history } = useGetPlayerMatchHistory(id);      // solo-tournament matches
  const { data: playerGames } = usePlayerGames(id);            // team-tournament individual games

  // ── Coach profile: detect a coached team and compute live coach stats ──────
  const { data: coachStats } = useQuery<CoachStats>({
    queryKey: ["coach-stats", id],
    queryFn: async () => {
      const r = await fetch(`/api/players/${id}/coach-stats`);
      if (!r.ok) return { isCoach: false, team: null } as CoachStats;
      return r.json() as Promise<CoachStats>;
    },
    enabled: id > 0,
  });
  const isCoach = !!coachStats?.isCoach;

  // ── Live computed stats (solo matches only) ───────────────────────────────
  const liveStats = useMemo(
    () => aggSoloMatches(history ?? [], id),
    [history, id]
  );

  // ── Live computed stats from team-tournament player games ─────────────────
  const teamGameStats = useMemo(
    () => aggTeamGames(playerGames ?? [], id),
    [playerGames, id]
  );

  // ── Combined overall (solo + team games) ─────────────────────────────────
  const overall = useMemo(
    () => combineAgg(liveStats, teamGameStats),
    [liveStats, teamGameStats]
  );

  // Stored (server-recomputed) statistics. These are the canonical numbers that
  // also drive points/market value; used as a fallback so a profile never shows
  // zeros when the match feeds are missing or a duel was recorded by name only.
  const storedStats = useMemo<AggStats>(() => {
    // The generated Player type does not list the statistics columns yet, so read
    // them through a narrow cast of the same row.
    const stored = (player ?? {}) as unknown as {
      matchesPlayed?: number | null;
      matchesWon?: number | null;
      matchesLost?: number | null;
      draws?: number | null;
      goalsScored?: number | null;
      goalsConceded?: number | null;
      cleanSheets?: number | null;
      manOfTheMatch?: number | null;
    };
    return {
      played: stored.matchesPlayed ?? 0,
      wins: stored.matchesWon ?? 0,
      draws: stored.draws ?? 0,
      losses: stored.matchesLost ?? 0,
      goals: stored.goalsScored ?? 0,
      conceded: stored.goalsConceded ?? 0,
      cleanSheets: stored.cleanSheets ?? 0,
      motm: stored.manOfTheMatch ?? 0,
      deciderWins: 0,
    };
  }, [player]);

  // The live feeds win when they have data; otherwise fall back to the stored
  // totals (never both, so nothing is double counted).
  const soloStats = liveStats.played > 0 || teamGameStats.played > 0 ? liveStats : storedStats;
  const overallStats = overall.played > 0 ? overall : storedStats;

  // ── Seasons + tournament→season mapping (for the Overall scope picker) ────
  const { data: seasons = [] } = useQuery<any[]>({
    queryKey: ["seasons"],
    queryFn: async () => {
      const r = await fetch("/api/seasons");
      if (!r.ok) return [];
      return r.json();
    },
  });
  const { data: allTournaments = [] } = useQuery<any[]>({
    queryKey: ["tournaments-all"],
    queryFn: async () => {
      const r = await fetch("/api/tournaments");
      if (!r.ok) return [];
      return r.json();
    },
  });
  const tournamentSeason = useMemo(() => {
    const map = new Map<number, number | null>();
    for (const t of allTournaments) map.set(t.id, t.seasonId ?? null);
    return map;
  }, [allTournaments]);

  // Per-season combined stats computed from the same real match data
  const statsBySeason = useMemo(() => {
    const map = new Map<number, AggStats>();
    for (const s of seasons as any[]) {
      const soloRows = (history ?? []).filter(
        (m: any) => m.tournamentId != null && tournamentSeason.get(m.tournamentId) === s.id
      );
      const teamRows = (playerGames ?? []).filter(
        (g: any) => g.tournamentId != null && tournamentSeason.get(g.tournamentId) === s.id
      );
      map.set(s.id, combineAgg(aggSoloMatches(soloRows, id), aggTeamGames(teamRows, id)));
    }
    return map;
  }, [seasons, allTournaments, history, playerGames, id, tournamentSeason]);

  // Tournaments the player won, per season (winnerId on the tournament row)
  const seasonTournamentWins = useMemo(() => {
    const map = new Map<number, number>();
    for (const t of allTournaments) {
      if (t.winnerId === id && t.seasonId != null) {
        map.set(t.seasonId, (map.get(t.seasonId) ?? 0) + 1);
      }
    }
    return map;
  }, [allTournaments, id]);

  // Overall scope: "career" or a season id
  const [overallScope, setOverallScope] = useState<"career" | number>("career");
  const [scopeOpen, setScopeOpen] = useState(false);

  // Live points / market value derived from the same statistics the rankings use,
  // so the profile header and player card never lag behind the ladder.
  // NOTE: this hook must stay ABOVE the `isLoading` / `!player` early returns —
  // calling it after them makes the profile run more hooks than the previous
  // render as soon as the player data arrives (React error #310).
  const displayPoints = useMemo(() => {
    if (overallStats.played > 0) {
      return playerPoints({
        appearances: overallStats.played,
        wins: overallStats.wins,
        cleanSheets: overallStats.cleanSheets,
        goals: overallStats.goals,
        motm: overallStats.motm,
        draws: overallStats.draws,
      });
    }
    return player?.points ?? 0;
  }, [overallStats, player]);

  if (isLoading) {
    return (
      <div className="container mx-auto px-4 py-16 space-y-4">
        <Skeleton className="h-48 rounded-2xl" />
        <Skeleton className="h-12 rounded-xl" />
        <Skeleton className="h-48 rounded-2xl" />
      </div>
    );
  }

  if (!player) {
    return (
      <div className="container mx-auto px-4 py-16 text-center">
        <p className="text-muted-foreground">Player not found</p>
        <Button variant="ghost" className="mt-4" asChild>
          <Link href="/players"><ArrowLeft className="w-4 h-4 mr-1" /> Players</Link>
        </Button>
      </div>
    );
  }

  const displayMarketValue = marketValueLabel(pointsToMarketValue(displayPoints));

  const stars = starCount(displayPoints);
  const displayName = player.displayName ?? player.username;

  // ── tab panels ──────────────────────────────────────────────────────────────
  function ContractTab() {
    if (!player) return null;
    // Seasonal contract details: the player signed for 1 or 2 seasons and the
    // remaining count is decremented each time an admin ends the current season
    // (at 0 he is released back to free agency). The API spreads the full player
    // row, so these fields are present at runtime even though the generated
    // Player type does not declare them (same cast pattern as teamLogoUrl/teamTag).
    const cp = player as any;
    const contractSeasons = typeof cp.contractSeasons === "number" ? cp.contractSeasons : null;
    const contractSeasonsLeft = typeof cp.contractSeasonsLeft === "number" ? cp.contractSeasonsLeft : null;
    const contractLengthLabel =
      contractSeasons != null ? `${contractSeasons} season${contractSeasons === 1 ? "" : "s"}` : null;
    const contractRemainingLabel =
      contractSeasonsLeft != null
        ? `${contractSeasonsLeft} season${contractSeasonsLeft === 1 ? "" : "s"} remaining`
        : null;
    const signedSeasonName =
      cp.contractSignedSeasonId != null
        ? ((seasons as any[]).find((s) => s?.id === cp.contractSignedSeasonId)?.name ?? null)
        : null;
    return (
      <div className="space-y-4">
        {/* Current Club */}
        <div className="rounded-2xl border border-border bg-card p-6 space-y-5">
          <h3 className="font-bold text-sm uppercase tracking-widest text-muted-foreground">Current Club</h3>

          {player.teamName ? (
            <>
              <div className="flex items-center gap-4">
                {(player as any).teamLogoUrl ? (
                  <img
                    src={(player as any).teamLogoUrl}
                    alt={player.teamName}
                    className="w-14 h-14 rounded-full object-cover border border-border"
                  />
                ) : (
                  <div className="w-14 h-14 rounded-full bg-primary/10 border border-border flex items-center justify-center flex-shrink-0">
                    <Shield className="w-6 h-6 text-primary" />
                  </div>
                )}
                <div>
                  <div className="font-bold text-lg leading-tight">
                    {player.teamName}
                    {(player as any).teamTag && (
                      <span className="ml-2 text-xs text-muted-foreground font-normal">
                        ({(player as any).teamTag})
                      </span>
                    )}
                  </div>
                  {player.country && (
                    <div className="flex items-center gap-1.5 text-sm text-muted-foreground mt-0.5">
                      <CountryFlag country={player.country} />
                      {player.country}
                    </div>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-2 md:grid-cols-4 gap-6 pt-2 border-t border-border">
                <div className="space-y-1">
                  <div className="flex items-center gap-1.5 text-xs text-muted-foreground uppercase tracking-wider">
                    <CalendarDays className="w-3.5 h-3.5" />
                    Contract Status
                  </div>
                  <div className="text-primary font-bold text-lg">Active</div>
                  <div className="text-xs text-muted-foreground">Member since joining</div>
                </div>
                <div className="space-y-1">
                  <div className="flex items-center gap-1.5 text-xs text-muted-foreground uppercase tracking-wider">
                    <ScrollText className="w-3.5 h-3.5" />
                    Contract Length
                  </div>
                  <div className="font-bold text-lg">{contractLengthLabel ?? "—"}</div>
                  <div className="text-xs text-muted-foreground">
                    {signedSeasonName ? `Signed in ${signedSeasonName}` : "Signed for 1 or 2 seasons"}
                  </div>
                </div>
                <div className="space-y-1">
                  <div className="flex items-center gap-1.5 text-xs text-muted-foreground uppercase tracking-wider">
                    <Activity className="w-3.5 h-3.5" />
                    Seasons Remaining
                  </div>
                  <div className="font-bold text-lg">{contractRemainingLabel ?? "—"}</div>
                  <div className="text-xs text-muted-foreground">
                    {contractSeasonsLeft != null
                      ? contractSeasonsLeft <= 1
                        ? "Final season — released at 0"
                        : "Safe through this season"
                      : "No seasonal contract on record"}
                  </div>
                </div>
                <div className="space-y-1">
                  <div className="flex items-center gap-1.5 text-xs text-muted-foreground uppercase tracking-wider">
                    <MapPin className="w-3.5 h-3.5" />
                    Country
                  </div>
                  <div className="font-bold text-lg flex items-center gap-2">
                    {player.country
                      ? <><CountryFlag country={player.country} className="h-6 w-9" />{player.country}</>
                      : "—"}
                  </div>
                </div>
              </div>
            </>
          ) : (
            <p className="text-muted-foreground text-sm py-4 text-center">
              This player is not currently in a club.
            </p>
          )}
        </div>
      </div>
    );
  }

  function InfoTab() {
    if (!player) return null;
    const p = player as any;
    const deviceType = p.gamingDevice === "pc" ? "PC" : p.gamingDevice === "mobile" ? "Mobile" : null;

    return (
      <div className="rounded-2xl border border-border bg-card p-6 space-y-6">
        <h3 className="font-bold text-lg">Personal Information</h3>

        {/* Row 1: Gaming Device + Konami ID */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <div className="space-y-1">
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Gamepad2 className="w-3.5 h-3.5" />
              Gaming Device
            </div>
            <div className="font-bold text-base">{p.deviceName ?? "—"}</div>
            {deviceType && <div className="text-sm text-muted-foreground">{deviceType}</div>}
          </div>

          <div className="space-y-1">
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <span className="font-bold text-xs">#</span>
              KONAMI ID
            </div>
            <div className="font-bold text-base tracking-widest">{p.konamiId ?? "—"}</div>
          </div>
        </div>

        {/* Row 2: Nationality */}
        <div className="pt-2 border-t border-border/50">
          <div className="space-y-1">
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <MapPin className="w-3.5 h-3.5" />
              Nationality
            </div>
            <div className="font-bold text-base flex items-center gap-2">
              {player.country
                ? <><CountryFlag country={player.country} className="h-5 w-7" />{player.country}</>
                : "—"}
            </div>
          </div>
        </div>

        {/* Row 3: Legacy cup records (tournament wins) */}
        <div className="pt-2 border-t border-border/50 space-y-2">
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Trophy className="w-3.5 h-3.5" />
            Legacy cup records
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="text-sm">
              Player CSV cups:{" "}
              <span className="font-bold">{player.tournamentWins ?? 0}</span>
            </div>
            <div className="text-sm">
              Club-attributed (all clubs):{" "}
              <span className="font-bold">{player.tournamentWins ?? 0}</span>
            </div>
          </div>
        </div>

        {/* Bio + badges */}
        {player.bio && (
          <div className="pt-2 border-t border-border/50 space-y-1">
            <div className="text-xs text-muted-foreground uppercase tracking-wider">Bio</div>
            <p className="text-sm">{player.bio}</p>
          </div>
        )}
        {player.badges && player.badges.length > 0 && (
          <div className="pt-2 border-t border-border/50 space-y-2">
            <div className="text-xs text-muted-foreground uppercase tracking-wider">Badges</div>
            <div className="flex flex-wrap gap-2">
              {player.badges.map((badge) => (
                <Badge key={badge} variant="secondary" className="gap-1">
                  <Star className="w-3 h-3 text-primary" />
                  {badge}
                </Badge>
              ))}
            </div>
          </div>
        )}
      </div>
    );
  }

  function OverallTab() {
    if (!player) return null;

    // Stats source: career aggregate or the selected season's aggregate
    const scopeStats: AggStats =
      overallScope === "career"
        ? overallStats
        : statsBySeason.get(overallScope as number) ?? ZERO_AGG;
    const { played, wins: won, draws: drawn, losses: lost, goals: goalsScored } = scopeStats;
    const winPct = played > 0 ? Math.round((won / played) * 100) : 0;
    const tournamentWinCount =
      overallScope === "career"
        ? player.tournamentWins ?? 0
        : seasonTournamentWins.get(overallScope as number) ?? 0;
    const scopeLabel =
      overallScope === "career"
        ? "Career (overall)"
        : `${(seasons as any[]).find((s) => s.id === overallScope)?.name ?? "Season"}`;
    // Season awards (Top Scorer / Ballon d'Or) — only shown when that season is selected
    const selectedSeason = overallScope === "career" ? null : (seasons as any[]).find((s) => s.id === overallScope);
    const isTopScorer = !!selectedSeason && selectedSeason.topScorerPlayerId === player.id;
    const isBallonDor = !!selectedSeason && selectedSeason.ballonDorPlayerId === player.id;

    // Market Value is derived from the player's TOTAL POINTS (live from results).
    const marketValue = displayMarketValue;

    const stats = [
      { icon: <TrendingUp className="w-6 h-6 text-violet-400" />,  value: Math.round(displayPoints), label: "Points" },
      { icon: <User        className="w-6 h-6 text-violet-400" />,  value: played,                          label: "Appearances" },
      { icon: <Trophy      className="w-6 h-6 text-amber-400"  />,  value: won,                             label: "Win" },
      { icon: <Handshake   className="w-6 h-6 text-amber-300"  />,  value: drawn,                           label: "Draw" },
      { icon: <Zap         className="w-6 h-6 text-yellow-400" />,  value: scopeStats.deciderWins,          label: "Decider Win" },
      { icon: <Target      className="w-6 h-6 text-blue-400"   />,  value: goalsScored,                     label: "Goal" },
      { icon: <ShieldCheck className="w-6 h-6 text-violet-400" />,  value: scopeStats.cleanSheets,          label: "Clean Sheets" },
      { icon: <BarChart2   className="w-6 h-6 text-primary"    />,  value: `${winPct}%`,                    label: "Win Rate" },
      { icon: <Star        className="w-6 h-6 text-amber-400"  />,  value: scopeStats.motm,                 label: "MOTM" },
      { icon: <Square      className="w-6 h-6 text-orange-400" />,  value: 0,                               label: "Card" },
      { icon: <Award       className="w-6 h-6 text-amber-400"  />,  value: tournamentWinCount,              label: "Tournament Win" },
      { icon: <Coins       className="w-6 h-6 text-amber-400"  />,  value: marketValue,                     label: "Market Value" },
    ];

    return (
      <div className="space-y-4">
        {/* season award badges */}
        {(isTopScorer || isBallonDor) && (
          <div className="flex flex-wrap gap-2">
            {isTopScorer && (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-yellow-400/40 bg-yellow-400/10 px-3 py-1 text-xs font-black uppercase tracking-wider text-yellow-400">
                <TopScorerIcon size={14} /> Top Scorer — {scopeLabel}
              </span>
            )}
            {isBallonDor && (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-yellow-400/40 bg-yellow-400/10 px-3 py-1 text-xs font-black uppercase tracking-wider text-yellow-400">
                <BallonDorIcon size={14} /> Ballon d'Or — {scopeLabel}
              </span>
            )}
          </div>
        )}
        {/* header */}
        <div className="flex items-center justify-between">
          <h3 className="font-bold text-lg">
            {overallScope === "career" ? "Career statistics" : `${scopeLabel} statistics`}
          </h3>
          <div className="relative">
            <button
              type="button"
              onClick={() => setScopeOpen((o) => !o)}
              className="flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-1.5 text-sm text-muted-foreground hover:border-primary/50 hover:text-foreground transition-colors cursor-pointer"
            >
              {scopeLabel}
              <svg className={`w-4 h-4 transition-transform ${scopeOpen ? "rotate-180" : ""}`} viewBox="0 0 20 20" fill="currentColor"><path fillRule="evenodd" d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z" clipRule="evenodd" /></svg>
            </button>
            {scopeOpen && (
              <>
                {/* click-away backdrop */}
                <div className="fixed inset-0 z-40" onClick={() => setScopeOpen(false)} />
                <div className="absolute right-0 z-50 mt-1 w-52 rounded-xl border border-border bg-card shadow-xl overflow-hidden">
                  <button
                    type="button"
                    onClick={() => { setOverallScope("career"); setScopeOpen(false); }}
                    className={`w-full text-left px-3 py-2 text-sm transition-colors cursor-pointer ${overallScope === "career" ? "bg-primary/10 text-primary font-bold" : "hover:bg-muted/60"}`}
                  >
                    Career (overall)
                  </button>
                  {(seasons as any[]).length > 0 && (
                    <div className="border-t border-border" />
                  )}
                  {(seasons as any[]).map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => { setOverallScope(s.id); setScopeOpen(false); }}
                      className={`w-full text-left px-3 py-2 text-sm flex items-center justify-between gap-2 transition-colors cursor-pointer ${overallScope === s.id ? "bg-primary/10 text-primary font-bold" : "hover:bg-muted/60"}`}
                    >
                      <span>{s.name}</span>
                      {s.isCurrent && (
                        <span className="text-[10px] font-bold uppercase tracking-wider text-amber-400">Current</span>
                      )}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>

        {/* 2-row × 6-col grid */}
        <div className="grid grid-cols-3 md:grid-cols-6 gap-3">
          {stats.map(({ icon, value, label }) => (
            <div
              key={label}
              className="rounded-2xl border border-border bg-card p-4 flex flex-col items-start gap-2"
            >
              <div className="leading-none">{icon}</div>
              <div className="font-black text-xl leading-none">{value}</div>
              <div className="text-xs text-muted-foreground leading-tight">{label}</div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  function HistoryTab() {
    // Build a unified list of rows from both sources
    type HistoryRow = {
      key: string;
      tournament: string | null;
      roundLabel: string;
      opponent: string | null;
      myScore: number | null;
      oppScore: number | null;
      status: string;
      kind: "solo" | "team-game";
    };

    const soloRows: HistoryRow[] = (history ?? []).map((m) => {
      const isP1 = m.participant1Id === id;
      return {
        key: `solo-${m.id}`,
        tournament: (m as any).tournamentName ?? null,
        roundLabel: (m as any).roundName ?? `Round ${m.round}`,
        opponent: isP1 ? (m.participant2Name ?? null) : (m.participant1Name ?? null),
        myScore:  isP1 ? (m.participant1Score ?? null) : (m.participant2Score ?? null),
        oppScore: isP1 ? (m.participant2Score ?? null) : (m.participant1Score ?? null),
        status: m.status,
        kind: "solo",
      };
    });

    const teamRows: HistoryRow[] = (playerGames ?? []).map((g) => {
      const isHome = g.homePlayerId === id;
      return {
        key: `team-game-${g.id}`,
        tournament: g.tournamentName ?? null,
        roundLabel: g.roundName ?? (g.round != null ? `Round ${g.round}` : "—"),
        opponent: isHome ? g.awayPlayerName : g.homePlayerName,
        myScore:  isHome ? g.homeScore : g.awayScore,
        oppScore: isHome ? g.awayScore : g.homeScore,
        status: g.matchStatus ?? "scheduled",
        kind: "team-game",
      };
    });

    const allRows = [...soloRows, ...teamRows];

    if (allRows.length === 0) {
      return (
        <div className="rounded-2xl border border-border bg-card p-12 text-center text-muted-foreground text-sm">
          No match history yet.
        </div>
      );
    }

    function getRowResult(row: HistoryRow): "win" | "loss" | "draw" | null {
      if (row.status !== "completed") return null;
      if (row.myScore === null || row.oppScore === null) return null;
      if (row.myScore > row.oppScore) return "win";
      if (row.myScore === row.oppScore) return "draw";
      return "loss";
    }

    const completedRows = allRows.filter((r) => r.status === "completed");

    return (
      <div className="space-y-4">
        {/* Share link */}
        <div className="flex justify-end">
          <Button variant="outline" size="sm" className="gap-2" asChild>
            <Link href={`/players/${id}/history`}>
              <Share2 className="w-4 h-4" />
              Share History
            </Link>
          </Button>
        </div>

        {/* Summary cards — live from computed stats */}
        <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
          {[
            { label: "Played",       value: overallStats.played,   color: "" },
            { label: "Won",          value: overallStats.wins,     color: "text-primary" },
            { label: "Draw",         value: overallStats.draws,    color: "text-amber-400" },
            { label: "Lost",         value: overallStats.losses,   color: "text-destructive" },
            { label: "Goals Scored", value: overallStats.goals,    color: "text-teal-400" },
          ].map(({ label, value, color }) => (
            <div key={label} className="rounded-2xl border border-border bg-card p-5 text-center">
              <div className={`text-3xl font-black ${color}`}>{value}</div>
              <div className="text-xs text-muted-foreground uppercase tracking-wider mt-1">{label}</div>
            </div>
          ))}
        </div>

        {/* Solo matches */}
        {soloRows.length > 0 && (
          <div className="space-y-2">
            <h4 className="text-sm font-bold uppercase tracking-widest text-muted-foreground px-1">
              Solo Tournament Matches
            </h4>
            <div className="rounded-2xl border border-border overflow-hidden">
              <table className="w-full">
                <thead>
                  <tr className="border-b border-border bg-muted/30">
                    {["Tournament", "Round", "Opponent", "Score", "Result"].map((h) => (
                      <th key={h} className="text-left px-4 py-3 text-xs font-bold uppercase tracking-wider text-muted-foreground">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {soloRows.map((row, i) => {
                    const result = getRowResult(row);
                    const badge = result === "win"  ? <span className="px-2 py-0.5 rounded text-xs font-black bg-primary/15 text-primary">W</span>
                                : result === "draw" ? <span className="px-2 py-0.5 rounded text-xs font-black bg-amber-400/15 text-amber-400">D</span>
                                : result === "loss" ? <span className="px-2 py-0.5 rounded text-xs font-black bg-destructive/15 text-destructive">L</span>
                                : <span className={`text-xs font-bold uppercase ${matchStatusColors[row.status] ?? "text-muted-foreground"}`}>{row.status}</span>;
                    return (
                      <tr key={row.key} className={`border-b border-border last:border-0 ${i % 2 === 0 ? "bg-card" : ""}`}>
                        <td className="px-4 py-3 text-xs text-muted-foreground">{row.tournament ?? "—"}</td>
                        <td className="px-4 py-3 text-sm text-muted-foreground whitespace-nowrap">{row.roundLabel}</td>
                        <td className="px-4 py-3 font-bold">{row.opponent ?? "TBD"}</td>
                        <td className="px-4 py-3 font-mono font-bold text-lg">
                          {row.myScore !== null && row.oppScore !== null
                            ? <span>{row.myScore} <span className="text-muted-foreground font-normal text-sm">–</span> {row.oppScore}</span>
                            : <span className="text-muted-foreground">vs</span>}
                        </td>
                        <td className="px-4 py-3">{badge}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Team-tournament individual games */}
        {teamRows.length > 0 && (
          <div className="space-y-2">
            <h4 className="text-sm font-bold uppercase tracking-widest text-muted-foreground px-1">
              Team Tournament — Individual Games
            </h4>
            <div className="rounded-2xl border border-border overflow-hidden">
              <table className="w-full">
                <thead>
                  <tr className="border-b border-border bg-muted/30">
                    {["Tournament", "Round", "Opponent", "Score", "Result"].map((h) => (
                      <th key={h} className="text-left px-4 py-3 text-xs font-bold uppercase tracking-wider text-muted-foreground">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {teamRows.map((row, i) => {
                    const result = getRowResult(row);
                    const badge = result === "win"  ? <span className="px-2 py-0.5 rounded text-xs font-black bg-primary/15 text-primary">W</span>
                                : result === "draw" ? <span className="px-2 py-0.5 rounded text-xs font-black bg-amber-400/15 text-amber-400">D</span>
                                : result === "loss" ? <span className="px-2 py-0.5 rounded text-xs font-black bg-destructive/15 text-destructive">L</span>
                                : <span className={`text-xs font-bold uppercase ${matchStatusColors[row.status] ?? "text-muted-foreground"}`}>{row.status}</span>;
                    return (
                      <tr key={row.key} className={`border-b border-border last:border-0 ${i % 2 === 0 ? "bg-card" : ""}`}>
                        <td className="px-4 py-3 text-xs text-muted-foreground">{row.tournament ?? "—"}</td>
                        <td className="px-4 py-3 text-sm text-muted-foreground whitespace-nowrap">{row.roundLabel}</td>
                        <td className="px-4 py-3 font-bold">{row.opponent ?? "TBD"}</td>
                        <td className="px-4 py-3 font-mono font-bold text-lg">
                          {row.myScore !== null && row.oppScore !== null
                            ? <span>{row.myScore} <span className="text-muted-foreground font-normal text-sm">–</span> {row.oppScore}</span>
                            : <span className="text-muted-foreground">vs</span>}
                        </td>
                        <td className="px-4 py-3">{badge}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="text-xs text-muted-foreground px-1">
              Individual games played within team matches. Scores are your personal game result, not the team total.
            </p>
          </div>
        )}

        {completedRows.length < allRows.length && (
          <p className="text-xs text-muted-foreground px-1">
            * Scheduled and live entries are shown but not counted in the summary.
          </p>
        )}
      </div>
    );
  }

  function ClubTab() {
    if (!player) return null;
    const p = player as any;

    const clubWinRate = teamGameStats.played > 0
      ? Math.round((teamGameStats.wins / teamGameStats.played) * 100)
      : 0;

    const marketValue = displayMarketValue;

    const stats = [
      { icon: <User        className="w-6 h-6 text-violet-400" />,  value: teamGameStats.played,       label: "Appearances" },
      { icon: <Trophy      className="w-6 h-6 text-amber-400"  />,  value: teamGameStats.wins,         label: "Win" },
      { icon: <XCircle     className="w-6 h-6 text-rose-400"   />,  value: teamGameStats.losses,       label: "Losses" },
      { icon: <Handshake   className="w-6 h-6 text-amber-300"  />,  value: teamGameStats.draws,        label: "Draw" },
      { icon: <Zap         className="w-6 h-6 text-yellow-400" />,  value: teamGameStats.deciderWins,  label: "Decider Win" },
      { icon: <Target      className="w-6 h-6 text-blue-400"   />,  value: teamGameStats.goals,        label: "Goal" },
      { icon: <ShieldCheck className="w-6 h-6 text-violet-400" />,  value: teamGameStats.cleanSheets,  label: "Clean Sheets" },
      { icon: <BarChart2   className="w-6 h-6 text-primary"    />,  value: `${clubWinRate}%`,          label: "Win Rate" },
      { icon: <Star        className="w-6 h-6 text-amber-400"  />,  value: teamGameStats.motm,         label: "MOTM" },
      { icon: <Square      className="w-6 h-6 text-orange-400" />,  value: 0,                          label: "Card" },
      { icon: <Award       className="w-6 h-6 text-amber-400"  />,  value: player.tournamentWins ?? 0, label: "Tournament Win" },
      { icon: <Coins       className="w-6 h-6 text-amber-400"  />,  value: marketValue,                label: "Market Value" },
    ];

    return (
      <div className="space-y-4">
        {/* Club identity header */}
        {player.teamName && (
          <div className="rounded-2xl border border-border bg-card p-4 flex items-center gap-4">
            {p.teamLogoUrl ? (
              <img src={p.teamLogoUrl} alt={player.teamName} className="w-12 h-12 rounded-full object-cover border border-border flex-shrink-0" />
            ) : (
              <div className="w-12 h-12 rounded-full bg-primary/10 border border-border flex items-center justify-center flex-shrink-0">
                <Shield className="w-5 h-5 text-primary" />
              </div>
            )}
            <div>
              <div className="font-bold text-base leading-tight">
                {player.teamName}
                {p.teamTag && <span className="ml-2 text-xs text-muted-foreground font-normal">({p.teamTag})</span>}
              </div>
              <div className="text-xs text-primary font-semibold mt-0.5">Active</div>
            </div>
          </div>
        )}

        {/* Stats grid */}
        <div className="space-y-2">
          <h3 className="font-bold text-lg px-1">Club Tournament Statistics</h3>
          {teamGameStats.played === 0 && (
            <p className="text-muted-foreground text-sm px-1 pb-2">
              No team tournament games recorded yet.
            </p>
          )}
          <div className="grid grid-cols-3 md:grid-cols-6 gap-3">
            {stats.map(({ icon, value, label }) => (
              <div
                key={label}
                className="rounded-2xl border border-border bg-card p-4 flex flex-col items-start gap-2"
              >
                <div className="leading-none">{icon}</div>
                <div className="font-black text-xl leading-none">{value}</div>
                <div className="text-xs text-muted-foreground leading-tight">{label}</div>
              </div>
            ))}
          </div>
        </div>

        {!player.teamName && (
          <p className="text-muted-foreground text-sm py-8 text-center">
            This player is not currently in a club.
          </p>
        )}
      </div>
    );
  }

  function CoachTab() {
    if (!player || !coachStats?.isCoach || !coachStats.team) return null;
    const team = coachStats.team;
    const mv = marketValueLabel(pointsToMarketValue(coachStats.points ?? 0));
    const stats = [
      { icon: <Coins       className="w-6 h-6 text-amber-400"  />, value: (coachStats.points ?? 0).toFixed(0), label: "Points" },
      { icon: <User        className="w-6 h-6 text-violet-400"  />, value: coachStats.games,                   label: "Games" },
      { icon: <Trophy      className="w-6 h-6 text-amber-400"  />, value: coachStats.wins,                     label: "Win" },
      { icon: <Handshake   className="w-6 h-6 text-amber-300"  />, value: coachStats.draws,                    label: "Draw" },
      { icon: <XCircle     className="w-6 h-6 text-rose-400"   />, value: coachStats.losses,                   label: "Loss" },
      { icon: <ShieldCheck className="w-6 h-6 text-emerald-400"/>, value: coachStats.unbeaten,                 label: "Unbeaten" },
      { icon: <Award       className="w-6 h-6 text-amber-400"  />, value: coachStats.tournamentWins,           label: "Tournament Wins" },
      { icon: <Coins       className="w-6 h-6 text-amber-400"  />, value: mv,                                  label: "Market Value" },
    ];
    return (
      <div className="space-y-4">
        <div className="rounded-2xl border border-border bg-card p-4 flex items-center gap-4">
          {team.logoUrl ? (
            <img src={team.logoUrl} alt={team.name} className="w-12 h-12 rounded-full object-cover border border-border flex-shrink-0" />
          ) : (
            <div className="w-12 h-12 rounded-full bg-primary/10 border border-border flex items-center justify-center flex-shrink-0">
              <Presentation className="w-5 h-5 text-primary" />
            </div>
          )}
          <div>
            <div className="font-bold text-base leading-tight">
              Coach
              {team.name && <span className="ml-2 text-primary">{team.name}</span>}
              {team.tag && <span className="ml-2 text-xs text-muted-foreground font-normal">({team.tag})</span>}
            </div>
            <div className="text-xs text-primary font-semibold mt-0.5">Team coach</div>
          </div>
        </div>

        <div className="space-y-2">
          <h3 className="font-bold text-lg px-1">Coach Statistics</h3>
          {coachStats.games === 0 && (
            <p className="text-muted-foreground text-sm px-1 pb-2">
              No completed team matches recorded yet.
            </p>
          )}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            {stats.map(({ icon, value, label }) => (
              <div key={label} className="rounded-2xl border border-border bg-card p-4 flex flex-col items-start gap-2">
                <div className="leading-none">{icon}</div>
                <div className="font-black text-xl leading-none">{value}</div>
                <div className="text-xs text-muted-foreground leading-tight">{label}</div>
              </div>
            ))}
          </div>
        </div>

        <p className="text-xs text-muted-foreground px-1">
          Calculated live from {team.name}&apos;s completed team-tournament matches.
        </p>
      </div>
    );
  }

  function SoloTab() {
    if (!player) return null;
    const { played, wins: won, losses: lost, draws: drawn, goals, cleanSheets, motm, deciderWins } = soloStats;
    const winRate = played > 0 ? Math.round((won / played) * 100) : 0;

    const marketValue = displayMarketValue;

    const stats = [
      { icon: <User        className="w-6 h-6 text-violet-400" />, value: played,                      label: "Appearances" },
      { icon: <Trophy      className="w-6 h-6 text-amber-400"  />, value: won,                         label: "Win" },
      { icon: <XCircle     className="w-6 h-6 text-rose-400"   />, value: lost,                        label: "Losses" },
      { icon: <Handshake   className="w-6 h-6 text-amber-300"  />, value: drawn,                       label: "Draw" },
      { icon: <Zap         className="w-6 h-6 text-yellow-400" />, value: deciderWins,                 label: "Decider Win" },
      { icon: <Target      className="w-6 h-6 text-blue-400"   />, value: goals,                       label: "Goal" },
      { icon: <ShieldCheck className="w-6 h-6 text-violet-400" />, value: cleanSheets,                 label: "Clean Sheets" },
      { icon: <BarChart2   className="w-6 h-6 text-primary"    />, value: `${winRate}%`,               label: "Win Rate" },
      { icon: <Star        className="w-6 h-6 text-amber-400"  />, value: motm,                        label: "MOTM" },
      { icon: <Square      className="w-6 h-6 text-orange-400" />, value: ((player as unknown as { yellowCards?: number | null; redCards?: number | null }).yellowCards ?? 0) + ((player as unknown as { yellowCards?: number | null; redCards?: number | null }).redCards ?? 0), label: "Card" },
      { icon: <Award       className="w-6 h-6 text-amber-400"  />, value: player.tournamentWins ?? 0,  label: "Tournament Win" },
      { icon: <Coins       className="w-6 h-6 text-amber-400"  />, value: marketValue,                 label: "Market Value" },
    ];

    return (
      <div className="space-y-4">
        <h3 className="font-bold text-lg px-1">Solo Tournament Statistics</h3>
        <div className="grid grid-cols-3 md:grid-cols-6 gap-3">
          {stats.map(({ icon, value, label }) => (
            <div
              key={label}
              className="rounded-2xl border border-border bg-card p-4 flex flex-col items-start gap-2"
            >
              <div className="leading-none">{icon}</div>
              <div className="font-black text-xl leading-none">{value}</div>
              <div className="text-xs text-muted-foreground leading-tight">{label}</div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  // ── render ──────────────────────────────────────────────────────────────────
  return (
    <div className="min-h-screen">
      <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }}>

        {/* ── Hero banner ── */}
        <div className="relative h-44 md:h-52 overflow-hidden">
          <img
            src="/profile-banner.png"
            alt="Waryaa Gaming Stadium"
            className="absolute inset-0 w-full h-full object-cover object-center"
          />
          {/* dark gradient at the bottom so the avatar/name stays readable */}
          <div className="absolute inset-0 bg-gradient-to-b from-background/30 via-background/45 to-background" />
        </div>

        <div className="container mx-auto px-4">
          {/* back button */}
          <Button variant="ghost" size="sm" className="-mt-2 mb-3 gap-2 text-muted-foreground relative z-10" asChild>
            <Link href="/players"><ArrowLeft className="w-4 h-4" /> Players</Link>
          </Button>

          {/* ── Profile header ── */}
          <div className="rounded-2xl border border-indigo-400/25 bg-gradient-to-b from-indigo-500/[0.08] to-transparent p-5 pb-4 mb-6 relative z-10 shadow-[0_12px_40px_-24px_rgba(99,102,241,0.6)]">
            <div className="flex flex-col sm:flex-row items-start sm:items-center gap-5">
            {/* Avatar */}
            <div className="relative flex-shrink-0">
              <div className="w-24 h-24 rounded-full ring-4 ring-indigo-400/60 ring-offset-4 ring-offset-background overflow-hidden shadow-[0_0_28px_rgba(99,102,241,0.55)]">
                {player.avatarUrl ? (
                  <img src={player.avatarUrl} alt={displayName} className="w-full h-full object-cover" />
                ) : (
                  <div className="w-full h-full bg-gradient-to-br from-indigo-500/40 to-cyan-400/20 flex items-center justify-center">
                    <span className="text-4xl font-black text-indigo-200">
                      {displayName.charAt(0).toUpperCase()}
                    </span>
                  </div>
                )}
              </div>
            </div>

            {/* Name / club / stars */}
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h1 className="text-2xl md:text-4xl font-black leading-tight flex items-center gap-2">
                        <SupporterName name={displayName} donor={(player as any).donor} />
                        {(player as any).verified && (
                          <img
                          src={`${import.meta.env.BASE_URL}verified.png`}
                          alt=""
                          draggable={false}
                          className="h-5 w-5 shrink-0 object-contain"
                        />
                        )}
                      </h1>
                {player.country && (
                  <span className="flex items-center gap-1.5 text-sm text-muted-foreground">
                    <CountryFlag country={player.country} />
                    {player.country}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-2 mt-1 flex-wrap">
                {player.teamName && player.teamId ? (
                  <Link
                    href={`/teams/${player.teamId}`}
                    className="flex items-center gap-1.5 group"
                  >
                    {(player as any).teamLogoUrl ? (
                      <img
                        src={(player as any).teamLogoUrl}
                        alt={player.teamName}
                        className="w-5 h-5 rounded-full object-cover border border-border"
                      />
                    ) : (
                      <Shield className="w-4 h-4 text-indigo-300" />
                    )}
                    <span className="text-indigo-300 font-semibold text-sm group-hover:underline">
                      {player.teamName}
                    </span>
                  </Link>
                ) : (
                  <span className="text-muted-foreground text-sm">No team</span>
                )}
                {(player as any).teamCaptainId === player.id && (
                  <Badge className="bg-amber-500/20 text-amber-400 border border-amber-500/30 font-bold text-xs px-1.5 py-0 h-5 gap-1">
                    <Star className="w-3 h-3 fill-amber-400" />
                    Captain
                  </Badge>
                )}
              </div>

              <div className="flex items-center gap-3 mt-2 flex-wrap">
                <Stars n={stars} />
                <Badge className="bg-indigo-500/20 text-indigo-200 border border-indigo-400/40 font-bold text-xs px-2 py-0.5">
                  {displayPoints.toFixed(1)} pts
                </Badge>
                <span className="text-xs text-muted-foreground">Rank #{player.rank}</span>
              </div>

              {/* Follower / following / friend counts, follow + message actions
                  and the player's linked social accounts */}
              <PlayerSocialBar
                playerId={player.id}
                playerName={displayName}
                socials={player as unknown as SocialFields}
              />
            </div>
            </div>
          </div>

          {/* ── Tabs ── */}
          <div className="border-b border-border mb-6">
            <div className="flex gap-1 overflow-x-auto pb-px scrollbar-none">
              {TABS.map(({ id: tid, label, icon: Icon }) => (
                <button
                  key={tid}
                  onClick={() => setActiveTab(tid)}
                  className={`flex items-center gap-1.5 px-4 py-2.5 text-sm font-semibold whitespace-nowrap border-b-2 transition-colors focus:outline-none ${
                    activeTab === tid
                      ? "border-primary text-foreground"
                      : "border-transparent text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <Icon className="w-4 h-4" />
                  {label}
                </button>
              ))}
              {isCoach && (
                <button
                  onClick={() => setActiveTab("coach")}
                  className={`flex items-center gap-1.5 px-4 py-2.5 text-sm font-semibold whitespace-nowrap border-b-2 transition-colors focus:outline-none ${
                    activeTab === "coach"
                      ? "border-primary text-foreground"
                      : "border-transparent text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <Presentation className="w-4 h-4" />
                  Coach
                </button>
              )}
            </div>
          </div>

          {/* ── Tab content ── */}
          <div className="pb-16">
            {activeTab === "contract" && <ContractTab />}
            {activeTab === "info"     && <InfoTab />}
            {activeTab === "overall"  && <OverallTab />}
            {activeTab === "club"     && <ClubTab />}
            {activeTab === "solo"     && <SoloTab />}
            {activeTab === "coach"     && <CoachTab />}
            {activeTab === "history"  && <HistoryTab />}
            {activeTab === "card"     && (
              <PlayerCard
                player={player}
                overall={overallStats}
                marketValue={displayMarketValue}
              />
            )}
          </div>
        </div>
      </motion.div>
    </div>
  );
}

type SocialFields = Partial<Record<SocialField, string | null>>;

// ── Social bar on the player profile ──────────────────────────────────────────
// Follower / following / friend counts for every visitor, the follow + message
// actions (or an Edit Profile shortcut on your own profile), and the player's
// linked social accounts.
function PlayerSocialBar({
  playerId,
  playerName,
  socials,
}: {
  playerId: number;
  playerName: string;
  socials: SocialFields;
}) {
  const { user, isLoggedIn } = useAuth();
  const qc = useQueryClient();
  const [messageOpen, setMessageOpen] = useState(false);
  const isSelf = !!user && user.id === playerId;

  // Counts are public, so this loads for logged-out visitors too (the endpoint
  // simply reports `following: false` for them).
  const { data: status, isLoading } = useQuery({
    queryKey: ["follow-status", playerId],
    queryFn: () => social.followStatus(playerId),
    enabled: playerId > 0,
  });

  const followMutation = useMutation({
    mutationFn: (follow: boolean) => (follow ? social.follow(playerId) : social.unfollow(playerId)),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["follow-status", playerId] }),
  });

  const following = status?.following ?? false;
  const links = SOCIAL_LINKS.map((def) => ({ def, url: socials[def.field] ?? null })).filter(
    (entry): entry is { def: (typeof SOCIAL_LINKS)[number]; url: string } => !!entry.url,
  );

  return (
    <div className="mt-3 space-y-3">
      {/* Follower / following / friend counts */}
      <div className="flex items-center gap-5">
        <SocialCount value={status?.followerCount ?? 0} label="Followers" />
        <SocialCount value={status?.followingCount ?? 0} label="Following" />
        <SocialCount value={status?.friendCount ?? 0} label="Friends" />
      </div>

      {/* Follow / message — or the Edit Profile shortcut on your own profile. The
          Discord-managed name & avatar are locked inside the editor. */}
      {isSelf ? (
        <Button size="sm" variant="outline" className="gap-1.5 h-8" asChild>
          <Link href="/profile/edit" data-testid="button-edit-profile">
            <UserCog className="w-4 h-4" />
            Edit Profile
          </Link>
        </Button>
      ) : isLoggedIn ? (
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant={following ? "outline" : "default"}
            className="gap-1.5 h-8"
            disabled={isLoading || followMutation.isPending}
            onClick={() => followMutation.mutate(!following)}
            data-testid="button-follow"
          >
            {following ? <UserCheck className="w-4 h-4" /> : <UserPlus className="w-4 h-4" />}
            {following ? "Following" : "Follow"}
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="gap-1.5 h-8"
            onClick={() => setMessageOpen(true)}
            data-testid="button-message"
          >
            <MessageSquare className="w-4 h-4" />
            Message
          </Button>
        </div>
      ) : null}

      {/* Linked social accounts */}
      {links.length > 0 && (
        <div className="flex items-center gap-2">
          {links.map(({ def, url }) => {
            const Icon = def.icon;
            return (
              <a
                key={def.field}
                href={url}
                target="_blank"
                rel="noopener noreferrer"
                title={`${def.label} — ${socialLinkLabel(url)}`}
                aria-label={def.label}
                className="flex h-8 w-8 items-center justify-center rounded-full border border-border bg-card/60 transition-colors hover:border-primary/60 hover:bg-card"
                style={{ color: def.color }}
                data-testid={`social-${def.field}`}
              >
                <Icon className="h-4 w-4" />
              </a>
            );
          })}
        </div>
      )}

      <ProfileMessageDialog
        open={messageOpen}
        onOpenChange={setMessageOpen}
        playerId={playerId}
        playerName={playerName}
      />
    </div>
  );
}

/** A single number + label in the profile's social summary. */
function SocialCount({ value, label }: { value: number; label: string }) {
  return (
    <div className="leading-tight">
      <div className="text-base font-black tabular-nums">{value}</div>
      <div className="text-[11px] uppercase tracking-wide text-muted-foreground">{label}</div>
    </div>
  );
}

// ── Inline message dialog: view + send messages right from the profile ────────
function ProfileMessageDialog({
  open,
  onOpenChange,
  playerId,
  playerName,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  playerId: number;
  playerName: string;
}) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState("");
  const bottomRef = useRef<HTMLDivElement>(null);

  const { data: thread = [], isLoading } = useQuery({
    queryKey: ["messages", "thread", playerId],
    queryFn: () => social.thread(playerId),
    enabled: open && playerId > 0,
    refetchInterval: 5000,
  });

  const send = useMutation({
    mutationFn: () => social.sendMessage(playerId, draft),
    onSuccess: () => {
      setDraft("");
      qc.invalidateQueries({ queryKey: ["messages", "thread", playerId] });
      qc.invalidateQueries({ queryKey: ["messages", "sent"] });
    },
  });

  useEffect(() => {
    if (open) bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [thread.length, open]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md p-0 overflow-hidden gap-0">
        <DialogHeader className="px-4 py-3 border-b border-border bg-muted/30">
          <DialogTitle className="flex items-center gap-2 text-sm">
            <MessageSquare className="w-4 h-4 text-primary" />
            Chat with {playerName}
          </DialogTitle>
        </DialogHeader>

        <div className="h-80 overflow-y-auto px-4 py-3 space-y-2">
          {isLoading && <p className="text-sm text-muted-foreground text-center py-6">Loading…</p>}
          {!isLoading && thread.length === 0 && (
            <p className="text-sm text-muted-foreground text-center py-6">
              No messages yet — say hello!
            </p>
          )}
          {thread.map((m: any) => (
            <div key={m.id} className={`flex ${m.mine ? "justify-end" : "justify-start"}`}>
              <div
                className={`max-w-[80%] rounded-2xl px-3.5 py-2 text-sm ${
                  m.mine
                    ? "bg-primary text-primary-foreground rounded-br-sm"
                    : "bg-muted rounded-bl-sm"
                }`}
              >
                <p className="whitespace-pre-wrap break-words">{m.content}</p>
                <p className={`text-[10px] mt-1 ${m.mine ? "text-primary-foreground/70" : "text-muted-foreground"}`}>
                  {m.createdAt ? new Date(m.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : ""}
                </p>
              </div>
            </div>
          ))}
          <div ref={bottomRef} />
        </div>

        <form
          className="flex gap-2 p-3 border-t border-border"
          onSubmit={(e) => {
            e.preventDefault();
            if (draft.trim()) send.mutate();
          }}
        >
          <input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="Type a message…"
            maxLength={2000}
            className="flex-1 rounded-lg border border-border bg-background px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-primary"
          />
          <Button type="submit" size="sm" disabled={!draft.trim() || send.isPending} className="gap-1.5">
            {send.isPending ? <span className="w-4 h-4 rounded-full border-2 border-primary-foreground/30 border-t-primary-foreground animate-spin" /> : <MessageSquare className="w-4 h-4" />}
            Send
          </Button>
        </form>
        {send.isError && (
          <p className="px-4 pb-2 text-xs text-destructive">{(send.error as Error).message}</p>
        )}
      </DialogContent>
    </Dialog>
  );
}
