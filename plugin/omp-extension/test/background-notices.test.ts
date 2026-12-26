import { expect, test } from "bun:test";
import { HttpStatusError, TokenRevokedError } from "../account.ts";
import { createBackgroundNotices } from "../background-notices.ts";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { credentialsLockPath, getFreshAccount, readAccount, refreshAccount, writeAccount } from "../../../packages/connect/src/account.ts";

test("a live refresh owner keeps the lock during an outage and another client adopts its rotation", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "coda-rotation-"));
  const lock = credentialsLockPath(dir);
  const grant = { baseUrl: "https://panel.test", accessToken: "cgc_old", refreshToken: "cgr_old",
    expiresAt: 1, models: [], capabilities: {}, pricing: {} };
  try {
    writeAccount(dir, grant);
    await fs.writeFile(lock, `${process.pid}:1:owner\n`);
    await fs.utimes(lock, 1, 1);
    let sends = 0;
    const next = getFreshAccount({ agentDir: dir, env: {}, via: async () => {
      sends++;
      throw new Error("unexpected second exchange");
    } });
    await Bun.sleep(0);
    writeAccount(dir, { ...grant, accessToken: "cgc_new", refreshToken: "cgr_new", expiresAt: Date.now() + 3600000 });
    await fs.unlink(lock);
    expect((await next)?.accessToken).toBe("cgc_new");
    expect(sends).toBe(0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a transient refresh failure allows a later request to recover without a new login", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "coda-offline-"));
  try {
    writeAccount(dir, { baseUrl: "https://panel.test", accessToken: "cgc_old", refreshToken: "cgr_old",
      expiresAt: 1, models: [], capabilities: {}, pricing: {} });
    const options = { agentDir: dir, env: {}, via: async () => { throw new Error("offline"); } };
    await expect(getFreshAccount(options)).rejects.toThrow("offline");
    const account = await getFreshAccount({ ...options, via: async req => {
      const body = await req.json() as { refresh_token: string };
      expect(body.refresh_token).toBe("cgr_old");
      return Response.json({ access_token: "cgc_new", refresh_token: "cgr_new", expires_in: 3600 });
    } });
    expect(account?.accessToken).toBe("cgc_new");
    expect(readAccount(dir)?.refreshToken).toBe("cgr_new");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("an offline or intercepted refresh keeps the grant and never requests login; a revoked grant does both", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "coda-refresh-"));
  const notices = createBackgroundNotices(() => {});
  const display: string[] = [];
  notices.attach({ notify: message => display.push(message) });
  try {
    const grant = { baseUrl: "https://panel.test", accessToken: "cgc_test", refreshToken: "cgr_test",
      expiresAt: 1, models: [], capabilities: {}, pricing: {}, userId: 1, deviceId: 2 };
    for (const code of ["invalid_refresh_token", "refresh_token_reused"]) {
      writeAccount(dir, grant);
      for (const response of [null, new Response(null, { status: 403 }), new Response("proxy", { status: 401 }),
        Response.json({ error: { code } }, { status: 401 })]) {
        notices.recover("account-sync");
        const error = await refreshAccount({ agentDir: dir, env: {}, via: async () => {
          if (!response) throw new Error("offline");
          return response;
        } }).catch((e: unknown) => e);
        notices.report("account-sync", error);
        if (error instanceof TokenRevokedError) {
          expect(response?.headers.get("content-type")).toContain("json");
          expect(display.at(-1)).toContain("/login");
        } else {
          expect(display.at(-1)).not.toContain("/login");
          expect(readAccount(dir)?.deviceId).toBe(2);
        }
      }
      expect(readAccount(dir)).toBeNull();
    }
  } finally {
    notices.detach();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("startup failures wait for the local TUI, and closing it ends delivery without dropping diagnostics", () => {
  const diagnostics: unknown[] = [];
  const display: string[] = [];
  const notices = createBackgroundNotices((event, fields) => diagnostics.push({ event, fields }));
  const ui = { notify: (message: string) => display.push(message) };
  notices.report("account-sync", new HttpStatusError(503, "upstream_error", "private server response"));
  notices.report("account-sync", new TokenRevokedError("revoked", "private token detail"));
  expect(display).toEqual([]);
  notices.attach(ui);
  expect(display[0]).toContain("/login");
  notices.detach();
  notices.report("account-sync", new HttpStatusError(500, undefined, "private detail after close"));
  notices.attach(ui);
  expect(display).toHaveLength(1);
  expect(diagnostics).toEqual([
    { event: "Cicori Coda: account-sync", fields: { kind: "http", status: 503 } },
    { event: "Cicori Coda: account-sync", fields: { kind: "credentials_revoked" } },
    { event: "Cicori Coda: account-sync", fields: { kind: "http", status: 500 } },
  ]);
});
