/**
 * TeamOfTheWeek — the premium esports "Team of the Week": the automatically
 * selected best XI of the current tournament week on a floodlit stadium pitch.
 *
 * The eleven come straight from GET /api/clan-tournament/top-players: the
 * highest-ranked players of the selected round, ranked by their real tournament
 * statistics (goals, assists, results and the derived performance rating). Rank
 * #1 plays RW, #2 ST, #3 LW, #4-#6 CM, #7 RB, #8/#9 CB, #10 LB and #11 GK.
 *
 * Pitch rows are derived from each player's slot, so a week with fewer than
 * eleven results simply shows the players it earned — there are never
 * placeholder or hardcoded names.
 */
import { ChevronLeft, ChevronRight, Gamepad2, Star } from "lucide-react";
import { PngDownloadButton } from "@/components/png-download-button";
import { useTotwPosterExport } from "@/lib/use-png-export";
import { PITCH_ROW_OF, type ClanWeekOption, type PitchPlayer } from "./types";

/** Design tokens for the premium esports look. */
const TOTW = {
  bg: "#050B24",
  surface: "#0B1433",
  card: "#101A3D",
  cyan: "#00D9FF",
  purple: "#8B35FF",
  magenta: "#E52BFF",
  pitch: "#006B35",
  pitchHi: "#00924B",
  gold: "#FFB800",
  text: "#FFFFFF",
  muted: "#A7B4D0",
} as const;

/** The real Waryaa Gaming logo asset shipped with the project. */
const WG_LOGO_SRC = `${import.meta.env.BASE_URL}waryaalogo-removebg-preview.png`;

interface TeamOfTheWeekProps {
  players: PitchPlayer[];
  /** Selected week label, e.g. "Round 3". */
  label: string | null;
  /** True once every fixture in the selected week is completed. */
  isComplete: boolean;
  /** Weeks that carry statistics, oldest → newest. */
  weeks: ClanWeekOption[];
  activeRound: number | null;
  onRoundChange: (round: number) => void;
  isLoading: boolean;
}

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");
}

/** White pitch markings: touchline frame, halfway line, centre circle, penalty
 *  areas, six-yard boxes and penalty spots — over the striped grass. */
function PitchMarkings() {
  const line = "1.5px solid rgba(255, 255, 255, 0.6)";
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0">
      {/* touchline frame */}
      <div className="absolute inset-2 rounded-md" style={{ border: "2px solid rgba(255, 255, 255, 0.5)" }} />
      {/* halfway line + centre circle + spot */}
      <div className="absolute inset-x-2 top-1/2" style={{ borderTop: line }} />
      <div
        className="absolute left-1/2 top-1/2 h-20 w-20 -translate-x-1/2 -translate-y-1/2 rounded-full sm:h-24 sm:w-24"
        style={{ border: line }}
      />
      <div className="absolute left-1/2 top-1/2 h-1.5 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white/80" />
      {/* top penalty area + six-yard box */}
      <div
        className="absolute left-1/2 top-2 h-[13%] w-[58%] -translate-x-1/2 border-x border-b"
        style={{ borderColor: "rgba(255, 255, 255, 0.6)" }}
      />
      <div
        className="absolute left-1/2 top-2 h-[6%] w-[28%] -translate-x-1/2 border-x border-b"
        style={{ borderColor: "rgba(255, 255, 255, 0.6)" }}
      />
      {/* bottom penalty area + six-yard box */}
      <div
        className="absolute bottom-2 left-1/2 h-[13%] w-[58%] -translate-x-1/2 border-x border-t"
        style={{ borderColor: "rgba(255, 255, 255, 0.6)" }}
      />
      <div
        className="absolute bottom-2 left-1/2 h-[6%] w-[28%] -translate-x-1/2 border-x border-t"
        style={{ borderColor: "rgba(255, 255, 255, 0.6)" }}
      />
      {/* penalty spots */}
      <div className="absolute left-1/2 top-[15%] h-1 w-1 -translate-x-1/2 rounded-full bg-white/70" />
      <div className="absolute bottom-[15%] left-1/2 h-1 w-1 -translate-x-1/2 rounded-full bg-white/70" />
    </div>
  );
}

