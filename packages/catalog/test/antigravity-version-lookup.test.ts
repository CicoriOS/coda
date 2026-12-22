import { describe, expect, it } from "bun:test";
import { getAntigravityPlatform } from "@oh-my-pi/pi-catalog/wire/gemini-headers";

describe("getAntigravityPlatform", () => {
	it("reports the native build shipped for each host OS, not the host arch", () => {
		expect(getAntigravityPlatform("darwin")).toEqual({ os: "darwin", arch: "arm64" });
		expect(getAntigravityPlatform("linux")).toEqual({ os: "linux", arch: "amd64" });
		expect(getAntigravityPlatform("win32")).toEqual({ os: "windows", arch: "amd64" });
	});

	it("falls back to the Linux build on an OS without a native client", () => {
		expect(getAntigravityPlatform("freebsd")).toEqual({ os: "linux", arch: "amd64" });
	});
});
