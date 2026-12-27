/**
 * totw-poster — the fully drawn "Team of the Week" share poster.
 *
 * The other exports rasterise the live widget and frame it; this poster is
 * instead drawn entirely from the week's data with the plain 2D canvas API, so
 * it can carry the full esports treatment that only exists in the download:
 * the metallic gradient headline, the floodlit pitch with light beams and a
 * hex-tech vignette, glowing hexagonal player cards wired together with energy
 * lines, rating and position pills, and the WARYAA GAMING chrome.
 *
 * Drawing from data (instead of capturing the DOM) keeps the export fully
 * deterministic and immune to the layout quirks of the on-screen widget — and
 * because every avatar is loaded CORS-clean and falls back to an initials
 * badge, no external image can break or taint the render.
 */
import { notifySaveOutcome, saveImage } from "@/lib/save-image";
import { toast } from "@/hooks/use-toast";

/** The player fields the poster needs (structurally a subset of PitchPlayer). */
export interface TotwPosterPlayer {
  /** 1-based strength rank of the week (#1 is the star player). */
  rank: number;
  name: string;
  avatarUrl: string | null;
  position: string;
  goals: number;
  assists: number;
  /** Overall performance rating for the week (0–10). */
  performance: number;
  starred: boolean;
}

/** Everything the poster renderer needs, gathered by the component. */
export interface TotwPosterData {
  /** Base file name — sanitised here; `.png` is appended by `saveImage`. */
  filename: string;
  /** Selected week label, e.g. "Round 5" (headline sub-line + panel pill). */
  roundLabel: string | null;
  isComplete: boolean;
  players: TotwPosterPlayer[];
  /** Small print under the pitch, e.g. "Selected automatically … #1 to #11". */
  caption: string | null;
}

const W = 1080;
const PAD_X = 44;
const FONT_STACK = "system-ui, -apple-system, 'Segoe UI', sans-serif";
const WG_LOGO_SRC = `${import.meta.env.BASE_URL}waryaalogo-removebg-preview.png`;

const C = {
  brandBlue: "#4FB6FF",
  cyan: "#00D9FF",
  cyanSoft: "#CFF4FF",
  gold: "#FFB800",
  text: "#FFFFFF",
  muted: "#93A4C4",
  caption: "#8FA0BF",
} as const;

/** Frame colour tiers — gold for the elite ratings, purple then cyan below. */
const TIER = {
  gold: { frame: "#FFC24A", glow: "rgba(255, 184, 0, 0.8)", text: "#FFC94D" },
  purple: { frame: "#A45CFF", glow: "rgba(139, 53, 255, 0.8)", text: "#B98CFF" },
  cyan: { frame: "#35D6FF", glow: "rgba(0, 217, 255, 0.75)", text: "#6FE5FF" },
} as const;

type Tier = keyof typeof TIER;

interface PlacedPlayer {
  player: TotwPosterPlayer;
  /** Centre of the hexagon on the poster canvas. */
  x: number;
  y: number;
  /** Hexagon circumradius (pointy-top): width = √3·r, height = 2r. */
  r: number;
  /** Widest the player's name may render without touching a neighbour. */
  nameMax: number;
  img: HTMLImageElement | null;
  tier: Tier;
}

function sanitizeFilename(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "waryaa-team-of-the-week";
}

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");
}

function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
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

/** Pointy-top hexagon (flat left/right sides) — the FUT-style player card. */
function hexPath(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number): void {
  ctx.beginPath();
  for (let i = 0; i < 6; i++) {
    const angle = (Math.PI / 180) * (60 * i - 90);
    const px = cx + r * Math.cos(angle);
    const py = cy + r * Math.sin(angle);
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
}

function starPath(ctx: CanvasRenderingContext2D, cx: number, cy: number, outer: number, inner: number): void {
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const angle = (Math.PI / 180) * (36 * i - 90);
    const rad = i % 2 === 0 ? outer : inner;
    const px = cx + rad * Math.cos(angle);
    const py = cy + rad * Math.sin(angle);
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
}

/** Draw text letter by letter for reliable letter-spacing on every browser. */
function drawTracked(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  tracking: number,
  align: "left" | "right" = "left",
): number {
  const chars = [...text];
  const widths = chars.map((char) => ctx.measureText(char).width);
  const total = widths.reduce((sum, charW) => sum + charW, 0) + tracking * Math.max(chars.length - 1, 0);
  let cursor = align === "left" ? x : x - total;
  chars.forEach((char, index) => {
    ctx.fillText(char, cursor, y);
    cursor += widths[index] + tracking;
  });
  return total;
}

/** Cover-fit an image into a box (the canvas equivalent of object-fit: cover). */
function coverDraw(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  const scale = Math.max(w / img.width, h / img.height);
  const dw = img.width * scale;
  const dh = img.height * scale;
  ctx.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("image failed to load"));
    img.src = src;
  });
}

