/**
 * FixturesPanel — the Fixtures tab.
 *
 * Lists every clan fixture for the selected scope grouped by ROUND — "Round 1",
 * "Round 2", … (named stages such as "Group A" or "Quarter Finals" keep their
 * own label). Every row opens the clan match centre dialog, which carries the
 * clan system: line-up ("Add Your Lineup" for the President/Coach), Go Live,
 * Match Report & MVP and the per-matchup result upload.
 *
 * Data comes from GET /api/tournaments/:id/matches; for team-format tournaments
 * `participant1Name`/`participant2Name` hold the clan names.
 */
import { useRef, useState } from "react";
import { CalendarDays, ChevronRight, Radio } from "lucide-react";
import { PngDownloadButton } from "@/components/png-download-button";
import { exportPosterPng } from "@/lib/poster-export";
import { usePngExport } from "@/lib/use-png-export";
import { ClanBadge } from "./ClanBadge";
import { clanCard, clanGradient, clanTheme } from "./theme";

export interface FixtureMatch {
  id: number;
  tournamentId: number | null;
  /** "team" for clan tournaments, "solo" for player tournaments. */
  tournamentType: string | null;
  tournamentName: string;
  round: number;
  roundName: string | null;
  /** "live" | "completed" | "scheduled" | … (free-form from the API). */
  status: string;
  homeName: string;
  homeScore: number | null;
  awayName: string;
  awayScore: number | null;
  /** API-side aliases of home/away (same values, used by the match centre). */
  participant1Name: string | null;
  participant2Name: string | null;
  participant1Score: number | null;
  participant2Score: number | null;
  /** Clan ids when tournamentType === "team", player ids when "solo". */
  participant1Id: number | null;
  participant2Id: number | null;
  winnerId: number | null;
  manOfTheMatchId: number | null;
  manOfTheMatchName: string | null;
  /** Free-text column in the DB, so it may be a date string or plain text. */
  scheduledAt: string | null;
  streamUrl: string | null;
}

/** Clan tag/crest indexed by clan name, used to render the fixture badges. */
export interface ClanLookupEntry {
  tag: string;
  logoUrl: string | null;
}

/** Round label: named stages keep their name, everything else is "Round N". */
export function roundLabel(m: Pick<FixtureMatch, "round" | "roundName">): string {
  if (m.roundName && m.roundName.trim()) return m.roundName.trim();
  return `Round ${m.round ?? 1}`;
}

interface FixturesPanelProps {
  matches: FixtureMatch[];
  clanIndex: Record<string, ClanLookupEntry>;
  isLoading: boolean;
  title: string;
  /** Opens the match centre dialog for a fixture row. */
  onSelectMatch?: (match: FixtureMatch) => void;
}

/** Display priority inside a round: live first, then scheduled, then finished. */
function statusPriority(status: string): number {
  const value = status.toLowerCase();
  if (value === "live") return 0;
  if (value === "completed" || value === "finished") return 2;
  return 1;
}

