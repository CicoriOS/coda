import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { fetchReadUrl } from "@oh-my-pi/pi-coding-agent/tools/fetch";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import * as parallelModule from "@oh-my-pi/pi-coding-agent/web/parallel";
import { handleYouTube } from "@oh-my-pi/pi-coding-agent/web/scrapers/youtube";
import { asGlobalFetch } from "../helpers/fetch-mock";

function createSession(settings: Settings): ToolSession {
	return {
		cwd: process.cwd(),
		hasUI: false,
		settings,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
	};
}

beforeEach(() => {
	resetSettingsForTest();
});

afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
});

describe("URL special handlers use their session settings", () => {
	it("forwards an isolated session's YouTube fetch preference through URL reads", async () => {
		const settings = Settings.isolated({ "providers.fetch": "native" });
		vi.spyOn(parallelModule, "findParallelApiKey").mockReturnValue("test-parallel-key");
		const extractSpy = vi.spyOn(parallelModule, "extractWithParallel");
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(() => Response.json({ videoDetails: { title: "Example video" } })),
		);

		const result = await fetchReadUrl(createSession(settings), {
			path: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
		});

		expect(result.details.method).toBe("youtube");
		expect(extractSpy).not.toHaveBeenCalled();
	});

	it("uses safe defaults for a direct YouTube scrape without initialized global settings", async () => {
		vi.spyOn(parallelModule, "findParallelApiKey").mockReturnValue(null);
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(() => Response.json({ videoDetails: { title: "Example video" } })),
		);

		const result = await handleYouTube("https://youtu.be/dQw4w9WgXcQ", 10);

		expect(result?.method).toBe("youtube");
	});
});