/** Scoped keyframes + interaction styles for this section only. */
const TOTW_STYLE_CSS = `
  @keyframes totwBorderFlow { 0%, 100% { background-position: 0% 50%; } 50% { background-position: 100% 50%; } }
  @keyframes totwGlowPulse {
    0%, 100% { box-shadow: 0 0 14px 2px rgba(0, 217, 255, 0.4); }
    50% { box-shadow: 0 0 26px 6px rgba(0, 217, 255, 0.65); }
  }
  @keyframes totwBreathe { 0%, 100% { opacity: 0.5; } 50% { opacity: 1; } }
  .totw-nav-btn { transition: transform 0.18s ease, border-color 0.18s ease, box-shadow 0.18s ease, color 0.18s ease; }
  .totw-nav-btn:hover:not(:disabled) { transform: translateY(-1px); border-color: rgba(0, 217, 255, 0.8); box-shadow: 0 0 16px -3px rgba(0, 217, 255, 0.6); color: #00D9FF; }
  .totw-avatar-ring { box-shadow: 0 0 16px 2px rgba(0, 217, 255, 0.4); transition: transform 0.25s ease; }
  .totw-player:hover .totw-avatar-ring { animation: totwGlowPulse 1.6s ease-in-out infinite; transform: scale(1.06); }
  .totw-glass { background: rgba(16, 26, 61, 0.74); backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px); border: 1px solid rgba(0, 217, 255, 0.22); }
  .totw-select option { background: #0B1433; color: #FFFFFF; }
  @media (prefers-reduced-motion: reduce) { .totw-anim, .totw-player:hover .totw-avatar-ring { animation: none !important; } }
`;

/** One player on the pitch: glowing avatar, golden rating, position badge and a
 *  compact glass stat card. Rows are equal-column grids, so cards never overlap. */
function PlayerNode({ player }: { player: PitchPlayer }) {
  return (
    <div className="totw-player flex min-w-0 flex-col items-center" data-testid={`totw-player-${player.playerId}`}>
      <div className="relative">
        {/* Circular avatar with the glowing ring (gold glow for the star player). */}
        <div
          className="totw-avatar-ring h-11 w-11 overflow-hidden rounded-full sm:h-14 sm:w-14"
          style={{
            background: "rgba(11, 19, 51, 0.92)",
            border: "2px solid rgba(255, 255, 255, 0.92)",
            boxShadow: player.starred ? "0 0 18px 3px rgba(255, 184, 0, 0.55)" : undefined,
          }}
        >
          {player.avatarUrl ? (
            <img src={player.avatarUrl} alt={player.name} loading="lazy" className="h-full w-full object-cover" />
          ) : (
            <span className="flex h-full w-full items-center justify-center text-[12px] font-black text-white/90">
              {initials(player.name)}
            </span>
          )}
        </div>

        {/* Golden overall rating for the week */}
        <span
          className="absolute -right-2 -top-1.5 whitespace-nowrap rounded-full px-1.5 py-0.5 text-[9px] font-black leading-none sm:text-[10px]"
          style={{
            background: TOTW.gold,
            color: "#1A1206",
            border: "1px solid rgba(255, 255, 255, 0.4)",
            boxShadow: "0 2px 10px -2px rgba(255, 184, 0, 0.9)",
          }}
          title={`Rating ${player.performance.toFixed(1)}`}
        >
          {player.performance.toFixed(1)}
          {player.starred ? " ★" : ""}
        </span>

        {/* Position badge */}
        <span
          className="absolute -bottom-1.5 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-md px-1.5 py-px text-[8px] font-black uppercase leading-tight tracking-wider text-white"
          style={{
            background: `linear-gradient(135deg, ${TOTW.purple}, ${TOTW.magenta})`,
            border: "1px solid rgba(255, 255, 255, 0.4)",
            boxShadow: "0 3px 12px -2px rgba(139, 53, 255, 0.8)",
          }}
        >
          {player.position}
        </span>
      </div>

      {/* Glass stat card */}
      <div
        className="totw-glass mt-2.5 w-full max-w-[104px] rounded-lg px-1.5 py-1.5 text-center"
        style={{ boxShadow: "0 10px 24px -14px rgba(0, 0, 0, 0.9)" }}
      >
        <p className="w-full truncate text-[10px] font-bold leading-tight text-white" title={player.name}>
          {player.name}
        </p>
        <p className="mt-0.5 truncate text-[9px] font-semibold tabular-nums" style={{ color: TOTW.muted }}>
          #{player.rank} · {player.goals}G {player.assists}A
        </p>
      </div>
    </div>
  );
}

