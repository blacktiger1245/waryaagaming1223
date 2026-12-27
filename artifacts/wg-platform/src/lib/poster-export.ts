/**
 * poster-export.ts — branded PNG poster exports.
 *
 * Instead of screenshotting a bare panel, the export wraps the live element in
 * an off-screen "poster frame" — WARYAA GAMING masthead, headline + subtitle,
 * date chip, glow backdrop and a footer — rasterises the whole frame with
 * html-to-image, then restores the element to its exact place in the page. A
 * same-size invisible placeholder holds its spot while it is away, so the page
 * layout never shifts or flashes during the capture.
 *
 * Themes:
 *   • "clan" — the indigo / cyan / violet Clan Tournament look.
 *   • "gold" — the dark + gold match report / MVP look.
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
  /** Render scale — 2 gives retina-sharp output. */
  pixelRatio?: number;
}

const POSTER_W = 1080;
const PAD_X = 48;
const CONTENT_W = POSTER_W - PAD_X * 2;
const WG_LOGO_SRC = `${import.meta.env.BASE_URL}waryaalogo-removebg-preview.png`;

const THEMES = {
  clan: {
    bg: "linear-gradient(160deg, #101736 0%, #070b1c 52%, #0b1230 100%)",
    accent: "#22d3ee",
    title: "#f8fafc",
    muted: "#93a2c9",
    border: "1px solid rgba(148, 163, 255, 0.22)",
    chipBorder: "rgba(34, 211, 238, 0.45)",
    chipBg: "rgba(34, 211, 238, 0.12)",
    hairline: "linear-gradient(90deg, transparent, #22d3ee 28%, #6366f1 52%, #a855f7 74%, #f472b6 90%, transparent)",
    glowA: "rgba(34, 211, 238, 0.16)",
    glowB: "rgba(168, 85, 247, 0.20)",
    footerLine: "rgba(148, 163, 255, 0.16)",
    canvas: "#070b1c",
  },
  gold: {
    bg: "linear-gradient(160deg, #1b1b1b 0%, #0d0d0d 55%, #141414 100%)",
    accent: "#FFB800",
    title: "#F4F4F5",
    muted: "#9A9A9A",
    border: "1px solid rgba(255, 153, 0, 0.30)",
    chipBorder: "rgba(255, 184, 0, 0.45)",
    chipBg: "rgba(255, 153, 0, 0.12)",
    hairline: "linear-gradient(90deg, transparent, #FFC24D 30%, #FF9900 62%, transparent)",
    glowA: "rgba(255, 153, 0, 0.15)",
    glowB: "rgba(255, 184, 0, 0.08)",
    footerLine: "rgba(255, 255, 255, 0.10)",
    canvas: "#0D0D0D",
  },
} as const;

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

function el(tag: string, style: string, text?: string): HTMLElement {
  const element = document.createElement(tag);
  element.setAttribute("style", style);
  if (text != null) element.textContent = text;
  return element;
}

function posterImage(style: string): HTMLImageElement {
  const img = document.createElement("img");
  img.setAttribute("style", style);
  img.src = WG_LOGO_SRC;
  img.alt = "Waryaa Gaming";
  // If the logo is missing, drop it instead of rendering a broken image icon.
  img.addEventListener("error", () => {
    img.style.display = "none";
  });
  return img;
}

