import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "bun:test";
import type { Host, HostResponse, SocketHandlers } from "../../../src/remote/host/index.ts";
import type { AccountFetch, AccountTimers } from "../../../src/remote/daemon/account.ts";
import { RemoteUnit, type Configure, type LiveSessions, type UnitDeps } from "../../../src/remote/daemon/unit.ts";
import type { LiveTunnel } from "../../../src/remote/daemon/live.ts";
import type { PasswordVerifier } from "../../../src/remote/wire/index.ts";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

class ManualTimers implements AccountTimers {
  readonly intervals: { id: number; handler: () => void; ms: number }[] = [];
  #next = 1;
  setInterval(handler: () => void, ms: number): unknown {
    const id = this.#next++;
    this.intervals.push({ id, handler, ms });
    return id;
  }
  clearInterval(id: unknown): void {
    const index = this.intervals.findIndex((item) => item.id === id);
    if (index >= 0) this.intervals.splice(index, 1);
  }
  fire(ms: number): void {
    for (const interval of this.intervals.filter((item) => item.ms === ms)) interval.handler();
  }
}

class NoLive implements LiveSessions {
  attach(): void {}
  list(): never[] {
    return [];
  }
  findBySession(): undefined {
    return undefined;
  }
  async yield(): Promise<boolean> {
    return false;
  }
  open(): boolean {
    return false;
  }
  frame(): boolean {
    return false;
  }
  close(): boolean {
    return false;
  }
  closeAll(): void {}
}

class Tunnel implements LiveTunnel {
  writes: string[] = [];
  #data: ((chunk: Uint8Array) => void) | null = null;
  send(data: string | Uint8Array): boolean {
    this.writes.push(String(data));
    return true;
  }
  start(onData: (chunk: Uint8Array) => void): void {
    this.#data = onData;
  }
  close(): void {}
  push(message: object): void {
    this.#data?.(new TextEncoder().encode(`${JSON.stringify(message)}\n`));
  }
  messages(): Record<string, unknown>[] {
    return this.writes
      .join("")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }
}

class FakeHost implements Host {
  async request(): Promise<HostResponse> {
    return { status: 200, body: {} };
  }
  open(_cid: string, _wsPath: string, _handlers: SocketHandlers): void {}
  frame(): void {}
  close(): void {}
  desktopHolds(): boolean {
    return false;
  }
  setActiveWorkspace(): void {}
  refreshWarm(): void {}
  async isArchived(): Promise<boolean> { return false; }
  timing(): undefined {
    return undefined;
  }
  async shutdown(): Promise<void> {}
}

async function eventually(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 2_000; i++) {
    if (check()) return;
    await Promise.resolve();
  }
  throw new Error(`timed out waiting for ${label}`);
}

interface World {
  unit: RemoteUnit;
  tunnel: Tunnel;
  timers: ManualTimers;
  agentDir: string;
}

async function world(): Promise<World> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unit-providers-"));
  dirs.push(dir);
  const timers = new ManualTimers();
  const fetch: AccountFetch = async () => Response.json({ error: { code: "offline" } }, { status: 500 });
  const deps: UnitDeps = {
    file: path.join(dir, "remote.json"),
    createHost: () => new FakeHost(),
    createLink: () => {
      throw new Error("the relay stays off");
    },
    api: async () => ({ allowed: true, enabled: false }),
    createVerifier: async () => ({} as PasswordVerifier),
    now: () => 9_000,
    live: () => new NoLive(),
    fetch,
    timers,
    syncIntervalMs: 60_000,
    accountIntervalMs: 30_000,
  };
  const unit = new RemoteUnit(deps);
  await unit.init();
  const tunnel = new Tunnel();
  unit.attach(tunnel, "local:desktop");
  return { unit, tunnel, timers, agentDir: dir };
}

const CFG = (agentDir: string): Configure => ({
  baseUrl: "https://cgs.example",
  accessToken: "cgc_x",
  deviceId: 42,
  deviceName: "Test PC",
  agentDir,
  command: ["cgs"],
  env: {},
});

test("GET /api/capabilities projects only desktop fields and is desktop-only (ADR 0072)", async () => {
  const w = await world();
  fs.mkdirSync(path.join(w.agentDir, "cgs"), { recursive: true });
  fs.writeFileSync(
    path.join(w.agentDir, "cgs", "credentials.json"),
    JSON.stringify({
      baseUrl: "https://cgs.example",
      accessToken: "cgc_x",
      refreshToken: "cgr_x",
      expiresAt: 9_999_999,
      models: [],
      pricing: {},
      capabilities: {
        "claude-x": { input: ["text", "image"], context_window: 200_000, auto_compact: { threshold_percent: 40, mode: "snapcompact", idle_seconds: 1800, tool_use_threshold: 20 }, thinking_levels: ["high"] },
        "text-only": { input: ["text"], thinking_levels: ["low"] },
      },
    }),
  );
  await w.unit.configure(CFG(w.agentDir));
  w.tunnel.push({ type: "req", id: "caps", path: "/api/capabilities?model=claude-x" });
  await eventually(() => w.tunnel.messages().some((message) => message.type === "res" && message.id === "caps"), "the capability response");
  expect(w.tunnel.messages().find((message) => message.type === "res" && message.id === "caps")).toMatchObject({
    status: 200,
    body: { model: "claude-x", capability: { input: ["text", "image"], context_window: 200_000, auto_compact: { threshold_percent: 40, mode: "snapcompact", idle_seconds: 1800, tool_use_threshold: 20 } } },
  });
  w.tunnel.push({ type: "req", id: "caps-all", path: "/api/capabilities" });
  await eventually(() => w.tunnel.messages().some((message) => message.type === "res" && message.id === "caps-all"), "the capability map");
  expect(w.tunnel.messages().find((message) => message.type === "res" && message.id === "caps-all")).toMatchObject({
    status: 200,
    body: { capabilities: { "claude-x": { context_window: 200_000 }, "text-only": { input: ["text"] } } },
  });
  w.tunnel.push({ type: "req", id: "caps-missing", path: "/api/capabilities?model=nope" });
  await eventually(() => w.tunnel.messages().some((message) => message.type === "res" && message.id === "caps-missing"), "the missing capability");
  expect(w.tunnel.messages().find((message) => message.type === "res" && message.id === "caps-missing")).toMatchObject({
    status: 404,
    body: { error: "capability_not_found" },
  });
});
