/** @jsxImportSource @oh-my-pi/pi-tui */
/** Updates: install new releases automatically, or only announce them. */
import { t as tr } from "@oh-my-pi/pi-utils/coda-i18n";
import "../../styles/setup";
import type { SetupScene } from "../types";
import { ChoiceList, ChoiceModel } from "./choice";

type UpdateMode = "auto" | "notify";

export const updatesScene: SetupScene = {
	id: "auto-update",
	get title() { return tr("coda.setup.updatesTitle", { brand: "Cicori Coda" }); },
	get subtitle() { return tr("coda.setup.updatesIntro"); },
	get step() { return tr("coda.setup.updates"); },
	minVersion: 3,
	mount(context) {
		const model = new ChoiceModel<UpdateMode>({
			context,
			choices: [
				{
					value: "auto",
					label: `1 ${tr("coda.setup.auto")}`,
					detail: tr("coda.setup.autoHint"),
				},
				{ value: "notify", label: `2 ${tr("coda.setup.notify")}`, detail: tr("coda.setup.notifyHint", { command: "coda update" }) },
			],
			initial: context.host.autoUpdate ? "auto" : "notify",
			commit: mode => context.host.saveAutoUpdate(mode === "auto"),
		});
		return {
			body: (
				<col
					role="omp.setup.updates"
					gap="sm"
					term={() => ({ maxLines: context.maxLines() })}
					onKey={key => model.key(key)}
				>
					<text
						wrap="word"
						spans={[
							{
								s: "muted",
								t: tr("coda.setup.updateSource", { package: "@cicori/coda" }),
							},
						]}
					/>
					<ChoiceList model={model} />
				</col>
			),
			wheel: delta => model.move(delta, false),
		};
	},
};
