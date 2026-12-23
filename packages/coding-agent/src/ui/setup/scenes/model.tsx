/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Default model: a searchable list of the configured models (a setup sheet
 * natively); Enter saves the highlighted one as the default for new
 * sessions.
 */
import { t as tr } from "@oh-my-pi/pi-utils/coda-i18n";
import { batch, computed, signal, untrack } from "@oh-my-pi/pi-tui";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { modelTitle, selectorLabel } from "../../../modes/view-model/chrome/format";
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
	get title() { return tr("coda.setup.modelTitle"); },
	get subtitle() { return tr("coda.setup.modelIntro"); },
	get step() { return tr("coda.roles.model"); },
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
				saving.set(modelTitle(item.model));
				saveError.set(undefined);
			});
			try {
				await host.selectModel(item.model, item.selector);
				finished = true;
				context.finish("done");
			} catch (error) {
				batch(() => {
					saving.set(undefined);
					saveError.set(selectorLabel(errorMessage(error)));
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
			if (target !== undefined) return tr("coda.setup.savingModel", { model: target });
			return saveError() ?? tr("coda.setup.modelHint", { key: keyLabel(actionKeyId("tui.select.confirm", "enter")) });
		};
		const actions = (): TspPickerAction[] => {
			const skipAction = pickerAction("skip", tr("coda.setup.skipStep"), cancelKbd(), { end: true });
			const save = pickerAction("save", tr("coda.setup.setDefault"), confirmKbd(), { primary: true });
			if (saving() !== undefined)
				return [skipAction, { ...save, label: tr("coda.setup.saving"), disabled: tr("coda.setup.savingDefault") }];
			return [skipAction, browser.selected() ? save : { ...save, disabled: tr("coda.setup.noSelection") }];
		};
		// Provider groups while browsing; one ranked "Matches" block while searching.
		const rows = computed(() => {
			const filtering = browser.query.trim().length > 0;
			return browser.pickerRows(
				browser.pickerItems(items),
				{ providers: !filtering, rest: filtering ? tr("coda.models.matches") : tr("coda.models.all") },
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
			if (target !== undefined) return tr("coda.setup.savingModel", { model: target });
			const error = saveError();
			if (error !== undefined) return [{ s: "error", t: tr("coda.setup.saveError", { error }) }];
			return tr("coda.setup.modelUsage");
		};
		return {
			body: (
				<col term={term}>
					<picker
						key="picker"
						role="omp.setup.sheet"
						title={tr("coda.setup.modelTitle")}
						subtitle={subtitle}
						icon="cpu"
						noun={tr("coda.models.models")}
						size="lg"
						layout="rows"
						preview="side"
						placeholder={tr("coda.models.search")}
						empty={tr("coda.setup.noModels")}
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
