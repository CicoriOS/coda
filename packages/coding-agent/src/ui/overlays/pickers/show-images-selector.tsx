/** @jsxImportSource @oh-my-pi/pi-tui */
/** The show-images selector: images inline in the terminal, or text placeholders. */
import { t as tr } from "@oh-my-pi/pi-utils/coda-i18n";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { SelectSheet } from "./select-sheet";

export interface ShowImagesSelectorProps {
	readonly current: boolean;
	onSelect(show: boolean): void;
	onCancel(): void;
}

export function ShowImagesSelector(props: ShowImagesSelectorProps): JSXNode {
	const current = props.current ? "yes" : "no";
	return (
		<SelectSheet
			title={tr("coda.ui.panel.showImages")}
			icon="image"
			items={[
				{ id: "yes", label: tr("coda.ui.panel.yes"), detail: tr("coda.ui.panel.showImagesInlineInTerminal") },
				{ id: "no", label: tr("coda.ui.panel.no"), detail: tr("coda.ui.panel.showTextPlaceholderInstead") },
			]}
			initial={current}
			current={[current]}
			term={{ title: tr("coda.ui.panel.showImages2"), hint: null }}
			onPick={id => props.onSelect(id === "yes")}
			onCancel={props.onCancel}
		/>
	);
}
