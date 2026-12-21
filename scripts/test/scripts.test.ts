import { expect, test } from "bun:test";
import { git, parseOmpLock, syncAge } from "../lib.ts";

test("omp.lock.json validation", () => {
  const ok = { repo: "can1357/oh-my-pi", tag: null, commit: "a".repeat(40), syncedAt: "2026-11-25" };
  expect(parseOmpLock(JSON.stringify(ok)).tag).toBeNull();
  expect(() => parseOmpLock(JSON.stringify({ ...ok, commit: "abc" }))).toThrow("commit");
  expect(() => parseOmpLock(JSON.stringify({ ...ok, syncedAt: "soon" }))).toThrow("syncedAt");
});

test("git helper reports command output", () => {
  const r = git(process.cwd(), ["rev-parse", "--is-inside-work-tree"]);
  expect(r.ok).toBe(true);
  expect(r.out).toBe("true");
});

test("sync is due after 45 days", () => {
  const lock = { repo: "a/b", tag: null, commit: "a".repeat(40), syncedAt: "2026-01-01" };
  expect(syncAge(lock, Date.parse("2026-02-14"))).toEqual({ days: 44, due: false });
  expect(syncAge(lock, Date.parse("2026-02-15"))).toEqual({ days: 45, due: true });
});
