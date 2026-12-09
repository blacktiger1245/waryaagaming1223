import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw, LoaderCircle, Shield, Trash2 } from "lucide-react";

interface ClanCreationLog {
  id: number;
  name: string;
  tag: string | null;
  division: string;
  presidentId: number | null;
  presidentName: string;
  createdAt: string | null;
}

async function apiFetch(path: string, opts?: RequestInit) {
  const r = await fetch(path, { credentials: "include", ...opts });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error ?? "Request failed");
  return data;
}

export default function AdminClanCreationLogsPage() {
  const qc = useQueryClient();
  const { data: items = [], isLoading, isFetching, refetch } = useQuery<ClanCreationLog[]>({
    queryKey: ["admin-clan-creation-logs"],
    queryFn: () => apiFetch("/api/admin/clan-creation-logs").then((r: any) => r.logs ?? []),
  });

  return (
    <div className="max-w-6xl mx-auto space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-black uppercase tracking-tight flex items-center gap-2.5">
            <Shield className="w-6 h-6 text-primary" /> Clan Creation Logs
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Every clan (team) that was created, with its President and division.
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
          <Shield className="w-10 h-10 text-muted-foreground opacity-30" />
          <p className="font-bold text-muted-foreground">No clan creation logs yet</p>
          <p className="text-sm text-muted-foreground">
            They appear here automatically when a new clan is registered.
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-border bg-card">
          <table className="w-full text-sm min-w-[820px]">
            <thead>
              <tr className="border-b border-border text-left text-[11px] uppercase tracking-wider text-muted-foreground">
                <th className="px-4 py-3">Clan Name</th>
                <th className="px-4 py-3">Tag</th>
                <th className="px-4 py-3">Division</th>
                <th className="px-4 py-3">President</th>
                <th className="px-4 py-3 text-right">President ID</th>
                <th className="px-4 py-3">Created</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {items.map((log) => (
                <tr key={log.id} className="hover:bg-muted/40 transition-colors align-middle">
                  <td className="px-4 py-3 font-bold">{log.name}</td>
                  <td className="px-4 py-3 font-mono text-xs">{log.tag ?? "—"}</td>
                  <td className="px-4 py-3">
                    <span className="text-[10px] font-bold uppercase tracking-wide text-muted-foreground">
                      {log.division.replace("_", " ").toUpperCase()}
                    </span>
                  </td>
                  <td className="px-4 py-3">{log.presidentName}</td>
                  <td className="px-4 py-3 text-right font-mono text-xs">{log.presidentId ?? "—"}</td>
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