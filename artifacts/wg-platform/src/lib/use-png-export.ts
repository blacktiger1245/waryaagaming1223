/**
 * usePngExport — turn any rendered card/panel into a downloadable PNG.
 *
 * The shared export pipeline for the Clan Tournament panels (Team of the Week,
 * fixtures, standings, top scores) and the match result / MVP cards:
 *
 *   1. `html-to-image` rasterises the live DOM node at 2x (retina-sharp) —
 *      computed styles, gradients, rings and pseudo-elements all come along, so
 *      the PNG is exactly what the visitor sees on screen.
 *   2. `saveImage` picks the best strategy for the device (blob download on
 *      desktop/Android, the native share sheet on iOS) and `notifySaveOutcome`
 *      toasts the outcome — the same flow the club card, player card and the
 *      fixtures page already use.
 *
 * Controls that must NOT appear inside the PNG (the download buttons themselves)
 * are marked `data-png-ignore` and filtered out of the capture. Callers that
 * capture just a PART of a panel (a single round, a single fixture row, the
 * match-centre dialog body) use `exportNodePng` directly.
 */
import { useCallback, useRef, useState } from "react";
import { toPng } from "html-to-image";
import { saveImage, notifySaveOutcome } from "@/lib/save-image";
import { toast } from "@/hooks/use-toast";

export interface PngExportOptions {
  /** Base file name — sanitised here; `.png` is appended by `saveImage`. */
  filename: string;
  /** Backdrop colour painted behind the card (rounds corners stay opaque). */
  backgroundColor?: string;
  /** Render scale — 2 gives retina-sharp output. */
  pixelRatio?: number;
  /**
   * Minimum exported width in CSS pixels. On narrow phones the captured node is
   * temporarily widened so the shared PNG keeps a readable layout instead of
   * squeezing everything into the viewport width.
   */
  minWidth?: number;
  /**
   * Clear the node's own clipping (a max-height + overflow scroll box, e.g. the
   * match-centre dialog body) during the capture, so the FULL content is
   * exported instead of only the scrolled viewport.
   */
  unclip?: boolean;
}

/** Strip everything a filename should not carry; `saveImage` appends the .png. */
function sanitizeFilename(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "waryaa-gaming-export";
}

/** The capture excludes the export controls themselves (`data-png-ignore`). */
function isExportableNode(node: Node): boolean {
  return !(node instanceof HTMLElement && node.dataset.pngIgnore != null);
}

/**
 * Rasterise any DOM node and save it with the device's best save flow.
 * Shared by `usePngExport` (one captured card) and by callers that capture one
 * part of a page (round groups, fixture rows, the match-centre dialog body…).
 */
export async function exportNodePng(node: HTMLElement, options: PngExportOptions): Promise<void> {
  const { filename, backgroundColor = "#070b1c", pixelRatio = 2, minWidth, unclip = false } = options;

  const originalWidth = node.style.width;
  const originalOverflow = node.style.overflow;
  const originalMaxHeight = node.style.maxHeight;
  const originalHeight = node.style.height;

  // Wide tables live in an overflow-x-auto wrapper: columns scrolled out of
  // view would be cut off. Widen the captured node to the full table width
  // (and to minWidth, when asked) for the duration of the capture.
  const table = node.querySelector("table");
  const targetWidth = Math.max(node.clientWidth, minWidth ?? 0, table?.scrollWidth ?? 0);
  if (targetWidth > node.clientWidth) node.style.width = `${targetWidth}px`;

  // Dialog bodies scroll inside a max-height box, and html-to-image measures
  // clientHeight — so the capture must unclip the node or it would only export
  // the dialog's visible viewport instead of the full content.
  if (unclip) {
    node.style.overflow = "visible";
    node.style.maxHeight = "none";
    node.style.height = "auto";
  }

  try {
    // One frame so freshly rendered images (crests, avatars) have settled.
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    const capture = { pixelRatio, backgroundColor, cacheBust: true, filter: isExportableNode };
    let dataUrl: string;
    try {
      dataUrl = await toPng(node, capture);
    } catch (err) {
      // Cross-origin font embedding can reject the whole capture — retry once
      // without embedding web fonts (the system fallback font renders instead).
      console.warn("PNG export retried without font embedding:", err);
      dataUrl = await toPng(node, { ...capture, skipFonts: true });
    }
    notifySaveOutcome(await saveImage(dataUrl, `${sanitizeFilename(filename)}.png`));
  } catch (err) {
    console.error("PNG export failed:", err);
    toast({
      title: "Export failed",
      description: "Could not render this view as a PNG. Please try again.",
      variant: "destructive",
    });
  } finally {
    node.style.width = originalWidth;
    node.style.overflow = originalOverflow;
    node.style.maxHeight = originalMaxHeight;
    node.style.height = originalHeight;
  }
}

export function usePngExport<T extends HTMLElement = HTMLElement>(options: PngExportOptions) {
  const ref = useRef<T | null>(null);
  const [downloading, setDownloading] = useState(false);
  // Keep the latest options in a ref so the callback identity stays stable.
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const exportPng = useCallback(async () => {
    const node = ref.current;
    if (!node || downloading) return;
    setDownloading(true);
    try {
      await exportNodePng(node, optionsRef.current);
    } finally {
      setDownloading(false);
    }
  }, [downloading]);

  return { ref, downloading, exportPng } as const;
}

export default usePngExport;
