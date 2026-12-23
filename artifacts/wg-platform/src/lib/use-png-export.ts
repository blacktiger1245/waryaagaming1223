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
 * are marked `data-png-ignore` and filtered out of the capture. When the node
 * contains a horizontally scrollable `<table>`, it is temporarily widened to the
 * full table width so no column is ever cut off in the exported image.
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

export function usePngExport<T extends HTMLElement = HTMLElement>({
  filename,
  backgroundColor = "#070b1c",
  pixelRatio = 2,
  minWidth,
}: PngExportOptions) {
  const ref = useRef<T | null>(null);
  const [downloading, setDownloading] = useState(false);

  const exportPng = useCallback(async () => {
    const node = ref.current;
    if (!node || downloading) return;
    setDownloading(true);

    // Wide tables live in an overflow-x-auto wrapper: columns scrolled out of
    // view would be cut off. Widen the captured node to the full table width
    // (and to minWidth, when asked) for the duration of the capture.
    const originalWidth = node.style.width;
    const table = node.querySelector("table");
    const targetWidth = Math.max(node.clientWidth, minWidth ?? 0, table?.scrollWidth ?? 0);
    if (targetWidth > node.clientWidth) node.style.width = `${targetWidth}px`;

    try {
      // One frame so freshly rendered images (crests, avatars) have settled.
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
      const options = { pixelRatio, backgroundColor, cacheBust: true, filter: isExportableNode };
      let dataUrl: string;
      try {
        dataUrl = await toPng(node, options);
      } catch (err) {
        // Cross-origin font embedding can reject the whole capture — retry once
        // without embedding web fonts (the system fallback font renders instead).
        console.warn("PNG export retried without font embedding:", err);
        dataUrl = await toPng(node, { ...options, skipFonts: true });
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
      setDownloading(false);
    }
  }, [filename, backgroundColor, pixelRatio, minWidth, downloading]);

  return { ref, downloading, exportPng } as const;
}

export default usePngExport;
