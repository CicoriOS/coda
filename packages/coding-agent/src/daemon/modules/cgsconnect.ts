/**
 * `cgsconnect` daemon module: the loader for the CGS remote-access unit (one per device).
 *
 * The unit itself (relay link, sessions, session host) is not part of omp: the client that opens it passes
 * `params.impl`, the absolute path of a module that exports `open(stateDir, key, params)`, and the daemon imports it on
 * first open. The unit lives while some omp process holds a lease on it, so remote access works exactly as long as an
 * omp process runs. Calls are forwarded to the unit's `invoke(method, params)`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import type { DaemonModule, ModuleUnit } from "../module";
import type { UnitPolicy } from "../protocol";

/** Unit kind and `caps` key. */
export const CGSCONNECT_KIND = "cgsconnect";
/** Bumped on incompatible changes to the loader contract. */
export const CGSCONNECT_VERSION = 1;

const POLICY: UnitPolicy = { hold: "leases", idleMs: 0, onIdle: "stop", restart: "no", survive: "none" };

/** A module unit that also answers named calls. */
export interface CgsconnectUnit extends ModuleUnit {
	invoke(method: string, params: unknown): Promise<unknown>;
}

interface CgsconnectImpl {
	open(stateDir: string, key: string, params: unknown, warn: typeof logger.warn): Promise<CgsconnectUnit> | CgsconnectUnit;
}

async function loadImpl(params: unknown): Promise<CgsconnectImpl> {
	const file = isRecord(params) ? params.impl : undefined;
	if (typeof file !== "string" || !path.isAbsolute(file) || !fs.existsSync(file)) {
		throw new Error("cgsconnect: params.impl must be the absolute path of an existing module");
	}
	const impl: unknown = await import(pathToFileURL(file).href);
	if (!isRecord(impl) || typeof impl.open !== "function") {
		throw new Error("cgsconnect: the module at params.impl does not export open()");
	}
	return impl as unknown as CgsconnectImpl;
}

export const cgsconnectModule: DaemonModule = {
	kind: CGSCONNECT_KIND,
	version: CGSCONNECT_VERSION,
	policy: () => POLICY,
	async open(context, request) {
		const impl = await loadImpl(request.params);
		return impl.open(context.stateDir, request.key, request.params, logger.warn);
	},
	async call(_context, method, params, _client, unit) {
		if (!unit) throw new Error("cgsconnect: a call must name its unit");
		return (unit.unit as CgsconnectUnit).invoke(method, params);
	},
};