/**
 * Avatars may live on other hosts — load them CORS-clean. A blocked or slow
 * avatar simply resolves to `null` and the card falls back to an initials
 * badge, so it can never taint the canvas or hang the export.
 */
function loadAvatar(url: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    let settled = false;
    const done = (result: HTMLImageElement | null) => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };
    img.onload = () => done(img);
    img.onerror = () => done(null);
    window.setTimeout(() => done(null), 4000);
    img.src = url;
  });
}

/** Faint hex-tech grid used in the darkened bands of the pitch. */
function drawHexPattern(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number): void {
  const r = 26;
  const dx = r * Math.sqrt(3);
  const dy = r * 1.5;
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  ctx.strokeStyle = "rgba(170, 225, 255, 0.07)";
  ctx.lineWidth = 1.5;
  let rowIndex = 0;
  for (let yy = y - dy; yy < y + h + dy; yy += dy) {
    const offset = rowIndex % 2 === 1 ? dx / 2 : 0;
    for (let xx = x - dx + offset; xx < x + w + dx; xx += dx) {
      hexPath(ctx, xx, yy, r * 0.86);
      ctx.stroke();
    }
    rowIndex += 1;
  }
  ctx.restore();
}

/** One glowing hexagonal player card: photo, frame, pills, name and stats. */
function drawPlayerCard(ctx: CanvasRenderingContext2D, p: PlacedPlayer): void {
  const { x, y, r, nameMax, img, tier } = p;
  const colors = TIER[tier];

  // Soft aura behind the card.
  ctx.save();
  hexPath(ctx, x, y, r + 6);
  ctx.shadowColor = colors.glow;
  ctx.shadowBlur = 26;
  ctx.fillStyle = "rgba(4, 10, 26, 0.9)";
  ctx.fill();
  ctx.restore();

  // Photo (or initials badge), clipped to the hexagon.
  ctx.save();
  hexPath(ctx, x, y, r - 5);
  ctx.clip();
  if (img) {
    coverDraw(ctx, img, x - (r - 5) * 0.866, y - (r - 5), (r - 5) * 1.732, (r - 5) * 2);
    ctx.strokeStyle = "rgba(3, 8, 20, 0.55)";
    ctx.lineWidth = 22;
    hexPath(ctx, x, y, r - 5);
    ctx.stroke();
  } else {
    const badge = ctx.createRadialGradient(x, y - r * 0.2, 4, x, y, r);
    badge.addColorStop(0, "#1B2C5C");
    badge.addColorStop(1, "#0A1230");
    ctx.fillStyle = badge;
    ctx.fillRect(x - r, y - r, r * 2, r * 2);
    ctx.fillStyle = "rgba(255, 255, 255, 0.92)";
    ctx.font = `900 ${Math.round(r * 0.5)}px ${FONT_STACK}`;
    ctx.textAlign = "center";
    ctx.fillText(initials(p.player.name), x, y + r * 0.18);
    ctx.textAlign = "left";
  }
  ctx.restore();

  // Glowing frame + inner hairline.
  ctx.save();
  hexPath(ctx, x, y, r - 2.5);
  ctx.strokeStyle = colors.frame;
  ctx.lineWidth = 4;
  ctx.shadowColor = colors.glow;
  ctx.shadowBlur = 18;
  ctx.stroke();
  ctx.shadowBlur = 0;
  hexPath(ctx, x, y, r - 9);
  ctx.strokeStyle = "rgba(255, 255, 255, 0.28)";
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.restore();

  // The star player gets an extra golden aura.
  if (p.player.starred) {
    ctx.save();
    hexPath(ctx, x, y, r + 7);
    ctx.strokeStyle = "rgba(255, 200, 80, 0.65)";
    ctx.lineWidth = 2.5;
    ctx.shadowColor = "rgba(255, 184, 0, 0.8)";
    ctx.shadowBlur = 26;
    ctx.stroke();
    ctx.restore();
  }

  // Rating pill on the upper-right edge of the hexagon.
  const rating = p.player.performance.toFixed(1);
  ctx.font = `800 17px ${FONT_STACK}`;
  const pillW = ctx.measureText(rating).width + 26;
  const pillH = 30;
  const pillX = x + r * 0.86 - pillW / 2;
  const pillY = y - r * 0.6 - pillH / 2;
  roundRectPath(ctx, pillX, pillY, pillW, pillH, pillH / 2);
  ctx.fillStyle = "rgba(5, 11, 28, 0.94)";
  ctx.fill();
  ctx.strokeStyle = colors.frame;
  ctx.lineWidth = 1.6;
  ctx.shadowColor = colors.glow;
  ctx.shadowBlur = 12;
  ctx.stroke();
  ctx.shadowBlur = 0;
  ctx.fillStyle = colors.text;
  ctx.textAlign = "center";
  ctx.fillText(rating, pillX + pillW / 2, pillY + pillH / 2 + 6);

  // Position pill on the lower edge.
  ctx.font = `800 12.5px ${FONT_STACK}`;
  const posW = ctx.measureText(p.player.position).width + 24;
  const posH = 25;
  const posX = x - posW / 2;
  const posY = y + r * 0.82 - posH / 2;
  roundRectPath(ctx, posX, posY, posW, posH, 8);
  ctx.fillStyle = "rgba(6, 10, 24, 0.95)";
  ctx.fill();
  ctx.strokeStyle = "rgba(255, 255, 255, 0.4)";
  ctx.lineWidth = 1.4;
  ctx.stroke();
  ctx.fillStyle = C.text;
  ctx.fillText(p.player.position, x, posY + posH / 2 + 4.5);

  // Name + weekly contribution, auto-shrunk to the column width.
  let nameFont = 21;
  ctx.font = `800 ${nameFont}px ${FONT_STACK}`;
  while (nameFont > 13 && ctx.measureText(p.player.name).width > nameMax) {
    nameFont -= 1;
    ctx.font = `800 ${nameFont}px ${FONT_STACK}`;
  }
  ctx.fillStyle = C.text;
  ctx.fillText(p.player.name, x, y + r + 36);
  ctx.font = `600 15px ${FONT_STACK}`;
  ctx.fillStyle = C.muted;
  ctx.fillText(`#${p.player.rank} - ${p.player.goals + p.player.assists} GA`, x, y + r + 60);
  ctx.textAlign = "left";
}

