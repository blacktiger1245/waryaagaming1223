/**
 * ClanMatchDialog — the clan-fixture match centre.
 *
 * Opened from a fixture row in the Clan Tournament "Fixtures" tab (and from the
 * clan profile's Fixtures / Matches / Round tabs). It carries the whole clan
 * match workflow that used to live on the public fixtures page:
 *
 *   • Line-up  — the President/Coach of either clan picks who plays this fixture
 *                (capped by the tournament's players-per-team limit). An empty
 *                line-up shows a clear "Add Your Lineup" call to action.
 *   • Matchups — the player-vs-player pairings, each expandable with its own
 *                screenshot result upload (Upload Result).
 *   • Report   — the shared Match Result + Man of the Match card.
 *   • Go Live  — screen-share broadcast of this fixture.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  CalendarDays,
  Check,
  Crown,
  Loader2,
  MonitorPlay,
  Pencil,
  Radio,
  Star,
  Swords,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import { Link } from "wouter";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/use-auth";
import { useToast } from "@/hooks/use-toast";
import { apiUrl, storageUrl } from "@/lib/api";
import { ResultSubmission } from "@/components/result-submission";
import { PngDownloadButton } from "@/components/png-download-button";
import { exportPosterPng } from "@/lib/poster-export";
import {
  MatchResultMOTM,
  buildMatchResultData,
  type MatchResultData,
} from "@/components/match-result";
import {
  isScreenShareSupported,
  publishScreen,
  requestScreenStream,
  startBroadcast,
  fetchLiveBroadcasts,
  type PublishHandle,
} from "@/lib/live";
import { ClanBadge } from "./ClanBadge";
import { clanGradient, clanTheme } from "./theme";
import { roundLabel, type FixtureMatch } from "./FixturesPanel";

/** One player-vs-player row of GET /api/matches/:id/player-games. */
interface PlayerGameRow {
  id: number;
  status: string;
  homePlayerId: number | null;
  awayPlayerId: number | null;
  homePlayerName?: string | null;
  awayPlayerName?: string | null;
  homeScore?: number | null;
  awayScore?: number | null;
  [key: string]: unknown;
}

interface LineupResponse {
  limit: number | null;
  lineup: number[];
  roster: number[];
  squad: Array<{ id: number; name: string; username?: string; avatarUrl?: string | null }>;
}

/** Re-exported for consumers that already import from this module. */
export { roundLabel } from "./FixturesPanel";

