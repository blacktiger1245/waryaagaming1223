/**
 * Build API URLs for both Replit's same-origin `/api` routing and deployments
 * where the frontend and API are hosted at different origins.
 *
 * VITE_API_URL should be the API origin (for example, https://api.example.com).
 * The API path remains `/api/...` so the default Replit routing needs no setup.
 */
const configuredApiOrigin = (import.meta.env.VITE_API_URL as string | undefined)?.trim().replace(/\/+$/, "");
const appBasePath = import.meta.env.BASE_URL.replace(/\/$/, "");

export function apiUrl(path: string): string {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  // Routed through nginx on the same origin in production; VITE_API_URL wins if set.
  return `${configuredApiOrigin ?? ""}${appBasePath === "" ? "" : appBasePath}${normalizedPath}`;
}

// Convenience JSON fetch wrapper used by admin pages: throws on non-2xx with the
// server's error message, returns parsed JSON otherwise.
export async function apiFetch<T = unknown>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(apiUrl(path), {
    credentials: "include",
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const message = (data as { error?: string } | null)?.error ?? `Request failed (${res.status})`;
    throw new Error(message);
  }
  return data as T;
}

export function storageUrl(objectPath: string | null | undefined): string | undefined {
  if (!objectPath) return undefined;
  if (/^(?:https?:|data:|blob:)/i.test(objectPath)) return objectPath;
  // Some older registrations stored the API path instead of the raw
  // object-storage path. Do not prefix those paths a second time.
  if (objectPath.startsWith("/api/storage/") || objectPath === "/api/storage") {
    return apiUrl(objectPath);
  }
  return apiUrl(`/api/storage${objectPath.startsWith("/") ? objectPath : `/${objectPath}`}`);
}

export async function uploadTeamLogo(file: File): Promise<string> {
  const response = await fetch(apiUrl("/api/storage/uploads/team-logo/direct"), {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": file.type },
    body: file,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error ?? "Failed to upload team logo");
  if (typeof data.objectPath !== "string" || !data.objectPath) {
    throw new Error("The logo upload did not return a file path");
  }
  return data.objectPath;
}

export interface Referee {
  id: number;
  username: string;
  displayName: string | null;
  avatarUrl: string | null;
  role: string;
  country: string | null;
  matchesPlayed: number;
  matchesWon: number;
  rating: number;
  verified: boolean;
  points: number;
}

/** Referees are users granted the `referee` role — always read live so the list
 *  stays in sync with each user's role & account info. */
export async function fetchReferees(): Promise<Referee[]> {
  const res = await fetch(apiUrl("/api/players/referees"), { credentials: "include" });
  if (!res.ok) throw new Error("Failed to load referees");
  return res.json() as Promise<Referee[]>;
}

/** A player a clan can sign, as returned by `/teams/:id/recruit-candidates`. */
export interface RecruitCandidate {
  id: number;
  username: string;
  displayName: string | null;
  name: string;
  avatarUrl: string | null;
  country: string | null;
  points: number;
  rating: number;
  /** Market Value in M coins — for a contracted player this is what signing costs. */
  marketValue: number;
  /**
   * The actual price of the signing, in whole millions. A free agent (no clan)
   * is NOT free: he costs a flat 5M, so this is 5 while `marketValue` may differ.
   */
  signingFeeM: number;
  /** The same price in WG Coins. */
  feeCoins: number;
  isFreeAgent: boolean;
  teamId: number | null;
  teamName: string | null;
  /** The seat he holds in the clan he is in right now (null = free agent). */
  theirClanRole: "president" | "coach" | "captain" | "player" | null;
  /** False for a clan President, who must hand over his own club first. */
  canBeSigned: boolean;
}

/**
 * Every player this clan could sign (its own squad excluded), searchable by name
 * or username.
 *
 * With `freeAgentsOnly` the list is narrowed to players who are NOT in any clan
 * — the direct "Add Player" flow: the manager picks one, chooses the contract
 * length (1 or 2 seasons) and the player joins immediately, with no WG Coins.
 */
export async function fetchRecruitCandidates(teamId: number, search = "", freeAgentsOnly = false): Promise<RecruitCandidate[]> {
  const term = search.trim();
  const params = new URLSearchParams();
  if (term) params.set("search", term);
  if (freeAgentsOnly) params.set("freeAgents", "1");
  const query = params.size > 0 ? `?${params.toString()}` : "";
  const res = await fetch(apiUrl(`/api/teams/${teamId}/recruit-candidates${query}`), {
    credentials: "include",
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error((data as { error?: string } | null)?.error ?? "Failed to load players");
  }
  return (data as { candidates?: RecruitCandidate[] } | null)?.candidates ?? [];
}