/**
 * Render the whole poster from the week's data and hand the PNG to the
 * device's best save flow (download sheet on phones, file download on desktop).
 */
export async function renderTotwPoster(data: TotwPosterData): Promise<void> {
  try {
    const measure = document.createElement("canvas").getContext("2d");
    if (!measure) throw new Error("Canvas 2D is not available");

    // ── Group the ranked players into pitch rows (attack → keeper) ──
    const ROW_OF: Record<string, number> = { RW: 0, ST: 0, LW: 0, CM: 1, RB: 2, CB: 2, LB: 2, GK: 3 };
    const buckets: TotwPosterPlayer[][] = [[], [], [], []];
    [...data.players]
      .sort((a, b) => a.rank - b.rank)
      .forEach((player) => {
        buckets[ROW_OF[player.position] ?? 1].push(player);
      });
    const rows = buckets.filter((bucket) => bucket.length > 0);
    const rowsCount = rows.length;

    // ── Vertical layout (CSS px on the 1080px-wide canvas) ──
    const pitchH = rowsCount === 0 ? 400 : 130 + rowsCount * 310;
    const headY = 42;
    const headlineBaseline = 206;
    const roundBaseline = 262;
    const panelTop = 308;
    const panelX = 36;
    const panelW = W - panelX * 2;
    const pad = 26;
    const pitchX = panelX + pad;
    const pitchW = panelW - pad * 2;
    const pitchTop = panelTop + 94;
    const pitchBottom = pitchTop + pitchH;
    const captionBaseline = pitchBottom + 46;
    const panelBottom = captionBaseline + 20;
    const footerTop = panelBottom + 36;
    const footerH = 78;
    const H = footerTop + footerH;

    // ── Headline size — auto-shrunk to the poster width ──
    const headlineWords = ["Team", "of", "the", "Week"];
    let headlineFont = 90;
    const headlineWidth = (font: number) => {
      measure.font = `900 ${font}px ${FONT_STACK}`;
      return headlineWords.reduce(
        (sum, word, index) => sum + measure.measureText(word).width + (index ? font * 0.26 : 0),
        0,
      );
    };
    while (headlineFont > 54 && headlineWidth(headlineFont) > W - PAD_X * 2) headlineFont -= 2;

    // ── Place every player on the pitch ──
    const tierOf = (player: TotwPosterPlayer): Tier =>
      player.performance >= 9.8 ? "gold" : player.performance >= 9 ? "purple" : "cyan";
    const placed: PlacedPlayer[] = [];
    rows.forEach((rowPlayers, rowIndex) => {
      const y = pitchTop + pitchH * (rowsCount === 1 ? 0.5 : 0.15 + (0.71 * rowIndex) / (rowsCount - 1));
      rowPlayers.forEach((player, colIndex) => {
        const hexW = Math.min(200, Math.max(150, (pitchW / (rowPlayers.length + 1)) * 0.92));
        placed.push({
          player,
          x: pitchX + (pitchW * (colIndex + 1)) / (rowPlayers.length + 1),
          y,
          r: hexW / Math.sqrt(3),
          nameMax: pitchW / (rowPlayers.length + 1) - 16,
          img: null,
          tier: tierOf(player),
        });
      });
    });

    // ── Avatars + logo, all before any drawing ──
    const avatarImages = new Map<string, HTMLImageElement | null>();
    await Promise.all(
      [...new Set(placed.map((p) => p.player.avatarUrl).filter((url): url is string => !!url))].map(async (url) => {
        avatarImages.set(url, await loadAvatar(url));
      }),
    );
    placed.forEach((p) => {
      p.img = p.player.avatarUrl ? avatarImages.get(p.player.avatarUrl) ?? null : null;
    });

    let logo: HTMLImageElement | null = null;
    try {
      logo = await loadImage(WG_LOGO_SRC);
    } catch {
      logo = null;
    }

    // ── Canvas ──
    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas 2D is not available");
    ctx.textBaseline = "alphabetic";
    ctx.textAlign = "left";

    // Everything is clipped to the rounded poster silhouette.
    ctx.save();
    roundRectPath(ctx, 0, 0, W, H, 30);
    ctx.clip();

    // ── Backdrop: navy gradient, arena glows and a scatter of star dots ──
    const bg = ctx.createLinearGradient(0, 0, 0, H);
    bg.addColorStop(0, "#0A1230");
    bg.addColorStop(0.5, "#060C22");
    bg.addColorStop(1, "#0B1433");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);
    const orb = (x: number, y: number, radius: number, color: string) => {
      const grad = ctx.createRadialGradient(x, y, 0, x, y, radius);
      grad.addColorStop(0, color);
      grad.addColorStop(1, "rgba(0, 0, 0, 0)");
      ctx.fillStyle = grad;
      ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2);
    };
    orb(90, 60, 320, "rgba(0, 217, 255, 0.14)");
    orb(W + 40, H * 0.42, 340, "rgba(139, 53, 255, 0.13)");
    orb(W * 0.4, H + 60, 320, "rgba(229, 43, 255, 0.1)");
    let seed = 7;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    ctx.fillStyle = "#CFE9FF";
    for (let i = 0; i < 46; i++) {
      ctx.globalAlpha = 0.05 + rand() * 0.16;
      ctx.beginPath();
      ctx.arc(rand() * W, rand() * Math.min(panelTop + 60, H), 0.7 + rand() * 1.5, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    // ── Masthead: WG logo + brand + date chip ──
    const logoH = 58;
    const logoW = logo ? Math.min(130, logoH * (logo.width / logo.height)) : 0;
    if (logo) {
      ctx.save();
      ctx.shadowColor = "rgba(0, 217, 255, 0.55)";
      ctx.shadowBlur = 20;
      ctx.drawImage(logo, PAD_X, headY, logoW, logoH);
      ctx.restore();
    }
    const brandX = PAD_X + (logo ? logoW + 16 : 0);
    ctx.fillStyle = C.brandBlue;
    ctx.font = `900 26px ${FONT_STACK}`;
    ctx.shadowColor = "rgba(0, 150, 255, 0.5)";
    ctx.shadowBlur = 12;
    drawTracked(ctx, "WARYAA", brandX, headY + 25, 4);
    ctx.font = `900 19px ${FONT_STACK}`;
    drawTracked(ctx, "GAMING", brandX, headY + 51, 7);
    ctx.shadowBlur = 0;

    const dateLabel = new Date().toLocaleDateString("en-US", { day: "numeric", month: "short", year: "numeric" });
    ctx.font = `700 18px ${FONT_STACK}`;
    const chipW = ctx.measureText(dateLabel).width + 46;
    const chipH = 46;
    const chipX = W - PAD_X - chipW;
    roundRectPath(ctx, chipX, 40, chipW, chipH, 13);
    ctx.fillStyle = "rgba(3, 10, 26, 0.85)";
    ctx.fill();
    ctx.strokeStyle = "#37D8FF";
    ctx.lineWidth = 2;
    ctx.shadowColor = "rgba(0, 217, 255, 0.75)";
    ctx.shadowBlur = 16;
    ctx.stroke();
    ctx.shadowBlur = 0;
    ctx.fillStyle = "#FFFFFF";
    ctx.textAlign = "center";
    ctx.fillText(dateLabel, chipX + chipW / 2, 40 + chipH / 2 + 6);
    ctx.textAlign = "left";

    // ── Headline: metallic gold with a cyan "of" ──
    let hx = PAD_X;
    const headlineSpace = headlineFont * 0.26;
    headlineWords.forEach((word) => {
      ctx.font = `900 ${headlineFont}px ${FONT_STACK}`;
      const wordW = ctx.measureText(word).width;
      ctx.fillStyle = "rgba(0, 0, 0, 0.5)";
      ctx.fillText(word, hx, headlineBaseline + 5);
      const grad = ctx.createLinearGradient(
        0,
        headlineBaseline - headlineFont * 0.78,
        0,
        headlineBaseline + headlineFont * 0.18,
      );
      if (word.toLowerCase() === "of") {
        grad.addColorStop(0, "#D8F8FF");
        grad.addColorStop(0.55, "#4FC9F5");
        grad.addColorStop(1, "#0E86C8");
        ctx.shadowColor = "rgba(0, 217, 255, 0.5)";
      } else {
        grad.addColorStop(0, "#FFF6D8");
        grad.addColorStop(0.5, "#FFC24A");
        grad.addColorStop(1, "#D88A00");
        ctx.shadowColor = "rgba(255, 170, 0, 0.45)";
      }
      ctx.shadowBlur = 24;
      ctx.fillStyle = grad;
      ctx.fillText(word, hx, headlineBaseline);
      ctx.shadowBlur = 0;
      hx += wordW + headlineSpace;
    });

    // ── Round line under the headline ──
    ctx.fillStyle = C.cyanSoft;
    ctx.font = `800 32px ${FONT_STACK}`;
    ctx.shadowColor = "rgba(0, 217, 255, 0.55)";
    ctx.shadowBlur = 14;
    ctx.fillText(data.roundLabel ?? "This week's best XI", PAD_X, roundBaseline);
    ctx.shadowBlur = 0;

    // ── Glass panel ──
    ctx.save();
    roundRectPath(ctx, panelX, panelTop, panelW, panelBottom - panelTop, 26);
    ctx.shadowColor = "rgba(0, 0, 0, 0.55)";
    ctx.shadowBlur = 34;
    ctx.shadowOffsetY = 16;
    ctx.fillStyle = "rgba(10, 17, 36, 0.94)";
    ctx.fill();
    ctx.shadowColor = "transparent";
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;
    ctx.strokeStyle = "rgba(0, 217, 255, 0.22)";
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.restore();

    // Panel header: star badge, titles and the round controls.
    const badgeSize = 46;
    const badgeX = panelX + pad;
    const badgeY = panelTop + 22;
    const badgeGrad = ctx.createLinearGradient(badgeX, badgeY, badgeX + badgeSize, badgeY + badgeSize);
    badgeGrad.addColorStop(0, "#8B35FF");
    badgeGrad.addColorStop(1, "#E52BFF");
    roundRectPath(ctx, badgeX, badgeY, badgeSize, badgeSize, 13);
    ctx.shadowColor = "rgba(139, 53, 255, 0.8)";
    ctx.shadowBlur = 16;
    ctx.fillStyle = badgeGrad;
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.strokeStyle = "rgba(255, 255, 255, 0.3)";
    ctx.lineWidth = 1.5;
    ctx.stroke();
    starPath(ctx, badgeX + badgeSize / 2, badgeY + badgeSize / 2, 12, 5);
    ctx.fillStyle = "#FFFFFF";
    ctx.fill();

    const titleX = badgeX + badgeSize + 16;
    ctx.fillStyle = C.text;
    ctx.font = `800 19px ${FONT_STACK}`;
    drawTracked(ctx, "TEAM OF THE WEEK", titleX, badgeY + 21, 2.5);
    ctx.fillStyle = C.muted;
    ctx.font = `600 13.5px ${FONT_STACK}`;
    ctx.fillText(`${data.roundLabel ?? "All rounds"}${data.isComplete ? " · complete" : ""}`, titleX, badgeY + 42);

    // Right controls: prev chevron · round pill · next chevron (decorative).
    const btnW = 44;
    const btnH = 36;
    const controlY = panelTop + 27;
    const pillText = data.roundLabel ?? "All rounds";
    ctx.font = `700 15px ${FONT_STACK}`;
    const pillW = ctx.measureText(pillText).width + 46;
    const controlsRight = panelX + panelW - pad;
    const drawControlBtn = (x: number, dir: -1 | 1) => {
      roundRectPath(ctx, x, controlY, btnW, btnH, 10);
      ctx.fillStyle = "rgba(11, 19, 51, 0.9)";
      ctx.fill();
      ctx.strokeStyle = "rgba(0, 217, 255, 0.35)";
      ctx.lineWidth = 1.5;
      ctx.stroke();
      const cx = x + btnW / 2;
      const cy = controlY + btnH / 2;
      ctx.beginPath();
      ctx.moveTo(cx - dir * 3.5, cy - 6);
      ctx.lineTo(cx + dir * 3.5, cy);
      ctx.lineTo(cx - dir * 3.5, cy + 6);
      ctx.strokeStyle = "#A7B4D0";
      ctx.lineWidth = 2.6;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.stroke();
    };
    const pillX = controlsRight - btnW - 8 - pillW;
    drawControlBtn(controlsRight - btnW, 1);
    drawControlBtn(pillX - 8 - btnW, -1);
    roundRectPath(ctx, pillX, controlY, pillW, btnH, 10);
    ctx.fillStyle = "rgba(11, 19, 51, 0.9)";
    ctx.fill();
    ctx.strokeStyle = "rgba(139, 53, 255, 0.55)";
    ctx.stroke();
    ctx.fillStyle = C.text;
    ctx.fillText(pillText, pillX + 14, controlY + btnH / 2 + 5);
    const caretX = pillX + pillW - 16;
    const caretY = controlY + btnH / 2;
    ctx.beginPath();
    ctx.moveTo(caretX - 5, caretY - 3);
    ctx.lineTo(caretX + 5, caretY - 3);
    ctx.lineTo(caretX, caretY + 3.5);
    ctx.closePath();
    ctx.fillStyle = "#A7B4D0";
    ctx.fill();

    // ── The floodlit pitch ──
    ctx.save();
    roundRectPath(ctx, pitchX, pitchTop, pitchW, pitchH, 26);
    ctx.shadowColor = "rgba(0, 217, 255, 0.4)";
    ctx.shadowBlur = 30;
    const grass = ctx.createLinearGradient(0, pitchTop, 0, pitchBottom);
    grass.addColorStop(0, "#0E5233");
    grass.addColorStop(0.5, "#0B472B");
    grass.addColorStop(1, "#0A3F26");
    ctx.fillStyle = grass;
    ctx.fill();
    ctx.restore();

    // Interior dressing, clipped to the pitch.
    ctx.save();
    roundRectPath(ctx, pitchX, pitchTop, pitchW, pitchH, 26);
    ctx.clip();

    // Mown stripes.
    const band = pitchH / 12;
    for (let i = 0; i < 12; i += 2) {
      ctx.fillStyle = "rgba(255, 255, 255, 0.045)";
      ctx.fillRect(pitchX, pitchTop + i * band, pitchW, band);
    }

    // Floodlight beams from the top corners.
    const beam = (fromLeft: boolean) => {
      const g = ctx.createLinearGradient(0, pitchTop, 0, pitchTop + pitchH * 0.72);
      g.addColorStop(0, "rgba(190, 242, 255, 0.16)");
      g.addColorStop(1, "rgba(190, 242, 255, 0)");
      ctx.beginPath();
      if (fromLeft) {
        ctx.moveTo(pitchX - 30, pitchTop);
        ctx.lineTo(pitchX + pitchW * 0.34, pitchTop);
        ctx.lineTo(pitchX + pitchW * 0.16, pitchTop + pitchH * 0.72);
        ctx.lineTo(pitchX - pitchW * 0.06, pitchTop + pitchH * 0.72);
      } else {
        ctx.moveTo(pitchX + pitchW + 30, pitchTop);
        ctx.lineTo(pitchX + pitchW * 0.66, pitchTop);
        ctx.lineTo(pitchX + pitchW * 0.84, pitchTop + pitchH * 0.72);
        ctx.lineTo(pitchX + pitchW * 1.06, pitchTop + pitchH * 0.72);
      }
      ctx.closePath();
      ctx.fillStyle = g;
      ctx.fill();
    };
    beam(true);
    beam(false);

    // Hex-tech pattern in the darkened bands.
    drawHexPattern(ctx, pitchX, pitchTop, pitchW, pitchH * 0.2);
    drawHexPattern(ctx, pitchX, pitchBottom - pitchH * 0.2, pitchW, pitchH * 0.2);

    // Vignette top and bottom.
    const vigTop = ctx.createLinearGradient(0, pitchTop, 0, pitchTop + pitchH * 0.24);
    vigTop.addColorStop(0, "rgba(2, 8, 22, 0.55)");
    vigTop.addColorStop(1, "rgba(2, 8, 22, 0)");
    ctx.fillStyle = vigTop;
    ctx.fillRect(pitchX, pitchTop, pitchW, pitchH * 0.24);
    const vigBottom = ctx.createLinearGradient(0, pitchBottom - pitchH * 0.26, 0, pitchBottom);
    vigBottom.addColorStop(0, "rgba(2, 8, 22, 0)");
    vigBottom.addColorStop(1, "rgba(2, 8, 22, 0.6)");
    ctx.fillStyle = vigBottom;
    ctx.fillRect(pitchX, pitchBottom - pitchH * 0.26, pitchW, pitchH * 0.26);

    // White pitch markings.
    const inset = 16;
    const mx = pitchX + inset;
    const my = pitchTop + inset;
    const mw = pitchW - inset * 2;
    const mh = pitchH - inset * 2;
    ctx.strokeStyle = "rgba(255, 255, 255, 0.32)";
    ctx.lineWidth = 2.5;
    roundRectPath(ctx, mx, my, mw, mh, 10);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(mx, my + mh / 2);
    ctx.lineTo(mx + mw, my + mh / 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(mx + mw / 2, my + mh / 2, pitchW * 0.115, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = "rgba(255, 255, 255, 0.6)";
    ctx.beginPath();
    ctx.arc(mx + mw / 2, my + mh / 2, 4, 0, Math.PI * 2);
    ctx.fill();
    const boxW = pitchW * 0.56;
    const boxH = pitchH * 0.155;
    const sixW = pitchW * 0.3;
    const sixH = pitchH * 0.068;
    [my, my + mh - boxH].forEach((boxY, end) => {
      ctx.strokeRect(mx + (mw - boxW) / 2, boxY, boxW, boxH);
      ctx.strokeRect(mx + (mw - sixW) / 2, end === 0 ? my : my + mh - sixH, sixW, sixH);
      ctx.beginPath();
      ctx.arc(mx + mw / 2, end === 0 ? my + mh * 0.115 : my + mh * 0.885, 3.5, 0, Math.PI * 2);
      ctx.fill();
    });

    // ── Energy lines wiring the team together (under the cards) ──
    if (placed.length > 0) {
      const byRow = new Map<number, PlacedPlayer[]>();
      placed.forEach((p) => {
        const list = byRow.get(p.y) ?? [];
        list.push(p);
        byRow.set(p.y, list);
      });
      const rowList = [...byRow.entries()].sort((a, b) => a[0] - b[0]).map(([, value]) => value);
      const line = (a: PlacedPlayer, b: PlacedPlayer, alpha: number) => {
        const mxp = (a.x + b.x) / 2;
        const myp = (a.y + b.y) / 2;
        const sag = a.y === b.y ? -Math.abs(b.x - a.x) * 0.16 : (b.x - a.x) * 0.1;
        const stroke = (width: number, style: string) => {
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.quadraticCurveTo(mxp, myp + sag, b.x, b.y);
          ctx.lineWidth = width;
          ctx.strokeStyle = style;
          ctx.stroke();
        };
        stroke(6, `rgba(0, 217, 255, ${alpha * 0.3})`);
        ctx.shadowColor = "rgba(0, 217, 255, 0.8)";
        ctx.shadowBlur = 12;
        stroke(2, `rgba(190, 245, 255, ${alpha})`);
        ctx.shadowBlur = 0;
      };
      rowList.forEach((row, rowIndex) => {
        for (let j = 0; j + 1 < row.length; j++) line(row[j], row[j + 1], 0.5);
        const next = rowList[rowIndex + 1];
        if (next) {
          row.forEach((p) => {
            const targets = [...next]
              .sort((m, n) => Math.abs(m.x - p.x) - Math.abs(n.x - p.x))
              .slice(0, next.length === 1 ? 1 : 2);
            targets.forEach((q) => line(p, q, 0.38));
          });
        }
      });
    } else {
      // Empty week — say so on the pitch instead of drawing cards.
      ctx.fillStyle = "rgba(220, 235, 255, 0.78)";
      ctx.font = `700 18px ${FONT_STACK}`;
      ctx.textAlign = "center";
      ctx.fillText("No tournament statistics recorded for this week yet.", W / 2, pitchTop + pitchH / 2);
      ctx.fillText("The Team of the Week appears as soon as a fixture result is approved.", W / 2, pitchTop + pitchH / 2 + 30);
      ctx.textAlign = "left";
    }

    // ── The hexagonal player cards ──
    placed.forEach((p) => drawPlayerCard(ctx, p));
    ctx.restore(); // pitch interior clip

    // Glowing rim around the pitch.
    roundRectPath(ctx, pitchX, pitchTop, pitchW, pitchH, 26);
    ctx.strokeStyle = "rgba(0, 217, 255, 0.6)";
    ctx.lineWidth = 2.5;
    ctx.shadowColor = "rgba(0, 217, 255, 0.5)";
    ctx.shadowBlur = 22;
    ctx.stroke();
    ctx.shadowBlur = 0;

    // ── Caption under the pitch ──
    if (data.caption) {
      let captionFont = 15.5;
      ctx.font = `600 ${captionFont}px ${FONT_STACK}`;
      while (captionFont > 11 && ctx.measureText(data.caption).width > panelW - 56) {
        captionFont -= 0.5;
        ctx.font = `600 ${captionFont}px ${FONT_STACK}`;
      }
      ctx.fillStyle = C.caption;
      ctx.textAlign = "center";
      ctx.fillText(data.caption, W / 2, captionBaseline);
      ctx.textAlign = "left";
    }

    // ── Footer bar ──
    ctx.fillStyle = "rgba(4, 9, 22, 0.96)";
    ctx.fillRect(0, footerTop, W, footerH);
    const footerLine = ctx.createLinearGradient(PAD_X, 0, W - PAD_X, 0);
    footerLine.addColorStop(0, "rgba(0, 217, 255, 0)");
    footerLine.addColorStop(0.5, "rgba(0, 217, 255, 0.55)");
    footerLine.addColorStop(1, "rgba(0, 217, 255, 0)");
    ctx.fillStyle = footerLine;
    ctx.fillRect(0, footerTop, W, 2);
    ctx.fillStyle = "#FFFFFF";
    ctx.font = `800 16px ${FONT_STACK}`;
    drawTracked(ctx, "WARYAA GAMING", PAD_X + 4, footerTop + footerH / 2 + 6, 2.5);
    ctx.fillStyle = C.cyan;
    ctx.font = `800 14px ${FONT_STACK}`;
    drawTracked(ctx, "PLAY • COMPETE • WIN", W - PAD_X - 4, footerTop + footerH / 2 + 5, 2.5, "right");

    // Poster border.
    roundRectPath(ctx, 1.5, 1.5, W - 3, H - 3, 29);
    ctx.strokeStyle = "rgba(90, 170, 255, 0.28)";
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.restore(); // poster silhouette clip

    // ── Hand the finished poster to the device's best save flow ──
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("Canvas export failed");
    notifySaveOutcome(await saveImage(blob, `${sanitizeFilename(data.filename)}.png`));
  } catch (err) {
    console.error("TOTW poster export failed:", err);
    toast({
      title: "Export failed",
      description:
        err instanceof Error && err.message
          ? `${err.message} — please try again.`
          : "Could not render the Team of the Week poster. Please try again.",
      variant: "destructive",
    });
  }
}