export function ClanMatchDialog({
  match,
  onClose,
}: {
  match: FixtureMatch;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const { user, isAdmin, canShareScreen } = useAuth();
  const done = match.status === "completed";
  const live = match.status === "live";

  // ── Clan crests: participant id → logo URL (shared "teams" cache). ──────────
  const { data: allTeams = [] } = useQuery<any[]>({
    queryKey: ["teams"],
    queryFn: async () => {
      const res = await fetch(apiUrl("/api/teams"));
      return res.ok ? res.json() : [];
    },
  });
  const crestOf = (id: number | null | undefined): string | null => {
    if (id == null) return null;
    const raw = allTeams.find((t) => Number(t.id) === Number(id))?.logoUrl ?? null;
    // Passes full URLs through untouched; prefixes bare object-storage paths.
    return raw ? storageUrl(raw) ?? null : null;
  };

  // ── Which clan of mine plays this fixture (President / Coach only). ─────────
  const { data: ledTeams = [] } = useQuery<Array<{ id: number; role: string }>>({
    queryKey: ["teams-led-by-me"],
    queryFn: async () => {
      const res = await fetch(apiUrl("/api/teams/led-by-me"), { credentials: "include" });
      return res.ok ? res.json() : [];
    },
    enabled: !!user,
    staleTime: 60_000,
  });
  const myTeamId = useMemo<number | null>(() => {
    const ids = ledTeams.map((t) => Number(t.id));
    if (match.participant1Id != null && ids.includes(Number(match.participant1Id)))
      return Number(match.participant1Id);
    if (match.participant2Id != null && ids.includes(Number(match.participant2Id)))
      return Number(match.participant2Id);
    return null;
  }, [ledTeams, match.participant1Id, match.participant2Id]);

  // ── Line-up (per match) ─────────────────────────────────────────────────
  const [pickerOpen, setPickerOpen] = useState(false);
  const [lineupSel, setLineupSel] = useState<number[] | null>(null);
  const lineupQuery = useQuery<LineupResponse>({
    queryKey: ["match-lineup", myTeamId, match.id],
    queryFn: async () => {
      const res = await fetch(apiUrl(`/api/teams/${myTeamId}/matches/${match.id}/lineup`), {
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to load the line-up");
      return res.json();
    },
    enabled: myTeamId != null,
  });
  const lineupLimit = lineupQuery.data?.limit ?? null;
  const lineupSquad = lineupQuery.data?.squad ?? [];
  const selectedLineup = lineupSel ?? lineupQuery.data?.lineup ?? [];
  const hasLineup = selectedLineup.length > 0;

  function toggleLineup(id: number) {
    setLineupSel((prev) => {
      const cur = prev ?? lineupQuery.data?.lineup ?? [];
      return cur.includes(id)
        ? cur.filter((x) => x !== id)
        : lineupLimit != null && cur.length >= lineupLimit
          ? cur
          : [...cur, id];
    });
  }

  const saveLineup = useMutation({
    mutationFn: async () => {
      const res = await fetch(apiUrl(`/api/teams/${myTeamId}/matches/${match.id}/lineup`), {
        method: "PUT",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ playerIds: selectedLineup }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error((data as { error?: string })?.error ?? "Could not save the line-up");
      return data;
    },
    onSuccess: () => {
      toast({ title: "Line-up saved", description: "These players will play this match." });
      setPickerOpen(false);
      qc.invalidateQueries({ queryKey: ["match-lineup", myTeamId, match.id] });
    },
    onError: (err: Error) =>
      toast({ title: "Could not save", description: err.message, variant: "destructive" }),
  });

  // ── Player-vs-player matchups ───────────────────────────────────────────
  const gamesQuery = useQuery<PlayerGameRow[]>({
    queryKey: ["match-player-games", match.id],
    queryFn: async () => {
      const res = await fetch(apiUrl(`/api/matches/${match.id}/player-games`));
      if (!res.ok) return [];
      return res.json();
    },
  });
  const games = gamesQuery.data ?? [];
  const playedGames = games.filter((g) => g.homeScore != null && g.awayScore != null);
  const homeWins = playedGames.filter((g) => Number(g.homeScore) > Number(g.awayScore)).length;
  const awayWins = playedGames.filter((g) => Number(g.awayScore) > Number(g.homeScore)).length;
  const [openGameId, setOpenGameId] = useState<number | null>(null);

  // ── Match Report & MVP ──────────────────────────────────────────────────
  const [reportOpen, setReportOpen] = useState(false);
  const report = useMemo<MatchResultData | null>(() => {
    if (match.participant1Score == null || match.participant2Score == null) return null;
    const built = buildMatchResultData({
      fixture: {
        tournamentName: match.tournamentName,
        roundName: match.roundName,
        round: match.round,
        participant1Id: match.participant1Id,
        participant1Name: match.participant1Name,
        participant1Score: match.participant1Score,
        participant2Id: match.participant2Id,
        participant2Name: match.participant2Name,
        participant2Score: match.participant2Score,
        manOfTheMatchId: match.manOfTheMatchId,
        manOfTheMatchName: match.manOfTheMatchName,
      },
      playerGames: games as any[],
      teamLogoMap: new Map(
        allTeams.map((t) => {
          const raw = (t.logoUrl ?? null) as string | null;
          return [Number(t.id), raw ? storageUrl(raw) ?? null : null] as [number, string | null];
        }),
      ),
      playerAvatarMap: new Map(),
      matchNumber: match.id,
      deriveMotmWhenMissing: true,
    });
    return built ? { ...built, verified: done } : null;
  }, [match, games, allTeams, done]);

  // ── Go Live (screen-share broadcast) ────────────────────────────────────
  const [liveHandle, setLiveHandle] = useState<PublishHandle | null>(null);
  const [liveStatus, setLiveStatus] = useState<"idle" | "starting" | "live" | "error">("idle");
  const [liveError, setLiveError] = useState<string | null>(null);
  const [viewerCount, setViewerCount] = useState(0);
  const liveHandleRef = useRef<PublishHandle | null>(null);
  liveHandleRef.current = liveHandle;

  // Close any open broadcast when the dialog unmounts.
  useEffect(
    () => () => {
      liveHandleRef.current?.close();
    },
    [],
  );

  const broadcastsQuery = useQuery({
    queryKey: ["live-broadcasts"],
    queryFn: fetchLiveBroadcasts,
    refetchInterval: 10_000,
  });
  const broadcast = (broadcastsQuery.data ?? []).find((b) => b.matchId === match.id) ?? null;

  function endBroadcast() {
    liveHandleRef.current?.close();
    setLiveHandle(null);
    setLiveStatus("idle");
    setLiveError(null);
    setViewerCount(0);
    qc.invalidateQueries({ queryKey: ["clan-tournament-matches"] });
    qc.invalidateQueries({ queryKey: ["live-broadcasts"] });
  }

  async function goLive() {
    if (liveStatus === "starting" || liveHandleRef.current) return;
    setLiveError(null);

    if (typeof window !== "undefined" && !window.isSecureContext) {
      setLiveStatus("error");
      setLiveError(
        `Live features are blocked on plain HTTP. Open https://${window.location.host}${window.location.pathname} instead and accept the certificate warning.`,
      );
      return;
    }
    if (!isScreenShareSupported()) {
      setLiveStatus("error");
      setLiveError(
        "Screen sharing is not available in this browser. Go live from a desktop PC using Chrome, Edge or Firefox.",
      );
      return;
    }
    setLiveStatus("starting");
    let stream: MediaStream | null = null;
    try {
      stream = await requestScreenStream(true);
    } catch (err) {
      setLiveStatus("error");
      const name = err instanceof DOMException ? err.name : "";
      setLiveError(
        name === "NotAllowedError"
          ? "Screen sharing was blocked. Click Go Live again and press Allow."
          : "Could not start screen sharing on this device.",
      );
      return;
    }
    if (!stream) return;
    try {
      const { id } = await startBroadcast(match.id);
      const handle = publishScreen(id, stream, (count) => setViewerCount(count));
      setLiveHandle(handle);
      setLiveStatus("live");
      stream.getVideoTracks()[0]?.addEventListener("ended", () => endBroadcast());
      qc.invalidateQueries({ queryKey: ["clan-tournament-matches"] });
      qc.invalidateQueries({ queryKey: ["live-broadcasts"] });
    } catch (e) {
      stream.getTracks().forEach((t) => t.stop());
      setLiveStatus("error");
      setLiveError(e instanceof Error ? e.message : "Could not start the broadcast");
    }
  }

  // ── Presentation helpers ────────────────────────────────────────────────
  const whenLabel = (() => {
    if (!match.scheduledAt) return "TBC";
    const parsed = new Date(match.scheduledAt);
    if (Number.isNaN(parsed.getTime())) return match.scheduledAt;
    return parsed.toLocaleString(undefined, {
      weekday: "short",
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
  })();

  const statusChip = done
    ? { label: "Full time", color: clanTheme.muted }
    : live
      ? { label: "Live", color: clanTheme.loss }
      : { label: "Scheduled", color: clanTheme.accentAlt };

  // ── "Download PNG" — the whole match centre as a branded poster: the tournament ·
  // round header, the team-vs-team scoreboard, the line-up, the opened Match
  // Report & MVP card and every player-vs-player matchup. The dialog body is a
  // max-height scroll box, so the capture unclips it to export the full content.
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [downloading, setDownloading] = useState(false);

  async function downloadMatchCentre() {
    const node = contentRef.current;
    if (!node || downloading) return;
    setDownloading(true);
    try {
      await exportPosterPng(node, {
        filename: `waryaa-clan-match-${match.homeName}-vs-${match.awayName}-${match.id}`,
        title: `${match.homeName} vs ${match.awayName}`,
        subtitle: `${match.tournamentName} · ${roundLabel(match)}`,
        theme: "clan",
        unclip: true,
      });
    } finally {
      setDownloading(false);
    }
  }

  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-2xl gap-0 overflow-hidden p-0">
        <div ref={contentRef} className="max-h-[92vh] overflow-y-auto">
          {/* ── Header ── */}
          <div className="border-b px-5 py-4" style={{ borderColor: clanTheme.border }}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p
                className="text-[10px] font-bold uppercase tracking-[0.16em]"
                style={{ color: clanTheme.muted }}
              >
                {match.tournamentName}
                {roundLabel(match) ? ` · ${roundLabel(match)}` : ""}
              </p>
              <span
                className="flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[9px] font-black uppercase tracking-[0.14em]"
                style={{
                  color: statusChip.color,
                  borderColor: `${statusChip.color}55`,
                  background: `${statusChip.color}14`,
                }}
              >
                {live && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />}
                {statusChip.label}
              </span>
            </div>

            <div className="mt-3 grid grid-cols-[1fr_auto_1fr] items-center gap-3">
              <div className="flex min-w-0 flex-col items-center gap-1.5">
                <ClanBadge
                  name={match.homeName}
                  tag=""
                  logoUrl={crestOf(match.participant1Id)}
                  size={44}
                />
                <span className="max-w-full truncate text-sm font-black text-white">
                  {match.homeName}
                </span>
              </div>
              <div className="text-center">
                <span className="font-mono text-2xl font-black tabular-nums text-white">
                  {match.participant1Score != null && match.participant2Score != null
                    ? `${match.participant1Score} : ${match.participant2Score}`
                    : "vs"}
                </span>
                <p
                  className="mt-1 flex items-center justify-center gap-1 text-[10px]"
                  style={{ color: clanTheme.muted }}
                >
                  <CalendarDays className="h-3 w-3" /> {whenLabel}
                </p>
              </div>
              <div className="flex min-w-0 flex-col items-center gap-1.5">
                <ClanBadge
                  name={match.awayName}
                  tag=""
                  logoUrl={crestOf(match.participant2Id)}
                  size={44}
                />
                <span className="max-w-full truncate text-sm font-black text-white">
                  {match.awayName}
                </span>
              </div>
            </div>

            {match.manOfTheMatchName && (
              <div
                className="mt-3 flex items-center justify-center gap-1.5 rounded-lg border px-3 py-1.5 text-[11px] font-black"
                style={{
                  borderColor: `${clanTheme.gold}55`,
                  background: `${clanTheme.gold}14`,
                  color: clanTheme.gold,
                }}
              >
                <Star className="h-3.5 w-3.5 fill-current" /> Man of the Match:{" "}
                {match.manOfTheMatchName}
              </div>
            )}
          </div>

          {/* ── Actions: Go Live · Watch · Match Report & MVP ── */}
          <div
            className="flex flex-wrap items-center gap-2 border-b px-5 py-3"
            style={{ borderColor: clanTheme.border }}
          >
            {canShareScreen && !done && liveStatus !== "live" && (
              <button
                onClick={goLive}
                disabled={liveStatus === "starting"}
                className="inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-[10px] font-black uppercase tracking-wider transition-colors disabled:opacity-60"
                style={{
                  color: clanTheme.gold,
                  borderColor: `${clanTheme.gold}55`,
                  background: `${clanTheme.gold}14`,
                }}
              >
                {liveStatus === "starting" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Radio className="h-3.5 w-3.5" />
                )}
                Go Live
              </button>
            )}
            {liveStatus === "live" && (
              <button
                onClick={endBroadcast}
                className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[10px] font-black uppercase tracking-wider text-white"
                style={{ background: clanTheme.loss }}
              >
                <X className="h-3.5 w-3.5" /> Close Live · {viewerCount} watching
              </button>
            )}
            {live && broadcast && (
              <Link href={`/live/${broadcast.id}`}>
                <span
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1.5 text-[10px] font-black uppercase tracking-wider"
                  style={{
                    color: clanTheme.accent,
                    borderColor: `${clanTheme.accent}55`,
                    background: `${clanTheme.accent}14`,
                  }}
                >
                  <MonitorPlay className="h-3.5 w-3.5" /> Watch Live
                </span>
              </Link>
            )}

            {match.participant1Score != null && match.participant2Score != null && (
              <button
                onClick={() => setReportOpen((o) => !o)}
                className="inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-[10px] font-black uppercase tracking-wider transition-colors"
                style={{
                  color: reportOpen ? "#fff" : clanTheme.accentWarm,
                  borderColor: `${clanTheme.accentWarm}55`,
                  background: reportOpen ? clanTheme.accentWarm : `${clanTheme.accentWarm}14`,
                }}
              >
                <Crown className="h-3.5 w-3.5" /> {reportOpen ? "Hide Report" : "Match Report & MVP"}
              </button>
            )}

            <PngDownloadButton onDownload={downloadMatchCentre} downloading={downloading} />
          </div>

          {liveError && (
            <p className="px-5 py-2 text-[11px] font-bold" style={{ color: clanTheme.loss }}>
              {liveError}
            </p>
          )}

          {/* ── Line-up (President / Coach of a participating clan) ── */}
          {myTeamId != null && (
            <div className="border-b px-5 py-4" style={{ borderColor: clanTheme.border }}>
              <p
                className="flex items-center gap-1.5 text-[10px] font-black uppercase tracking-[0.16em]"
                style={{ color: clanTheme.muted }}
              >
                <Users className="h-3.5 w-3.5" /> Your match line-up
              </p>

              {hasLineup ? (
                <div className="mt-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    {selectedLineup.map((pid) => {
                      const p = lineupSquad.find((s) => s.id === pid);
                      const name = p?.name ?? `Player ${pid}`;
                      return (
                        <span
                          key={pid}
                          className="flex items-center gap-1.5 rounded-full border px-2 py-1 text-[11px] font-bold text-white"
                          style={{ borderColor: clanTheme.border, background: "rgba(148,163,255,0.08)" }}
                        >
                          {p?.avatarUrl ? (
                            <img src={p.avatarUrl} alt="" className="h-5 w-5 rounded-full object-cover" />
                          ) : (
                            <span
                              className="flex h-5 w-5 items-center justify-center rounded-full text-[9px] font-black"
                              style={{ background: clanTheme.cardAlt, color: clanTheme.muted }}
                            >
                              {name.charAt(0).toUpperCase()}
                            </span>
                          )}
                          {name}
                        </span>
                      );
                    })}
                  </div>
                  {!done && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="mt-2.5 gap-1.5 text-[11px] font-bold"
                      onClick={() => {
                        setLineupSel(null);
                        setPickerOpen((o) => !o);
                      }}
                    >
                      <Pencil className="h-3 w-3" /> {pickerOpen ? "Close" : "Edit Line-up"}
                    </Button>
                  )}
                </div>
              ) : (
                <div
                  className="mt-2.5 flex flex-col items-center gap-2.5 rounded-xl border border-dashed px-4 py-5 text-center"
                  style={{ borderColor: clanTheme.borderStrong }}
                >
                  <UserPlus className="h-7 w-7" style={{ color: clanTheme.muted }} />
                  <p className="text-xs font-bold text-white">No players added to your line-up yet</p>
                  <p className="text-[11px]" style={{ color: clanTheme.muted }}>
                    Pick who will play this match (player vs player)
                    {lineupLimit ? ` — up to ${lineupLimit} players` : ""}.
                  </p>
                  {!done && (
                    <button
                      onClick={() => {
                        setLineupSel(null);
                        setPickerOpen((o) => !o);
                      }}
                      className="inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-[11px] font-black uppercase tracking-wider text-white shadow-lg transition-transform hover:scale-[1.03]"
                      style={{ background: clanGradient.brand }}
                    >
                      <UserPlus className="h-3.5 w-3.5" /> Add Your Lineup
                    </button>
                  )}
                </div>
              )}

              {pickerOpen && !done && (
                <div className="mt-3 space-y-2.5">
                  <p className="text-[11px]" style={{ color: clanTheme.muted }}>
                    Pick up to {lineupLimit ?? "any number of"} player(s) who will play this match. The
                    administrator pairs them against the other clan's players.
                  </p>
                  <div
                    className="max-h-56 overflow-y-auto rounded-lg border"
                    style={{ borderColor: clanTheme.border }}
                  >
                    {lineupQuery.isLoading ? (
                      <p className="flex items-center gap-2 p-4 text-xs" style={{ color: clanTheme.muted }}>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading your squad…
                      </p>
                    ) : lineupSquad.length === 0 ? (
                      <p className="p-4 text-center text-xs" style={{ color: clanTheme.muted }}>
                        No players in your squad.
                      </p>
                    ) : (
                      lineupSquad.map((p) => {
                        const checked = selectedLineup.includes(p.id);
                        const atLimit = lineupLimit != null && selectedLineup.length >= lineupLimit;
                        return (
                          <button
                            key={p.id}
                            type="button"
                            onClick={() => toggleLineup(p.id)}
                            disabled={!checked && atLimit}
                            className={`flex w-full items-center gap-2.5 border-b px-3 py-2 text-left transition-colors last:border-0 ${
                              checked ? "bg-white/5" : "hover:bg-white/5"
                            } ${!checked && atLimit ? "cursor-not-allowed opacity-40" : ""}`}
                            style={{ borderColor: clanTheme.border }}
                          >
                            {p.avatarUrl ? (
                              <img
                                src={p.avatarUrl}
                                alt=""
                                className="h-6 w-6 shrink-0 rounded-full object-cover"
                              />
                            ) : (
                              <span
                                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[9px] font-black"
                                style={{ background: clanTheme.cardAlt, color: clanTheme.muted }}
                              >
                                {(p.name ?? "?").charAt(0).toUpperCase()}
                              </span>
                            )}
                            <span className="flex-1 truncate text-xs font-bold text-white">{p.name}</span>
                            {checked ? (
                              <Check className="h-3.5 w-3.5 shrink-0" style={{ color: clanTheme.accent }} />
                            ) : (
                              <span
                                className="h-3.5 w-3.5 shrink-0 rounded border"
                                style={{ borderColor: clanTheme.borderStrong }}
                              />
                            )}
                          </button>
                        );
                      })
                    )}
                  </div>
                  <Button
                    size="sm"
                    className="gap-1.5 text-[11px] font-bold"
                    disabled={saveLineup.isPending || selectedLineup.length === 0}
                    onClick={() => saveLineup.mutate()}
                  >
                    {saveLineup.isPending ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Check className="h-3 w-3" />
                    )}
                    Save Line-up
                  </Button>
                </div>
              )}
            </div>
          )}

          {/* ── Match Report & MVP ── */}
          {reportOpen && (
            <div className="border-b px-5 py-4" style={{ borderColor: clanTheme.border }}>
              {report ? (
                <MatchResultMOTM data={report} />
              ) : (
                <p className="text-[11px]" style={{ color: clanTheme.muted }}>
                  No match report available for this fixture yet.
                </p>
              )}
            </div>
          )}

          {/* ── Player-vs-player matchups ── */}
          <div className="px-5 py-4">
            <div className="mb-2 flex items-center justify-between gap-2">
              <p
                className="flex items-center gap-1.5 text-[10px] font-black uppercase tracking-[0.16em]"
                style={{ color: clanTheme.accent }}
              >
                <Swords className="h-3.5 w-3.5" /> Player Matchups
              </p>
              {playedGames.length > 0 && (
                <span className="text-[10px] font-bold tabular-nums" style={{ color: clanTheme.muted }}>
                  {match.homeName} {homeWins}–{awayWins} {match.awayName}
                </span>
              )}
            </div>

            {gamesQuery.isLoading ? (
              <p className="flex items-center gap-2 py-4 text-xs" style={{ color: clanTheme.muted }}>
                <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading matchups…
              </p>
            ) : games.length === 0 ? (
              <div className="py-6 text-center">
                <Swords className="mx-auto mb-2 h-7 w-7 opacity-30" style={{ color: clanTheme.muted }} />
                <p className="text-xs font-bold" style={{ color: clanTheme.muted }}>
                  No player matchups recorded yet
                </p>
                <p className="mt-0.5 text-[10px]" style={{ color: clanTheme.muted }}>
                  The administrator pairs the two clans' line-ups by hand.
                </p>
              </div>
            ) : (
              <div className="space-y-1.5">
                {games.map((g) => {
                  const gid = Number(g.id);
                  const open = openGameId === gid;
                  const finished = g.homeScore != null && g.awayScore != null;
                  const homeWin = finished && Number(g.homeScore) > Number(g.awayScore);
                  const awayWin = finished && Number(g.awayScore) > Number(g.homeScore);
                  const isMotm = (id: number | null | undefined) =>
                    match.manOfTheMatchId != null &&
                    id != null &&
                    Number(id) === Number(match.manOfTheMatchId);
                  return (
                    <div
                      key={gid}
                      className="overflow-hidden rounded-xl border"
                      style={{ borderColor: clanTheme.border, background: "rgba(148,163,255,0.04)" }}
                    >
                      <button
                        type="button"
                        onClick={() => setOpenGameId(open ? null : gid)}
                        className="flex w-full items-center gap-2 px-3 py-2.5 text-left transition-colors hover:bg-white/5"
                      >
                        <span className="flex min-w-0 flex-1 items-center justify-end gap-1.5 text-right">
                          <span
                            className="min-w-0 truncate text-xs font-bold"
                            style={{ color: homeWin ? "#fff" : clanTheme.muted }}
                          >
                            {g.homePlayerName ?? "TBD"}
                          </span>
                          {isMotm(g.homePlayerId) && (
                            <Star className="h-3 w-3 shrink-0 fill-current" style={{ color: clanTheme.gold }} />
                          )}
                        </span>
                        <span
                          className="shrink-0 rounded-md border px-2 py-0.5 font-mono text-xs font-black tabular-nums text-white"
                          style={{ borderColor: clanTheme.border, background: clanTheme.cardAlt }}
                        >
                          {finished ? `${g.homeScore} : ${g.awayScore}` : "vs"}
                        </span>
                        <span className="flex min-w-0 flex-1 items-center gap-1.5">
                          {isMotm(g.awayPlayerId) && (
                            <Star className="h-3 w-3 shrink-0 fill-current" style={{ color: clanTheme.gold }} />
                          )}
                          <span
                            className="min-w-0 truncate text-xs font-bold"
                            style={{ color: awayWin ? "#fff" : clanTheme.muted }}
                          >
                            {g.awayPlayerName ?? "TBD"}
                          </span>
                        </span>
                      </button>

                      {open && (
                        <div className="border-t px-3 py-2" style={{ borderColor: clanTheme.border }}>
                          <div
                            className="mb-2 flex items-center justify-between gap-2 text-[10px]"
                            style={{ color: clanTheme.muted }}
                          >
                            <span>{match.homeName}</span>
                            <span>vs</span>
                            <span>{match.awayName}</span>
                          </div>
                          {/* Upload result belongs to the exact matchup. */}
                          <ResultSubmission
                            playerGame={{
                              id: gid,
                              status: String(g.status ?? "scheduled"),
                              homePlayerId: g.homePlayerId != null ? Number(g.homePlayerId) : null,
                              awayPlayerId: g.awayPlayerId != null ? Number(g.awayPlayerId) : null,
                              homePlayerName: g.homePlayerName ?? null,
                              awayPlayerName: g.awayPlayerName ?? null,
                            }}
                            userId={user?.id ?? null}
                            isAdmin={isAdmin}
                          />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export default ClanMatchDialog;
