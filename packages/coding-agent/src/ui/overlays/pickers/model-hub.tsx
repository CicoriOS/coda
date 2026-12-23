/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The fullscreen /models hub as a `lg` picker sheet: the sidebar is the
 * picker's scopes (Roles, All models, providers), the model list or the
 * Roles view its rows, the open chip strip or name field its `strip`, the
 * selection's facts its side preview. State and behaviour live in
 * {@link ModelHubState}; the terminal look is `omp.model-hub`.
 */
import { t as tr } from "@oh-my-pi/pi-utils/coda-i18n";
import { modelLabel, modelTitle, selectorLabel } from "../../../modes/view-model/chrome/format";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { computed, effect, type JSXNode, onCleanup } from "@oh-my-pi/pi-tui";
import type {
	TspPickerAction,
	TspPickerColumn,
	TspPickerGroup,
	TspPickerItem,
	TspPickerProps,
	TspPickerScope,
	TspSpan,
} from "@oh-my-pi/pi-wire";
import {
	MODEL_PICKER_COLUMNS,
	type ModelBrowserItem,
	providerMark,
	thinkingDotToken,
} from "../../../modes/view-model/overlays/model-browser";
import type {
	ModelHubCallbacks,
	ModelHubOptions,
	ModelHubRegistry,
	ModelHubSource,
	ScopedModelItem,
} from "../../../modes/view-model/overlays/model-hub";
import { getConfiguredThinkingLevelMetadata } from "../../../thinking/levels";
import "../../styles/pickers/model-hub";
import { compactionNotice, type ModelHubTerm } from "../../styles/pickers/model-hub";
import { modelPreview } from "./model-browser";
import {
	compactionConfirmPending,
	MODEL_KIND_LABELS,
	MODEL_KIND_TABS,
	ModelHubState,
	ROLE_TABS,
	type RolesAction,
	type RolesRow,
	rolesRowKey,
	type StripState,
} from "./model-hub-state";
import { closeAction, pickerAction } from "./select-sheet";
import { confirmKbd } from "../../keys/hints";

/** Fact columns of the Roles view. */
const rolePickerColumns = (): readonly TspPickerColumn[] => [
	{ id: "model", head: tr("coda.roles.model"), format: "text", priority: 2 },
	{ id: "thinking", head: tr("coda.models.thinking"), format: "dim", priority: 1 },
];

export interface ModelHubProps {
	readonly source: ModelHubSource;
	readonly registry: ModelHubRegistry;
	readonly scopedModels: ReadonlyArray<ScopedModelItem>;
	readonly callbacks: ModelHubCallbacks;
	readonly options?: ModelHubOptions;
	/** Terminal height (the hub fills it; default 40 rows). */
	readonly terminalRows?: () => number;
	/** Receives the hub's state (hosts call `refreshAfterExternalMutation` after async writes). */
	readonly onState?: (hub: ModelHubState) => void;
}

/** The sidebar as picker scopes: Roles, All models, then signed-in and signed-out providers. */
function pickerScopes(hub: ModelHubState): TspPickerScope[] {
	const counts = hub.searchCounts;
	const scopes: TspPickerScope[] = [];
	for (const entry of hub.entries) {
		switch (entry.kind) {
			case "separator":
				break;
			case "roles":
				scopes.push({ id: entry.id, label: tr("coda.models.roles"), icon: "sparkles", count: hub.visibleRoleIds().length });
				break;
			case "all":
				scopes.push({
					id: entry.id,
					label: tr("coda.models.all"),
					icon: "list",
					count: counts ? hub.searchTotal : hub.availableItems.length,
				});
				break;
			case "recent":
				scopes.push({
					id: entry.id,
					label: tr("coda.models.recent"),
					icon: "clock",
					count: counts ? hub.recentSearchCount : hub.recentItems.length,
				});
				break;
			case "provider": {
				const providerId = entry.providerId ?? entry.label;
				const mark = providerMark(providerId);
				if (entry.locked) {
					scopes.push({
						id: entry.id,
						label: entry.label,
						mark,
						group: tr("coda.roles.signedOut"),
						disabled: entry.oauth ? tr("coda.roles.signIn") : hub.lockedMessage(entry),
						dot: "muted",
					});
					break;
				}
				scopes.push({
					id: entry.id,
					label: entry.label,
					mark,
					group: tr("coda.models.vendors"),
					count: counts ? (counts.get(providerId) ?? 0) : Number(entry.annotation ?? 0),
				});
				break;
			}
		}
	}
	return scopes;
}

