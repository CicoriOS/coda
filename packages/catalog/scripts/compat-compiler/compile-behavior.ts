import type { CompiledBehavior, CompiledRetryResetTimezone } from "../../src/compat/types";
import {
	type KdlNodeView,
	malformed,
	parseKdl,
	positionalStrings,
	propString,
	requiredProp,
	unexpected,
	validateProps,
} from "./kdl-reader";

function ensureContainer(node: KdlNodeView, properties: readonly string[]): KdlNodeView[] {
	validateProps(node, properties);
	if (node.args.length > 0 || !node.children) malformed(node);
	return node.children;
}

function ensureLeaf(node: KdlNodeView, properties: readonly string[]): void {
	validateProps(node, properties);
	if (node.children) malformed(node);
}

const UTC_OFFSET_PATTERN = /^(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/;

function parseRetryResetTimezone(node: KdlNodeView): CompiledRetryResetTimezone {
	ensureLeaf(node, ["provider", "base-url", "offset"]);
	const provider = requiredProp(node, "provider");
	const baseUrl = propString(node, "base-url");
	const offset = requiredProp(node, "offset");
	if (!provider || !UTC_OFFSET_PATTERN.test(offset) || node.args.length > 0) malformed(node);
	return { provider, offset, ...(baseUrl === undefined ? {} : { baseUrl }) };
}

/** Compiles the runtime behavior source (may be absent → empty vocabulary). */
export function compileBehavior(source: { file: string; text: string } | undefined): CompiledBehavior {
	const behavior: CompiledBehavior = {
		appendOnlyContextProviders: [],
		retryResetTimezones: [],
	};
	if (!source) return behavior;
	const nodes = parseKdl(source.file, source.text);
	if (nodes.length !== 1) {
		malformed(nodes[0] ?? { name: "behavior", file: source.file, line: 0, args: [], props: [], children: null });
	}
	const root = nodes[0];
	if (root.name !== "behavior" || root.args.length > 0 || root.props.length > 0) malformed(root);
	for (const node of ensureContainer(root, [])) {
		switch (node.name) {
			case "retry-reset-timezone":
				behavior.retryResetTimezones.push(parseRetryResetTimezone(node));
				break;
			case "append-only-context-providers": {
				ensureLeaf(node, []);
				const values = positionalStrings(node);
				if (values.length === 0 || values.some(value => !value)) malformed(node);
				behavior.appendOnlyContextProviders.push(...values);
				break;
			}
			default:
				unexpected(node, "behavior");
		}
	}
	return behavior;
}
