/**
 * PngDownloadButton — the "Download PNG" control shared by every downloadable
 * card and panel (Team of the Week, fixtures, standings, top scores, match
 * result and MVP views).
 *
 * The button is marked `data-png-ignore`, which `usePngExport`'s capture filter
 * honours — so the button never appears inside the PNG it produces.
 */
import { Download, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { clanTheme } from "@/components/clan-tournament/theme";

export interface PngDownloadButtonProps {
  /** Fired on click — pass the `exportPng` returned by `usePngExport`. */
  onDownload: () => void;
  /** Disables the control and swaps in a spinner while the PNG renders. */
  downloading?: boolean;
  /** `"clan"` fits the indigo Clan Tournament chrome, `"gold"` the match-result chrome. */
  variant?: "clan" | "gold";
  className?: string;
}

export function PngDownloadButton({
  onDownload,
  downloading = false,
  variant = "clan",
  className,
}: PngDownloadButtonProps) {
  const clan = variant === "clan";
  const iconClass = clan ? "h-3 w-3" : "h-3.5 w-3.5";
  return (
    <button
      type="button"
      data-png-ignore
      data-testid="button-download-png"
      aria-label="Download as PNG"
      title="Download as PNG"
      onClick={onDownload}
      disabled={downloading}
      className={cn(
        clan
          ? "flex h-6 items-center gap-1.5 whitespace-nowrap rounded-md px-2 text-[10px] font-bold transition-colors disabled:opacity-50"
          : "inline-flex shrink-0 items-center gap-1.5 rounded-full border border-white/15 bg-white/5 px-3 py-1.5 text-[10px] font-black uppercase tracking-[0.16em] text-zinc-300 transition-colors hover:border-[#FF9900]/50 hover:text-white disabled:opacity-50",
        className,
      )}
      style={
        clan
          ? { background: clanTheme.surfaceAlt, color: clanTheme.text, border: `1px solid ${clanTheme.border}` }
          : undefined
      }
    >
      {downloading ? <Loader2 className={`${iconClass} animate-spin`} /> : <Download className={iconClass} />}
      PNG
    </button>
  );
}

export default PngDownloadButton;