/** The action bar for the current view; each button runs the path of the key it shows. */
function pickerActions(hub: ModelHubState): TspPickerAction[] {
	const strip = hub.strip;
	const cancel = (label: string): TspPickerAction => closeAction(label);
	if (hub.assignmentPending) return [closeAction()];
	if (strip) {
		const apply =
			strip.kind === "name"
				? strip.purpose === "compaction"
					? pickerAction(
							"compactionPoint",
							compactionConfirmPending(strip) ? tr("coda.roles.acceptPoint") : tr("coda.roles.setPoint"),
							"enter",
							{ primary: true },
						)
					: pickerAction(
							strip.purpose === "preset" ? "presetName" : "roleName",
							strip.purpose === "preset" ? tr("coda.roles.savePreset") : tr("coda.roles.create"),
							"enter",
							{ primary: true },
						)
				: pickerAction(
						"stripApply",
						strip.kind === "thinking" ? tr("coda.roles.apply") : strip.kind === "scope" ? tr("coda.roles.scope") : tr("coda.roles.assignClear"),
						"enter",
						{ primary: true },
					);
		return [apply, cancel(strip.kind === "thinking" ? tr("coda.roles.keep") : tr("common.action.cancel"))];
	}
	const entry = hub.activeEntry();
	const assigning = hub.assigning;
	if (assigning !== null) {
		const label =
			assigning.kind === "fallback"
				? tr("coda.roles.pickFallback")
				: assigning.kind === "fallbackKey"
					? tr("coda.roles.pickProtected")
					: tr("coda.roles.assign");
		return [pickerAction("assign", label, confirmKbd(), { primary: true }), cancel(tr("common.action.cancel"))];
	}
	if (hub.rolesView()) {
		const row = hub.rolesRows[hub.roleIndex];
		// A live query takes the letter keys: those buttons keep working without keycaps.
		const searching = hub.browser.query.length > 0;
		const action = (id: RolesAction, label: string, key: string, primary = false): TspPickerAction =>
			pickerAction(
				`roles:${id}`,
				label,
				searching && key !== "enter" ? undefined : key,
				primary ? { primary: true } : undefined,
			);
		const compaction =
			hub.callbacks.onCompactionPointChange && hub.roleRowModel()
				? action("compaction", tr("coda.roles.limit"), "k")
				: undefined;
		const actions: (TspPickerAction | undefined)[] = [];
		switch (row?.kind) {
			case "role": {
				const assigned = hub.roles[row.role];
				actions.push(
					action("pick", tr("coda.roles.pick"), "enter", true),
					action("fallback", tr("coda.roles.add"), "f"),
					assigned && !assigned.autoSelected ? action("clear", tr("coda.roles.clear"), "x") : undefined,
					hub.roleThinkingTarget(row.role) ? action("thinking", tr("coda.models.thinking"), "t") : undefined,
					compaction,
					action("cycle", hub.cycleOrder().includes(row.role) ? tr("coda.roles.leave") : tr("coda.roles.join"), "c"),
					action("new", tr("coda.roles.new"), "n"),
					hub.callbacks.onSavePreset ? action("save", tr("coda.roles.savePreset"), "s") : undefined,
					hub.presets().names.length > 0 ? action("nextPreset", tr("coda.roles.next"), "p") : undefined,
				);
				break;
			}
			case "fallback":
				actions.push(
					action("pick", tr("coda.roles.replace"), "enter", true),
					action("fallback", tr("coda.roles.another"), "f"),
					action("clear", tr("coda.roles.remove"), "x"),
					hub.resolveFallbackEntry(row.role, row.chainIndex) ? action("thinking", tr("coda.models.thinking"), "t") : undefined,
					compaction,
					action("earlier", tr("coda.roles.earlier"), "["),
					action("later", tr("coda.roles.later"), "]"),
				);
				break;
			case "chainKey":
				actions.push(action("pick", tr("coda.roles.add"), "enter", true), action("clear", tr("coda.roles.clearChain"), "x"));
				break;
			case "newFallback":
				actions.push(action("pick", tr("coda.roles.newChain"), "enter", true));
				break;
			case "newRole":
				actions.push(action("pick", tr("coda.roles.new"), "enter", true));
				break;
		}
		return [...actions, closeAction()].filter((value): value is TspPickerAction => value !== undefined);
	}
	if (hub.lockedView())
		return entry.oauth
			? [pickerAction("login", tr("coda.roles.login"), confirmKbd(), { primary: true }), closeAction()]
			: [closeAction()];
	return [
		pickerAction(
			"assign",
			tr("coda.roles.assignRole"),
			"enter",
			hub.browser.pickerSelected ? { primary: true } : { primary: true, disabled: tr("coda.roles.noSelection") },
		),
		hub.browser.query.length > 0 ? cancel(tr("coda.roles.clearSearch")) : closeAction(),
	];
}

