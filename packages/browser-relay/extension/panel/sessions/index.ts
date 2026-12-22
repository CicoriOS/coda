/**
 * Factory for the panel session source: a worker-owned `omp --mode rpc` session behind the native host.
 */
import type { RpcSessionInfo } from "../../messages";
import type { PanelSession, PanelWorker } from "../session";
import { RpcPanelSession } from "./rpc";

/** Attaches to the rpc session `info` names, rebuilding its transcript so far. */
export function openRpcSession(worker: PanelWorker, info: RpcSessionInfo): PanelSession {
	return new RpcPanelSession(worker, info);
}