function buildPoster(options: PosterExportOptions): { wrapper: HTMLDivElement; content: HTMLDivElement } {
  const t = THEMES[options.theme ?? "clan"];
  const dateLabel = new Date().toLocaleDateString("en-US", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });

  const wrapper = el(
    "div",
    `position: fixed; left: -20000px; top: 0; width: ${POSTER_W}px; box-sizing: border-box; border-radius: 28px; overflow: hidden; border: ${t.border}; background: ${t.bg}; box-shadow: 0 40px 90px -48px rgba(0, 0, 0, 0.95); font-family: system-ui, -apple-system, 'Segoe UI', sans-serif;`,
  );
  wrapper.appendChild(
    el(
      "div",
      `position: absolute; left: -150px; top: -160px; width: 540px; height: 540px; border-radius: 50%; background: radial-gradient(circle, ${t.glowA} 0%, transparent 70%); pointer-events: none;`,
    ),
  );
  wrapper.appendChild(
    el(
      "div",
      `position: absolute; right: -170px; bottom: -180px; width: 580px; height: 580px; border-radius: 50%; background: radial-gradient(circle, ${t.glowB} 0%, transparent 70%); pointer-events: none;`,
    ),
  );

  const inner = el("div", "position: relative; z-index: 1; padding: 38px 48px 32px; display: flex; flex-direction: column;");

  // ── Masthead: logo · WARYAA GAMING · headline · subtitle · date chip ──
  const header = el("div", "display: flex; align-items: center; gap: 22px;");
  header.appendChild(posterImage("height: 58px; width: auto; flex-shrink: 0; filter: brightness(0) saturate(100%) invert(1);"));

  const brand = el("div", "flex: 1; min-width: 0;");
  brand.appendChild(el("div", `font-size: 13px; font-weight: 800; letter-spacing: 0.32em; color: ${t.accent};`, "WARYAA GAMING"));
  brand.appendChild(
    el(
      "div",
      `margin-top: 8px; font-size: 34px; font-weight: 900; line-height: 1.15; color: ${t.title}; overflow-wrap: break-word;`,
      options.title,
    ),
  );
  if (options.subtitle) {
    brand.appendChild(
      el("div", `margin-top: 7px; font-size: 14px; font-weight: 700; color: ${t.muted}; overflow-wrap: break-word;`, options.subtitle),
    );
  }
  header.appendChild(brand);
  header.appendChild(
    el(
      "div",
      `flex-shrink: 0; align-self: flex-start; border: 1px solid ${t.chipBorder}; background: ${t.chipBg}; border-radius: 999px; padding: 9px 20px; font-size: 12px; font-weight: 800; letter-spacing: 0.14em; color: ${t.accent};`,
      dateLabel,
    ),
  );
  inner.appendChild(header);

  inner.appendChild(el("div", `height: 3px; margin: 24px 0 26px; background: ${t.hairline}; border-radius: 2px;`));

  const content = el("div", `width: ${CONTENT_W}px; box-sizing: border-box;`);
  inner.appendChild(content);

  // ── Footer ──
  const footer = el(
    "div",
    `margin-top: 30px; padding-top: 18px; border-top: 1px solid ${t.footerLine}; display: flex; align-items: center; justify-content: space-between; gap: 20px;`,
  );
  footer.appendChild(el("div", `font-size: 12px; font-weight: 800; letter-spacing: 0.28em; color: ${t.muted};`, "WARYAA GAMING"));
  footer.appendChild(el("div", `font-size: 12px; font-weight: 800; letter-spacing: 0.28em; color: ${t.accent};`, "PLAY • COMPETE • WIN"));
  inner.appendChild(footer);

  wrapper.appendChild(inner);
  return { wrapper, content };
}

function waitFrames(count = 2): Promise<void> {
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

/**
 * Rasterise `node` inside the branded poster frame and save the PNG with the
 * device's best save flow (blob download on desktop/Android, share sheet on
 * iOS). The node is moved into the frame for the capture and restored to its
 * exact position afterwards.
 */
export async function exportPosterPng(node: HTMLElement, options: PosterExportOptions): Promise<void> {
  const { theme = "clan", unclip = false, pixelRatio = 2 } = options;
  const t = THEMES[theme];
  const { wrapper, content } = buildPoster(options);

  // A same-size placeholder keeps the page layout stable while the node visits
  // the off-screen poster frame.
  const holder = document.createElement("div");
  holder.style.width = `${node.offsetWidth}px`;
  holder.style.height = `${node.offsetHeight}px`;
  const parent = node.parentNode;
  const nextSibling = node.nextSibling;
  const originalWidth = node.style.width;
  const originalOverflow = node.style.overflow;
  const originalMaxHeight = node.style.maxHeight;
  const originalHeight = node.style.height;

  if (parent) parent.replaceChild(holder, node);
  content.appendChild(node);
  node.style.width = `${CONTENT_W}px`;
  // Dialog bodies scroll inside a max-height box, and html-to-image measures
  // clientHeight — so the capture must unclip the node or it would only export
  // the dialog's visible viewport instead of the full content.
  if (unclip) {
    node.style.overflow = "visible";
    node.style.maxHeight = "none";
    node.style.height = "auto";
  }
  document.body.appendChild(wrapper);

  try {
    // Let the poster masthead logo settle, then rasterise the whole frame.
    const logo = wrapper.querySelector("img");
    if (logo && typeof (logo as HTMLImageElement).decode === "function") {
      try {
        await (logo as HTMLImageElement).decode();
      } catch {
        /* keep going — the capture still works without the logo */
      }
    }
    await waitFrames(2);

    const capture = { pixelRatio, backgroundColor: t.canvas, cacheBust: true, filter: isExportableNode };
    let dataUrl: string;
    try {
      dataUrl = await toPng(wrapper, capture);
    } catch (err) {
      // Cross-origin font embedding can reject the whole capture — retry once
      // without embedding web fonts (the system fallback font renders instead).
      console.warn("PNG poster export retried without font embedding:", err);
      dataUrl = await toPng(wrapper, { ...capture, skipFonts: true });
    }
    notifySaveOutcome(await saveImage(dataUrl, `${sanitizeFilename(options.filename)}.png`));
  } catch (err) {
    console.error("PNG poster export failed:", err);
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
    if (node.parentNode) node.parentNode.removeChild(node);
    if (wrapper.parentNode) wrapper.parentNode.removeChild(wrapper);
    if (parent) {
      if (holder.parentNode === parent) parent.replaceChild(node, holder);
      else if (nextSibling && nextSibling.parentNode === parent) parent.insertBefore(node, nextSibling);
      else parent.appendChild(node);
    }
  }
}