/** The open strip as the picker's chip strip (or its name field). */
function pickerStrip(hub: ModelHubState, strip: StripState): NonNullable<TspPickerProps["strip"]> {
	if (strip.kind === "name") {
		if (strip.purpose === "compaction") {
			const notice = compactionNotice(hub, strip);
			return {
				label: [
					{ s: "mono", t: modelLabel(strip.model) },
					{ s: "muted", t: tr("coda.ui.panel.limit") },
					{ s: "mono", t: strip.field.text },
					{ s: "accent", t: "▏" },
					{ s: notice.style, t: `  ${notice.text}` },
				],
				items: [],
			};
		}
		return {
			label: [
				{ s: "muted", t: strip.purpose === "preset" ? tr("coda.roles.presetName") + " " : tr("coda.roles.roleName") + " " },
				{ s: "mono", t: strip.field.text },
				{ s: "accent", t: "▏" },
			],
			items: [],
		};
	}
	let label: TspSpan[];
	if (strip.kind === "role") {
		// The second step of tr("coda.roles.newChain") + "…" reuses the role strip with key chips only.
		label = strip.chips.every(chip => chip.label.startsWith("for "))
			? [{ s: "muted", t: tr("coda.roles.newChain") }]
			: [
					{ s: "muted", t: tr("coda.roles.assign") + " " },
					{ s: "mono", t: modelLabel(strip.item.model) },
					{ s: "muted", t: tr("coda.ui.panel.to") },
				];
	} else {
		const info = hub.source.getRoleInfo(strip.role ?? "");
		label = [
			{ s: "muted", t: strip.kind === "thinking" ? tr("coda.roles.thinkingFor") + " " : tr("coda.roles.save") + " " },
			{ s: "strong", t: (info.tag ?? strip.role ?? "").toLowerCase() },
			{ s: "muted", t: " · " },
			{ s: "mono", t: modelLabel(strip.item.model) },
			...(strip.kind === "scope" ? [{ s: "muted", t: tr("coda.ui.panel.to") }] : []),
		];
	}
	return {
		label,
		items: strip.chips.map((chip, index) => {
			const assigned = chip.role ? hub.roles[chip.role] : undefined;
			const level =
				chip.action === "thinking"
					? chip.thinkingLevel
					: chip.action === "unassign" && assigned && !assigned.autoSelected
						? assigned.thinkingLevel
						: undefined;
			const dot = level !== undefined ? thinkingDotToken(level) : undefined;
			const on =
				chip.action === "unassign" ||
				(strip.kind === "thinking" &&
					chip.thinkingLevel !== undefined &&
					chip.thinkingLevel === strip.initialThinkingLevel);
			return { id: String(index), label: chip.label, ...(on ? { on: true } : {}), ...(dot ? { dot } : {}) };
		}),
		selected: String(strip.index),
	};
}

