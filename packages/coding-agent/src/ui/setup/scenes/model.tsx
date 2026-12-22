/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Default model: a searchable list of the configured models (a setup sheet
 * natively); Enter saves the highlighted one as the default for new
 * sessions.
 */
import { batch, computed, signal, untrack } from "@oh-my-pi/pi-tui";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { errorMessage } from "@oh-my-pi/pi-utils";
import type { TspPickerAction, TspText } from "@oh-my-pi/pi-wire";
import {
	buildBrowserItems,
	resolveRoleAssignments,
	sortModelItems,
} from "../../../modes/view-model/overlays/model-browser";
import { modelPreview } from "../../overlays/pickers/model-browser";
import { ModelBrowserState } from "../../overlays/pickers/model-browser-state";
import "../../styles/setup";
import type { ModelSceneTerm } from "../../styles/setup/model";
import type { SetupScene } from "../types";
import { keyLabel } from "./choice";
import { pickerAction } from "../../overlays/pickers/select-sheet";
import { actionKeyId, cancelKbd, confirmKbd } from "../../keys/hints";

/** Rows of the browser around its list: search, blank, blank, two detail rows. */
const BROWSER_CHROME_ROWS = 5;
/** List rows with no body budget. */
const LIST_ROWS = 10;

export const modelScene: SetupScene = {
	id: "model",
	title: "Choose your default model",
	subtitle: "Search configured models and save the model used for new sessions.",
	step: "Model",
	minVersion: 1,
	mount(context) {
		const host = context.host;
		const browser = new ModelBrowserState(host.modelSource);
		const saving = signal<string | undefined>(undefined);
		const saveError = signal<string | undefined>(undefined);
		let finished = false;
		const { available, all, current: model } = host.getModels();
		const current = model ? `${model.provider}/${model.id}` : undefined;
		const source = host.modelSource;
		const roles = resolveRoleAssignments(source, all, available);
		const items = buildBrowserItems(available.filter(candidate => modelKind(candidate) === "chat"));
		sortModelItems(items, { roles, mruOrder: source.mruOrder });
		browser.setRoles(roles);
		browser.setMruOrder(source.mruOrder);
		browser.setPerfStats(source.modelPerf);
		browser.setItems(items);
		browser.setCurrentSelector(current);
		if (current) browser.selectSelector(current);
		browser.setMaxVisible(
			untrack(() => {
				const budget = context.maxLines();
				return budget === undefined ? LIST_ROWS : Math.max(1, budget - 2 - BROWSER_CHROME_ROWS);
			}),
		);

		const save = async (): Promise<void> => {
			const item = browser.selected();
			if (!item || untrack(saving) !== undefined || finished) return;
			batch(() => {
				saving.set(item.selector);
				saveError.set(undefined);
			});
			try {
				await host.selectModel(item.model, item.selector);
				finished = true;
				context.finish("done");
			} catch (error) {
				batch(() => {
					saving.set(undefined);
					saveError.set(errorMessage(error));
				});
			}
		};
		const skip = (): void => {
			if (finished) return;
			finished = true;
			context.finish("skipped");
		};
		browser.onActivate = () => void save();
		browser.onCancel = skip;

		const head = (): string => {
			const target = saving();
			if (target !== undefined) return `Saving ${target} as the default model…`;
			return (
				saveError() ??
				`Type to search. ${keyLabel(actionKeyId("tui.select.confirm", "enter"))} saves the highlighted model as your default.`
			);
		};
		const actions = (): TspPickerAction[] => {
			const skipAction = pickerAction("skip", "Skip", cancelKbd(), { end: true });
			const save = pickerAction("save", "Set as default", confirmKbd(), { primary: true });
			if (saving() !== undefined)
				return [skipAction, { ...save, label: "Saving…", disabled: "Saving the default model" }];
			return [skipAction, browser.selected() ? save : { ...save, disabled: "No model highlighted" }];
		};
		// Provider groups while browsing; one ranked "Matches" block while searching.
		const rows = computed(() => {
			const filtering = browser.query.trim().length > 0;
			return browser.pickerRows(
				browser.pickerItems(items),
				{ providers: !filtering, rest: filtering ? "Matches" : "All models" },
				current,
			);
		});
		const term = (): ModelSceneTerm => ({
			role: "omp.setup.model",
			head: head(),
			error: saving() === undefined && saveError() !== undefined,
			maxLines: context.maxLines(),
		});
		const subtitle = (): TspText => {
			const target = saving();
			if (target !== undefined)
				return [{ t: "Saving " }, { s: "mono", t: target }, { t: " as your default model…" }];
			const error = saveError();
			if (error !== undefined) return [{ s: "error", t: `Couldn't save the default model: ${error}` }];
			return "Used by new sessions. Change it with /model.";
		};
		return {
			body: (
				<col term={term}>
					<picker
						key="picker"
						role="omp.setup.sheet"
						title="Choose your default model"
						subtitle={subtitle}
						icon="cpu"
						noun="models"
						size="lg"
						layout="rows"
						preview="side"
						placeholder="Search models…"
						empty="No models yet. Skip this step and run /login to sign in to a provider."
						actions={actions}
						query={() => rows().query}
						cursor={() => rows().cursor}
						columns={() => rows().columns}
						items={() => rows().items}
						order={() => rows().order}
						hits={() => rows().hits}
						selected={() => rows().selected}
						current={() => rows().current}
						total={() => rows().total}
						term={{ look: "omp.setup.model", browser }}
						onKey={key => browser.handleKey(key)}
						onSelect={item => void browser.selectSelector(item)}
						onActivate={item => {
							if (browser.selectSelector(item)) void save();
						}}
						onAction={act => {
							if (act === "save") void save();
							else if (act === "skip") skip();
							else if (act === "clear") browser.setQuery("");
						}}
					>
						{() => {
							const error = saveError();
							return error === undefined || saving() !== undefined ? null : (
								<text wrap="word" spans={[{ s: "error", t: error }]} />
							);
						}}
						{() => {
							const selected = browser.selected();
							return selected ? modelPreview(browser, selected, "full", current) : [];
						}}
					</picker>
				</col>
			),
			focusTarget: body => body.children()[0],
		};
	},
};
