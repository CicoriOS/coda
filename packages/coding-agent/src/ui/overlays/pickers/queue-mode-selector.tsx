/** @jsxImportSource @oh-my-pi/pi-tui */
/** The queue mode selector: whether messages sent while omp works go one per turn or together. */
import { t as tr } from "@oh-my-pi/pi-utils/coda-i18n";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { SelectSheet } from "./select-sheet";

export type QueueMode = "all" | "one-at-a-time";

export interface QueueModeSelectorProps {
	readonly current: QueueMode;
	onSelect(mode: QueueMode): void;
	onCancel(): void;
}

export function QueueModeSelector(props: QueueModeSelectorProps): JSXNode {
	return (
		<SelectSheet
			title={tr("coda.ui.panel.queueMode")}
			subtitle={tr("coda.ui.panel.howMessagesYouSendWhileOmpWorks")}
			icon="list"
			noun="modes"
			items={[
				{
					id: "one-at-a-time",
					label: tr("coda.ui.panel.oneAtATime"),
					detail: tr("coda.ui.panel.eachQueuedMessageGetsItsOwnTurn"),
					badges: [{ text: tr("coda.ui.view.recommended") }],
				},
				{ id: "all", label: tr("coda.ui.panel.allAtOnce"), detail: tr("coda.ui.panel.queuedMessagesAreSentTogetherInOne") },
			]}
			initial={props.current}
			current={[props.current]}
			// The terminal list shows the setting's values; the sheet names them for people.
			term={{
				title: tr("coda.ui.panel.queueMode2"),
				hint: null,
				labels: {
					"one-at-a-time": {
						label: tr("coda.ui.panel.oneAtATime2"),
						detail: tr("coda.ui.panel.processQueuedMessagesOneByOneRecommended"),
					},
					all: { label: tr("coda.ui.panel.all3"), detail: tr("coda.ui.panel.processAllQueuedMessagesAtOnce") },
				},
			}}
			onPick={id => props.onSelect(id as QueueMode)}
			onCancel={props.onCancel}
		/>
	);
}