/** Roles-view rows as picker items. */
function rolePickerItems(hub: ModelHubState): TspPickerItem[] {
	const cycle = hub.cycleOrder();
	const items: TspPickerItem[] = [];
	hub.rolesRows.forEach((row, index) => {
		const id = rolesRowKey(row, index);
		switch (row.kind) {
			case "separator":
				return;
			case "newRole":
				items.push({ id, label: tr("coda.roles.new") + "…", icon: "plus", tone: "muted" });
				return;
			case "newFallback":
				items.push({ id, label: tr("coda.roles.newChain") + "…", icon: "plus", tone: "muted" });
				return;
			case "chainKey":
				items.push({ id, label: selectorLabel(row.role), mono: true, icon: "git-branch", detail: tr("coda.roles.chainDetail") });
				return;
			case "fallback":
				items.push({ id, label: selectorLabel(row.selector), mono: true, depth: 1, detail: tr("coda.roles.fallback", { index: row.chainIndex + 1 }) });
				return;
			case "role":
				break;
		}
		const info = hub.source.getRoleInfo(row.role);
		const tag = info.tag ?? info.name ?? row.role;
		const assignment = hub.roles[row.role];
		const facts: Record<string, string> = {};
		if (assignment) {
			const selector = modelTitle(assignment.model);
			facts.model = assignment.autoSelected ? tr("coda.roles.auto", { model: selector }) : selector;
			if (assignment.thinkingLevel !== ThinkingLevel.Inherit)
				facts.thinking = getConfiguredThinkingLevelMetadata(assignment.thinkingLevel).label;
		} else facts.model = "—";
		const stop = cycle.indexOf(row.role);
		items.push({
			id,
			label: tag,
			...(info.name && info.name !== tag ? { detail: info.name } : {}),
			facts,
			...(assignment && !assignment.autoSelected ? {} : { tone: "muted" as const }),
			...(stop >= 0
				? {
						badges: [
							{
								text: tr("coda.roles.cycle", { index: stop + 1 }),
								tone: "accent" as const,
								title: tr("coda.roles.stop", { index: stop + 1 }),
							},
						],
					}
				: {}),
		});
	});
	return items;
}

/** Roles-view order: separators become group heads (chat roles, kind roles, model fallback chains). */
function rolePickerOrder(hub: ModelHubState): (string | TspPickerGroup)[] {
	const order: (string | TspPickerGroup)[] = [];
	let head: { group: string; label: string; count: number } | undefined;
	const open = (group: string, label: string): void => {
		head = { group, label, count: 0 };
		order.push(head);
	};
	open(hub.roleTab === "kind" ? "kind" : "chat", hub.roleTab === "kind" ? tr("coda.roles.kinds") : tr("coda.roles.chats"));
	hub.rolesRows.forEach((row, index) => {
		if (row.kind === "separator") {
			if (hub.rolesRows[index - 1]?.kind === "newRole") open("chains", tr("coda.roles.chains"));
			else open("kind", tr("coda.roles.kinds"));
			return;
		}
		order.push(rolesRowKey(row, index));
		// Heads count roles and chains, not their entries or the "new" rows.
		if (head && (row.kind === "role" || row.kind === "chainKey")) head.count++;
	});
	return order;
}

function itemOf(model: ModelBrowserItem["model"]): ModelBrowserItem {
	return { provider: model.provider, id: model.id, model, selector: `${model.provider}/${model.id}` };
}

/** The selected Roles row's preview: its model's facts and its fallback chain. */
function rolePreview(hub: ModelHubState, row: RolesRow | undefined): JSXNode[] {
	const children: JSXNode[] = [];
	const chain = (key: string): void => {
		const entries = hub.fallbackChains()[key] ?? [];
		if (entries.length === 0) return;
		children.push(
			<section head={tr("coda.roles.chain")}>
				<md text={entries.map((selector, index) => `${index + 1}. \`${selectorLabel(selector)}\``).join("\n")} />
			</section>,
		);
	};
	switch (row?.kind) {
		case "role": {
			const info = hub.source.getRoleInfo(row.role);
			const assignment = hub.roles[row.role];
			if (assignment) {
				children.push(...modelPreview(hub.browser, itemOf(assignment.model), "full", hub.currentSelector));
				children.push(
					<kv
						items={[
							{ k: [{ s: "muted", t: tr("coda.roles.role") }], v: info.name },
							{
								k: [{ s: "muted", t: tr("coda.models.thinking") }],
								v: getConfiguredThinkingLevelMetadata(assignment.thinkingLevel).label,
							},
							{ k: [{ s: "muted", t: tr("coda.roles.source") }], v: assignment.autoSelected ? tr("coda.roles.autoSelected") : tr("coda.roles.configured") },
						]}
					/>,
				);
			} else {
				children.push(
					<text role="omp.picker.title" text={info.name} />,
					<text spans={[{ s: "muted", t: tr("coda.roles.unassigned") }]} wrap="word" />,
				);
			}
			chain(row.role);
			break;
		}
		case "fallback": {
			const resolved = hub.resolveFallbackEntry(row.role, row.chainIndex);
			if (resolved) children.push(...modelPreview(hub.browser, resolved.item, "full", hub.currentSelector));
			else children.push(<text spans={[{ s: "mono", t: selectorLabel(row.selector) }]} role="omp.picker.title" />);
			chain(row.role);
			break;
		}
		case "chainKey":
			children.push(<text spans={[{ s: "mono", t: row.role }]} role="omp.picker.title" />);
			chain(row.role);
			break;
		case "newRole":
			children.push(
				<text role="omp.picker.title" text={tr("coda.roles.new")} />,
				<text spans={[{ s: "muted", t: tr("coda.roles.createHint") }]} wrap="word" />,
			);
			break;
		case "newFallback":
			children.push(
				<text role="omp.picker.title" text={tr("coda.roles.newChain")} />,
				<text
					spans={[{ s: "muted", t: tr("coda.roles.chainHint") }]}
					wrap="word"
				/>,
			);
			break;
	}
	return children;
}

