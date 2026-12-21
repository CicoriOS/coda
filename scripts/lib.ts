// Shared logic for the sync/update scripts.
import { spawnSync } from "node:child_process";

export interface OmpLock {
  repo: string;
  /** Release tag, or null for an untagged snapshot of the default branch. */
  tag: string | null;
  commit: string;
  /** Nearest released tag when `tag` is null (information only). */
  baseTag?: string;
  /** Official release assets: platform -> { name, sha256 } (only needed if the official binary route is used, V5). */
  assets?: Record<string, { name: string; sha256: string }>;
  chromium?: string;
  syncedAt: string;
}

export function parseOmpLock(text: string): OmpLock {
  const j: unknown = JSON.parse(text);
  const o = j && typeof j === "object" ? (j as Record<string, unknown>) : {};
  if (typeof o.repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(o.repo)) throw new Error("omp.lock.json: invalid repo");
  if (o.tag !== null && typeof o.tag !== "string") throw new Error("omp.lock.json: tag must be a string or null");
  if (typeof o.commit !== "string" || !/^[0-9a-f]{40}$/.test(o.commit)) throw new Error("omp.lock.json: commit must be a 40-char sha");
  if (typeof o.syncedAt !== "string" || Number.isNaN(Date.parse(o.syncedAt))) throw new Error("omp.lock.json: syncedAt must be an ISO date");
  return o as unknown as OmpLock;
}

export function git(cwd: string, args: string[], input?: string) {
  const r = spawnSync("git", args, { cwd, input, encoding: "utf8" });
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}

export const SYNC_INTERVAL_DAYS = 45;

/** omp-sync.md: roughly every 45 days. */
export function syncAge(lock: OmpLock, now = Date.now()): { days: number; due: boolean } {
  const days = Math.floor((now - Date.parse(lock.syncedAt)) / 86_400_000);
  return { days, due: days >= SYNC_INTERVAL_DAYS };
}