/** The four pitch rows, top (attack) → bottom (goalkeeper). */
const ROWS = [0, 1, 2, 3] as const;

export function TeamOfTheWeek({
  players,
  label,
  isComplete,
  weeks,
  activeRound,
  onRoundChange,
  isLoading,
}: TeamOfTheWeekProps) {
  // Group the ranked eleven by the row their slot belongs to. A short week just
  // renders fewer rows — no filler players are ever added.
  const rows = ROWS.map((row) => players.filter((p) => PITCH_ROW_OF[p.position] === row)).filter(
    (row) => row.length > 0,
  );

  const weekIndex = weeks.findIndex((w) => w.round === activeRound);
  const previous = weekIndex > 0 ? weeks[weekIndex - 1] : null;
  const next = weekIndex >= 0 && weekIndex < weeks.length - 1 ? weeks[weekIndex + 1] : null;
  const navButton = "totw-nav-btn flex h-8 w-8 items-center justify-center rounded-lg";

  // "Download PNG" — a fully drawn esports poster (see lib/totw-poster): the
  // metallic headline, floodlit pitch and hexagonal player cards are rendered
  // from this week's data, so the download gets the premium look even though
  // the on-screen widget stays compact.
  const { downloading, exportPng } = useTotwPosterExport(() => ({
    filename: `waryaa-team-of-the-week${label ? `-${label}` : ""}`,
    roundLabel: label,
    isComplete,
    players,
    caption:
      players.length === 0
        ? null
        : `Selected automatically from this week's tournament statistics — ranked #1 to #${players.length}.`,
  }));

  const todayLabel = new Date().toLocaleDateString("en-US", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });

  return (
    <section
      data-testid="team-of-the-week"
      className="relative overflow-hidden rounded-3xl"
      style={{
        background: `linear-gradient(170deg, ${TOTW.surface} 0%, ${TOTW.bg} 55%, #060D26 100%)`,
        border: "1px solid rgba(0, 217, 255, 0.28)",
        boxShadow: "0 30px 80px -40px rgba(0, 0, 0, 0.95), 0 0 44px -18px rgba(139, 53, 255, 0.5)",
      }}
    >
      <style>{TOTW_STYLE_CSS}</style>

      {/* Stadium atmosphere: soft cyan / purple / magenta lighting */}
      <div aria-hidden className="pointer-events-none absolute inset-0">
        <div
          className="totw-anim absolute -left-24 -top-28 h-80 w-80 rounded-full"
          style={{
            background: "radial-gradient(circle, rgba(0, 217, 255, 0.15) 0%, transparent 70%)",
            animation: "totwBreathe 7s ease-in-out infinite",
          }}
        />
        <div
          aria-hidden
          className="absolute -right-28 top-1/3 h-96 w-96 rounded-full"
          style={{ background: "radial-gradient(circle, rgba(139, 53, 255, 0.17) 0%, transparent 70%)" }}
        />
        <div
          aria-hidden
          className="absolute -bottom-32 left-1/4 h-80 w-80 rounded-full"
          style={{ background: "radial-gradient(circle, rgba(229, 43, 255, 0.11) 0%, transparent 70%)" }}
        />
      </div>

      <div className="relative z-10 flex flex-col">
        {/* ── Header: logo · branding · heading · round · date ── */}
        <div className="flex flex-wrap items-center gap-3 px-4 pt-5 sm:px-6 sm:pt-6">
          <img
            src={WG_LOGO_SRC}
            alt="Waryaa Gaming"
            className="h-11 w-auto shrink-0 sm:h-12"
            style={{ filter: "drop-shadow(0 0 14px rgba(0, 217, 255, 0.45))" }}
          />
          <div className="min-w-0 flex-1">
            <p className="text-[10px] font-black uppercase tracking-[0.3em]" style={{ color: TOTW.cyan }}>
              Waryaa Gaming
            </p>
            <h2 className="mt-0.5 text-xl font-black uppercase leading-tight tracking-wide text-white sm:text-2xl">
              Team of the Week
            </h2>
            <p className="mt-0.5 truncate text-[11px] font-semibold" style={{ color: TOTW.muted }}>
              {label ?? "Clan tournament best XI"}
              {isComplete ? " · week complete" : ""}
            </p>
          </div>
          <span
            className="shrink-0 rounded-full border px-3 py-1.5 text-[10px] font-bold uppercase tracking-[0.14em]"
            style={{
              borderColor: "rgba(0, 217, 255, 0.4)",
              background: "rgba(0, 217, 255, 0.1)",
              color: TOTW.cyan,
            }}
          >
            {todayLabel}
          </span>
        </div>

        {/* ── Glass navigation panel ── */}
        <div className="totw-glass mx-4 mt-4 flex flex-wrap items-center gap-2.5 rounded-2xl px-3 py-2.5 sm:mx-6">
          <span
            aria-hidden
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl"
            style={{
              background: `linear-gradient(135deg, ${TOTW.purple}, ${TOTW.magenta})`,
              border: "1px solid rgba(255, 255, 255, 0.25)",
              boxShadow: "0 6px 18px -6px rgba(139, 53, 255, 0.9)",
            }}
          >
            <Star className="h-4 w-4 text-white" />
          </span>
          <div className="min-w-0">
            <p className="text-[10px] font-black uppercase tracking-[0.18em] text-white">Team of the Week</p>
            <p className="truncate text-[10px] font-semibold" style={{ color: TOTW.muted }}>
              {label ?? "All rounds"}
              {isComplete ? " · complete" : ""}
            </p>
          </div>

          <div className="ml-auto flex items-center gap-1.5">
            <button
              type="button"
              aria-label="Previous round"
              disabled={!previous}
              onClick={() => previous && onRoundChange(previous.round)}
              className={`${navButton} totw-nav-btn`}
              style={{
                background: "rgba(11, 19, 51, 0.85)",
                border: "1px solid rgba(0, 217, 255, 0.35)",
                color: TOTW.muted,
              }}
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>

            {weeks.length > 0 ? (
              <select
                aria-label="Tournament round"
                value={activeRound ?? ""}
                onChange={(e) => onRoundChange(Number(e.target.value))}
                className="totw-select h-8 rounded-lg px-2 text-[11px] font-bold outline-none"
                style={{
                  background: "rgba(11, 19, 51, 0.85)",
                  border: "1px solid rgba(139, 53, 255, 0.5)",
                  color: "#FFFFFF",
                }}
              >
                {weeks.map((week) => (
                  <option key={week.round} value={week.round}>
                    {week.label}
                    {week.isComplete ? " ✓" : ""}
                  </option>
                ))}
              </select>
            ) : null}

            <button
              type="button"
              aria-label="Next round"
              disabled={!next}
              onClick={() => next && onRoundChange(next.round)}
              className={`${navButton} totw-nav-btn`}
              style={{
                background: "rgba(11, 19, 51, 0.85)",
                border: "1px solid rgba(0, 217, 255, 0.35)",
                color: TOTW.muted,
              }}
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>

            <PngDownloadButton onDownload={exportPng} downloading={downloading} />
          </div>
        </div>

        {/* ── The floodlit pitch ── */}
        <div className="px-4 pt-4 sm:px-6">
          <div
            className="totw-anim rounded-[18px] p-[2px]"
            style={{
              background: `linear-gradient(120deg, ${TOTW.cyan}, ${TOTW.purple} 45%, ${TOTW.magenta} 78%, ${TOTW.cyan})`,
              backgroundSize: "280% 280%",
              animation: "totwBorderFlow 9s linear infinite",
              boxShadow: "0 0 36px -10px rgba(0, 217, 255, 0.5), 0 0 36px -14px rgba(139, 53, 255, 0.45)",
            }}
          >
            <div
              className="relative overflow-hidden rounded-[16px]"
              style={{
                aspectRatio: "3 / 4",
                background: [
                  "linear-gradient(180deg, rgba(3, 10, 24, 0.42) 0%, rgba(0, 0, 0, 0) 16%, rgba(0, 0, 0, 0) 84%, rgba(3, 10, 24, 0.46) 100%)",
                  "radial-gradient(120% 85% at 50% 6%, rgba(0, 217, 255, 0.1) 0%, transparent 55%)",
                  `repeating-linear-gradient(180deg, ${TOTW.pitch} 0%, ${TOTW.pitch} 8.3%, ${TOTW.pitchHi} 8.3%, ${TOTW.pitchHi} 16.6%)`,
                ].join(", "),
              }}
            >
              <PitchMarkings />

              <div className="relative z-10 flex h-full flex-col justify-around py-4 sm:py-6">
                {rows.map((row, index) => (
                  <div
                    key={index}
                    className="items-start px-1.5 sm:px-3"
                    style={{ display: "grid", gridTemplateColumns: `repeat(${row.length}, minmax(0, 1fr))` }}
                  >
                    {row.map((player) => (
                      <PlayerNode key={player.id} player={player} />
                    ))}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* ── Footer: branding · slogan · stats note ── */}
        <div className="px-4 pb-5 pt-4 sm:px-6">
          <div className="totw-glass flex flex-col items-center gap-3 rounded-2xl px-4 py-4 text-center sm:flex-row sm:text-left">
            <span
              aria-hidden
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl"
              style={{
                background: "linear-gradient(135deg, rgba(0, 217, 255, 0.16), rgba(139, 53, 255, 0.22))",
                border: "1px solid rgba(0, 217, 255, 0.35)",
                boxShadow: "0 0 18px -6px rgba(0, 217, 255, 0.7)",
              }}
            >
              <Gamepad2 className="h-5 w-5" style={{ color: TOTW.cyan }} />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-[11px] font-black uppercase tracking-[0.2em] text-white">
                Waryaa Gaming · <span style={{ color: TOTW.magenta }}>Stronger Together</span>
              </p>
              <p className="mt-1 text-[10px] leading-relaxed" style={{ color: TOTW.muted }}>
                {players.length === 0
                  ? isLoading
                    ? "Loading this week's team…"
                    : "No tournament statistics recorded for this week yet. The Team of the Week appears as soon as a clan fixture result is approved."
                  : `Selected automatically from this week's tournament statistics — ranked #1 to #${players.length}.`}
              </p>
            </div>
            <span
              className="shrink-0 text-[10px] font-black uppercase tracking-[0.26em]"
              style={{ color: TOTW.cyan, textShadow: "0 0 14px rgba(0, 217, 255, 0.6)" }}
            >
              Play • Compete • Win
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}

export default TeamOfTheWeek;