/** A signed-out provider's preview: how to sign in and its catalog. */
function lockedPreview(hub: ModelHubState): JSXNode[] {
	const entry = hub.activeEntry();
	const children: JSXNode[] = [
		<text role="omp.picker.title" text={entry.label} />,
		<text spans={[{ s: "muted", t: hub.lockedMessage(entry) }]} wrap="word" />,
	];
	const count = entry.catalogCount ?? 0;
	const models = hub.lockedCatalog(entry);
	if (count > 0 && !hub.scoped)
		children.push(
			<section head={tr("coda.roles.catalog", { count })}>
				<md text={models.map(model => `- \`${modelLabel(model)}\``).join("\n")} />
			</section>,
		);
	return children;
}

/** The hub's native props for the current view. */
function hubProps(hub: ModelHubState): TspPickerProps {
	hub.version();
	const entry = hub.activeEntry();
	const rolesView = hub.rolesView();
	const strip = hub.strip;
	const subtitle = (): TspPickerProps["subtitle"] => {
		if (hub.assignmentPending) return tr("coda.roles.applying");
		const assigning = hub.assigning;
		if (assigning !== null) {
			if (assigning.kind === "fallbackKey") return tr("coda.roles.protect");
			const info = hub.source.getRoleInfo(assigning.role);
			const verb =
				assigning.kind === "role"
					? tr("coda.roles.assigning")
					: assigning.index === null
						? tr("coda.roles.adding")
						: tr("coda.roles.replacing");
			return [{ t: `${verb} ` }, { s: "strong", t: info.tag ?? info.name ?? assigning.role }];
		}
		if (hub.configError && entry.kind !== "provider") return [{ s: "error", t: hub.configError }];
		const presets = rolesView ? hub.presets() : undefined;
		if (presets && presets.names.length > 0)
			return [
				{ s: "muted", t: tr("coda.roles.preset") + " " },
				presets.active ? { s: "strong", t: presets.active } : { s: "muted", t: tr("coda.roles.custom") },
				{ s: "muted", t: hub.scoped ? tr("coda.ui.view.modelsScope") : tr("coda.ui.view.clearedRolesFallBackToAutoSelection") },
			];
		if (hub.scoped) return tr("coda.ui.view.modelsScope2");
		if (rolesView) return tr("coda.roles.resetHint");
		return undefined;
	};
	const base: TspPickerProps = {
		title: tr("coda.models.models"),
		subtitle: subtitle(),
		icon: "cpu",
		noun: rolesView ? tr("coda.models.roles") : tr("coda.models.models"),
		size: "lg",
		layout: "rows",
		preview: "side",
		// The Roles rows' letter commands own printable keys until a query is live.
		query: rolesView && hub.browser.query.length === 0 ? null : hub.browser.query,
		cursor: hub.browser.cursor,
		placeholder: tr("coda.models.search"),
		scopes: pickerScopes(hub),
		scope: entry.id,
		actions: pickerActions(hub),
		strip: strip ? pickerStrip(hub, strip) : null,
		focus: strip ? "strip" : hub.focus === "scope" ? "scopes" : "list",
	};
	if (rolesView) {
		const row = hub.rolesRows[hub.roleIndex];
		return {
			...base,
			tabs: ROLE_TABS.map(tab => ({
				id: tab,
				label: tab === "all" ? tr("coda.models.kind.all") : tab === "chat" ? tr("coda.models.kind.chat") : tr("coda.roles.types"),
				count: hub.visibleRoleIds().filter(role => tab === "all" || hub.source.getRoleInfo(role).section === tab)
					.length,
			})),
			tab: hub.roleTab,
			columns: rolePickerColumns(),
			items: rolePickerItems(hub),
			order: rolePickerOrder(hub),
			selected: row && row.kind !== "separator" ? rolesRowKey(row, hub.roleIndex) : null,
			total: hub.allRolesRowCount(),
		};
	}
	const catalogue = hub.browser.pickerItems(hub.availableItems);
	const current = hub.currentSelector;
	if (hub.lockedView())
		return {
			...base,
			columns: MODEL_PICKER_COLUMNS,
			...catalogue,
			order: [],
			selected: null,
			total: entry.catalogCount ?? 0,
			empty: hub.lockedMessage(entry),
			...(current ? { current: [current] } : {}),
		};
	const query = hub.browser.query.trim();
	const grouping = {
		providers: entry.kind === "all" && query.length === 0,
		rest: entry.kind === "provider" ? entry.label : query ? tr("coda.models.matches") : tr("coda.models.all"),
	};
	const view = hub.browser.pickerOrder(grouping);
	const state = view.count === 0 && !query && hub.configError && !hub.assigning ? "error" : "ready";
	const kindCounts = new Map<string, number>();
	for (const item of hub.candidateItems) {
		const kind = modelKind(item.model);
		kindCounts.set(kind, (kindCounts.get(kind) ?? 0) + 1);
	}
	return {
		...base,
		tabs: MODEL_KIND_TABS.map(kind => ({
			id: kind,
			label: MODEL_KIND_LABELS[kind],
			count: kind === "all" ? hub.candidateItems.length : (kindCounts.get(kind) ?? 0),
		})),
		tab: hub.modelKindTab,
		...hub.browser.pickerRows(catalogue, grouping, current),
		state,
		...(state === "error" && hub.configError ? { message: hub.configError } : {}),
		empty:
			hub.emptyStateMessage()?.trim() ??
			(entry.kind === "provider" ? tr("coda.models.emptyGroup", { name: entry.label }) : tr("coda.models.empty")),
	};
}

