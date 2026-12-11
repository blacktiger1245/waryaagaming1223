import { useState, useMemo, useEffect, useRef } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { motion, AnimatePresence } from "framer-motion";
import { Trophy, ArrowLeft, Plus, Pencil, Trash2, Loader2, Swords, Sparkles, Users, RefreshCw, CheckSquare, Square, X, Star, AlertTriangle, ClipboardList, Check, Play } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { apiUrl, storageUrl } from "@/lib/api";

// ── Types ──────────────────────────────────────────────────────────────────────
interface Tournament {
  id: number;
  name: string;
  status: string;
  logoUrl?: string | null;
  currentParticipants: number;
  maxParticipants: number;
  prizePool: string;
  hostedBy?: string | null;
  tournamentType?: string | null;
  format?: string | null;
  groupCount?: number | null;
  /** Clan (team) tournaments register clans instead of individual players. */
  isClanTournament?: boolean | null;
  /** Max players a clan may field (the "player vs player" limit); null = no limit. */
  playersPerTeam?: number | null;
  /** Number of clans the admin chose when creating the tournament. */
  teamCount?: number | null;
}

interface Match {
  id: number;
  tournamentId: number;
  round: number;
  roundName?: string | null;
  stage?: number | null;
  status: "scheduled" | "live" | "completed" | "cancelled";
  participant1Id?: number | null;
  participant1Name?: string | null;
  participant1Score?: number | null;
  participant2Id?: number | null;
  participant2Name?: string | null;
  participant2Score?: number | null;
  winnerId?: number | null;
  winnerName?: string | null;
  scheduledAt?: string | null;
  streamUrl?: string | null;
  manOfTheMatchId?: number | null;
  manOfTheMatchName?: string | null;
  participant1YellowCards?: number | null;
  participant1RedCards?: number | null;
  participant2YellowCards?: number | null;
  participant2RedCards?: number | null;
}

// ── API helpers ────────────────────────────────────────────────────────────────
async function apiFetch<T>(url: string, opts?: RequestInit): Promise<T> {
  const res = await fetch(apiUrl(url), {
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    ...opts,
  });
  if (!res.ok) {
    const d = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(d?.error ?? "Request failed");
  }
  return res.json() as Promise<T>;
}

interface MatchPlayerGame {
  id: number;
  matchId: number;
  homePlayerId?: number | null;
  homePlayerName?: string | null;
  awayPlayerId?: number | null;
  awayPlayerName?: string | null;
  homeScore?: number | null;
  awayScore?: number | null;
  /** Assists per side — admin-entered (the result screenshot has no assists row). */
  homeAssists?: number | null;
  awayAssists?: number | null;
  status: string;
  // Per-player match stats. The canonical list lives in PVP_STAT_FIELDS below —
  // `Successful Passes` is ONE field (never a separate `passes`/`successful` pair).
  homePossession?: number | null;
  awayPossession?: number | null;
  homeShots?: number | null;
  awayShots?: number | null;
  homeShotsOnTarget?: number | null;
  awayShotsOnTarget?: number | null;
  homeCornerKicks?: number | null;
  awayCornerKicks?: number | null;
  homeOffside?: number | null;
  awayOffside?: number | null;
  homeFreeKicks?: number | null;
  awayFreeKicks?: number | null;
  homeFouls?: number | null;
  awayFouls?: number | null;
  homeSuccessfulPasses?: number | null;
  awaySuccessfulPasses?: number | null;
  homeCrosses?: number | null;
  awayCrosses?: number | null;
  homeInterceptions?: number | null;
  awayInterceptions?: number | null;
  homeTackles?: number | null;
  awayTackles?: number | null;
  homeSaves?: number | null;
  awaySaves?: number | null;
}

// The canonical player-vs-player statistics, in display order. `field` is the
// suffix after `home`/`away` in both the API payload and the database column.
const PVP_STAT_FIELDS: { field: string; label: string; max?: number }[] = [
  { field: "Assists", label: "Assists" },
  { field: "Possession", label: "Poss %", max: 100 },
  { field: "Shots", label: "Shots" },
  { field: "ShotsOnTarget", label: "On Target" },
  { field: "CornerKicks", label: "Corner Kicks" },
  { field: "Offside", label: "Offside" },
  { field: "FreeKicks", label: "Free Kicks" },
  { field: "Fouls", label: "Fouls" },
  { field: "SuccessfulPasses", label: "Successful Passes" },
  { field: "Crosses", label: "Crosses" },
  { field: "Interceptions", label: "Interceptions" },
  { field: "Tackles", label: "Tackles" },
  { field: "Saves", label: "Saves" },
];

// Local editable draft for a player game: score + per-player match stats.
interface GameStatsDraft {
  home: string;
  away: string;
  /** One home/away string pair per statistic, keyed by PVP_STAT_FIELDS `field`. */
  stats: Record<string, { home: string; away: string }>;
}

function makeLocal(): GameStatsDraft {
  const stats: Record<string, { home: string; away: string }> = {};
  for (const f of PVP_STAT_FIELDS) stats[f.field] = { home: "", away: "" };
  return { home: "", away: "", stats };
}

// Small numeric stat input row.
function StatField({
  label, value, onChange, min = 0, max,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  min?: number;
  max?: number;
}) {
  return (
    <div className="space-y-1">
      <label className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">{label}</label>
      <Input type="number" min={min} max={max} value={value} onChange={(e) => onChange(e.target.value)} className="h-8 text-center font-bold tabular-nums" />
    </div>
  );
}

