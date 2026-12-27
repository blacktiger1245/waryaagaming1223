/**
 * poster-export.ts — branded PNG poster exports.
 *
 * Two independent steps, each one simple and battle-tested:
 *
 *   1. CAPTURE — the live element is rasterised with html-to-image exactly as it
 *      appears on screen (transparent background, 2x, download controls filtered
 *      out, dialog bodies unclipped, wide tables widened). This is the same
 *      capture path that already works across the site — the DOM is never
 *      moved, wrapped or cloned by us.
 *
 *   2. COMPOSE — the captured PNG is drawn onto a 1080px WARYAA GAMING poster
 *      with the plain 2D canvas API: gradient backdrop, glow orbs, the WG logo
 *      masthead, headline + subtitle, date chip, gold hairline and a footer.
 *      Canvas drawing cannot fail the way DOM cloning can, so the branding can
 *      never break an export.
 *
 * Themes: "clan" (navy esports cyan/purple/magenta) and "gold" (dark match-report gold).
 */
import { toPng } from "html-to-image";
import { saveImage, notifySaveOutcome } from "@/lib/save-image";
import { toast } from "@/hooks/use-toast";

export type PosterTheme = "clan" | "gold";

export interface PosterExportOptions {
  /** Base file name — sanitised here; `.png` is appended by `saveImage`. */
  filename: string;
  /** Poster headline, e.g. "Team of the Week" or "Home vs Away". */
  title: string;
  /** Small line under the headline (scope, round, tournament…). */
  subtitle?: string | null;
  /** Visual family of the frame. */
  theme?: PosterTheme;
  /** Clear the node's own scroll clipping (dialog bodies) during capture. */
  unclip?: boolean;
}

const POSTER_W = 1080;
const PAD_X = 48;
const CONTENT_W = POSTER_W - PAD_X * 2;
const MAX_CANVAS_PIXELS = 16_000_000;
const WG_LOGO_SRC = `${import.meta.env.BASE_URL}waryaalogo-removebg-preview.png`;

const THEMES = {
  clan: {
    bgTop: "#0B1433",
    bgMid: "#050B24",
    bgBottom: "#0B1433",
    accent: "#00D9FF",
    title: "#FFFFFF",
    muted: "#A7B4D0",
    border: "rgba(0, 217, 255, 0.5)",
    chipBorder: "rgba(0, 217, 255, 0.65)",
    chipBg: "rgba(0, 217, 255, 0.12)",
    hairline: [
      "rgba(0, 217, 255, 0)",
      "rgba(0, 217, 255, 0.95)",
      "rgba(139, 53, 255, 0.95)",
      "rgba(229, 43, 255, 0.85)",
      "rgba(229, 43, 255, 0)",
    ],
    glowA: "rgba(0, 217, 255, 0.18)",
    glowB: "rgba(139, 53, 255, 0.24)",
    glowC: "rgba(229, 43, 255, 0.14)",
    footerLine: "rgba(0, 217, 255, 0.28)",
  },
  gold: {
    bgTop: "#1c1c1c",
    bgMid: "#0d0d0d",
    bgBottom: "#151515",
    accent: "#FFB800",
    title: "#F4F4F5",
    muted: "#9A9A9A",
    border: "rgba(255, 153, 0, 0.40)",
    chipBorder: "rgba(255, 184, 0, 0.55)",
    chipBg: "rgba(255, 153, 0, 0.12)",
    hairline: [
      "rgba(255, 184, 0, 0)",
      "rgba(255, 194, 77, 0.95)",
      "rgba(255, 153, 0, 0.95)",
      "rgba(255, 153, 0, 0)",
    ],
    glowA: "rgba(255, 153, 0, 0.16)",
    glowB: "rgba(255, 184, 0, 0.10)",
    glowC: "rgba(255, 184, 0, 0.08)",
    footerLine: "rgba(255, 255, 255, 0.16)",
  },
} as const;

const BRAND_TEXT = "WARYAA GAMING".split("").join(" ");
const SLOGAN_TEXT = "PLAY • COMPETE • WIN";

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

function waitFrames(count = 1): Promise<void> {
  return new Promise((resolve) => {
    let left = count;
    const tick = () => {
      left -= 1;
      if (left <= 0) resolve();
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("image failed to load"));
    img.src = src;
  });
}

function roundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  if (typeof ctx.roundRect === "function") {
    ctx.roundRect(x, y, w, h, radius);
    return;
  }
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