function formatWhen(value: string | null): string {
  if (!value) return "TBC";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString(undefined, {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function FixtureRow({
  match,
  clanIndex,
  onSelect,
  downloading = false,
  onDownload,
}: {
  match: FixtureMatch;
  clanIndex: Record<string, ClanLookupEntry>;
  onSelect?: (match: FixtureMatch) => void;
  /** True while this row's PNG is being rendered. */
  downloading?: boolean;
  /** Downloads this team-vs-team row as a PNG (the row hands over its own node). */
  onDownload?: (node: HTMLElement | null) => void;
}) {
  const rowRef = useRef<HTMLDivElement | null>(null);
  const value = match.status.toLowerCase();
  const isLive = value === "live";
  const isFinished = value === "completed" || value === "finished";
  const home = clanIndex[match.homeName] ?? { tag: "", logoUrl: null };
  const away = clanIndex[match.awayName] ?? { tag: "", logoUrl: null };
  const played = isLive || isFinished;
  const homeWon = match.winnerId != null && match.winnerId === match.participant1Id;
  const awayWon = match.winnerId != null && match.winnerId === match.participant2Id;
  const statusColor = isLive ? clanTheme.loss : isFinished ? clanTheme.muted : clanTheme.accentAlt;
  const clickable = onSelect != null;

  return (
    <div
      ref={rowRef}
      role={clickable ? "button" : undefined}
      tabIndex={clickable ? 0 : undefined}
      onClick={clickable ? () => onSelect(match) : undefined}
      onKeyDown={
        clickable
          ? (e) => {
              if (e.key !== "Enter" && e.key !== " ") return;
              e.preventDefault();
              onSelect(match);
            }
          : undefined
      }
      className={`clan-row grid grid-cols-[1fr_auto_1fr_auto] items-center gap-3 border-t px-3 py-2.5 ${
        clickable ? "cursor-pointer transition-colors hover:bg-white/[0.04]" : ""
      }`}
      style={{ borderColor: clanTheme.border }}
      data-testid={`fixture-row-${match.id}`}
    >
      <div className="flex min-w-0 items-center justify-end gap-2 text-right">
        <span
          className="truncate text-[13px] font-semibold text-white"
          title={match.homeName}
          style={homeWon ? { color: clanTheme.gold } : undefined}
        >
          {match.homeName}
        </span>
        <ClanBadge name={match.homeName} tag={home.tag} logoUrl={home.logoUrl} size={24} />
      </div>

      <div className="flex min-w-[92px] flex-col items-center">
        <span className="text-[13px] font-black tabular-nums text-white">
          {played ? `${match.homeScore ?? 0} : ${match.awayScore ?? 0}` : "vs"}
        </span>
        <span
          className="mt-0.5 flex items-center gap-1 whitespace-nowrap text-[9px] font-bold uppercase tracking-wide"
          style={{ color: statusColor }}
        >
          {isLive && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />}
          {isLive ? "Live" : formatWhen(match.scheduledAt)}
        </span>
      </div>

      <div className="flex min-w-0 items-center gap-2">
        <ClanBadge name={match.awayName} tag={away.tag} logoUrl={away.logoUrl} size={24} />
        <span
          className="truncate text-[13px] font-semibold text-white"
          title={match.awayName}
          style={awayWon ? { color: clanTheme.gold } : undefined}
        >
          {match.awayName}
        </span>
      </div>

      <div className="flex items-center gap-1">
        {/* The download control swallows the click so it never opens the match centre. */}
        {onDownload && (
          <span onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
            <PngDownloadButton
              variant="icon"
              downloading={downloading}
              onDownload={() => onDownload(rowRef.current)}
            />
          </span>
        )}
        {clickable && (
          <ChevronRight className="h-3.5 w-3.5 shrink-0" style={{ color: clanTheme.muted }} />
        )}
      </div>
    </div>
  );
}

export function FixturesPanel({
  matches,
  clanIndex,
  isLoading,
  title,
  onSelectMatch,
}: FixturesPanelProps) {
  /** Group the fixtures by round, in ascending round order. */
  const rounds = (() => {
    const map = new Map<string, { label: string; sortRound: number; rows: FixtureMatch[] }>();
    for (const m of matches) {
      const label = roundLabel(m);
      if (!map.has(label)) {
        map.set(label, { label, sortRound: m.round ?? 1, rows: [] });
      }
      map.get(label)!.rows.push(m);
    }
    const list = Array.from(map.values());
    list.sort((a, b) => a.sortRound - b.sortRound || a.label.localeCompare(b.label));
    for (const group of list) {
      group.rows.sort(
        (a, b) =>
          statusPriority(a.status) - statusPriority(b.status) ||
          (a.scheduledAt ?? "").localeCompare(b.scheduledAt ?? "") ||
          a.id - b.id,
      );
    }
    return list;
  })();

  // ── Per-round & per-fixture "Download PNG" ──────────────────────────────────
  const roundRefs = useRef(new Map<string, HTMLElement>());
  const [busyKey, setBusyKey] = useState<string | null>(null);

  /** Capture one part (a round group or a single team-vs-team row) as a poster. */
  async function downloadPart(
    key: string,
    node: HTMLElement | null,
    part: { title: string; subtitle?: string; filename: string },
  ) {
    if (!node || busyKey) return;
    setBusyKey(key);
    try {
      await exportPosterPng(node, { ...part, theme: "clan" });
    } finally {
      setBusyKey(null);
    }
  }

  // "Download PNG" — render the fixtures list inside a branded poster.
  const { ref: exportRef, downloading, exportPng } = usePngExport<HTMLElement>({
    filename: `waryaa-${title}`,
    title: "Clan Fixtures",
    subtitle: title.split(" — ")[1] || undefined,
    theme: "clan",
  });

  return (
    <section ref={exportRef} className={clanCard}>
      <header
        className="flex items-center gap-2.5 border-b px-4 py-3"
        style={{ borderColor: clanTheme.border }}
      >
        <span
          aria-hidden
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg"
          style={{ background: clanGradient.brand, boxShadow: "0 0 18px -4px rgba(168,85,247,0.85)" }}
        >
          <CalendarDays className="h-4 w-4 text-white" />
        </span>
        <h2 className="truncate text-sm font-bold uppercase tracking-[0.12em] text-white">{title}</h2>
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <span className="clan-chip px-2.5 py-1 text-[10px]" style={{ color: clanTheme.muted }}>
            {matches.length} {matches.length === 1 ? "match" : "matches"}
          </span>
          <PngDownloadButton onDownload={exportPng} downloading={downloading} />
        </div>
      </header>

      {rounds.map((group) => (
        <div
          key={group.label}
          ref={(el) => {
            if (el) roundRefs.current.set(group.label, el);
            else roundRefs.current.delete(group.label);
          }}
        >
          <div
            className="flex items-center gap-2 px-4 py-2"
            style={{
              background: "linear-gradient(90deg, rgba(148,163,255,0.11), rgba(148,163,255,0.02))",
            }}
          >
            <span
              className="text-[10px] font-black uppercase tracking-[0.14em]"
              style={{ color: clanTheme.accent }}
            >
              {group.label}
            </span>
            <span className="h-px flex-1" style={{ background: clanTheme.border }} />
            <span className="text-[10px] tabular-nums" style={{ color: clanTheme.muted }}>
              {group.rows.length}
            </span>
            <PngDownloadButton
              downloading={busyKey === `round:${group.label}`}
              onDownload={() =>
                downloadPart(`round:${group.label}`, roundRefs.current.get(group.label) ?? null, {
                  title: group.label,
                  subtitle: `Clan Fixtures · ${title.split(" — ")[1] || "All rounds"}`,
                  filename: `waryaa-${title}-${group.label}`,
                })
              }
            />
          </div>

          {group.rows.map((match) => (
            <FixtureRow
              key={match.id}
              match={match}
              clanIndex={clanIndex}
              onSelect={onSelectMatch}
              downloading={busyKey === `match:${match.id}`}
              onDownload={(node) =>
                downloadPart(`match:${match.id}`, node, {
                  title: `${match.homeName} vs ${match.awayName}`,
                  subtitle: `${match.tournamentName} · ${roundLabel(match)}`,
                  filename: `waryaa-fixture-${match.homeName}-vs-${match.awayName}-${match.id}`,
                })
              }
            />
          ))}
        </div>
      ))}

      {matches.length > 0 && (
        <div
          className="flex items-center gap-2 border-t px-4 py-2 text-[10px] font-bold uppercase tracking-wide"
          style={{ borderColor: clanTheme.border, color: clanTheme.muted }}
        >
          <Radio
            className={`h-3 w-3 ${matches.some((m) => m.status.toLowerCase() === "live") ? "animate-pulse" : ""}`}
            style={{ color: clanTheme.accent }}
          />
          Tap a match to open the match centre — line-up, live stream, report & results
        </div>
      )}

      {matches.length === 0 && (
        <p className="px-4 py-10 text-center text-xs" style={{ color: clanTheme.muted }}>
          {isLoading
            ? "Loading fixtures…"
            : "No live, finished or scheduled clan fixtures for this selection."}
        </p>
      )}
    </section>
  );
}

export default FixturesPanel;
