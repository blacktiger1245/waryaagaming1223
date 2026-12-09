import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw, LoaderCircle, Coin, Trash2, Eye } from "lucide-react";

interface WGCoinLog {
  id: number;
  playerId: number;
  username: string | null;
  displayName: string | null;
  kind: "top_up" | "spend";
  item: string | null;
  coins: number;
  priceUsd: number | null;
  stripeSessionId: string | null;
  createdAt: string | null;
}

async function apiFetch(path: string, opts?: RequestInit) {
  const r = await fetch(path, { credentials: "include", ...opts });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error ?? "Request failed");
  return data;
}

const KIND_COLORS: Record<string, string> = {
  top_up: "bg-blue-500/10 text-blue-400 border-blue-500/30",
  spend: "bg-orange-500/10 text-orange-400 border-orange-500/30",
};

export default function AdminWgCoinsLogsPage() {
  const qc = useQueryClient();
  const { data: items = [], isLoading, isFetching, refetch } = useQuery<WGCoinLog[]>({
    queryKey: ["admin-wg-coins-logs"],
    queryFn: () => apiFetch("/api/admin/wg-coins-logs").then((r: any) => r.logs ?? []),
  });

  return (
    <div className="max-w-6xl mx-auto space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-black uppercase tracking-tight flex items-center gap-2.5">
            <Coin className="w-6 h-6 text-primary" /> WG Coins Logs
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Every WG Coins top-up (purchase) and spend (clan role, player transfer).
          </p>
        </div>
        <div className="flex items-center gap-2">
          {items.length > 0 && (
            <span className="text-xs font-bold text-muted-foreground">
              {items.length} log{items.length === 1 ? "" : "s"}
            </span>
          )}
          <button
            onClick={() => refetch()}
            disabled={isFetching}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-xs font-bold uppercase tracking-wide hover:bg-muted transition-colors disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isFetching ? "animate-spin" : ""}`} /> Refresh
          </button>
        </div>
      </div>

      {isLoading ? (
        <div className="flex justify-center py-16 text-muted-foreground text-sm">
          <LoaderCircle className="w-5 h-5 animate-spin mr-2" /> Loading…
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-xl border border-border bg-card p-12 flex flex-col items-center gap-3 text-center">
          <Coin className="w-10 h-10 text-muted-foreground opacity-30" />
          <p className="font-bold text-muted-foreground">No WG Coins logs yet</p>
          <p className="text-sm text-muted-foreground">
            They appear here automatically when a player buys or spends WG Coins.
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-border bg-card">
          <table className="w-full text-sm min-w-[900px]">
            <thead>
              <tr className="border-b border-border text-left text-[11px] uppercase tracking-wider text-muted-foreground">
                <th className="px-4 py-3">Player</th>
                <th className="px-4 py-3">Type</th>
                <th className="px-4 py-3">Item / Package</th>
                <th className="px-4 py-3 text-right">Coins</th>
                <th className="px-4 py-3 text-right">Price (USD)</th>
                <th className="px-4 py-3">Created</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {items.map((log) => (
                <tr key={log.id} className="hover:bg-muted/40 transition-colors align-middle">
                  <td className="px-4 py-3">
                    <div className="font-bold">{log.displayName ?? log.username ?? "Unknown"}</div>
                    <div className="text-xs text-muted-foreground">ID: {log.playerId}</div>
                  </td>
                  <td className="px-4 py-3">
                    <span className={`text-[10px] font-black px-2 py-0.5 rounded-full border uppercase tracking-wider ${KIND_COLORS[log.kind] ?? "bg-zinc-500/10 text-zinc-400 border-zinc-500/30"}`}>
                      {log.kind}
                    </span>
                  </td>
                  <td className="px-4 py-3 font-mono text-xs">{log.item ?? "—"}</td>
                  <td className="px-4 py-3 text-right font-mono">{log.coins.toLocaleString()}</td>
                  <td className="px-4 py-3 text-right">
                    {log.priceUsd != null ? `$${log.priceUsd}` : "—"}
                  </td>
                  <td className="px-4 py-3 text-xs text-muted-foreground">
                    {log.createdAt ? new Date(log.createdAt).toLocaleString() : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}