/** Word-wrap a headline into at most `maxLines` lines, ellipsising overflow. */
function wrapLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (!current || ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
      continue;
    }
    lines.push(current);
    current = word;
  }
  if (current) lines.push(current);
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  let last = kept[maxLines - 1];
  while (last.length > 1 && ctx.measureText(`${last}…`).width > maxWidth) {
    last = last.slice(0, -1);
  }
  kept[maxLines - 1] = `${last}…`;
  return kept;
}

/**
 * Rasterise `node` (step 1 — the proven direct capture) and compose it onto the
 * branded WARYAA poster (step 2 — plain 2D canvas, which cannot fail the way
 * DOM cloning can), then hand the PNG to the device's best save flow.
 */
export async function exportPosterPng(node: HTMLElement, options: PosterExportOptions): Promise<void> {
  const t = THEMES[options.theme ?? "clan"];
  const originalWidth = node.style.width;
  const originalOverflow = node.style.overflow;
  const originalMaxHeight = node.style.maxHeight;
  const originalHeight = node.style.height;
  // The raw captured screenshot — kept for the plain-download fallback below.
  let dataUrl = "";

  // Widen the node to the poster content width for the capture, so wide tables
  // and narrow phone layouts export at full size (restored right afterwards).
  const table = node.querySelector("table");
  const targetWidth = Math.max(CONTENT_W, table?.scrollWidth ?? 0);
  node.style.width = `${targetWidth}px`;
  // Dialog bodies scroll inside a max-height box, and html-to-image measures
  // clientHeight — so the capture must unclip the node or it would only export
  // the dialog's visible viewport instead of the full content.
  if (options.unclip) {
    node.style.overflow = "visible";
    node.style.maxHeight = "none";
    node.style.height = "auto";
  }

  try {
    await waitFrames(1);

    // ── Step 1: capture the live element exactly as it stands ──
    const capture = { pixelRatio: 2, cacheBust: true, filter: isExportableNode };
    try {
      dataUrl = await toPng(node, capture);
    } catch (err) {
      console.warn("PNG poster export retried without font embedding:", err);
      dataUrl = await toPng(node, { ...capture, skipFonts: true });
    }
    const nodeImg = await loadImage(dataUrl);

    // ── Step 2: compose the branded poster on a canvas ──
    const measure = document.createElement("canvas").getContext("2d");
    if (!measure) throw new Error("Canvas 2D is not available");
    const fontStack = "system-ui, -apple-system, 'Segoe UI', sans-serif";
    measure.font = `900 34px ${fontStack}`;
    const titleLines = wrapLines(measure, options.title, CONTENT_W, 2);

    let logo: HTMLImageElement | null = null;
    try {
      logo = await loadImage(WG_LOGO_SRC);
    } catch {
      logo = null;
    }
    const logoH = 54;
    const logoW = logo ? Math.min(140, Math.round((logo.width / logo.height) * logoH)) : 0;

    // Layout in CSS pixels — multiplied by the render scale at the end.
    const padTop = 40;
    const brandX = PAD_X + (logo ? logoW + 22 : 0);
    const titleBaselines: number[] = [];
    let cursor = padTop + 18;
    titleLines.forEach((_, index) => {
      cursor += 34;
      titleBaselines.push(cursor);
      if (index < titleLines.length - 1) cursor += 8;
    });
    let headerBottom = cursor + 10;
    let subtitleBaseline: number | null = null;
    if (options.subtitle) {
      subtitleBaseline = headerBottom + 16;
      headerBottom = subtitleBaseline + 8;
    }
    headerBottom = Math.max(headerBottom, padTop + logoH);
    const hairlineY = headerBottom + 16;
    const contentY = hairlineY + 3 + 28;
    const nodeDrawH = nodeImg.height * (CONTENT_W / nodeImg.width);
    const footerLineY = contentY + nodeDrawH + 30;
    const footerBaseline = footerLineY + 27;
    const totalH = Math.ceil(footerBaseline + 22);

    // Render scale — fractional, so very tall exports (the unclipped match
    // centre) always fit inside the browser canvas limits (iOS allows ~16.7M
    // pixels; older devices much less).
    const scale = Math.min(2, Math.sqrt(MAX_CANVAS_PIXELS / (POSTER_W * Math.max(totalH, 1))));

    const canvas = document.createElement("canvas");
    canvas.width = POSTER_W * scale;
    canvas.height = totalH * scale;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas 2D is not available");
    ctx.scale(scale, scale);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";

    // Backdrop + glows, clipped to the rounded poster shape.
    roundedRectPath(ctx, 0, 0, POSTER_W, totalH, 28);
    ctx.save();
    ctx.clip();
    const bg = ctx.createLinearGradient(POSTER_W * 0.3, 0, POSTER_W * 0.7, totalH);
    bg.addColorStop(0, t.bgTop);
    bg.addColorStop(0.52, t.bgMid);
    bg.addColorStop(1, t.bgBottom);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, POSTER_W, totalH);
    const glow = (x: number, yPos: number, radius: number, color: string) => {
      const grad = ctx.createRadialGradient(x, yPos, 0, x, yPos, radius);
      grad.addColorStop(0, color);
      grad.addColorStop(1, "rgba(0, 0, 0, 0)");
      ctx.fillStyle = grad;
      ctx.fillRect(x - radius, yPos - radius, radius * 2, radius * 2);
    };
    glow(-150, -160, 270, t.glowA);
    glow(POSTER_W + 170, totalH + 180, 290, t.glowB);
    glow(POSTER_W * 0.55, totalH + 150, 260, t.glowC);
    ctx.restore();

    // Hairline under the masthead.
    const hair = ctx.createLinearGradient(PAD_X, 0, POSTER_W - PAD_X, 0);
    t.hairline.forEach((stop, index) => hair.addColorStop(index / (t.hairline.length - 1), stop));
    ctx.fillStyle = hair;
    ctx.fillRect(PAD_X, hairlineY, CONTENT_W, 3);

    if (logo) {
      ctx.drawImage(logo, PAD_X, padTop - 2, logoW, logoH);
    }

    ctx.fillStyle = t.accent;
    ctx.font = `800 13px ${fontStack}`;
    ctx.fillText(BRAND_TEXT, brandX, padTop + 14);

    ctx.fillStyle = t.title;
    ctx.font = `900 34px ${fontStack}`;
    titleBaselines.forEach((baseline, index) => {
      ctx.fillText(titleLines[index], brandX, baseline);
    });

    if (subtitleBaseline != null && options.subtitle) {
      ctx.fillStyle = t.muted;
      ctx.font = `700 14px ${fontStack}`;
      ctx.fillText(options.subtitle, brandX, subtitleBaseline);
    }

    // Date chip (top right).
    const dateLabel = new Date().toLocaleDateString("en-US", {
      day: "numeric",
      month: "short",
      year: "numeric",
    });
    ctx.font = `800 12px ${fontStack}`;
    const chipW = ctx.measureText(dateLabel).width + 40;
    roundedRectPath(ctx, POSTER_W - PAD_X - chipW, padTop - 6, chipW, 34, 17);
    ctx.fillStyle = t.chipBg;
    ctx.fill();
    ctx.strokeStyle = t.chipBorder;
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.fillStyle = t.accent;
    ctx.textAlign = "center";
    ctx.fillText(dateLabel, POSTER_W - PAD_X - chipW / 2, padTop + 16);
    ctx.textAlign = "left";

    // The captured content itself.
    ctx.drawImage(nodeImg, PAD_X, contentY, CONTENT_W, nodeDrawH);

    // Footer.
    ctx.fillStyle = t.footerLine;
    ctx.fillRect(PAD_X, footerLineY, CONTENT_W, 1);
    ctx.fillStyle = t.muted;
    ctx.font = `800 12px ${fontStack}`;
    ctx.fillText(BRAND_TEXT, PAD_X, footerBaseline);
    ctx.fillStyle = t.accent;
    ctx.textAlign = "right";
    ctx.fillText(SLOGAN_TEXT, POSTER_W - PAD_X, footerBaseline);
    ctx.textAlign = "left";

    // Poster border.
    roundedRectPath(ctx, 1, 1, POSTER_W - 2, totalH - 2, 27);
    ctx.strokeStyle = t.border;
    ctx.lineWidth = 2;
    ctx.stroke();

    // ── Hand the finished poster to the device's best save flow ──
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("Canvas export failed");
    notifySaveOutcome(await saveImage(blob, `${sanitizeFilename(options.filename)}.png`));
  } catch (err) {
    console.error("PNG poster export failed:", err);
    // Never leave the visitor empty-handed: when the branded poster compose
    // fails for any reason, deliver the plain captured screenshot — the exact
    // behaviour that already worked before the poster upgrade.
    if (dataUrl) {
      try {
        notifySaveOutcome(await saveImage(dataUrl, `${sanitizeFilename(options.filename)}.png`));
        return;
      } catch (fallbackErr) {
        console.error("PNG fallback save failed:", fallbackErr);
      }
    }
    toast({
      title: "Export failed",
      description:
        err instanceof Error && err.message
          ? `${err.message} — please try again.`
          : "Could not render this view as a PNG. Please try again.",
      variant: "destructive",
    });
  } finally {
    node.style.width = originalWidth;
    node.style.overflow = originalOverflow;
    node.style.maxHeight = originalMaxHeight;
    node.style.height = originalHeight;
  }
}
