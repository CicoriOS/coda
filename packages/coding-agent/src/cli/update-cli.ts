import * as fs from "node:fs";
import * as path from "node:path";
import {
	$which,
	APP_NAME,
	compareVersions,
	getUpdateStateDir,
	isCompiledBinary,
	logger,
	pathIsWithinLexical,
	VERSION,
	WhichCachePolicy,
} from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { type FileLockHandle, tryAcquireFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { $ } from "bun";
import { CGS_PACKAGE, type CgsRelease, fetchCgsRelease } from "./cgs-release";
import { managedInstallName } from "./managed-install";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const NIX_STORE_DIR = "/nix/store";

export interface UpdateProgress {
	phase: "installing";
	version: string;
}

export interface InstalledVersionVerification {
	ok: boolean;
	actual?: string;
	path?: string;
}

function normalizePathForComparison(filePath: string): string {
	const normalized = path.normalize(filePath);
	if (process.platform === "win32") return normalized.toLowerCase();
	return normalized;
}

function tryRealpath(p: string): string | undefined {
	try {
		return fs.realpathSync.native(p);
	} catch {
		return undefined;
	}
}

export function isSourceCheckout(): boolean {
	return !isCompiledBinary() && !import.meta.dir.split(path.sep).includes("node_modules");
}

export async function canSelfUpdate(): Promise<boolean> {
	if (isSourceCheckout()) return false;
	if (isPathInDirectory(isCompiledBinary() ? process.execPath : import.meta.dir, NIX_STORE_DIR)) return false;
	return (await managedInstallName(process.execPath)) === undefined;
}

function isPathInDirectoryLexical(filePath: string, directoryPath: string): boolean {
	const normalizedPath = normalizePathForComparison(path.resolve(filePath));
	const normalizedDirectory = normalizePathForComparison(path.resolve(directoryPath));
	return pathIsWithinLexical(normalizedDirectory, normalizedPath);
}

function isPathInDirectory(filePath: string, directoryPath: string): boolean {
	if (isPathInDirectoryLexical(filePath, directoryPath)) return true;
	const dirReal = tryRealpath(path.resolve(directoryPath));
	if (!dirReal) return false;
	const fileReal = tryRealpath(path.resolve(filePath));
	if (fileReal && isPathInDirectoryLexical(fileReal, dirReal)) return true;
	const fileDir = tryRealpath(path.dirname(path.resolve(filePath)));
	if (!fileDir) return false;
	const resolvedFile = path.join(fileDir, path.basename(filePath));
	return isPathInDirectoryLexical(resolvedFile, dirReal);
}
export function parseReportedVersion(output: string): string | undefined {
	if (!output.startsWith(`${APP_NAME}/`)) return undefined;
	return output.slice(APP_NAME.length + 1).match(/^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/)?.[1];
}

async function reportedVersionAtPath(binaryPath: string): Promise<string | undefined> {
	try {
		const result = await $`${binaryPath} --version`.quiet().nothrow();
		if (result.exitCode !== 0) return undefined;
		return parseReportedVersion(result.text().trim());
	} catch {
		return undefined;
	}
}

async function verifyBinaryAtPath(binaryPath: string, expectedVersion: string): Promise<InstalledVersionVerification> {
	const actual = await reportedVersionAtPath(binaryPath);
	return { ok: actual === expectedVersion, actual, path: binaryPath };
}

export async function verifyInstalledVersion(expectedVersion: string): Promise<InstalledVersionVerification> {
	const launcher = $which(APP_NAME, { cache: WhichCachePolicy.Fresh });
	if (!launcher) return { ok: false };
	const binaryPath = tryRealpath(launcher) ?? launcher;
	return await verifyBinaryAtPath(binaryPath, expectedVersion);
}

function printVerifiedVersion(expectedVersion: string, binaryPath?: string): void {
	const icon = currentTheme().symbols.symbol("status.success");
	const location = binaryPath ? ` at ${binaryPath}` : "";
	console.log(chalk.green(`\n${icon} Updated to ${expectedVersion}${location}`));
}

function formatVerificationFailure(result: InstalledVersionVerification, expectedVersion: string): string {
	if (result.actual) {
		return `${APP_NAME} at ${result.path} still reports ${result.actual} (expected ${expectedVersion})`;
	}
	return `could not verify updated version${result.path ? ` at ${result.path}` : ""}`;
}

/** Publish extension assets from a verified launcher, not from the process that updated it. */
export async function syncRelayAfterVerifiedUpdate(launcher: string | undefined): Promise<void> {
	if (!launcher) return;
	try {
		const result = await $`${launcher} browser-relay sync`.quiet().nothrow();
		if (result.exitCode !== 0) {
			logger.warn("browser relay sync after update failed", {
				launcher,
				exitCode: result.exitCode,
				error: result.stderr.toString().trim(),
			});
		}
	} catch (error) {
		logger.warn("browser relay sync after update failed", { launcher, error: String(error) });
	}
}

/** Report verification and publish assets only when the requested installed version was confirmed. */
async function finishVerifiedUpdate(result: InstalledVersionVerification, expectedVersion: string): Promise<void> {
	if (result.ok) {
		printVerifiedVersion(expectedVersion, result.path);
		await syncRelayAfterVerifiedUpdate(result.path);
		return;
	}
	console.log(chalk.yellow(`\nWarning: ${formatVerificationFailure(result, expectedVersion)}`));
	console.log(chalk.yellow(`You may need to reinstall: ${installerHint()}`));
}

async function runInstaller(
	[name, ...args]: string[],
	env: Record<string, string | undefined> = process.env,
): Promise<number> {
	const bin = $which(name);
	if (!bin) throw new Error(`${name} not found in PATH`);
	const child = Bun.spawn({ cmd: [bin, ...args], env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
	return await child.exited;
}

function installerHint(): string {
	return `bun install -g ${CGS_PACKAGE}`;
}

/** Persisted channel, or undefined when settings are unavailable (SDK/test embedding without `Settings.init()`). */
export interface UpdateOptions {
	force: boolean;
	check: boolean;
	onProgress?: (progress: UpdateProgress) => void;
}

/** How {@link runUpdateCommand} ended without an error. */
export type UpdateOutcome =
	/** Nothing newer to install. */
	| { kind: "current" }
	/** `--check` found `version`; nothing was installed. */
	| { kind: "available"; version: string }
	/** The installer ran for `version`; whether the launcher now reports it was printed, not checked. */
	| { kind: "installed"; version: string };

/** `<what>: <reason>`, keeping `err` as the cause. */
function updateError(what: string, err: unknown): Error {
	return new Error(`${what}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
}

/** Serialize manual and background installs. */
function acquireInstallLock(): FileLockHandle {
	const dir = getUpdateStateDir();
	fs.mkdirSync(dir, { recursive: true });
	const lock = tryAcquireFileLock(path.join(dir, "install"));
	if (!lock) throw new Error(`Another ${APP_NAME} update is already running; try again once it finishes.`);
	return lock;
}

function announceOffer(version: string, request: UpdateOptions): boolean {
	const comparison = compareVersions(version, VERSION);
	if (comparison <= 0 && !request.force) {
		const icon = currentTheme().symbols.symbol("status.success");
		console.log(chalk.green(`${icon} Already up to date`));
		return false;
	}
	if (comparison > 0) {
		console.log(chalk.cyan(`New version available: ${version}`));
	} else {
		console.log(chalk.yellow(`Forcing reinstall of ${version}`));
	}
	return true;
}

export async function runUpdateCommand(request: UpdateOptions): Promise<UpdateOutcome> {
	console.log(chalk.dim(`Current version: ${VERSION}`));
	let release: CgsRelease;
	try {
		release = await fetchCgsRelease();
	} catch (err) {
		throw updateError("Failed to check for updates", err);
	}
	if (!announceOffer(release.version, request)) return { kind: "current" };
	if (request.check) return { kind: "available", version: release.version };

	const lock = acquireInstallLock();
	try {
		request.onProgress?.({ phase: "installing", version: release.version });
		const exitCode = await runInstaller(["bun", "install", "-g", `--registry=${release.registry}`, release.tarball]);
		if (exitCode !== 0) throw new Error(`bun install failed with exit code ${exitCode}`);
		await finishVerifiedUpdate(await verifyInstalledVersion(release.version), release.version);
	} catch (err) {
		throw updateError("Update failed", err);
	} finally {
		lock.release();
	}
	return { kind: "installed", version: release.version };
}