/** The side preview for the current view. */
function hubPreview(hub: ModelHubState): JSXNode[] {
	hub.version();
	if (hub.rolesView()) return rolePreview(hub, hub.rolesRows[hub.roleIndex]);
	if (hub.lockedView()) return lockedPreview(hub);
	const selected = hub.browser.selected();
	return selected ? modelPreview(hub.browser, selected, "full", hub.currentSelector) : [];
}

export function ModelHub(props: ModelHubProps): JSXNode {
	const hub = new ModelHubState(props.source, props.registry, props.scopedModels, props.callbacks, {
		...props.options,
		terminalRows: props.terminalRows,
	});
	props.onState?.(hub);
	onCleanup(() => hub.dispose());
	effect(() => hub.browser.setMaxVisible(hub.contentRows() - 7));
	const term: ModelHubTerm = { role: "omp.model-hub", hub };
	// One computation per change: `pickerItems` tracks which rows went out whole.
	const shown = computed(() => hubProps(hub));
	const prop =
		<K extends keyof TspPickerProps>(key: K) =>
		(): TspPickerProps[K] =>
			shown()[key];
	return (
		<picker
			title={prop("title")}
			subtitle={prop("subtitle")}
			icon={prop("icon")}
			noun={prop("noun")}
			size={prop("size")}
			layout={prop("layout")}
			preview={prop("preview")}
			query={prop("query")}
			cursor={prop("cursor")}
			placeholder={prop("placeholder")}
			scopes={prop("scopes")}
			scope={prop("scope")}
			actions={prop("actions")}
			strip={prop("strip")}
			focus={prop("focus")}
			tabs={prop("tabs")}
			tab={prop("tab")}
			columns={prop("columns")}
			items={prop("items")}
			itemsAdd={prop("itemsAdd")}
			itemsDel={prop("itemsDel")}
			order={prop("order")}
			hits={prop("hits")}
			selected={prop("selected")}
			current={prop("current")}
			total={prop("total")}
			state={prop("state")}
			message={prop("message")}
			empty={prop("empty")}
			term={term}
			onKey={key => hub.handleKey(key)}
			onSelect={item => hub.handleEvent({ type: "select", item })}
			onActivate={item => hub.handleEvent({ type: "activate", item })}
			onAction={(act, event) => hub.handleEvent({ type: "action", act, value: event.value })}
		>
			{() => hubPreview(hub)}
		</picker>
	);
}