// Editable per-player match stats (home vs away) for one player pairing.
function PlayerStatsEditor({
  game, local, setStat, saving, onSave,
}: {
  game: MatchPlayerGame;
  local: GameStatsDraft;
  setStat: (field: string, side: "home" | "away", value: string) => void;
  saving: boolean;
  onSave: () => void;
}) {
  const sides: { side: "home" | "away"; name: string }[] = [
    { side: "home", name: game.homePlayerName || "Home" },
    { side: "away", name: game.awayPlayerName || "Away" },
  ];
  return (
    <div className="mt-1.5 rounded-xl border border-border bg-muted/10 p-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-[10px] font-black uppercase tracking-widest text-muted-foreground flex items-center gap-1.5">
          <ClipboardList className="w-3 h-3" /> Match Stats
        </span>
        <Button size="sm" variant="outline" className="h-7 gap-1 text-[11px] font-bold" onClick={onSave} disabled={saving}>
          {saving ? <Loader2 className="w-3 h-3 animate-spin" /> : <Check className="w-3 h-3" />} Save Stats
        </Button>
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        {sides.map(({ side, name }) => (
          <div key={side} className="space-y-1.5">
            <p className="truncate text-[10px] font-black uppercase tracking-widest text-muted-foreground">{name}</p>
            <div className="grid grid-cols-3 gap-2">
              {PVP_STAT_FIELDS.map((f) => (
                <StatField
                  key={f.field}
                  label={f.label}
                  max={f.max}
                  value={local.stats[f.field]?.[side] ?? ""}
                  onChange={(v) => setStat(f.field, side, v)}
                />
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ── Status helpers ─────────────────────────────────────────────────────────────
const statusColors: Record<string, string> = {
  upcoming: "bg-primary/10 text-primary border-primary/30",
  active: "bg-emerald-500/10 text-emerald-400 border-emerald-500/30",
  completed: "bg-muted text-muted-foreground border-border",
  cancelled: "bg-destructive/10 text-destructive border-destructive/30",
};

const matchStatusColors: Record<string, string> = {
  scheduled: "bg-muted text-muted-foreground border-border",
  live: "bg-red-500/10 text-red-400 border-red-500/30",
  completed: "bg-primary/10 text-primary border-primary/30",
  cancelled: "bg-destructive/10 text-destructive border-destructive/30",
};

// Stage classification for Round Robin + Knock-out tournaments:
//   stage 1 = Group Stage (roundName is the group, e.g. "Group A")
//   stage 2 = Knock-out (roundName is the round, e.g. "Quarter Finals")
const KNOCKOUT_ROUND_RE = /final|round of|quarter|semi|third place/i;
function isKnockoutRoundName(name?: string | null): boolean {
  return !!name && KNOCKOUT_ROUND_RE.test(name);
}
function stageOfMatch(m: { stage?: number | null; roundName?: string | null }): number {
  return m.stage === 2 || isKnockoutRoundName(m.roundName) ? 2 : 1;
}

// ── Match Form Dialog ──────────────────────────────────────────────────────────
// Knock-out rounds the admin can pick from when hand-building the 2nd Stage
// bracket. `offset` keeps the bracket ordered (QF → SF → Final) after the last
// 1st Stage matchday, so `round = stage1MaxRound + offset`.
const KNOCKOUT_ROUNDS = [
  { name: "Round of 16", offset: 1 },
  { name: "Quarter Final", offset: 2 },
  { name: "Semi Final", offset: 3 },
  { name: "Final", offset: 4 },
  { name: "Third Place", offset: 5 },
] as const;

function MatchFormDialog({
  open,
  onClose,
  tournamentId,
  tournamentType,
  isClanTournament,
  initialStage = 1,
  nextMatchday = 1,
  stage1MaxRound = 0,
  existing,
}: {
  open: boolean;
  onClose: () => void;
  tournamentId: number;
  tournamentType?: string | null;
  /** Clan (team) tournaments run a 1st Stage table then a 2nd Stage bracket. */
  isClanTournament?: boolean;
  /** Stage pre-selected when the dialog opens (follows the active stage tab). */
  initialStage?: 1 | 2;
  /** Next free 1st Stage matchday (round) number for a brand-new fixture. */
  nextMatchday?: number;
  /** Highest 1st Stage round — 2nd Stage rounds are numbered after it. */
  stage1MaxRound?: number;
  existing?: Match;
}) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const isEdit = !!existing;
  // Clan tournaments register clans even when stored with the default ("solo")
  // type, so team-style participant picking applies to both.
  const isTeam = tournamentType === "team" || Boolean(isClanTournament);

  const [form, setForm] = useState<Partial<Match>>(
    existing ?? {
      tournamentId,
      round: initialStage === 2 ? stage1MaxRound + KNOCKOUT_ROUNDS[1].offset : nextMatchday,
      roundName: initialStage === 2 ? KNOCKOUT_ROUNDS[1].name : "",
      stage: initialStage,
      status: "scheduled",
    }
  );

  function set(k: keyof Match, v: unknown) {
    setForm((f) => ({ ...f, [k]: v }));
  }

  function setScore(which: "participant1Score" | "participant2Score", value: number | null) {
    setForm((f) => {
      const next = { ...f, [which]: value } as Partial<Match>;
      const s1 = which === "participant1Score" ? value : next.participant1Score;
      const s2 = which === "participant2Score" ? value : next.participant2Score;
      if (s1 != null && s2 != null && s1 !== s2) {
        next.status = "completed";
      }
      return next;
    });
  }

  const { mutate, isPending } = useMutation({
    mutationFn: () => {
      // The winner is NEVER typed by hand: it always follows the scoreline
      // (e.g. Legend Yahye 2 – 3 Black Tiger → winner: Black Tiger).
      const s1 = form.participant1Score;
      const s2 = form.participant2Score;
      const payload: Partial<Match> = { ...form };
      if (s1 != null && s2 != null) {
        if (s1 > s2) {
          payload.winnerId = form.participant1Id ?? null;
          payload.winnerName = form.participant1Name ?? null;
        } else if (s2 > s1) {
          payload.winnerId = form.participant2Id ?? null;
          payload.winnerName = form.participant2Name ?? null;
        } else {
          payload.winnerId = null;
          payload.winnerName = null;
        }
      }
      if (isEdit) {
        return apiFetch(`/api/admin/matches/${existing!.id}`, { method: "PATCH", body: JSON.stringify(payload) });
      }
      // Clan (team) fixtures are created by hand: pick clan vs clan. The
      // player-vs-player matchups are added by hand afterwards — nothing is paired
      // automatically. Stage 1 = league table, Stage 2 = knock-out bracket.
      if (isTeam) {
        return apiFetch(`/api/admin/tournaments/${tournamentId}/clan-matches`, {
          method: "POST",
          body: JSON.stringify({
            participant1Id: payload.participant1Id ?? null,
            participant2Id: payload.participant2Id ?? null,
            stage: payload.stage ?? 1,
            round: payload.round,
            roundName: payload.roundName ?? null,
            scheduledAt: payload.scheduledAt ?? null,
            streamUrl: payload.streamUrl ?? null,
          }),
        });
      }
      return apiFetch(`/api/admin/matches`, { method: "POST", body: JSON.stringify({ ...payload, tournamentId }) });
    },
    onSuccess: () => {
      toast({ title: isEdit ? "Match updated" : "Match created" });
      qc.invalidateQueries({ queryKey: ["admin-tournament-matches", tournamentId] });
      onClose();
    },
    onError: (err: Error) => toast({ title: "Failed", description: err.message, variant: "destructive" }),
  });

  // For team matches fetch the player pairings so we can offer individual players as MOTM
  const { data: playerGames = [] } = useQuery<MatchPlayerGame[]>({
    queryKey: ["admin-player-games", existing?.id],
    queryFn: () => apiFetch(`/api/admin/matches/${existing!.id}/player-games`),
    enabled: isTeam && isEdit && form.status === "completed",
  });

  // Registered teams for this tournament — lets the admin pick participants
  // from a dropdown instead of typing names free-hand.
  const { data: registeredTeams = [] } = useQuery<Participant[]>({
    queryKey: ["admin-tournament-participants", tournamentId],
    queryFn: () => apiFetch(`/api/admin/tournaments/${tournamentId}/participants`),
    enabled: isTeam && open,
  });

  // The clans actually enrolled in this tournament: participants whose row
  // carries a real teamId. Player-type rows (e.g. "Seed Players" or someone
  // registering themselves) have teamId = null and are skipped — previously they
  // rendered as disabled options with an empty value, which made every clan in
  // the picker un-clickable.
  const clanOptions = useMemo(() => {
    const seen = new Set<number>();
    const out: { teamId: number; name: string }[] = [];
    for (const p of registeredTeams) {
      if (p.teamId == null || seen.has(p.teamId)) continue;
      seen.add(p.teamId);
      out.push({
        teamId: p.teamId,
        name: p.teamName ?? p.displayName ?? p.username ?? `Team ${p.teamId}`,
      });
    }
    return out;
  }, [registeredTeams]);
  const playerOnlyCount = useMemo(
    () => registeredTeams.filter((p) => p.teamId == null).length,
    [registeredTeams],
  );

  // Radix Select needs a real value; "" shows the placeholder (nothing picked).
  function selectedTeamValue(side: 1 | 2): string {
    const id = side === 1 ? form.participant1Id : form.participant2Id;
    const name = side === 1 ? form.participant1Name : form.participant2Name;
    if (id != null) {
      const byId = clanOptions.find((c) => c.teamId === id);
      if (byId) return String(byId.teamId);
    }
    // Legacy rows stored before teams had ids: match on the stored name.
    if (name) {
      const byName = clanOptions.find((c) => c.name === name);
      if (byName) return String(byName.teamId);
    }
    return name ? "tbd" : "";
  }

  function setTeamParticipant(side: 1 | 2, value: string) {
    // "tbd" clears the side — used by the 2nd Stage knock-out bracket, where a
    // tie can be drawn before both clans are known.
    const team = clanOptions.find((c) => String(c.teamId) === value);
    if (side === 1) {
      setForm((f) => ({ ...f, participant1Id: team?.teamId ?? null, participant1Name: team?.name ?? null }));
    } else {
      setForm((f) => ({ ...f, participant2Id: team?.teamId ?? null, participant2Name: team?.name ?? null }));
    }
  }

  // Build a deduplicated list of players from both sides
  const teamPlayers = useMemo(() => {
    const seen = new Set<number>();
    const list: { id: number; name: string; side: "home" | "away" }[] = [];
    for (const g of playerGames) {
      if (g.homePlayerId != null && !seen.has(g.homePlayerId)) {
        seen.add(g.homePlayerId);
        list.push({ id: g.homePlayerId, name: g.homePlayerName ?? `Player ${g.homePlayerId}`, side: "home" });
      }
      if (g.awayPlayerId != null && !seen.has(g.awayPlayerId)) {
        seen.add(g.awayPlayerId);
        list.push({ id: g.awayPlayerId, name: g.awayPlayerName ?? `Player ${g.awayPlayerId}`, side: "away" });
      }
    }
    return list;
  }, [playerGames]);

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Swords className="w-5 h-5 text-primary" />
            {isEdit ? "Edit Match" : "New Match"}
          </DialogTitle>
        </DialogHeader>

        <div className="space-y-4 py-2">
          {/* Stage — clan (team) tournaments run a 1st Stage league table and a
              2nd Stage knock-out bracket. Every fixture is added by hand. */}
          {isTeam && !isEdit && (
            <div className="space-y-1.5">
              <label className="text-xs font-bold uppercase tracking-wider text-muted-foreground">Stage</label>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => setForm((f) => ({ ...f, stage: 1, round: nextMatchday, roundName: "" }))}
                  className={`py-2 rounded-lg text-[11px] font-bold transition-all border flex items-center justify-center gap-1.5 ${
                    (form.stage ?? 1) === 1
                      ? "bg-primary/20 border-primary text-primary"
                      : "border-border text-muted-foreground hover:border-primary/40"
                  }`}
                >
                  <Users className="w-3.5 h-3.5" /> 1st Stage — League Table
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setForm((f) => ({
                      ...f,
                      stage: 2,
                      round: stage1MaxRound + KNOCKOUT_ROUNDS[1].offset,
                      roundName: KNOCKOUT_ROUNDS[1].name,
                    }))
                  }
                  className={`py-2 rounded-lg text-[11px] font-bold transition-all border flex items-center justify-center gap-1.5 ${
                    form.stage === 2
                      ? "bg-amber-500/20 border-amber-500 text-amber-400"
                      : "border-border text-muted-foreground hover:border-amber-500/40"
                  }`}
                >
                  <Swords className="w-3.5 h-3.5" /> 2nd Stage — Knock-out
                </button>
              </div>
            </div>
          )}

          {/* Round / Knock-out round */}
          {isTeam && !isEdit && form.stage === 2 ? (
            <div className="space-y-1.5">
              <label className="text-xs font-bold uppercase tracking-wider text-muted-foreground">Knock-out Round</label>
              <Select
                value={form.roundName ?? KNOCKOUT_ROUNDS[1].name}
                onValueChange={(v) => {
                  const picked = KNOCKOUT_ROUNDS.find((r) => r.name === v);
                  setForm((f) => ({ ...f, roundName: v, round: stage1MaxRound + (picked?.offset ?? 1) }));
                }}
              >
                <SelectTrigger className="h-9">
                  <SelectValue placeholder="— Select round —" />
                </SelectTrigger>
                <SelectContent>
                  {KNOCKOUT_ROUNDS.map((r) => (
                    <SelectItem key={r.name} value={r.name}>{r.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-[10px] text-muted-foreground">
                Round {form.round ?? 1} · the winner advances to the next knock-out round.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                  {isTeam ? "Matchday #" : "Round #"}
                </label>
                <Input type="number" value={form.round ?? 1} min={1} onChange={(e) => set("round", Number(e.target.value))} />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-bold uppercase tracking-wider text-muted-foreground">Round Name</label>
                <Input value={form.roundName ?? ""} placeholder={isTeam ? "e.g. Matchday 1" : "e.g. Quarter Final"} onChange={(e) => set("roundName", e.target.value)} />
              </div>
            </div>
          )}

          {/* Individual player matchups are built by hand after the fixture exists. */}
          {isTeam && !isEdit && (
            <p className="text-[10px] text-muted-foreground rounded-lg px-3 py-2 bg-muted/30">
              Pick two clans to create the fixture. The player-vs-player matchups are added
              by hand afterwards — open the match and use "Add Pairing".
            </p>
          )}

          {/* Status */}
          <div className="space-y-1.5">
            <label className="text-xs font-bold uppercase tracking-wider text-muted-foreground">Status</label>
            <div className="grid grid-cols-4 gap-1.5">
              {(["scheduled", "live", "completed", "cancelled"] as const).map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => set("status", s)}
                  className={`py-2 rounded-lg text-xs font-bold capitalize transition-all border ${
                    form.status === s
                      ? matchStatusColors[s]
                      : "border-border text-muted-foreground hover:border-border/80"
                  }`}
                >
                  {s}
                </button>
              ))}
            </div>
          </div>

          {/* Guidance when there is nothing to pick yet — the old picker showed a
              permanent "Loading teams…" with greyed-out, un-clickable options. */}
          {isTeam && !isEdit && clanOptions.length === 0 && (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-[11px] text-amber-300">
              <p className="font-black uppercase tracking-wider">No clans registered yet</p>
              <p className="mt-1">
                This tournament has no clans enrolled, so there is nothing to choose.
                {playerOnlyCount > 0 && ` ${playerOnlyCount} player entr${playerOnlyCount === 1 ? "y was" : "ies were"} registered instead — a clan tournament needs clans.`}
                {" "}Go back and use <span className="font-black">Seed Clans</span>, or have the clans register first.
              </p>
            </div>
          )}

          {/* Participants */}
          <div className="rounded-xl border border-border p-4 space-y-3">
            <p className="text-xs font-bold uppercase tracking-wider text-muted-foreground">Participant 1</p>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-[10px] text-muted-foreground uppercase tracking-wider">
                  {isTeam ? "Team (registered)" : "Name"}
                </label>
                {isTeam ? (
                  <Select
                    value={selectedTeamValue(1)}
                    onValueChange={(v) => setTeamParticipant(1, v)}
                    disabled={clanOptions.length === 0}
                  >
                    <SelectTrigger className="h-9">
                      <SelectValue placeholder="— Select clan —" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="tbd">— TBD —</SelectItem>
                      {clanOptions.map((c) => (
                        <SelectItem key={c.teamId} value={String(c.teamId)}>
                          {c.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : (
                  <Input value={form.participant1Name ?? ""} placeholder="Player / Team" onChange={(e) => set("participant1Name", e.target.value)} />
                )}
              </div>
              <div className="space-y-1">
                <label className="text-[10px] text-muted-foreground uppercase tracking-wider">Score</label>
                <Input type="number" value={form.participant1Score ?? ""} onChange={(e) => setScore("participant1Score", e.target.value === "" ? null : Number(e.target.value))} />
              </div>
            </div>
          </div>

          <div className="rounded-xl border border-border p-4 space-y-3">
            <p className="text-xs font-bold uppercase tracking-wider text-muted-foreground">Participant 2</p>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-[10px] text-muted-foreground uppercase tracking-wider">
                  {isTeam ? "Team (registered)" : "Name"}
                </label>
                {isTeam ? (
                  <Select
                    value={selectedTeamValue(2)}
                    onValueChange={(v) => setTeamParticipant(2, v)}
                    disabled={clanOptions.length === 0}
                  >
                    <SelectTrigger className="h-9">
                      <SelectValue placeholder="— Select clan —" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="tbd">— TBD —</SelectItem>
                      {clanOptions.map((c) => (
                        <SelectItem key={c.teamId} value={String(c.teamId)}>
                          {c.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : (
                  <Input value={form.participant2Name ?? ""} placeholder="Player / Team" onChange={(e) => set("participant2Name", e.target.value)} />
                )}
              </div>
              <div className="space-y-1">
                <label className="text-[10px] text-muted-foreground uppercase tracking-wider">Score</label>
                <Input type="number" value={form.participant2Score ?? ""} onChange={(e) => setScore("participant2Score", e.target.value === "" ? null : Number(e.target.value))} />
              </div>
            </div>
          </div>

          {/* Winner — derived automatically from the self-entered score */}
          <div className="rounded-xl border border-border bg-muted/20 px-4 py-3">
            <p className="text-xs font-bold uppercase tracking-wider text-muted-foreground">Winner</p>
            {form.participant1Score != null && form.participant2Score != null ? (
              form.participant1Score === form.participant2Score ? (
                <p className="text-sm font-bold text-muted-foreground mt-1">
                  Draw {form.participant1Score} – {form.participant2Score} · no winner
                </p>
              ) : (
                <p className="text-sm font-black text-emerald-400 mt-1">
                  {form.participant1Score > form.participant2Score
                    ? form.participant1Name ?? "Participant 1"
                    : form.participant2Name ?? "Participant 2"}
                  <span className="ml-2 text-xs font-bold text-muted-foreground">
                    ({form.participant1Score} – {form.participant2Score})
                  </span>
                </p>
              )
            ) : (
              <p className="text-sm text-muted-foreground mt-1">
                Enter both scores — the winner is set automatically.
              </p>
            )}
          </div>

          {/* MOTM + Cards — only when completed */}
          {form.status === "completed" && (
            <div className="rounded-xl border border-primary/20 bg-primary/5 p-4 space-y-4">
              <p className="text-xs font-black uppercase tracking-wider text-primary flex items-center gap-1.5">
                <Star className="w-3.5 h-3.5" /> Match Awards
              </p>

              {/* Man of the Match */}
              <div className="space-y-1.5">
                <label className="text-xs font-bold uppercase tracking-wider text-muted-foreground">Man of the Match</label>

                {/* Team tournament: pick from individual players */}
                {isTeam ? (
                  <div className="space-y-2">
                    {/* None button */}
                    <button
                      type="button"
                      onClick={() => { set("manOfTheMatchId", null); set("manOfTheMatchName", null); }}
                      className={`w-full py-2 rounded-lg text-xs font-bold transition-all border ${
                        form.manOfTheMatchId == null
                          ? "bg-muted border-border text-foreground"
                          : "border-border text-muted-foreground hover:border-border/80"
                      }`}
                    >
                      None
                    </button>
                    {teamPlayers.length === 0 && (
                      <p className="text-xs text-muted-foreground text-center py-2">
                        Open "Player Games" first to generate pairings, then come back here.
                      </p>
                    )}
                    {teamPlayers.length > 0 && (
                      <>
                        {/* Home team players */}
                        <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                          {form.participant1Name ?? "Home Team"}
                        </p>
                        <div className="grid grid-cols-2 gap-1.5">
                          {teamPlayers.filter((p) => p.side === "home").map((p) => (
                            <button
                              key={p.id}
                              type="button"
                              onClick={() => { set("manOfTheMatchId", p.id); set("manOfTheMatchName", p.name); }}
                              className={`py-2 rounded-lg text-xs font-bold transition-all border truncate px-2 ${
                                form.manOfTheMatchId === p.id
                                  ? "bg-primary/20 border-primary text-primary"
                                  : "border-border text-muted-foreground hover:border-primary/40"
                              }`}
                            >
                              {p.name}
                            </button>
                          ))}
                        </div>
                        {/* Away team players */}
                        <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                          {form.participant2Name ?? "Away Team"}
                        </p>
                        <div className="grid grid-cols-2 gap-1.5">
                          {teamPlayers.filter((p) => p.side === "away").map((p) => (
                            <button
                              key={p.id}
                              type="button"
                              onClick={() => { set("manOfTheMatchId", p.id); set("manOfTheMatchName", p.name); }}
                              className={`py-2 rounded-lg text-xs font-bold transition-all border truncate px-2 ${
                                form.manOfTheMatchId === p.id
                                  ? "bg-primary/20 border-primary text-primary"
                                  : "border-border text-muted-foreground hover:border-primary/40"
                              }`}
                            >
                              {p.name}
                            </button>
                          ))}
                        </div>
                      </>
                    )}
                  </div>
                ) : (
                  /* Solo tournament: pick between the two participants */
                  <div className="grid grid-cols-3 gap-1.5">
                    <button
                      type="button"
                      onClick={() => { set("manOfTheMatchId", null); set("manOfTheMatchName", null); }}
                      className={`py-2 rounded-lg text-xs font-bold transition-all border ${
                        form.manOfTheMatchId == null
                          ? "bg-muted border-border text-foreground"
                          : "border-border text-muted-foreground hover:border-border/80"
                      }`}
                    >
                      None
                    </button>
                    {form.participant1Name && (
                      <button
                        type="button"
                        onClick={() => { set("manOfTheMatchId", form.participant1Id ?? null); set("manOfTheMatchName", form.participant1Name ?? null); }}
                        className={`py-2 rounded-lg text-xs font-bold transition-all border truncate px-2 ${
                          form.manOfTheMatchId === form.participant1Id && form.participant1Id != null
                            ? "bg-primary/20 border-primary text-primary"
                            : "border-border text-muted-foreground hover:border-primary/40"
                        }`}
                      >
                        {form.participant1Name}
                      </button>
                    )}
                    {form.participant2Name && (
                      <button
                        type="button"
                        onClick={() => { set("manOfTheMatchId", form.participant2Id ?? null); set("manOfTheMatchName", form.participant2Name ?? null); }}
                        className={`py-2 rounded-lg text-xs font-bold transition-all border truncate px-2 ${
                          form.manOfTheMatchId === form.participant2Id && form.participant2Id != null
                            ? "bg-primary/20 border-primary text-primary"
                            : "border-border text-muted-foreground hover:border-primary/40"
                        }`}
                      >
                        {form.participant2Name}
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* Cards */}
              <div className="space-y-2">
                <p className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                  <AlertTriangle className="w-3 h-3" /> Cards
                </p>
                <div className="grid grid-cols-2 gap-3">
                  {/* Participant 1 cards */}
                  <div className="space-y-2">
                    <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground truncate">
                      {form.participant1Name ?? "Participant 1"}
                    </p>
                    <div className="grid grid-cols-2 gap-1.5">
                      <div className="space-y-1">
                        <label className="text-[10px] text-yellow-500 font-bold uppercase tracking-wider">🟨 Yellow</label>
                        <Input
                          type="number"
                          min={0}
                          value={form.participant1YellowCards ?? 0}
                          onChange={(e) => set("participant1YellowCards", Math.max(0, Number(e.target.value)))}
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="text-[10px] text-red-500 font-bold uppercase tracking-wider">🟥 Red</label>
                        <Input
                          type="number"
                          min={0}
                          value={form.participant1RedCards ?? 0}
                          onChange={(e) => set("participant1RedCards", Math.max(0, Number(e.target.value)))}
                        />
                      </div>
                    </div>
                  </div>

                  {/* Participant 2 cards */}
                  <div className="space-y-2">
                    <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground truncate">
                      {form.participant2Name ?? "Participant 2"}
                    </p>
                    <div className="grid grid-cols-2 gap-1.5">
                      <div className="space-y-1">
                        <label className="text-[10px] text-yellow-500 font-bold uppercase tracking-wider">🟨 Yellow</label>
                        <Input
                          type="number"
                          min={0}
                          value={form.participant2YellowCards ?? 0}
                          onChange={(e) => set("participant2YellowCards", Math.max(0, Number(e.target.value)))}
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="text-[10px] text-red-500 font-bold uppercase tracking-wider">🟥 Red</label>
                        <Input
                          type="number"
                          min={0}
                          value={form.participant2RedCards ?? 0}
                          onChange={(e) => set("participant2RedCards", Math.max(0, Number(e.target.value)))}
                        />
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Stream URL + Scheduled At — hidden when completed */}
          {form.status !== "completed" && (
            <>
              <div className="space-y-1.5">
                <label className="text-xs font-bold uppercase tracking-wider text-muted-foreground">Stream URL</label>
                <Input value={form.streamUrl ?? ""} placeholder="https://…" onChange={(e) => set("streamUrl", e.target.value || null)} />
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-bold uppercase tracking-wider text-muted-foreground">Scheduled At</label>
                <Input type="datetime-local" value={form.scheduledAt?.slice(0, 16) ?? ""} onChange={(e) => set("scheduledAt", e.target.value || null)} />
              </div>
            </>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={isPending}>Cancel</Button>
          <Button onClick={() => mutate()} disabled={isPending} className="gap-2 min-w-[100px]">
            {isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Swords className="w-4 h-4" />}
            {isEdit ? "Save" : "Create Match"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── Generate Dialog (Group Stage only) ────────────────────────────────────────
interface Participant {
  id: number;
  playerId: number | null;
  teamId?: number | null;
  username: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  teamName?: string | null;
  teamLogoUrl?: string | null;
}

const GROUP_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

function buildGroups(participants: Participant[], groupCount: number): Participant[][] {
  const groups: Participant[][] = Array.from({ length: groupCount }, () => []);
  participants.forEach((p, i) => groups[i % groupCount].push(p));
  return groups;
}

// ── Player Games Dialog ────────────────────────────────────────────────────────
function PlayerGamesDialog({
  open,
  onClose,
  match,
  teamLogoMap,
}: {
  open: boolean;
  onClose: () => void;
  match: Match;
  teamLogoMap: Record<string, string | null>;
}) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [localScores, setLocalScores] = useState<Record<number, GameStatsDraft>>({});
  const [savingId, setSavingId] = useState<number | null>(null);
  const [addRow, setAddRow] = useState(false);
  // Selected player ids for the new pairing — each picker lists ONLY that clan's
  // line-up (the players the Coach/President chose for this match), so a player
  // from the other clan can never be picked by mistake.
  const [newHomeId, setNewHomeId] = useState("");
  const [newAwayId, setNewAwayId] = useState("");

  const { data: rawGames, isLoading } = useQuery<MatchPlayerGame[]>({
    queryKey: ["admin-player-games", match.id],
    queryFn: () => apiFetch(`/api/admin/matches/${match.id}/player-games`),
    enabled: open,
  });
  // Stable reference — prevents the sync effect from looping on every render
  const games = useMemo(() => rawGames ?? [], [rawGames]);

  // The two clans' coach-selected line-ups for this match. Pairings are made by
  // hand here, and these are the players the coaches chose for this fixture.
  const { data: lineups } = useQuery<{
    home: Array<{ id: number; name: string }>;
    away: Array<{ id: number; name: string }>;
  }>({
    queryKey: ["admin-match-lineups", match.id],
    queryFn: () => apiFetch(`/api/admin/matches/${match.id}/lineups`),
    enabled: open,
  });

  // Sync server scores into local state (only rows not already being edited)
  useEffect(() => {
    if (games.length === 0) return;
    setLocalScores((prev) => {
      const next = { ...prev };
      let changed = false;
      games.forEach((g) => {
        if (!(g.id in next)) {
          const d = makeLocal();
          d.home = g.homeScore != null ? String(g.homeScore) : "";
          d.away = g.awayScore != null ? String(g.awayScore) : "";
          for (const f of PVP_STAT_FIELDS) {
            const rec = g as unknown as Record<string, number | null | undefined>;
            const home = rec[`home${f.field}`];
            const away = rec[`away${f.field}`];
            d.stats[f.field] = {
              home: home != null ? String(home) : "",
              away: away != null ? String(away) : "",
            };
          }
          next[g.id] = d;
          changed = true;
        }
      });
      return changed ? next : prev; // return same ref if nothing changed → no re-render
    });
  }, [games]);

  useEffect(() => {
    if (!open) { setLocalScores({}); setAddRow(false); setNewHomeId(""); setNewAwayId(""); }
  }, [open]);

  async function saveScore(gameId: number) {
    const local = localScores[gameId];
    if (!local) return;
    setSavingId(gameId);
    try {
      // Send every statistic explicitly so clearing a field saves as NULL.
      const body: Record<string, number | null> = {
        homeScore: local.home === "" ? null : Number(local.home),
        awayScore: local.away === "" ? null : Number(local.away),
      };
      for (const f of PVP_STAT_FIELDS) {
        const pair = local.stats[f.field] ?? { home: "", away: "" };
        body[`home${f.field}`] = pair.home === "" ? null : Number(pair.home);
        body[`away${f.field}`] = pair.away === "" ? null : Number(pair.away);
      }
      await apiFetch(`/api/admin/player-games/${gameId}`, {
        method: "PATCH",
        body: JSON.stringify(body),
      });
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["admin-player-games", match.id] }),
        qc.invalidateQueries({ queryKey: ["admin-tournament-matches", match.tournamentId] }),
      ]);
    } catch {
      toast({ title: "Save failed", variant: "destructive" });
    } finally {
      setSavingId(null);
    }
  }

  const { mutate: deleteGame } = useMutation({
    mutationFn: (id: number) => apiFetch(`/api/admin/player-games/${id}`, { method: "DELETE" }),
    onSuccess: (_, id) => {
      setLocalScores((prev) => { const n = { ...prev }; delete n[id]; return n; });
      qc.invalidateQueries({ queryKey: ["admin-player-games", match.id] });
      qc.invalidateQueries({ queryKey: ["admin-tournament-matches", match.tournamentId] });
    },
    onError: (err: Error) => toast({ title: "Delete failed", description: err.message, variant: "destructive" }),
  });

  const { mutate: addPairing, isPending: addPending } = useMutation({
    mutationFn: () => {
      // Resolve the picked ids against each clan's OWN line-up so the pairing can
      // only ever reference players the two coaches chose for this match.
      const home = (lineups?.home ?? []).find((p) => String(p.id) === newHomeId);
      const away = (lineups?.away ?? []).find((p) => String(p.id) === newAwayId);
      return apiFetch(`/api/admin/matches/${match.id}/player-games`, {
        method: "POST",
        body: JSON.stringify({
          homePlayerId: home?.id ?? null,
          awayPlayerId: away?.id ?? null,
          homePlayerName: home?.name ?? "",
          awayPlayerName: away?.name ?? "",
        }),
      });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin-player-games", match.id] });
      setAddRow(false); setNewHomeId(""); setNewAwayId("");
      toast({ title: "Pairing added" });
    },
    onError: (err: Error) => toast({ title: "Failed", description: err.message, variant: "destructive" }),
  });

  const logo1 = teamLogoMap[match.participant1Name ?? ""];
  const logo2 = teamLogoMap[match.participant2Name ?? ""];

  // Aggregate from local scores (for live feedback)
  const homeWins = games.filter((g) => {
    const local = localScores[g.id];
    const h = local?.home !== "" ? Number(local?.home ?? g.homeScore) : null;
    const a = local?.away !== "" ? Number(local?.away ?? g.awayScore) : null;
    return h != null && a != null && h > a;
  }).length;
  const awayWins = games.filter((g) => {
    const local = localScores[g.id];
    const h = local?.home !== "" ? Number(local?.home ?? g.homeScore) : null;
    const a = local?.away !== "" ? Number(local?.away ?? g.awayScore) : null;
    return h != null && a != null && a > h;
  }).length;
  const gamesWithResults = games.filter((g) => g.homeScore != null && g.awayScore != null).length;

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-2xl max-h-[90vh] flex flex-col gap-0 p-0 overflow-hidden">
        {/* Match header */}
        <div className="px-6 pt-6 pb-4 border-b border-border shrink-0">
          <div className="flex items-center gap-4">
            {/* Home team */}
            <div className="flex items-center gap-3 flex-1 min-w-0">
              {logo1 ? (
                <img src={logo1} alt="" className="w-10 h-10 rounded-full object-cover ring-2 ring-border shrink-0" />
              ) : (
                <div className="w-10 h-10 rounded-full bg-muted border border-border shrink-0 flex items-center justify-center text-sm font-black">
                  {(match.participant1Name ?? "?").charAt(0)}
                </div>
              )}
              <span className="font-black text-base truncate">{match.participant1Name ?? "Team 1"}</span>
            </div>
            {/* Score */}
            <div className="text-center shrink-0 min-w-[80px]">
              <div className="text-3xl font-black tabular-nums">
                {gamesWithResults > 0 ? `${homeWins} – ${awayWins}` : "vs"}
              </div>
              <div className="text-[10px] uppercase tracking-widest text-muted-foreground mt-0.5">
                {gamesWithResults}/{games.length} played
              </div>
            </div>
            {/* Away team */}
            <div className="flex items-center gap-3 flex-1 min-w-0 justify-end">
              <span className="font-black text-base truncate text-right">{match.participant2Name ?? "Team 2"}</span>
              {logo2 ? (
                <img src={logo2} alt="" className="w-10 h-10 rounded-full object-cover ring-2 ring-border shrink-0" />
              ) : (
                <div className="w-10 h-10 rounded-full bg-muted border border-border shrink-0 flex items-center justify-center text-sm font-black">
                  {(match.participant2Name ?? "?").charAt(0)}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Toolbar */}
        <div className="flex items-center justify-between px-6 py-3 border-b border-border shrink-0 bg-muted/20">
          <span className="text-xs font-black uppercase tracking-widest text-muted-foreground flex items-center gap-2">
            <ClipboardList className="w-3.5 h-3.5" /> Player Matchups
          </span>
          <div className="flex gap-2">
            <Button size="sm" className="gap-1.5 text-xs font-bold h-8" onClick={() => setAddRow(true)}>
              <Plus className="w-3 h-3" /> Add Pairing
            </Button>
          </div>
        </div>

        {/* Line-up hint — the pairing dropdowns list ONLY the players each clan's
            Coach selected for THIS match (at most 7 per clan). */}
        {((lineups?.home ?? []).length === 0 || (lineups?.away ?? []).length === 0) && (
          <p className="border-b border-border bg-muted/10 px-6 py-2 text-[11px] text-muted-foreground">
            Players appear here once each clan's Coach selects their line-up for this match (max 7 per clan, via
            "Select Players" on the fixture).
          </p>
        )}

        {/* Player games list */}
        <div className="flex-1 overflow-y-auto px-6 py-4">
          {isLoading ? (
            <div className="space-y-2">
              {Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-12 rounded-xl" />)}
            </div>
          ) : games.length === 0 && !addRow ? (
            <div className="text-center py-14 text-muted-foreground">
              <Swords className="w-10 h-10 mx-auto mb-3 opacity-20" />
              <p className="font-bold">No pairings yet</p>
              <p className="text-sm mt-1">Add each player matchup by hand.</p>
            </div>
          ) : (
            <div className="space-y-1">
              {/* Column headers */}
              {games.length > 0 && (
                <div className="grid grid-cols-[1fr_72px_16px_72px_1fr_28px] items-center gap-2 px-2 pb-1.5">
                  <span className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground text-right">{match.participant1Name}</span>
                  <span />
                  <span />
                  <span />
                  <span className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground">{match.participant2Name}</span>
                  <span />
                </div>
              )}

              {games.map((game, idx) => {
                const local = localScores[game.id] ?? makeLocal();
                const saving = savingId === game.id;
                const h = local.home !== "" ? Number(local.home) : null;
                const a = local.away !== "" ? Number(local.away) : null;
                const homeWin = h != null && a != null && h > a;
                const awayWin = h != null && a != null && a > h;
                const setStat = (field: string, side: "home" | "away", value: string) =>
                  setLocalScores((p) => {
                    const current = p[game.id] ?? makeLocal();
                    return {
                      ...p,
                      [game.id]: {
                        ...current,
                        stats: { ...current.stats, [field]: { ...current.stats[field], [side]: value } },
                      },
                    };
                  });
                return (
                  <div key={game.id} className="mt-1">
                    <motion.div
                      initial={{ opacity: 0, y: 4 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ delay: idx * 0.02 }}
                      className="grid grid-cols-[1fr_72px_16px_72px_1fr_28px] items-center gap-2 px-2 py-2 rounded-xl hover:bg-muted/10 transition-colors"
                    >
                      <div className="text-right">
                        <span className={`text-sm font-bold truncate block ${homeWin ? "text-emerald-400" : ""}`}>
                          {game.homePlayerName || "—"}
                        </span>
                      </div>
                      <Input
                        type="number" min={0}
                        value={local.home}
                        onChange={(e) => setLocalScores((p) => ({ ...p, [game.id]: { ...(p[game.id] ?? makeLocal()), home: e.target.value } }))}
                        onBlur={() => saveScore(game.id)}
                        className={`text-center font-black text-base h-9 tabular-nums px-1 ${homeWin ? "border-emerald-500" : ""} ${saving ? "opacity-50" : ""}`}
                        placeholder="–"
                      />
                      <span className="text-muted-foreground font-bold text-center text-sm">–</span>
                      <Input
                        type="number" min={0}
                        value={local.away}
                        onChange={(e) => setLocalScores((p) => ({ ...p, [game.id]: { ...(p[game.id] ?? makeLocal()), away: e.target.value } }))}
                        onBlur={() => saveScore(game.id)}
                        className={`text-center font-black text-base h-9 tabular-nums px-1 ${awayWin ? "border-emerald-500" : ""} ${saving ? "opacity-50" : ""}`}
                        placeholder="–"
                      />
                      <div>
                        <span className={`text-sm font-bold truncate block ${awayWin ? "text-emerald-400" : ""}`}>
                          {game.awayPlayerName || "—"}
                        </span>
                      </div>
                      <Button size="icon" variant="ghost" className="h-7 w-7 text-muted-foreground hover:text-destructive shrink-0"
                        onClick={() => { if (confirm("Remove this pairing?")) deleteGame(game.id); }}>
                        <X className="w-3.5 h-3.5" />
                      </Button>
                    </motion.div>
                    <PlayerStatsEditor game={game} local={local} setStat={setStat} saving={saving} onSave={() => saveScore(game.id)} />
                  </div>
                );
              })}

              {/* Add pairing inline row */}
              {addRow && (
                <div className="grid grid-cols-[1fr_auto_1fr_auto] items-end gap-2 px-2 py-2 rounded-xl border border-dashed border-primary/40 bg-primary/5 mt-2">
                  {/* Home clan — dropdown lists ONLY this clan's line-up. */}
                  <div className="space-y-1">
                    <p className="px-1 text-[10px] font-black uppercase tracking-widest text-muted-foreground truncate">
                      {match.participant1Name ?? "Home"} line-up
                    </p>
                    <Select value={newHomeId} onValueChange={setNewHomeId}>
                      <SelectTrigger className="h-9 text-sm">
                        <SelectValue placeholder={(lineups?.home ?? []).length ? "Select player" : "No line-up yet"} />
                      </SelectTrigger>
                      <SelectContent>
                        {(lineups?.home ?? []).map((p) => (
                          <SelectItem key={p.id} value={String(p.id)}>{p.name}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <span className="text-muted-foreground font-bold px-1 pb-2">vs</span>
                  {/* Away clan — dropdown lists ONLY this clan's line-up. */}
                  <div className="space-y-1">
                    <p className="px-1 text-[10px] font-black uppercase tracking-widest text-muted-foreground truncate">
                      {match.participant2Name ?? "Away"} line-up
                    </p>
                    <Select value={newAwayId} onValueChange={setNewAwayId}>
                      <SelectTrigger className="h-9 text-sm">
                        <SelectValue placeholder={(lineups?.away ?? []).length ? "Select player" : "No line-up yet"} />
                      </SelectTrigger>
                      <SelectContent>
                        {(lineups?.away ?? []).map((p) => (
                          <SelectItem key={p.id} value={String(p.id)}>{p.name}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="flex gap-1 pb-0.5">
                    <Button size="icon" className="h-9 w-9"
                      onClick={() => addPairing()} disabled={!newHomeId || !newAwayId || addPending}>
                      {addPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
                    </Button>
                    <Button size="icon" variant="ghost" className="h-9 w-9"
                      onClick={() => { setAddRow(false); setNewHomeId(""); setNewAwayId(""); }}>
                      <X className="w-3.5 h-3.5" />
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-3 border-t border-border shrink-0 flex items-center justify-between bg-muted/10">
          <span className="text-xs text-muted-foreground">
            {games.length === 0
              ? "No pairings"
              : gamesWithResults === games.length && games.length > 0
              ? homeWins > awayWins
                ? <span className="text-emerald-400 font-bold">✓ {match.participant1Name} wins {homeWins}–{awayWins}</span>
                : awayWins > homeWins
                ? <span className="text-emerald-400 font-bold">✓ {match.participant2Name} wins {awayWins}–{homeWins}</span>
                : <span className="font-bold">Draw {homeWins}–{awayWins}</span>
              : `${gamesWithResults}/${games.length} results · scores save on blur`}
          </span>
          <Button variant="outline" size="sm" onClick={onClose}>Close</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

// ── League Schedule Dialog (team tournaments) ─────────────────────────────────
function LeagueGenerateDialog({
  open,
  onClose,
  tournament,
}: {
  open: boolean;
  onClose: () => void;
  tournament: Tournament;
}) {
  const qc = useQueryClient();
  const { toast } = useToast();

  const { data: participants = [], isLoading: loadingP } = useQuery<Participant[]>({
    queryKey: ["admin-tournament-participants", tournament.id],
    queryFn: () => apiFetch(`/api/admin/tournaments/${tournament.id}/participants`),
    enabled: open,
  });

  const { mutate, isPending } = useMutation({
    mutationFn: () =>
      apiFetch(`/api/admin/tournaments/${tournament.id}/generate-matches`, {
        method: "POST",
        body: JSON.stringify({ clearExisting: true }),
      }),
    onSuccess: (data: { generated: number }) => {
      toast({ title: `League schedule generated!`, description: `${data.generated} fixtures created across all matchdays.` });
      qc.invalidateQueries({ queryKey: ["admin-tournament-matches", tournament.id] });
      onClose();
    },
    onError: (err: Error) => toast({ title: "Generation failed", description: err.message, variant: "destructive" }),
  });

  const teamCount = participants.length;
  const fixtureCount = teamCount > 1 ? teamCount % 2 === 0
    ? (teamCount - 1) * (teamCount / 2)
    : teamCount * ((teamCount - 1) / 2)
    : 0;
  const matchdays = teamCount > 1 ? (teamCount % 2 === 0 ? teamCount - 1 : teamCount) : 0;

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-md max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Sparkles className="w-5 h-5 text-teal-400" />
            Generate League Schedule
          </DialogTitle>
        </DialogHeader>

        <div className="space-y-4 py-2">
          {/* Summary strip */}
          {teamCount >= 2 && (
            <div className="grid grid-cols-3 gap-2 text-center">
              {[
                { label: "Teams", value: teamCount },
                { label: "Matchdays", value: matchdays },
                { label: "Fixtures", value: fixtureCount },
              ].map(({ label, value }) => (
                <div key={label} className="rounded-lg border border-border bg-muted/20 py-3">
                  <div className="text-xl font-black text-foreground">{value}</div>
                  <div className="text-[10px] uppercase tracking-wider text-muted-foreground mt-0.5">{label}</div>
                </div>
              ))}
            </div>
          )}

          {/* Team list */}
          <div className="space-y-1.5">
            <label className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-2">
              <Users className="w-3.5 h-3.5" /> Enrolled Teams
            </label>

            {loadingP ? (
              <div className="space-y-2">
                {Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-10 rounded-lg" />)}
              </div>
            ) : participants.length < 2 ? (
              <div className="rounded-xl border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
                No teams enrolled yet.
              </div>
            ) : (
              <div className="rounded-xl border border-border overflow-hidden">
                {participants.map((p, i) => {
                  const name = p.teamName ?? p.displayName ?? p.username ?? `Team ${p.teamId ?? p.id}`;
                  const logo = p.teamLogoUrl ?? p.avatarUrl;
                  return (
                    <div
                      key={p.id}
                      className={`flex items-center gap-3 px-3 py-2.5 border-b border-border last:border-0 ${i % 2 === 0 ? "bg-card" : ""}`}
                    >
                      <span className="text-xs text-muted-foreground font-mono w-5 text-right shrink-0">{i + 1}</span>
                      {logo ? (
                        <img src={logo} alt="" className="w-6 h-6 rounded-full object-cover shrink-0" />
                      ) : (
                        <div className="w-6 h-6 rounded-full bg-teal-500/20 border border-teal-500/30 shrink-0 flex items-center justify-center">
                          <span className="text-[8px] font-black text-teal-400">{name.charAt(0)}</span>
                        </div>
                      )}
                      <span className="text-sm font-bold truncate">{name}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {teamCount >= 2 && (
            <p className="text-[10px] text-muted-foreground bg-muted/30 rounded-lg px-3 py-2">
              Every team plays every other team once. Points: Win = 3 pts, Draw = 1 pt, Loss = 0 pts.
            </p>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={isPending}>Cancel</Button>
          <Button
            onClick={() => mutate()}
            disabled={isPending || teamCount < 2}
            className="gap-2 min-w-[160px] bg-gradient-to-r from-teal-600 to-emerald-600 hover:from-teal-500 hover:to-emerald-500 border-0"
          >
            {isPending
              ? <><Loader2 className="w-4 h-4 animate-spin" /> Generating…</>
              : <><Sparkles className="w-4 h-4" /> Generate Schedule</>}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── Group Stage Dialog (solo tournaments only) ────────────────────────────────
function SoloGenerateDialog({
  open,
  onClose,
  tournament,
}: {
  open: boolean;
  onClose: () => void;
  tournament: Tournament;
}) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [groupCount, setGroupCount] = useState(tournament.groupCount ?? 4);

  const format = tournament.format ?? "group-stage";
  const isGroupStage = format === "group-stage" || format === "group-stage-knockout";
  const isKnockout = format === "single-elimination";
  const isGroupKnockout = format === "group-stage-knockout";

  // Fetch participants for the live preview
  const { data: participants = [], isLoading: loadingP } = useQuery<Participant[]>({
    queryKey: ["admin-tournament-participants", tournament.id],
    queryFn: () => apiFetch(`/api/admin/tournaments/${tournament.id}/participants`),
    enabled: open,
  });

  const groups = useMemo(
    () => buildGroups(participants, Math.min(groupCount, Math.max(1, Math.floor(participants.length / 2)))),
    [participants, groupCount]
  );

  const { mutate, isPending } = useMutation({
    mutationFn: () =>
      apiFetch(`/api/admin/tournaments/${tournament.id}/generate-matches`, {
        method: "POST",
        body: JSON.stringify(
          isGroupStage
            ? { clearExisting: true, groupCount, formatOverride: "group-stage" }
            : { clearExisting: true },
        ),
      }),
    onSuccess: (data: { generated: number }) => {
      toast({ title: `Generated ${data.generated} ${isGroupStage ? "group stage" : isKnockout ? "knockout" : "round-robin"} matches!` });
      qc.invalidateQueries({ queryKey: ["admin-tournament-matches", tournament.id] });
      onClose();
    },
    onError: (err: Error) => toast({ title: "Generation failed", description: err.message, variant: "destructive" }),
  });

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Sparkles className="w-5 h-5 text-primary" />
            {isGroupStage ? "Generate Group Stage" : isKnockout ? "Generate Knockout Bracket" : "Generate Round Robin"}
          </DialogTitle>
        </DialogHeader>

        <div className="space-y-5 py-2">
          {isGroupStage ? (
          <>
          {/* Group count picker */}
          <div className="space-y-2">
            <label className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
              Number of Groups
            </label>
            <div className="flex gap-2">
              {[2, 4, 6, 8].map((n) => (
                <button
                  key={n}
                  type="button"
                  onClick={() => setGroupCount(n)}
                  disabled={n > Math.floor(participants.length / 2)}
                  className={`flex-1 py-2.5 rounded-xl text-sm font-black border transition-all disabled:opacity-30 disabled:cursor-not-allowed ${
                    groupCount === n
                      ? "bg-primary/20 border-primary text-primary"
                      : "border-border text-muted-foreground hover:border-primary/40"
                  }`}
                >
                  {n}
                </button>
              ))}
            </div>
          </div>

          {/* Live group preview */}
          <div className="space-y-2">
            <label className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-2">
              <Users className="w-3.5 h-3.5" /> Group Draw Preview
            </label>

            {loadingP ? (
              <div className="grid grid-cols-2 gap-3">
                {Array.from({ length: groupCount }).map((_, i) => (
                  <Skeleton key={i} className="h-28 rounded-xl" />
                ))}
              </div>
            ) : participants.length < 2 ? (
              <div className="rounded-xl border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
                No registered players yet — register players first.
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-3">
                {groups.map((group, gi) => (
                  <div key={gi} className="rounded-xl border border-border bg-muted/20 overflow-hidden">
                    <div className="px-3 py-2 bg-primary/10 border-b border-border">
                      <span className="text-xs font-black uppercase tracking-widest text-primary">
                        Group {GROUP_LETTERS[gi]}
                      </span>
                      <span className="text-[10px] text-muted-foreground ml-2">{group.length} players</span>
                    </div>
                    <div className="divide-y divide-border">
                      {group.map((p) => (
                        <div key={p.id} className="flex items-center gap-2 px-3 py-2">
                          {p.avatarUrl ? (
                            <img src={p.avatarUrl} alt="" className="w-6 h-6 rounded-full object-cover shrink-0" />
                          ) : (
                            <div className="w-6 h-6 rounded-full bg-border shrink-0" />
                          )}
                          <span className="text-xs font-bold truncate">
                            {p.displayName ?? p.username ?? `Player ${p.id}`}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {participants.length >= 2 && (
            <p className="text-[10px] text-muted-foreground">
              Round-robin matches will be generated within each group. Each player plays every other player in their group once.
            </p>
          )}
          </>
          ) : (
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">
                {isKnockout
                  ? "A single-elimination bracket will be generated. Participants are seeded and byes are added automatically if the count is not a power of 2."
                  : "Round Robin fixtures will be generated. Every participant plays every other participant once."}
              </p>
              {participants.length >= 2 && (
                <p className="text-[10px] text-muted-foreground">
                  {participants.length} participants registered.
                </p>
              )}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={isPending}>Cancel</Button>
          <Button
            onClick={() => mutate()}
            disabled={isPending || participants.length < 2}
            className="gap-2 min-w-[150px] bg-gradient-to-r from-violet-600 to-pink-600 hover:from-violet-500 hover:to-pink-500 border-0"
          >
            {isPending
              ? <><Loader2 className="w-4 h-4 animate-spin" /> Generating…</>
              : <><Sparkles className="w-4 h-4" /> {isGroupStage ? "Generate Rounds" : isKnockout ? "Generate Bracket" : "Generate Fixtures"}</>}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── Tournament Match Editor ────────────────────────────────────────────────────
function TournamentMatchEditor({ tournament, onBack }: { tournament: Tournament; onBack: () => void }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  // Which stage the "Add Match" dialog opens on (null = closed). Following the
  // active stage tab means the admin adds 1st Stage (table) or 2nd Stage
  // (knock-out) fixtures right where they are looking.
  const [createStage, setCreateStage] = useState<1 | 2 | null>(null);
  const createOpen = createStage != null;
  const [generateOpen, setGenerateOpen] = useState(false);
  const [editing, setEditing] = useState<Match | undefined>();
  const [playerGamesMatch, setPlayerGamesMatch] = useState<Match | undefined>();
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [view, setView] = useState<"groups" | "matches">("groups");
  const [stageTab, setStageTab] = useState<"group" | "knockout">("group");

  const { data: matches = [], isLoading } = useQuery<Match[]>({
    queryKey: ["admin-tournament-matches", tournament.id],
    queryFn: () => apiFetch(`/api/admin/tournaments/${tournament.id}/matches`),
  });

  // Split matches by stage (Round Robin + Knock-out). Group Stage = stage 1,
  // Knock-out = stage 2. Rounds of the same stage never bleed into the other.
  const groupStageMatches = useMemo(() => matches.filter((m) => stageOfMatch(m) === 1), [matches]);
  const knockoutMatches = useMemo(() => matches.filter((m) => stageOfMatch(m) === 2), [matches]);

  // Round bookkeeping for the hand-built clan fixtures: 1st Stage fixtures are
  // numbered from the next free matchday; 2nd Stage (knock-out) rounds are
  // numbered after the last table round so QF → SF → Final stay in order.
  const stage1MaxRound = useMemo(
    () => groupStageMatches.reduce((max, m) => Math.max(max, m.round ?? 0), 0),
    [groupStageMatches],
  );
  const nextMatchday = stage1MaxRound + 1;

  const { data: participants = [] } = useQuery<Participant[]>({
    queryKey: ["admin-tournament-participants", tournament.id],
    queryFn: () => apiFetch(`/api/admin/tournaments/${tournament.id}/participants`),
  });

  // name → avatarUrl lookup (displayName takes priority, fallback to username)
  const avatarMap = useMemo(() => {
    const m: Record<string, string | null> = {};
    participants.forEach((p) => {
      const name = p.displayName ?? p.username ?? "";
      if (name) m[name] = p.avatarUrl ?? null;
    });
    return m;
  }, [participants]);

  // teamName → teamLogoUrl lookup (team tournaments)
  const teamLogoMap = useMemo(() => {
    const m: Record<string, string | null> = {};
    participants.forEach((p) => {
      const name = p.teamName ?? "";
      if (name) m[name] = p.teamLogoUrl ?? null;
    });
    return m;
  }, [participants]);

  const allIds = useMemo(() => matches.map((m) => m.id), [matches]);
  const allSelected = allIds.length > 0 && allIds.every((id) => selected.has(id));
  const someSelected = selected.size > 0;

  function toggleAll() {
    if (allSelected) setSelected(new Set());
    else setSelected(new Set(allIds));
  }
  function toggleOne(id: number) {
    setSelected((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  }

  const { mutate: deleteMatch } = useMutation({
    mutationFn: (id: number) => apiFetch(`/api/admin/matches/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin-tournament-matches", tournament.id] });
    },
    onError: (err: Error) => toast({ title: "Delete failed", description: err.message, variant: "destructive" }),
  });

  const isGroupKnockout = tournament.format === "group-stage-knockout";

  const { mutate: generateKnockout, isPending: knockoutPending } = useMutation({
    mutationFn: () =>
      apiFetch(`/api/admin/tournaments/${tournament.id}/generate-knockout`, {
        method: "POST",
        body: JSON.stringify({}),
      }),
    onSuccess: (data: { generated: number; alreadyGenerated?: boolean; message?: string }) => {
      if (data.alreadyGenerated) {
        toast({ title: "Knock-out already generated", description: data.message ?? "The 2nd Stage — Knock-out bracket already exists." });
      } else {
        toast({ title: "Knock-out bracket generated!", description: `${data.generated} Stage 2 matches seeded from final group standings.` });
      }
      setStageTab("knockout");
      qc.invalidateQueries({ queryKey: ["admin-tournament-matches", tournament.id] });
    },
    onError: (err: Error) => toast({ title: "Knockout generation failed", description: err.message, variant: "destructive" }),
  });

  const { mutate: startSecondStage, isPending: startSecondStagePending } = useMutation({
    mutationFn: () =>
      apiFetch(`/api/admin/tournaments/${tournament.id}/start-second-stage`, {
        method: "POST",
        body: JSON.stringify({}),
      }),
    onSuccess: (data: { generated: number; alreadyGenerated?: boolean; message?: string; qualified?: any[]; eliminated?: any[] }) => {
      if (data.alreadyGenerated) {
        toast({ title: "2nd Stage already started", description: data.message ?? "The knock-out bracket already exists." });
      } else {
        toast({ title: "2nd Stage started!", description: `${data.generated} matches created from the league table. Top clans auto-seeded into Play-offs → Quarter-finals → Semi-finals → Grand Final.` });
      }
      setStageTab("knockout");
      qc.invalidateQueries({ queryKey: ["admin-tournament-matches", tournament.id] });
    },
    onError: (err: Error) => toast({ title: "Start 2nd Stage failed", description: err.message, variant: "destructive" }),
  });

  // ── "Start" — randomly draw the 1st Stage for a clan tournament ─────────────
  // Every clan plays every other clan exactly once (full round-robin), one match
  // per clan per round, pairings randomized on every click. The player-vs-player
  // matchups are NOT created — the admin picks them by hand per fixture.
  const { mutate: startStageOne, isPending: startStageOnePending } = useMutation({
    mutationFn: () =>
      apiFetch<{ generated: number; clans: number; rounds: number; matchesPerClan: number }>(
        `/api/admin/tournaments/${tournament.id}/start-stage-one`,
        { method: "POST", body: JSON.stringify({}) },
      ),
    onSuccess: (data) => {
      toast({
        title: "1st Stage started!",
        description: `${data.generated} clan-vs-clan fixtures drawn randomly across ${data.rounds} rounds — every clan plays ${data.matchesPerClan} matches, one per round. Open each fixture to pick the player-vs-player matchups yourself.`,
      });
      setStageTab("group");
      qc.invalidateQueries({ queryKey: ["admin-tournament-matches", tournament.id] });
    },
    onError: (err: Error) => toast({ title: "Start failed", description: err.message, variant: "destructive" }),
  });

  function confirmStartStageOne() {
    const n = participants.length;
    if (n < 2) {
      alert("Seed at least 2 clans first — use \"Seed Clans\".");
      return;
    }
    const rounds = n % 2 === 0 ? n - 1 : n;
    const msg =
      `Start the 1st Stage?\n\n` +
      `${n} clans will be drawn RANDOMLY into a full round-robin:\n` +
      `• Every clan plays every other clan exactly once\n` +
      `• ${rounds} rounds — each clan plays ${n - 1} matches, one per round\n\n` +
      `Existing 1st Stage fixtures (and their player matchups) will be replaced.\n` +
      `The player-vs-player matchups are NOT created automatically — you choose them for every fixture afterwards.`;
    if (confirm(msg)) startStageOne();
  }

  // Seed exactly the number of players the admin chose when creating the
  // tournament (fills the remaining slots up to maxParticipants).
  const remainingSlots = Math.max(0, (tournament.maxParticipants ?? 0) - tournament.currentParticipants);
  const { mutate: seedParticipants, isPending: seedingPending } = useMutation({
    mutationFn: (count: number) =>
      apiFetch(`/api/admin/tournaments/${tournament.id}/seed-participants`, {
        method: "POST",
        body: JSON.stringify({ count }),
      }),
    onSuccess: (data: { created: number; registered: number; totalParticipants: number }) => {
      toast({ title: `Seeded ${data.created} fake players!`, description: `${data.registered} registered. Total: ${data.totalParticipants} participants.` });
      qc.invalidateQueries({ queryKey: ["admin-tournament-participants", tournament.id] });
      qc.invalidateQueries({ queryKey: ["admin-tournament-matches", tournament.id] });
      qc.invalidateQueries({ queryKey: ["admin", "tournaments"] });
    },
    onError: (err: Error) => toast({ title: "Seeding failed", description: err.message, variant: "destructive" }),
  });

  async function deleteSelected() {
    if (!confirm(`Delete ${selected.size} match${selected.size > 1 ? "es" : ""}?`)) return;
    setBulkDeleting(true);
    await Promise.all([...selected].map((id) => apiFetch(`/api/admin/matches/${id}`, { method: "DELETE" })));
    toast({ title: `Deleted ${selected.size} match${selected.size > 1 ? "es" : ""}` });
    setSelected(new Set());
    setBulkDeleting(false);
    qc.invalidateQueries({ queryKey: ["admin-tournament-matches", tournament.id] });
  }

  // ── Detect tournament type ────────────────────────────────────────────────
  const isTeamTournament = tournament.tournamentType === "team";
  const isClanTournament = Boolean(tournament.isClanTournament);
  // Clan tournaments register clans just like team tournaments — even when they
  // were stored with the default ("solo") type. This matches how the rest of the
  // app detects clans: `isClanTournament === true || tournamentType === "team"`.
  const seedsClans = isTeamTournament || isClanTournament;
  // Clan (team) tournaments are always two-stage: 1st Stage = table rounds
  // (round robin), 2nd Stage = Knock-out bracket from the final table.
  const isClanTwoStage = seedsClans;
  const showStageTabs = isGroupKnockout || isClanTwoStage;

  // Seed CLANS into a clan (team) tournament: enrolls the registered clans as
  // participants (up to the number of clans the admin chose) and fills each
  // clan's player-vs-player line-up up to the per-team limit the admin chose.
  const clanCap =
    tournament.teamCount && tournament.teamCount > 0
      ? tournament.teamCount
      : tournament.maxParticipants && tournament.maxParticipants < 9999
        ? tournament.maxParticipants
        : null;
  const clanSlotsLeft = clanCap != null ? Math.max(0, clanCap - participants.length) : null;
  const { mutate: seedClans, isPending: seedingClansPending } = useMutation({
    mutationFn: (count: number) =>
      apiFetch(`/api/admin/tournaments/${tournament.id}/seed-clans`, {
        method: "POST",
        body: JSON.stringify({ count }),
      }),
    onSuccess: (data: { registered: number; rosterPlayers?: number; playersPerTeam?: number | null; totalParticipants: number; message?: string }) => {
      toast({
        title: data.registered > 0 ? `Seeded ${data.registered} clans!` : "No new clans to seed",
        description:
          data.registered > 0
            ? `${data.playersPerTeam ? `${data.rosterPlayers ?? 0} players added to the line-ups (max ${data.playersPerTeam} per clan). ` : ""}Total: ${data.totalParticipants} clans.`
            : data.message ?? "Every clan is already registered.",
      });
      qc.invalidateQueries({ queryKey: ["admin-tournament-participants", tournament.id] });
      qc.invalidateQueries({ queryKey: ["admin-tournament-matches", tournament.id] });
      qc.invalidateQueries({ queryKey: ["admin", "tournaments"] });
    },
    onError: (err: Error) => toast({ title: "Seeding failed", description: err.message, variant: "destructive" }),
  });

  // ── Detect group-stage mode ────────────────────────────────────────────────
  const isGroupStage =
    !isClanTwoStage &&
    (tournament.format === "group-stage-knockout" ||
      tournament.format === "group-stage" ||
      matches.some((m) => m.roundName?.startsWith("Group ")));

  // ── Group stage: bucket by roundName (= group label), stage 1 only ────────
  const groupBuckets = useMemo(() => {
    if (!isGroupStage) return {};
    const out: Record<string, Match[]> = {};
    groupStageMatches.forEach((m) => {
      const key = m.roundName ?? "Group ?";
      (out[key] ??= []).push(m);
    });
    return out;
  }, [groupStageMatches, isGroupStage]);
  const sortedGroups = Object.keys(groupBuckets).sort();

  // ── Standings computation ──────────────────────────────────────────────────
  function computeStandings(groupMatches: Match[], seedNames: string[] = []) {
    const table: Record<string, { mp: number; w: number; d: number; l: number; gf: number; ga: number; pts: number }> = {};
    const ensure = (name: string) => {
      if (!table[name]) table[name] = { mp: 0, w: 0, d: 0, l: 0, gf: 0, ga: 0, pts: 0 };
    };
    // Seed every enrolled clan so a clan that has no fixture yet still shows in
    // the league table (0 played) instead of vanishing from it.
    seedNames.forEach(ensure);
    groupMatches.forEach((m) => {
      const p1 = m.participant1Name ?? "TBD";
      const p2 = m.participant2Name ?? "TBD";
      ensure(p1); ensure(p2);
      if (m.status !== "completed") return;
      const s1 = m.participant1Score ?? 0;
      const s2 = m.participant2Score ?? 0;
      table[p1].mp++; table[p2].mp++;
      table[p1].gf += s1; table[p1].ga += s2;
      table[p2].gf += s2; table[p2].ga += s1;
      // Determine outcome: prefer winnerId, fall back to comparing scores
      const winner =
        m.winnerId
          ? (m.winnerId === m.participant1Id ? p1 : p2)
          : s1 !== s2
            ? (s1 > s2 ? p1 : p2)
            : null; // draw

      if (winner) {
        const loser = winner === p1 ? p2 : p1;
        table[winner].w++; table[winner].pts += 3;
        table[loser].l++;
      } else {
        // draw — 1 pt each
        table[p1].d++; table[p1].pts += 1;
        table[p2].d++; table[p2].pts += 1;
      }
    });
    return Object.entries(table)
      .map(([name, s]) => ({ name, ...s, gd: s.gf - s.ga }))
      .sort((a, b) => b.pts - a.pts || b.gd - a.gd || b.gf - a.gf || a.name.localeCompare(b.name));
  }

  // ── Non-group: bucket by round number ─────────────────────────────────────
  const rounds = useMemo(() => {
    const out: Record<number, Match[]> = {};
    matches.forEach((m) => { (out[m.round] ??= []).push(m); });
    return out;
  }, [matches]);
  const sortedRounds = Object.keys(rounds).map(Number).sort((a, b) => a - b);

  // ── Clan view: Stage 1 "table rounds" bucketed by round number ─────────────
  const stage1Rounds = useMemo(() => {
    const out: Record<number, Match[]> = {};
    groupStageMatches.forEach((m) => { (out[m.round] ??= []).push(m); });
    return out;
  }, [groupStageMatches]);
  const stage1RoundKeys = Object.keys(stage1Rounds).map(Number).sort((a, b) => a - b);

  // ── Rename a whole round (all matches sharing the same round # + name) ─────
  const [renamingRound, setRenamingRound] = useState(false);
  async function renameRound(roundNum: number, rMatches: Match[]) {
    const current = rMatches[0]?.roundName ?? `Matchday ${roundNum}`;
    const name = window.prompt("Rename this round (applies to all matches in it):", current);
    if (name == null || name.trim() === "" || name.trim() === current) return;
    setRenamingRound(true);
    try {
      await Promise.all(
        rMatches.map((m) =>
          apiFetch(`/api/admin/matches/${m.id}`, { method: "PATCH", body: JSON.stringify({ roundName: name.trim() }) }),
        ),
      );
      toast({ title: "Round renamed", description: `All ${rMatches.length} matches now use "${name.trim()}".` });
      qc.invalidateQueries({ queryKey: ["admin-tournament-matches", tournament.id] });
    } catch (err) {
      toast({ title: "Rename failed", description: (err as Error).message, variant: "destructive" });
    } finally {
      setRenamingRound(false);
    }
  }

  // ── Knock-out view: group Stage 2 matches by round name, ordered by round ──
  const knockoutRoundGroups = useMemo(() => {
    const buckets: Record<string, Match[]> = {};
    [...knockoutMatches]
      .sort((a, b) => a.round - b.round || a.id - b.id)
      .forEach((m) => {
        const key = m.roundName ?? `Round ${m.round}`;
        (buckets[key] ??= []).push(m);
      });
    return Object.entries(buckets).map(([name, matches]) => ({ name, matches }));
  }, [knockoutMatches]);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center gap-4">
        <Button variant="ghost" size="sm" className="gap-2 text-muted-foreground" onClick={onBack}>
          <ArrowLeft className="w-4 h-4" /> Tournaments
        </Button>
        <div className="flex items-center gap-3 flex-1">
          {tournament.logoUrl ? (
            <img src={storageUrl(tournament.logoUrl)} alt="" className="w-10 h-10 rounded-lg object-cover" />
          ) : (
            <div className="w-10 h-10 rounded-lg bg-primary/10 flex items-center justify-center">
              <Trophy className="w-5 h-5 text-primary/60" />
            </div>
          )}
          <div>
            <h2 className="text-xl font-black uppercase tracking-tight">{tournament.name}</h2>
            <div className="flex items-center gap-2 mt-0.5">
              <Badge className={`text-[9px] uppercase tracking-widest ${statusColors[tournament.status] ?? ""}`}>
                {tournament.status}
              </Badge>
              <span className="text-xs text-muted-foreground">
                {seedsClans
                  ? `${tournament.currentParticipants}/${clanCap ?? tournament.maxParticipants} teams`
                  : `${tournament.currentParticipants}/${tournament.maxParticipants} players`}
              </span>
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {seedsClans ? (
            <Button
              size="sm"
              variant="outline"
              className="gap-2 font-bold border-cyan-500/40 text-cyan-400 hover:border-cyan-500 hover:text-cyan-400"
              onClick={() => {
                if (clanSlotsLeft === 0) { alert("Tournament is already full."); return; }
                const playerLimit = tournament.playersPerTeam ? ` Each clan gets up to ${tournament.playersPerTeam} players (player vs player).` : "";
                const msg = clanSlotsLeft != null
                  ? `Register the next ${clanSlotsLeft} clan${clanSlotsLeft > 1 ? "s" : ""} to this tournament? (${participants.length}/${clanCap} clans filled).${playerLimit}`
                  : `Register all available clans to this tournament? (${participants.length} registered).${playerLimit}`;
                if (confirm(msg)) seedClans(clanSlotsLeft ?? 0);
              }}
              disabled={seedingClansPending}
            >
              {seedingClansPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Users className="w-4 h-4" />}
              Seed Clans
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              className="gap-2 font-bold border-cyan-500/40 text-cyan-400 hover:border-cyan-500 hover:text-cyan-400"
              onClick={() => { if (remainingSlots <= 0) { alert("Tournament is already full."); return; } if (confirm(`Register ${remainingSlots} fake players to this tournament? (${tournament.currentParticipants}/${tournament.maxParticipants} filled)`)) seedParticipants(remainingSlots); }}
              disabled={seedingPending}
            >
              {seedingPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Users className="w-4 h-4" />}
              Seed Players
            </Button>
          )}
          {/* Clan (team) tournaments are built fixture by fixture with "Add
              Match" — no auto-generated schedule. Solo tournaments keep their
              generator buttons. The "Start" button draws the 1st Stage
              round-robin for clan tournaments (random pairings; the admin then
              picks the player-vs-player matchups himself). */}
          {!seedsClans && (
            <Button size="sm" variant="outline" className="gap-2 font-bold" onClick={() => setGenerateOpen(true)}>
              <Sparkles className="w-4 h-4" /> Generate
            </Button>
          )}
          {seedsClans && (
            <Button
              size="sm"
              className="gap-2 font-bold border-0 bg-emerald-600 text-white hover:bg-emerald-500"
              onClick={confirmStartStageOne}
              disabled={startStageOnePending}
            >
              {startStageOnePending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
              Start
            </Button>
          )}
          {!seedsClans && isGroupKnockout && (
            <Button
              size="sm"
              variant="outline"
              className="gap-2 font-bold border-amber-500/40 text-amber-400 hover:border-amber-500 hover:text-amber-400"
              onClick={() => generateKnockout()}
              disabled={knockoutPending}
            >
              {knockoutPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Swords className="w-4 h-4" />}
              Generate Knockout
            </Button>
          )}
          <Button
            size="sm"
            className="gap-2 font-bold"
            onClick={() => setCreateStage(stageTab === "knockout" ? 2 : 1)}
          >
            <Plus className="w-4 h-4" /> Add Match
          </Button>
        </div>
      </div>

      {/* Stage / view tabs — Round Robin + Knock-out shows two clear stages */}
      {(matches.length > 0 || isClanTwoStage) && (
        <div className="space-y-2">
          {showStageTabs && (
            <div className="flex gap-1 p-1 rounded-xl bg-muted/40 border border-border w-fit">
              <button
                onClick={() => setStageTab("group")}
                className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-black transition-all ${
                  stageTab === "group"
                    ? "bg-card shadow text-foreground border border-border"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <Users className="w-3.5 h-3.5" /> {isClanTwoStage ? "1st Stage — League Table" : "1st Stage — Group Stage"}
              </button>
              <button
                onClick={() => setStageTab("knockout")}
                className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-black transition-all ${
                  stageTab === "knockout"
                    ? "bg-card shadow text-foreground border border-border"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <Swords className="w-3.5 h-3.5" /> 2nd Stage — Knock-out
              </button>
            </div>
          )}
          {isGroupStage && (!isGroupKnockout || stageTab === "group") && (
            <div className="flex gap-1 p-1 rounded-xl bg-muted/40 border border-border w-fit">
              <button
                onClick={() => setView("groups")}
                className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-black transition-all ${
                  view === "groups"
                    ? "bg-card shadow text-foreground border border-border"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <Users className="w-3.5 h-3.5" /> Group Stage
              </button>
              <button
                onClick={() => setView("matches")}
                className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-black transition-all ${
                  view === "matches"
                    ? "bg-card shadow text-foreground border border-border"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <Swords className="w-3.5 h-3.5" /> Matches
              </button>
            </div>
          )}
        </div>
      )}

      {/* Bulk action bar */}
      <AnimatePresence>
        {someSelected && (
          <motion.div
            initial={{ opacity: 0, y: -8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            className="flex items-center justify-between rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-2.5"
          >
            <div className="flex items-center gap-3">
              <button onClick={() => setSelected(new Set())} className="text-muted-foreground hover:text-foreground transition-colors">
                <X className="w-4 h-4" />
              </button>
              <span className="text-sm font-bold">
                {selected.size} match{selected.size > 1 ? "es" : ""} selected
              </span>
            </div>
            <Button
              size="sm"
              variant="destructive"
              className="gap-2 font-bold"
              onClick={deleteSelected}
              disabled={bulkDeleting}
            >
              {bulkDeleting
                ? <><Loader2 className="w-3.5 h-3.5 animate-spin" /> Deleting…</>
                : <><Trash2 className="w-3.5 h-3.5" /> Delete {selected.size}</>}
            </Button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── TEAM TOURNAMENT: League table + matchday fixtures ── */}
      {isClanTwoStage && !isLoading && (
        <div className="space-y-8">
          {(!isClanTwoStage || stageTab === "group") && (<>
          {/* League Table */}
          <div>
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-black uppercase tracking-widest text-foreground">League Table</h3>
              {groupStageMatches.length > 0 && (
                <span className="text-xs text-muted-foreground">
                  {groupStageMatches.filter((m) => m.status === "completed").length}/{groupStageMatches.length} played
                </span>
              )}
            </div>

            {groupStageMatches.length === 0 ? (
              <div className="py-10 px-6 border border-dashed border-border rounded-xl text-muted-foreground">
                <div className="text-center">
                  <Sparkles className="w-8 h-8 mx-auto mb-2 opacity-20" />
                  <p className="font-bold text-sm">No schedule yet</p>
                  <p className="text-xs mt-1">
                    Add each 1st Stage match by hand — pick a clan vs a clan, then add the
                    player-vs-player matchups yourself from the match panel.
                  </p>
                  <p className="text-xs mt-1">
                    Or press <span className="font-black text-foreground">Start</span> to draw the full
                    round-robin randomly: every clan plays every other clan once, one match per clan per
                    round. You still pick the player-vs-player matchups yourself.
                  </p>
                  <div className="mt-4 flex justify-center">
                    <Button
                      size="sm"
                      className="gap-2 font-bold border-0 bg-emerald-600 text-white hover:bg-emerald-500"
                      onClick={confirmStartStageOne}
                      disabled={startStageOnePending}
                    >
                      {startStageOnePending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
                      Start
                    </Button>
                  </div>
                </div>

                {/* Enrolled clans/teams — shown BEFORE the schedule is generated. */}
                <div className="mt-6 max-w-md mx-auto text-left">
                  <p className="text-[10px] font-black uppercase tracking-widest text-muted-foreground mb-2 flex items-center gap-1.5">
                    <Users className="w-3.5 h-3.5" />
                    {isClanTwoStage ? "Enrolled Clans" : "Enrolled Teams"} ({participants.length}
                    {seedsClans && clanCap ? `/${clanCap}` : ""})
                  </p>
                  {participants.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-border p-4 text-center text-xs">
                      No {isClanTwoStage ? "clans" : "teams"} registered yet — use "Seed Clans" above.
                    </div>
                  ) : (
                    <div className="rounded-lg border border-border overflow-hidden">
                      {participants.map((p, i) => {
                        const name = p.teamName ?? p.displayName ?? p.username ?? `Team ${p.teamId ?? p.id}`;
                        const logo = p.teamLogoUrl ?? p.avatarUrl;
                        return (
                          <div key={p.id} className={`flex items-center gap-3 px-3 py-2 border-b border-border last:border-0 ${i % 2 === 0 ? "bg-card" : ""}`}>
                            <span className="text-[10px] text-muted-foreground font-mono w-5 text-right shrink-0">{i + 1}</span>
                            {logo ? (
                              <img src={logo} alt="" className="w-6 h-6 rounded-full object-cover shrink-0" />
                            ) : (
                              <div className="w-6 h-6 rounded-full bg-muted shrink-0 flex items-center justify-center text-[9px] font-black text-muted-foreground">
                                {name.charAt(0)}
                              </div>
                            )}
                            <span className="text-sm font-bold truncate text-foreground">{name}</span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                <div className="text-center mt-6">
                  <Button
                    size="sm"
                    className="gap-2 bg-blue-600 hover:bg-blue-500 text-white font-black"
                    onClick={() => setCreateStage(1)}
                  >
                    <Plus className="w-4 h-4" /> Add 1st Stage Match
                  </Button>
                </div>
              </div>
            ) : (
              <>
                <div className="rounded-xl border border-border overflow-hidden">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="bg-muted/40 border-b border-border">
                        <th className="text-left px-4 py-3 text-[10px] font-bold uppercase tracking-widest text-muted-foreground w-8">#</th>
                        <th className="text-left px-4 py-3 text-[10px] font-bold uppercase tracking-widest text-muted-foreground">Club</th>
                        {["MP","W","D","L","GF","GA","GD"].map((h) => (
                          <th key={h} className="text-center px-2 py-3 text-[10px] font-bold uppercase tracking-widest text-muted-foreground w-9">{h}</th>
                        ))}
                        <th className="text-center px-3 py-3 text-[10px] font-black uppercase tracking-widest text-primary w-12">Pts</th>
                      </tr>
                    </thead>
                    <tbody>
                      {computeStandings(groupStageMatches, Object.keys(teamLogoMap)).map((row, i) => {
                        const total = computeStandings(groupStageMatches, Object.keys(teamLogoMap)).length;
                        const promotionEnd = Math.ceil(total * 0.25);
                        const europaEnd = Math.ceil(total * 0.40);
                        const relegStart = total - Math.floor(total * 0.15);
                        let stripe = "border-l-2 border-l-transparent";
                        if (i < promotionEnd) stripe = "border-l-2 border-l-emerald-500";
                        else if (i < europaEnd) stripe = "border-l-2 border-l-orange-500";
                        else if (i >= relegStart) stripe = "border-l-2 border-l-red-500";
                        return (
                          <tr key={row.name} className={`border-b border-border last:border-0 hover:bg-muted/20 transition-colors ${i % 2 === 0 ? "bg-card" : ""} ${stripe}`}>
                            <td className="px-4 py-3 text-xs text-muted-foreground font-mono text-right w-8">{i + 1}</td>
                            <td className="px-4 py-3">
                              <div className="flex items-center gap-2.5">
                                {teamLogoMap[row.name] ? (
                                  <img
                                    src={teamLogoMap[row.name]!}
                                    alt={row.name}
                                    className="w-7 h-7 rounded-full object-cover shrink-0 ring-1 ring-border"
                                  />
                                ) : (
                                  <div className="w-7 h-7 rounded-full bg-muted border border-border shrink-0 flex items-center justify-center text-[9px] font-black text-muted-foreground">
                                    {row.name.charAt(0)}
                                  </div>
                                )}
                                <span className="font-bold truncate">{row.name}</span>
                              </div>
                            </td>
                            <td className="text-center px-2 py-3 text-xs text-muted-foreground">{row.mp}</td>
                            <td className="text-center px-2 py-3 text-xs font-bold text-emerald-400">{row.w}</td>
                            <td className="text-center px-2 py-3 text-xs text-muted-foreground">{row.d}</td>
                            <td className="text-center px-2 py-3 text-xs text-red-400">{row.l}</td>
                            <td className="text-center px-2 py-3 text-xs text-muted-foreground">{row.gf}</td>
                            <td className="text-center px-2 py-3 text-xs text-muted-foreground">{row.ga}</td>
                            <td className={`text-center px-2 py-3 text-xs font-bold ${row.gd > 0 ? "text-emerald-400" : row.gd < 0 ? "text-red-400" : "text-muted-foreground"}`}>
                              {row.gd > 0 ? `+${row.gd}` : row.gd}
                            </td>
                            <td className="text-center px-3 py-3 font-black text-foreground text-base">{row.pts}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                  <div className="flex flex-wrap gap-4 px-4 py-2.5 border-t border-border bg-muted/20 text-[10px] text-muted-foreground">
                    <span className="flex items-center gap-1.5"><span className="w-2 h-2 rounded-full bg-emerald-500" /> Champions League</span>
                    <span className="flex items-center gap-1.5"><span className="w-2 h-2 rounded-full bg-orange-500" /> Europa League</span>
                    <span className="flex items-center gap-1.5"><span className="w-2 h-2 rounded-full bg-red-500" /> Relegation</span>
                  </div>
                </div>
              </>
            )}
          </div>

          {/* Matchday Fixtures — 1st Stage table rounds only */}
          {groupStageMatches.length > 0 && (
            <div>
              <h3 className="text-sm font-black uppercase tracking-widest text-foreground mb-3">Fixtures</h3>
              <div className="space-y-2">
                {stage1RoundKeys.map((rNum) => {
                  const rMatches = stage1Rounds[rNum];
                  return (
                    <div key={rNum} className="rounded-xl border border-border overflow-hidden">
                      <div className="flex items-center justify-between px-4 py-2 bg-muted/30 border-b border-border">
                        <span className="text-xs font-black uppercase tracking-widest text-muted-foreground flex items-center gap-2">
                          {rMatches[0]?.roundName ?? `Matchday ${rNum}`}
                          <button
                            title="Rename this round"
                            disabled={renamingRound}
                            onClick={() => renameRound(rNum, rMatches)}
                            className="text-muted-foreground/60 hover:text-primary transition-colors"
                          >
                            {renamingRound ? <Loader2 className="w-3 h-3 animate-spin" /> : <Pencil className="w-3 h-3" />}
                          </button>
                        </span>
                        <span className="text-[10px] text-muted-foreground">
                          {rMatches.filter((m) => m.status === "completed").length}/{rMatches.length} played
                        </span>
                      </div>
                      {rMatches.map((match) => {
                        const logo1 = teamLogoMap[match.participant1Name ?? ""];
                        const logo2 = teamLogoMap[match.participant2Name ?? ""];
                        const p1Win = match.status === "completed" && match.winnerId === match.participant1Id;
                        const p2Win = match.status === "completed" && match.winnerId === match.participant2Id;
                        return (
                          <div
                            key={match.id}
                            className="flex items-center gap-3 px-4 py-3 border-b border-border last:border-0 hover:bg-primary/5 cursor-pointer transition-colors group"
                            onClick={() => setPlayerGamesMatch(match)}
                          >
                            {/* Team 1 */}
                            <div className="flex-1 flex items-center justify-end gap-2.5">
                              <span className={`text-sm font-bold truncate text-right ${p1Win ? "text-emerald-400" : ""}`}>
                                {match.participant1Name ?? "TBD"}
                              </span>
                              {logo1 ? (
                                <img src={logo1} alt="" className={`w-8 h-8 rounded-full object-cover shrink-0 ring-2 ${p1Win ? "ring-emerald-500" : "ring-border"}`} />
                              ) : (
                                <div className={`w-8 h-8 rounded-full bg-muted border shrink-0 flex items-center justify-center text-[10px] font-black text-muted-foreground ${p1Win ? "border-emerald-500" : "border-border"}`}>
                                  {(match.participant1Name ?? "?").charAt(0)}
                                </div>
                              )}
                            </div>

                            {/* Score / Status */}
                            <div className="text-center min-w-[64px] shrink-0">
                              {match.status === "completed" ? (
                                <span className="font-mono font-black text-sm tabular-nums">
                                  {match.participant1Score} – {match.participant2Score}
                                </span>
                              ) : match.status === "live" ? (
                                <span className="text-red-400 text-xs font-bold flex items-center gap-1 justify-center">
                                  <span className="w-1.5 h-1.5 rounded-full bg-red-500 animate-pulse" /> LIVE
                                </span>
                              ) : (
                                <span className="text-muted-foreground text-xs font-bold">vs</span>
                              )}
                            </div>

                            {/* Team 2 */}
                            <div className="flex-1 flex items-center gap-2.5">
                              {logo2 ? (
                                <img src={logo2} alt="" className={`w-8 h-8 rounded-full object-cover shrink-0 ring-2 ${p2Win ? "ring-emerald-500" : "ring-border"}`} />
                              ) : (
                                <div className={`w-8 h-8 rounded-full bg-muted border shrink-0 flex items-center justify-center text-[10px] font-black text-muted-foreground ${p2Win ? "border-emerald-500" : "border-border"}`}>
                                  {(match.participant2Name ?? "?").charAt(0)}
                                </div>
                              )}
                              <span className={`text-sm font-bold truncate ${p2Win ? "text-emerald-400" : ""}`}>
                                {match.participant2Name ?? "TBD"}
                              </span>
                            </div>

                            {/* Actions — stopPropagation so row click doesn't trigger */}
                            <div className="flex items-center gap-1 shrink-0" onClick={(e) => e.stopPropagation()}>
                              <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => setEditing(match)}>
                                <Pencil className="w-3.5 h-3.5" />
                              </Button>
                              <Button size="icon" variant="ghost" className="h-7 w-7 text-destructive hover:text-destructive"
                                onClick={() => { if (confirm("Delete this match?")) deleteMatch(match.id); }}>
                                <Trash2 className="w-3.5 h-3.5" />
                              </Button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
          </>)}

          {/* ── 2nd Stage — Knock-out (clan) ── */}
          {isClanTwoStage && stageTab === "knockout" && (
            <div className="space-y-4">
              <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-5">
                <h3 className="font-black text-amber-400 text-sm">2nd Stage — Knock-out</h3>
                <p className="text-sm text-muted-foreground mt-1">
                  Top clans from the 1st Stage table enter the Knock-out bracket. Add each tie
                  with "Add Match" (Quarter Final, Semi Final, Final) — a tie can be drawn
                  before both clans are known and finished later with the pencil.
                </p>
              </div>
              {knockoutMatches.length === 0 ? (
                <div className="text-center py-12 border border-dashed border-border rounded-xl text-muted-foreground">
                  <Swords className="w-8 h-8 mx-auto mb-2 opacity-20" />
                  <p className="font-bold text-sm">No knock-out bracket yet</p>
                  <p className="text-xs mt-1">
                    Play out the 1st Stage table rounds, then add each knock-out tie
                    by hand — Quarter Final, Semi Final and the Final.
                  </p>
                  <Button
                    size="sm"
                    className="mt-4 gap-2 border-amber-500/40 text-amber-400 font-black"
                    variant="outline"
                    onClick={() => setCreateStage(2)}
                  >
                    <Plus className="w-4 h-4" /> Add Knock-out Match
                  </Button>
                  <Button
                    size="sm"
                    className="mt-2 gap-2 border-emerald-500/40 text-emerald-500 font-black"
                    variant="outline"
                    disabled={startSecondStagePending}
                    onClick={() => startSecondStage()}
                  >
                    {startSecondStagePending ? (
                      <><Loader2 className="w-4 h-4 animate-spin" /> Starting…</>
                    ) : (
                      <>
                        <Sparkles className="w-4 h-4" /> Start 2nd Stage from Table
                      </>
                    )}
                  </Button>
                  <p className="text-[10px] text-muted-foreground mt-2">
                    Auto-seeds top 4 → QFs, 5th–8th → Play-offs, 9th–10th → Eliminated.
                  </p>
                </div>
              ) : (
                /* Knock-out bracket — one column per round. Every tie is added
                   by hand with "Add Match"; the winner advances to the next round. */
                <div className="overflow-x-auto pb-2">
                  <div className="flex gap-5 min-w-max">
                    {knockoutRoundGroups.map(({ name, matches: koMatches }, colIdx) => (
                      <div key={name} className="w-[300px] shrink-0">
                        <div className="flex items-center justify-between mb-2 px-1">
                          <span className="text-xs font-black uppercase tracking-widest text-amber-400">{name}</span>
                          <span className="text-[10px] text-muted-foreground">
                            {koMatches.filter((m) => m.status === "completed").length}/{koMatches.length} played
                          </span>
                        </div>
                        <div className={`space-y-3 ${colIdx === 0 ? "" : "pt-6"}`}>
                          {koMatches.map((match) => (
                            <div key={match.id} className="rounded-xl border border-border bg-card overflow-hidden">
                              <ClanKnockoutRow
                                match={match}
                                teamLogoMap={teamLogoMap}
                                onEdit={() => setEditing(match)}
                                onDelete={() => { if (confirm("Delete this match?")) deleteMatch(match.id); }}
                                onOpen={() => setPlayerGamesMatch(match)}
                              />
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* ── SOLO TOURNAMENT: original group/bracket view ── */}
      {!isClanTwoStage && (
        isLoading ? (
          <div className="space-y-3">
            {Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-20 rounded-xl" />)}
          </div>
        ) : matches.length === 0 ? (
          <div className="text-center py-20 border border-dashed border-border rounded-xl text-muted-foreground">
            <Swords className="w-10 h-10 mx-auto mb-3 opacity-20" />
            <p className="font-bold">No matches yet</p>
            <p className="text-sm mt-1">Click Generate to create the group stage, or Add Match manually.</p>
          </div>
        ) : (
        <div className="space-y-2">

          {isGroupStage ? (
            <>
              {/* ── 2nd Stage — Knock-out (Round Robin + Knock-out) ── */}
              {isGroupKnockout && stageTab === "knockout" && (
                <div className="space-y-8 pt-2">
                  <div className="flex items-center gap-2 mb-1">
                    <span className="rounded-md bg-amber-500/15 text-amber-400 border border-amber-500/30 px-2 py-0.5 text-[10px] font-black uppercase tracking-widest">2nd Stage</span>
                    <span className="text-sm font-black uppercase tracking-widest text-muted-foreground">Knock-out</span>
                  </div>
                  {knockoutRoundGroups.map(({ name, matches: koMatches }) => (
                    <motion.div key={name} initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }}>
                      <h3 className="text-sm font-black uppercase tracking-widest text-foreground flex items-center gap-2 mb-3">
                        <span className="w-7 h-7 rounded-lg bg-amber-500/20 text-amber-400 flex items-center justify-center text-xs font-black">{koMatches.length}</span>
                        {name}
                      </h3>
                      <div className="grid gap-3">
                        {koMatches.map((match) => {
                          const p1win = match.winnerId && match.winnerId === match.participant1Id;
                          const p2win = match.winnerId && match.winnerId === match.participant2Id;
                          const hasScore = match.participant1Score !== null && match.participant1Score !== undefined;
                          return (
                            <div key={match.id} className={`rounded-xl border bg-card flex items-center gap-3 px-4 py-3 transition-colors ${p1win || p2win ? "border-emerald-500/40" : "border-border"}`}>
                              <div className="flex-1 grid grid-cols-[1fr_auto_1fr] items-center gap-2">
                                <div className={`flex items-center justify-end gap-2 ${p1win ? "text-emerald-400" : "text-foreground"}`}>
                                  <span className="text-sm font-black truncate">{match.participant1Name ?? "TBD"}</span>
                                  {avatarMap[match.participant1Name ?? ""] ? (
                                    <img src={avatarMap[match.participant1Name ?? ""]!} alt="" className="w-7 h-7 rounded-full object-cover shrink-0 ring-1 ring-border" />
                                  ) : (
                                    <div className="w-7 h-7 rounded-full bg-muted shrink-0 flex items-center justify-center text-[10px] font-black text-muted-foreground ring-1 ring-border">{((match.participant1Name ?? "?").charAt(0)).toUpperCase()}</div>
                                  )}
                                </div>
                                <div className="text-center shrink-0 min-w-[60px]">
                                  {hasScore ? (
                                    <span className="font-mono font-black text-base bg-muted px-2 py-0.5 rounded">{match.participant1Score} — {match.participant2Score ?? 0}</span>
                                  ) : (
                                    <span className="text-xs text-muted-foreground font-bold">vs</span>
                                  )}
                                </div>
                                <div className={`flex items-center gap-2 ${p2win ? "text-emerald-400" : "text-foreground"}`}>
                                  {avatarMap[match.participant2Name ?? ""] ? (
                                    <img src={avatarMap[match.participant2Name ?? ""]!} alt="" className="w-7 h-7 rounded-full object-cover shrink-0 ring-1 ring-border" />
                                  ) : (
                                    <div className="w-7 h-7 rounded-full bg-muted shrink-0 flex items-center justify-center text-[10px] font-black text-muted-foreground ring-1 ring-border">{((match.participant2Name ?? "?").charAt(0)).toUpperCase()}</div>
                                  )}
                                  <span className="text-sm font-black truncate">{match.participant2Name ?? "TBD"}</span>
                                </div>
                              </div>
                              <div className="flex items-center gap-1.5 shrink-0">
                                <Badge className={`text-[9px] uppercase tracking-widest ${matchStatusColors[match.status] ?? ""}`}>
                                  {match.status === "live" && <span className="inline-block w-1.5 h-1.5 rounded-full bg-red-500 mr-1 animate-pulse" />}
                                  {match.status}
                                </Badge>
                                <Button size="icon" variant="ghost" className="h-6 w-6" onClick={() => setEditing(match)}><Pencil className="w-3 h-3" /></Button>
                                <Button size="icon" variant="ghost" className="h-6 w-6 text-destructive hover:text-destructive" onClick={() => { if (confirm("Delete this match?")) deleteMatch(match.id); }}><Trash2 className="w-3 h-3" /></Button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </motion.div>
                  ))}
                </div>
              )}

              {/* ── 1st Stage — Group Stage (standings + match entry) ── */}
              {(!isGroupKnockout || stageTab === "group") && (
                <>
              {/* ── GROUP STAGE tab: standings only ── */}
              {view === "groups" && (
                <div className="space-y-8 pt-2">
                  {sortedGroups.map((groupName) => {
                    const groupMatches = groupBuckets[groupName];
                    const standings = computeStandings(groupMatches);
                    return (
                      <motion.div key={groupName} initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }}>
                        <h3 className="text-sm font-black uppercase tracking-widest text-foreground flex items-center gap-2 mb-3">
                          <span className="w-7 h-7 rounded-lg bg-primary text-primary-foreground flex items-center justify-center text-xs font-black">
                            {groupName.replace("Group ", "")}
                          </span>
                          {groupName}
                        </h3>
                        <div className="rounded-xl border border-border overflow-hidden">
                          <table className="w-full text-sm">
                            <thead>
                              <tr className="bg-muted/40 border-b border-border">
                                <th className="text-left px-4 py-2.5 text-xs font-black uppercase tracking-wider text-muted-foreground w-8">#</th>
                                <th className="text-left px-3 py-2.5 text-xs font-black uppercase tracking-wider text-muted-foreground">Player</th>
                                {["MP","W","D","L","GF","GA","GD"].map((h) => (
                                  <th key={h} className="text-center px-2 py-2.5 text-xs font-black uppercase tracking-wider text-muted-foreground w-10">{h}</th>
                                ))}
                                <th className="text-center px-3 py-2.5 text-xs font-black uppercase tracking-wider text-primary w-12">PTS</th>
                              </tr>
                            </thead>
                            <tbody>
                              {standings.map((row, i) => (
                                <tr key={row.name} className={`border-b border-border last:border-0 ${i % 2 === 0 ? "bg-card" : "bg-muted/10"}`}>
                                  <td className="px-4 py-3 text-xs font-bold">
                                    {i < 2
                                      ? <span className="w-5 h-5 rounded-full bg-emerald-500/20 text-emerald-400 flex items-center justify-center text-[10px] font-black">{i + 1}</span>
                                      : <span className="text-muted-foreground">{i + 1}</span>}
                                  </td>
                                  <td className="px-3 py-2.5 max-w-[160px]">
                                    <div className="flex items-center gap-2">
                                      {avatarMap[row.name] ? (
                                        <img src={avatarMap[row.name]!} alt="" className="w-6 h-6 rounded-full object-cover shrink-0 ring-1 ring-border" />
                                      ) : (
                                        <div className="w-6 h-6 rounded-full bg-muted shrink-0 flex items-center justify-center text-[10px] font-black text-muted-foreground ring-1 ring-border">
                                          {row.name.charAt(0).toUpperCase()}
                                        </div>
                                      )}
                                      <span className="font-black text-sm truncate">{row.name}</span>
                                    </div>
                                  </td>
                                  <td className="text-center px-2 py-3 text-xs text-muted-foreground">{row.mp}</td>
                                  <td className="text-center px-2 py-3 text-xs font-bold text-emerald-400">{row.w}</td>
                                  <td className="text-center px-2 py-3 text-xs text-muted-foreground">{row.d}</td>
                                  <td className="text-center px-2 py-3 text-xs text-red-400">{row.l}</td>
                                  <td className="text-center px-2 py-3 text-xs text-muted-foreground">{row.gf}</td>
                                  <td className="text-center px-2 py-3 text-xs text-muted-foreground">{row.ga}</td>
                                  <td className={`text-center px-2 py-3 text-xs font-bold ${row.gd > 0 ? "text-emerald-400" : row.gd < 0 ? "text-red-400" : "text-muted-foreground"}`}>
                                    {row.gd > 0 ? `+${row.gd}` : row.gd}
                                  </td>
                                  <td className="text-center px-3 py-3 font-black text-primary">{row.pts}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                          <div className="flex items-center gap-4 px-4 py-2 border-t border-border bg-muted/20">
                            <div className="flex items-center gap-1.5">
                              <div className="w-2 h-2 rounded-full bg-emerald-500" />
                              <span className="text-[10px] text-muted-foreground">Qualify (top 2)</span>
                            </div>
                          </div>
                        </div>
                      </motion.div>
                    );
                  })}
                </div>
              )}

              {/* ── MATCHES tab: fixtures only, with select/delete ── */}
              {view === "matches" && (
                <div className="space-y-2 pt-1">
                  {/* Select-all toolbar */}
                  <div className="flex items-center gap-3 pb-3 border-b border-border">
                    <button onClick={toggleAll} className="flex items-center gap-2 text-sm font-bold text-muted-foreground hover:text-foreground transition-colors">
                      {allSelected ? <CheckSquare className="w-4 h-4 text-primary" /> : <Square className="w-4 h-4" />}
                      {allSelected ? "Deselect all" : "Select all"} ({matches.length})
                    </button>
                  </div>
                  {sortedGroups.map((groupName) => {
                    const groupMatches = groupBuckets[groupName];
                    const groupAllSelected = groupMatches.every((m) => selected.has(m.id));
                    const roundsInGroup: Record<number, Match[]> = {};
                    groupMatches.forEach((m) => { (roundsInGroup[m.round] ??= []).push(m); });
                    const groupRoundNums = Object.keys(roundsInGroup).map(Number).sort((a, b) => a - b);
                    return (
                      <motion.div key={groupName} initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} className="space-y-3 mb-8">
                        {/* Group label + select */}
                        <div className="flex items-center gap-2 mt-4">
                          <button
                            onClick={() => {
                              const ids = groupMatches.map((m) => m.id);
                              setSelected((prev) => {
                                const next = new Set(prev);
                                if (groupAllSelected) ids.forEach((id) => next.delete(id));
                                else ids.forEach((id) => next.add(id));
                                return next;
                              });
                            }}
                            className="text-muted-foreground hover:text-primary transition-colors"
                          >
                            {groupAllSelected ? <CheckSquare className="w-4 h-4 text-primary" /> : <Square className="w-4 h-4" />}
                          </button>
                          <h3 className="text-sm font-black uppercase tracking-widest text-foreground flex items-center gap-2">
                            <span className="w-6 h-6 rounded-lg bg-primary text-primary-foreground flex items-center justify-center text-xs font-black">
                              {groupName.replace("Group ", "")}
                            </span>
                            {groupName}
                          </h3>
                        </div>

                        {/* Matchdays */}
                        {groupRoundNums.map((rNum, rIdx) => {
                          const rMatches = roundsInGroup[rNum];
                          const rAllSel = rMatches.every((m) => selected.has(m.id));
                          return (
                            <div key={rNum}>
                              <div className="flex items-center gap-2 mb-2 ml-6">
                                <button
                                  onClick={() => {
                                    const ids = rMatches.map((m) => m.id);
                                    setSelected((prev) => {
                                      const next = new Set(prev);
                                      if (rAllSel) ids.forEach((id) => next.delete(id));
                                      else ids.forEach((id) => next.add(id));
                                      return next;
                                    });
                                  }}
                                  className="text-muted-foreground hover:text-primary transition-colors"
                                >
                                  {rAllSel ? <CheckSquare className="w-3 h-3 text-primary" /> : <Square className="w-3 h-3" />}
                                </button>
                                <span className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">Matchday {rIdx + 1}</span>
                              </div>
                              <div className="grid gap-2">
                                {rMatches.map((match) => {
                                  const isSel = selected.has(match.id);
                                  return (
                                    <div key={match.id} className={`rounded-xl border bg-card flex items-center gap-3 px-4 py-3 transition-colors ${isSel ? "border-destructive/50 bg-destructive/5" : "border-border"}`}>
                                      <button onClick={() => toggleOne(match.id)} className="shrink-0 text-muted-foreground hover:text-foreground">
                                        {isSel ? <CheckSquare className="w-3.5 h-3.5 text-destructive" /> : <Square className="w-3.5 h-3.5" />}
                                      </button>
                                      <div className="flex-1 grid grid-cols-[1fr_auto_1fr] items-center gap-2">
                                        {/* Player 1 */}
                                        <div className={`flex items-center justify-end gap-2 ${match.winnerId === match.participant1Id && match.winnerId ? "text-emerald-400" : ""}`}>
                                          <span className="text-sm font-black truncate">{match.participant1Name ?? "TBD"}</span>
                                          {avatarMap[match.participant1Name ?? ""] ? (
                                            <img src={avatarMap[match.participant1Name ?? ""]!} alt="" className="w-7 h-7 rounded-full object-cover shrink-0 ring-1 ring-border" />
                                          ) : (
                                            <div className="w-7 h-7 rounded-full bg-muted shrink-0 flex items-center justify-center text-[10px] font-black text-muted-foreground ring-1 ring-border">
                                              {(match.participant1Name ?? "?").charAt(0).toUpperCase()}
                                            </div>
                                          )}
                                        </div>
                                        {/* Score */}
                                        <div className="text-center shrink-0 min-w-[60px]">
                                          {match.status === "completed" || (match.participant1Score !== null && match.participant1Score !== undefined) ? (
                                            <span className="font-mono font-black text-base bg-muted px-2 py-0.5 rounded">
                                              {match.participant1Score ?? 0} — {match.participant2Score ?? 0}
                                            </span>
                                          ) : (
                                            <span className="text-xs text-muted-foreground font-bold">vs</span>
                                          )}
                                        </div>
                                        {/* Player 2 */}
                                        <div className={`flex items-center gap-2 ${match.winnerId === match.participant2Id && match.winnerId ? "text-emerald-400" : ""}`}>
                                          {avatarMap[match.participant2Name ?? ""] ? (
                                            <img src={avatarMap[match.participant2Name ?? ""]!} alt="" className="w-7 h-7 rounded-full object-cover shrink-0 ring-1 ring-border" />
                                          ) : (
                                            <div className="w-7 h-7 rounded-full bg-muted shrink-0 flex items-center justify-center text-[10px] font-black text-muted-foreground ring-1 ring-border">
                                              {(match.participant2Name ?? "?").charAt(0).toUpperCase()}
                                            </div>
                                          )}
                                          <span className="text-sm font-black truncate">{match.participant2Name ?? "TBD"}</span>
                                        </div>
                                      </div>
                                      <div className="flex items-center gap-1.5 shrink-0">
                                        <Badge className={`text-[9px] uppercase tracking-widest ${matchStatusColors[match.status] ?? ""}`}>
                                          {match.status === "live" && <span className="inline-block w-1.5 h-1.5 rounded-full bg-red-500 mr-1 animate-pulse" />}
                                          {match.status}
                                        </Badge>
                                        <Button size="icon" variant="ghost" className="h-6 w-6" onClick={() => setEditing(match)}>
                                          <Pencil className="w-3 h-3" />
                                        </Button>
                                        <Button size="icon" variant="ghost" className="h-6 w-6 text-destructive hover:text-destructive"
                                          onClick={() => { if (confirm("Delete?")) deleteMatch(match.id); }}>
                                          <Trash2 className="w-3 h-3" />
                                        </Button>
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          );
                        })}
                      </motion.div>
                    );
                  })}
                </div>
              )}
                </>
              )}
            </>
          ) : (
            /* ── Standard round view (non-group-stage) ── */
            <div className="space-y-8 pt-2">
              {sortedRounds.map((roundNum) => {
                const roundMatches = rounds[roundNum];
                const roundLabel = roundMatches[0]?.roundName ?? `Round ${roundNum}`;
                const roundAllSelected = roundMatches.every((m) => selected.has(m.id));
                return (
                  <div key={roundNum}>
                    <h3 className="text-xs font-black uppercase tracking-widest text-primary mb-3 flex items-center gap-2">
                      <button onClick={() => {
                        const ids = roundMatches.map((m) => m.id);
                        setSelected((prev) => { const next = new Set(prev); if (roundAllSelected) ids.forEach((id) => next.delete(id)); else ids.forEach((id) => next.add(id)); return next; });
                      }} className="text-muted-foreground hover:text-primary transition-colors">
                        {roundAllSelected ? <CheckSquare className="w-3.5 h-3.5 text-primary" /> : <Square className="w-3.5 h-3.5" />}
                      </button>
                      <span className="w-5 h-5 rounded-full bg-primary/10 flex items-center justify-center text-[10px]">{roundNum}</span>
                      {roundLabel}
                      <span className="text-muted-foreground font-normal normal-case tracking-normal">({roundMatches.length})</span>
                    </h3>
                    <div className="grid gap-3">
                      {roundMatches.map((match) => {
                        const isSelected = selected.has(match.id);
                        return (
                          <motion.div key={match.id} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}
                            className={`rounded-xl border bg-card overflow-hidden transition-colors ${isSelected ? "border-destructive/50 bg-destructive/5" : "border-border"}`}>
                            <div className="flex items-center gap-3 p-4">
                              <button onClick={() => toggleOne(match.id)} className="shrink-0 text-muted-foreground hover:text-foreground transition-colors">
                                {isSelected ? <CheckSquare className="w-4 h-4 text-destructive" /> : <Square className="w-4 h-4" />}
                              </button>
                              <div className="flex-1 grid grid-cols-[1fr_auto_1fr] items-center gap-2">
                                {/* Player 1 */}
                                <div className={`flex items-center justify-end gap-2 ${match.winnerId === match.participant1Id && match.winnerId ? "text-primary" : ""}`}>
                                  <span className="font-black text-sm truncate">{match.participant1Name ?? "TBD"}</span>
                                  {avatarMap[match.participant1Name ?? ""] ? (
                                    <img src={avatarMap[match.participant1Name ?? ""]!} alt="" className="w-7 h-7 rounded-full object-cover shrink-0 ring-1 ring-border" />
                                  ) : (
                                    <div className="w-7 h-7 rounded-full bg-muted shrink-0 flex items-center justify-center text-[10px] font-black text-muted-foreground ring-1 ring-border">
                                      {(match.participant1Name ?? "?").charAt(0).toUpperCase()}
                                    </div>
                                  )}
                                </div>
                                {/* Score */}
                                <div className="text-center shrink-0">
                                  {match.participant1Score !== null && match.participant1Score !== undefined
                                    ? <span className="font-mono font-black text-lg">{match.participant1Score} <span className="text-muted-foreground text-sm">—</span> {match.participant2Score ?? 0}</span>
                                    : <span className="text-muted-foreground text-sm font-bold">vs</span>}
                                </div>
                                {/* Player 2 */}
                                <div className={`flex items-center gap-2 ${match.winnerId === match.participant2Id && match.winnerId ? "text-primary" : ""}`}>
                                  {avatarMap[match.participant2Name ?? ""] ? (
                                    <img src={avatarMap[match.participant2Name ?? ""]!} alt="" className="w-7 h-7 rounded-full object-cover shrink-0 ring-1 ring-border" />
                                  ) : (
                                    <div className="w-7 h-7 rounded-full bg-muted shrink-0 flex items-center justify-center text-[10px] font-black text-muted-foreground ring-1 ring-border">
                                      {(match.participant2Name ?? "?").charAt(0).toUpperCase()}
                                    </div>
                                  )}
                                  <span className="font-black text-sm truncate">{match.participant2Name ?? "TBD"}</span>
                                </div>
                              </div>
                              <div className="flex items-center gap-2 shrink-0">
                                <Badge className={`text-[9px] uppercase tracking-widest ${matchStatusColors[match.status] ?? ""}`}>
                                  {match.status === "live" && <span className="inline-block w-1.5 h-1.5 rounded-full bg-red-500 mr-1 animate-pulse" />}
                                  {match.status}
                                </Badge>
                                <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => setEditing(match)}><Pencil className="w-3.5 h-3.5" /></Button>
                                <Button size="icon" variant="ghost" className="h-7 w-7 text-destructive hover:text-destructive"
                                  onClick={() => { if (confirm("Delete this match?")) deleteMatch(match.id); }}><Trash2 className="w-3.5 h-3.5" /></Button>
                              </div>
                            </div>
                          </motion.div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
        )
      )}

      {/* Dialogs */}
      {isClanTwoStage
        ? <LeagueGenerateDialog open={generateOpen} onClose={() => setGenerateOpen(false)} tournament={tournament} />
        : <SoloGenerateDialog open={generateOpen} onClose={() => setGenerateOpen(false)} tournament={tournament} />
      }
      {playerGamesMatch && (
        <PlayerGamesDialog
          open={!!playerGamesMatch}
          onClose={() => setPlayerGamesMatch(undefined)}
          match={playerGamesMatch}
          teamLogoMap={teamLogoMap}
        />
      )}
      {createOpen && createStage != null && (
        <MatchFormDialog
          open
          onClose={() => setCreateStage(null)}
          tournamentId={tournament.id}
          tournamentType={tournament.tournamentType}
          isClanTournament={isClanTournament}
          initialStage={createStage}
          nextMatchday={nextMatchday}
          stage1MaxRound={stage1MaxRound}
        />
      )}
      {editing && (
        <MatchFormDialog
          open={!!editing}
          onClose={() => setEditing(undefined)}
          tournamentId={tournament.id}
          tournamentType={tournament.tournamentType}
          isClanTournament={isClanTournament}
          nextMatchday={nextMatchday}
          stage1MaxRound={stage1MaxRound}
          existing={editing}
        />
      )}
    </div>
  );
}

// ── Clan Knock-out match row ───────────────────────────────────────────────────
function ClanKnockoutRow({
  match,
  teamLogoMap,
  onEdit,
  onDelete,
  onOpen,
}: {
  match: Match;
  teamLogoMap: Record<string, string | null>;
  onEdit: () => void;
  onDelete: () => void;
  onOpen: () => void;
}) {
  const logo1 = teamLogoMap[match.participant1Name ?? ""];
  const logo2 = teamLogoMap[match.participant2Name ?? ""];
  const p1Win = match.status === "completed" && match.winnerId === match.participant1Id;
  const p2Win = match.status === "completed" && match.winnerId === match.participant2Id;
  return (
    <div
      className="flex items-center gap-3 px-4 py-3 border-b border-border last:border-0 hover:bg-primary/5 cursor-pointer transition-colors"
      onClick={onOpen}
    >
      <div className="flex-1 flex items-center justify-end gap-2.5">
        <span className={`text-sm font-bold truncate text-right ${p1Win ? "text-emerald-400" : ""}`}>
          {match.participant1Name ?? "TBD"}
        </span>
        {logo1 ? (
          <img src={logo1} alt="" className={`w-8 h-8 rounded-full object-cover shrink-0 ring-2 ${p1Win ? "ring-emerald-500" : "ring-border"}`} />
        ) : (
          <div className={`w-8 h-8 rounded-full bg-muted border shrink-0 flex items-center justify-center text-[10px] font-black text-muted-foreground ${p1Win ? "border-emerald-500" : "border-border"}`}>
            {(match.participant1Name ?? "?").charAt(0)}
          </div>
        )}
      </div>
      <div className="text-center min-w-[64px] shrink-0">
        {match.status === "completed" ? (
          <span className="font-mono font-black text-sm tabular-nums">
            {match.participant1Score} – {match.participant2Score}
          </span>
        ) : match.status === "live" ? (
          <span className="text-red-400 text-xs font-bold flex items-center gap-1 justify-center">
            <span className="w-1.5 h-1.5 rounded-full bg-red-500 animate-pulse" /> LIVE
          </span>
        ) : (
          <span className="text-muted-foreground text-xs font-bold">vs</span>
        )}
      </div>
      <div className="flex-1 flex items-center gap-2.5">
        {logo2 ? (
          <img src={logo2} alt="" className={`w-8 h-8 rounded-full object-cover shrink-0 ring-2 ${p2Win ? "ring-emerald-500" : "ring-border"}`} />
        ) : (
          <div className={`w-8 h-8 rounded-full bg-muted border shrink-0 flex items-center justify-center text-[10px] font-black text-muted-foreground ${p2Win ? "border-emerald-500" : "border-border"}`}>
            {(match.participant2Name ?? "?").charAt(0)}
          </div>
        )}
        <span className={`text-sm font-bold truncate ${p2Win ? "text-emerald-400" : ""}`}>
          {match.participant2Name ?? "TBD"}
        </span>
      </div>
      <div className="flex items-center gap-1 shrink-0" onClick={(e) => e.stopPropagation()}>
        <Button size="icon" variant="ghost" className="h-7 w-7" onClick={onEdit}>
          <Pencil className="w-3.5 h-3.5" />
        </Button>
        <Button size="icon" variant="ghost" className="h-7 w-7 text-destructive hover:text-destructive" onClick={onDelete}>
          <Trash2 className="w-3.5 h-3.5" />
        </Button>
      </div>
    </div>
  );
}

// ── Tournament Picker ──────────────────────────────────────────────────────────
function TournamentPicker({ onSelect }: { onSelect: (t: Tournament) => void }) {
  const { data: tournaments = [], isLoading } = useQuery<Tournament[]>({
    queryKey: ["admin", "tournaments"],
    queryFn: () => apiFetch("/api/admin/tournaments"),
  });

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-black uppercase tracking-wide">Pick a Tournament</h2>
        <p className="text-sm text-muted-foreground mt-1">Select a tournament to manage its matches and rounds.</p>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
        {isLoading
          ? Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="aspect-square rounded-2xl" />)
          : tournaments.map((t, i) => (
            <motion.button
              key={t.id}
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              transition={{ delay: i * 0.04 }}
              onClick={() => onSelect(t)}
              className="aspect-square rounded-2xl border border-border bg-card overflow-hidden hover:border-primary/60 hover:shadow-lg hover:shadow-primary/10 transition-all duration-300 group relative flex flex-col text-left"
            >
              {/* Logo / banner */}
              <div className="flex-1 relative bg-black/40 flex items-center justify-center overflow-hidden">
                {t.logoUrl ? (
                  <img
                    src={storageUrl(t.logoUrl)}
                    alt={t.name}
                    className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-500"
                  />
                ) : (
                  <Trophy className="w-10 h-10 text-primary/20" />
                )}
                <div className="absolute top-2.5 left-2.5">
                  <Badge className={`text-[9px] uppercase tracking-widest font-bold ${statusColors[t.status] ?? ""}`}>
                    {t.status}
                  </Badge>
                </div>
                <div className="absolute inset-x-0 bottom-0 h-1/2 bg-gradient-to-t from-card to-transparent" />
              </div>

              {/* Info */}
              <div className="px-3.5 pb-3.5 pt-2 shrink-0">
                <p className="font-black text-sm leading-tight group-hover:text-primary transition-colors line-clamp-1">
                  {t.name}
                </p>
                {t.hostedBy && (
                  <p className="text-[10px] text-muted-foreground mt-0.5 truncate">by {t.hostedBy}</p>
                )}
                <div className="flex items-center justify-between mt-2 pt-2 border-t border-border">
                  <div>
                    <div className="text-xs font-black text-primary">{t.prizePool}</div>
                    <div className="text-[9px] text-muted-foreground uppercase tracking-wider">Prize</div>
                  </div>
                  <div className="text-right">
                    {(() => {
                      const isClan = t.tournamentType === "team" || Boolean(t.isClanTournament);
                      const total = isClan ? (t.teamCount ?? t.maxParticipants) : t.maxParticipants;
                      return (
                        <>
                          <div className="text-xs font-black">{t.currentParticipants}/{total}</div>
                          <div className="text-[9px] text-muted-foreground uppercase tracking-wider">{isClan ? "Teams" : "Players"}</div>
                        </>
                      );
                    })()}
                  </div>
                </div>
              </div>
            </motion.button>
          ))}
      </div>
    </div>
  );
}

// ── Page ───────────────────────────────────────────────────────────────────────
export default function AdminMatchesPage() {
  const [selected, setSelected] = useState<Tournament | null>(null);

  return (
    <AnimatePresence mode="wait">
      {selected ? (
        <motion.div key="editor" initial={{ opacity: 0, x: 20 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -20 }}>
          <TournamentMatchEditor tournament={selected} onBack={() => setSelected(null)} />
        </motion.div>
      ) : (
        <motion.div key="picker" initial={{ opacity: 0, x: -20 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 20 }}>
          <TournamentPicker onSelect={setSelected} />
        </motion.div>
      )}
    </AnimatePresence>
  );
}
