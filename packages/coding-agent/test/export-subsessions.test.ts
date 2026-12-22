import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { collectSubSessions } from "../src/session/sub-sessions";

/**
 * Contract: a session at `<dir>/<name>.jsonl` embeds subagent transcripts from
 * `<dir>/<name>/<AgentId>.jsonl` (recursively) under slash-joined keys, with
 * parent links and replayed leaf ids. Corrupt/empty/backup files are skipped.
 */

function sessionJsonl(id: string, entryIds: string[]): string {
	const lines = [
		JSON.stringify({
			type: "session",
			version: 3,
			id,
			timestamp: "2026-06-12T00:00:00.000Z",
			cwd: "/tmp",
			title: `Session ${id}`,
		}),
	];
	let parent: string | null = null;
	for (const entryId of entryIds) {
		lines.push(
			JSON.stringify({
				type: "model_change",
				id: entryId,
				parentId: parent,
				timestamp: "2026-06-12T00:00:01.000Z",
				model: "test/model",
			}),
		);
		parent = entryId;
	}
	return `${lines.join("\n")}\n`;
}

describe("collectSubSessions", () => {
	let root: string;
	let mainFile: string;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-subsessions-"));
		mainFile = path.join(root, "main.jsonl");
		await Bun.write(mainFile, sessionJsonl("main", ["m1"]));
	});

	afterEach(async () => {
		await removeWithRetries(root);
	});

	test("collects nested subagent sessions with parent links and leaf ids", async () => {
		await Bun.write(path.join(root, "main/Alpha.jsonl"), sessionJsonl("alpha", ["a1", "a2"]));
		await Bun.write(path.join(root, "main/Alpha/Child.jsonl"), sessionJsonl("child", ["c1"]));
		await Bun.write(path.join(root, "main/Beta.jsonl"), sessionJsonl("beta", ["b1"]));

		const subs = await collectSubSessions(mainFile);

		expect(Object.keys(subs).sort()).toEqual(["Alpha", "Alpha/Child", "Beta"]);
		expect(subs.Alpha).toMatchObject({ agentId: "Alpha", parent: null, leafId: "a2" });
		expect(subs.Alpha.entries.map(e => e.id)).toEqual(["a1", "a2"]);
		expect(subs.Alpha.header?.id).toBe("alpha");
		expect(subs["Alpha/Child"]).toMatchObject({ agentId: "Child", parent: "Alpha", leafId: "c1" });
		expect(subs.Beta).toMatchObject({ agentId: "Beta", parent: null, leafId: "b1" });
	});

	test("selects the leaf a late completion-probe usage entry restored", async () => {
		const lateUsage = JSON.stringify({
			type: "model_usage",
			id: "probe",
			parentId: "a1",
			timestamp: "2026-06-12T00:00:02.000Z",
			activeLeafId: "a2",
			purpose: "task-completion-probe",
			usage: { cost: { total: 0.01 } },
		});
		await Bun.write(path.join(root, "main/Alpha.jsonl"), `${sessionJsonl("alpha", ["a1", "a2"])}${lateUsage}\n`);

		const subs = await collectSubSessions(mainFile);

		expect(subs.Alpha.leafId).toBe("a2");
	});

	test("skips corrupt, empty, backup, and non-jsonl files", async () => {
		await Bun.write(path.join(root, "main/Good.jsonl"), sessionJsonl("good", ["g1"]));
		await Bun.write(path.join(root, "main/corrupt.jsonl"), "{not json\n");
		await Bun.write(path.join(root, "main/empty.jsonl"), "");
		await Bun.write(path.join(root, "main/Good.jsonl.123.bak"), sessionJsonl("bak", ["x1"]));
		await Bun.write(path.join(root, "main/notes.md"), "# notes\n");

		const subs = await collectSubSessions(mainFile);

		expect(Object.keys(subs)).toEqual(["Good"]);
	});

	test("keeps advisor and compressed transcript discovery opt-in", async () => {
		await Bun.write(path.join(root, "main/Scout.jsonl"), sessionJsonl("scout", ["s1"]));
		await Bun.write(path.join(root, "main/__advisor.jsonl"), sessionJsonl("adv", ["v1"]));
		await Bun.write(path.join(root, "main/__advisor.reviewer.jsonl"), sessionJsonl("adv2", ["v2"]));
		await Bun.write(path.join(root, "main/Scout/__advisor.jsonl"), sessionJsonl("adv3", ["v3"]));
		await Bun.write(path.join(root, "main/Archived.jsonl.gz"), Bun.gzipSync(sessionJsonl("archived", ["g1"])));

		const subs = await collectSubSessions(mainFile);
		expect(Object.keys(subs)).toEqual(["Scout"]);

		const complete = await collectSubSessions(mainFile, { includeAdvisors: true, includeCompressed: true });
		expect(Object.keys(complete)).toEqual([
			"Archived",
			"Scout",
			"Scout/__advisor",
			"__advisor",
			"__advisor.reviewer",
		]);
	});

	test("validates archived headers and keeps corruption diagnostics through the central parser", async () => {
		await Bun.write(
			path.join(root, "main/Partial.jsonl.gz"),
			Bun.gzipSync(`${sessionJsonl("partial", ["p1"])}{bad\n`),
		);
		await Bun.write(path.join(root, "main/NoHeader.jsonl.gz"), Bun.gzipSync('{"type":"message","id":"orphan"}\n'));
		await Bun.write(path.join(root, "main/Empty.jsonl.gz"), Bun.gzipSync(""));
		await Bun.write(path.join(root, "main/Current.jsonl"), sessionJsonl("current", ["c1"]));
		await Bun.write(path.join(root, "main/Current.jsonl.gz"), Bun.gzipSync(sessionJsonl("old", ["old1"])));
		const unreadable: string[] = [];

		const subs = await collectSubSessions(mainFile, {
			includeCompressed: true,
			onUnreadable: key => unreadable.push(key),
		});

		expect(Object.keys(subs)).toEqual(["Current", "Partial"]);
		expect(subs.Partial).toMatchObject({
			header: { id: "partial", title: "Session partial" },
			leafId: "p1",
			malformedRecords: 1,
		});
		expect(subs.Current.header?.id).toBe("current");
		expect(unreadable).toEqual(["NoHeader"]);
	});

	test("terminates when a transcript stem names the directory itself", async () => {
		// "..jsonl" has the stem "."; descending into `<dir>/.` used to rescan the same directory forever.
		await Bun.write(path.join(root, "main/..jsonl"), sessionJsonl("dot", ["d1"]));
		await Bun.write(path.join(root, "main/Scout.jsonl"), sessionJsonl("scout", ["s1"]));

		const subs = await collectSubSessions(mainFile);

		expect(Object.keys(subs).sort()).toEqual([".", "Scout"]);
	});

	test("flags subagents killed with a tombstone sidecar as aborted", async () => {
		await Bun.write(path.join(root, "main/Killed.jsonl"), sessionJsonl("killed", ["k1"]));
		await Bun.write(path.join(root, "main/Killed.jsonl.tombstone"), "");
		await Bun.write(path.join(root, "main/Live.jsonl"), sessionJsonl("live", ["l1"]));

		const subs = await collectSubSessions(mainFile);

		expect(subs.Killed.aborted).toBe(true);
		expect(subs.Live.aborted).toBe(false);
	});

	test("returns empty record when no subagent dir exists", async () => {
		expect(await collectSubSessions(mainFile)).toEqual({});
		expect(await collectSubSessions(path.join(root, "not-a-session"))).toEqual({});
	});
});
