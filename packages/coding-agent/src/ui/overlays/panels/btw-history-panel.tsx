/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * `/btw` history: the session's side questions (newest first) beside the
 * selected one's thread — each turn's question, when it was asked, its answer
 * (an `<inject>` block apart while it can be sent) — and the follow-up
 * composer under the newest answer; the footer holds what the answer allows
 * (Stop, Inject, Branch, Copy), Close and Follow up (Cancel/Send while
 * composing). With one side question the reader stands alone.
 *
 * The terminal draws its own boxed sheet from the same model
 * (`styles/panels/btw-history-panel.ts`).
 */
import { t as tr } from "@oh-my-pi/pi-utils/coda-i18n";
import { type JSXNode, untrack } from "@oh-my-pi/pi-tui";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { sanitizeDisplayLine, sanitizeDisplayText } from "../../../extensibility/inventory/display-text";
import { sanitizeErrorLine } from "../../../modes/view-model/chrome/error-block";
import type { BtwHistoryRecord, BtwHistoryTurn } from "../../../session/btw-history-model";
import { getBtwLatestTurn } from "../../../session/btw-history-model";
import "../../styles/panels/btw-history-panel";
import { BtwInjectAnswer } from "./btw-answer";
import {
	type BtwHistoryModel,
	DATE_FORMAT,
	displayTurns,
	type FollowUpComposer,
	type InjectBlock,
	listStamp,
	sameLocalDay,
	TIME_FORMAT,
	topicLabel,
} from "./btw-history-panel-model";
import { ActionButton, applyEdit } from "./common";
import { actionKeyId, kbdOf } from "../../keys/hints";
import { keyTitle } from "../../styles/panels/common";
import { rowsRole, type SheetAttributes } from "../sheet";

/** Tern's sheet: a large centered one (the list beside the reader), palette-sized while there is nothing to list. */
export function btwHistorySheet(model: BtwHistoryModel): SheetAttributes {
	return {
		role: "omp.overlay.btwHistory",
		anchor: "center",
		size: () => (model.rev(), model.records.length > 0 ? "lg" : "md"),
		head: "BTW history",
		modal: true,
	};
}

/** A status worth naming beside an answer natively; an answered question needs none. */
export function btwStatusSpans(status: BtwHistoryTurn["status"]): TspSpan[] | undefined {
	switch (status) {
		case "running":
			return [
				{ s: "accent", t: "●", fx: "pulse" },
				{ s: "accent", t: tr("coda.ui.panel.answering") },
			];
		case "cancelled":
			return [{ s: "warning", t: tr("coda.ui.panel.cancelled") }];
		case "error":
			return [{ s: "error", t: tr("coda.ui.panel.failed2") }];
		case "interrupted":
			return [{ s: "warning", t: tr("coda.ui.panel.interrupted") }];
		case "complete":
			return undefined;
	}
}

function Button(props: {
	readonly label: string;
	readonly act: string;
	readonly shortcut?: string;
	readonly accent?: boolean;
}) {
	const keys = props.shortcut === undefined ? undefined : kbdOf(props.shortcut);
	return (
		<ActionButton
			id={props.act}
			label={props.label}
			title={props.shortcut ? `${props.label}  ${keyTitle(props.shortcut)}` : props.label}
			keys={keys}
			tone={props.accent ? "accent" : undefined}
		/>
	);
}

function HistoryList(props: { readonly model: BtwHistoryModel }): JSXNode {
	const { model } = props;
	const now = model.now();
	return (
		<col key="history" role="omp.btw.history" shrink={0}>
			<list
				key="records"
				role={model.focus === "list" ? "omp.btw.list" : "omp.btw.list.idle"}
				selected={model.selectedId ?? null}
			>
				{model.records.map(record => {
					const followUps = record.followUps?.length ?? 0;
					const detail: TspSpan[] = [{ s: "mono", t: listStamp(record.createdAt, now) }];
					if (followUps > 0) detail.push({ t: tr("coda.ui.panel.followUps", { arg0: String(followUps) }) });
					// The topic is markdown: its `code` reads as mono, without the backticks.
					const label = sanitizeDisplayLine(topicLabel(record))
						.split(/`([^`]+)`/)
						.flatMap((part, index): TspSpan[] =>
							part ? [index % 2 === 1 ? { s: "mono", t: part } : { t: part }] : [],
						);
					return (
						<item
							key={record.id}
							label={label}
							detail={detail}
							value={btwStatusSpans(getBtwLatestTurn(record).status)}
						/>
					);
				})}
			</list>
		</col>
	);
}

function Turn(props: {
	readonly turn: BtwHistoryTurn;
	readonly index: number;
	readonly block: InjectBlock | undefined;
	readonly topicCreatedAt: number;
}): JSXNode {
	const { turn, index, block } = props;
	// A follow-up asked on the topic's day needs only its time.
	const meta: TspSpan[] =
		index === 0
			? [{ t: DATE_FORMAT.format(turn.createdAt) }]
			: [
					{ t: tr("coda.ui.panel.followUp") },
					{
						t: (sameLocalDay(turn.createdAt, props.topicCreatedAt) ? TIME_FORMAT : DATE_FORMAT).format(
							turn.createdAt,
						),
					},
				];
	const status = btwStatusSpans(turn.status);
	if (status) meta.push({ t: "  ·  " }, ...status);
	const stream = turn.status === "running";
	let answer: JSXNode = null;
	// A failed turn with no text says only why it failed.
	if (turn.answer.trim() || !turn.error) {
		answer = block ? (
			<BtwInjectAnswer parts={block.parts} state={block.state} stream={stream} />
		) : turn.answer.trim() ? (
			<md text={sanitizeDisplayText(turn.answer)} stream={stream} />
		) : (
			<text role="omp.btw.pending" spans={[{ s: "dim", t: stream ? tr("coda.ui.panel.thinking") : tr("coda.ui.panel.noAnswerText") }]} />
		);
	}
	return (
		<col key={`turn-${index}`} role="omp.btw.turn">
			<md text={sanitizeDisplayText(turn.question)} role={index === 0 ? "omp.btw.question" : "omp.btw.followup"} />
			<text role="omp.btw.meta" spans={meta} truncate="end" lines={1} />
			{answer && (
				<col key="answer" role="omp.btw.answer">
					{answer}
				</col>
			)}
			{turn.error && (
				<text role="omp.btw.error" spans={[{ s: "error", t: sanitizeErrorLine(turn.error) }]} wrap="word" />
			)}
			{turn.status === "interrupted" && (
				<text role="omp.btw.note" spans={[{ s: "muted", t: tr("coda.ui.panel.notResumedInThisView") }]} />
			)}
		</col>
	);
}

function Composer(props: { readonly model: BtwHistoryModel; readonly composer: FollowUpComposer }): JSXNode {
	const { model, composer } = props;
	return (
		<col key="composer" role="omp.btw.composer" gap="sm">
			<input
				text={composer.draft.text}
				cursor={composer.draft.cursor}
				placeholder={tr("coda.ui.panel.askAboutThisAnswer")}
				prompt="Follow up: "
				sendable={false}
				onEdit={event => {
					const next = applyEdit(composer.draft, event);
					if (next) model.setDraft(next);
				}}
			/>
			{composer.notice && (
				<text
					role="omp.btw.notice"
					spans={[{ s: model.followUpPending ? "dim" : "warning", t: composer.notice }]}
					wrap="word"
				/>
			)}
		</col>
	);
}

function Thread(props: { readonly model: BtwHistoryModel; readonly record: BtwHistoryRecord }): JSXNode {
	const { model, record } = props;
	return (
		<col key="thread" role="omp.btw.thread">
			{displayTurns(record).map((turn, index) => (
				<Turn
					turn={turn}
					index={index}
					block={model.injectBlock(record, turn, index)}
					topicCreatedAt={record.createdAt}
				/>
			))}
			{model.composer && <Composer model={model} composer={model.composer} />}
		</col>
	);
}

function Actions(props: { readonly model: BtwHistoryModel; readonly record: BtwHistoryRecord | undefined }) {
	const { model, record } = props;
	const cancelKey = actionKeyId("tui.select.cancel", "escape");
	if (model.composer) {
		return (
			<row key="actions" role="omp.actions" align="center" gap="sm">
				<spacer grow={1} />
				<Button label={tr("coda.ui.panel.cancel")} act="discard" shortcut={cancelKey} />
				<Button
					label={model.followUpPending ? tr("coda.ui.view.sending") : tr("coda.ui.view.send")}
					act="send"
					shortcut={actionKeyId("tui.input.submit", "enter")}
					accent
				/>
			</row>
		);
	}
	const running = model.running(record);
	const hides = model.options.escapeHides === true;
	const copied = record !== undefined && model.isCopied(record);
	return (
		<row key="actions" role="omp.actions" align="center" gap="sm">
			{running && <Button label={tr("coda.ui.panel.stopAnswer")} act="stop" shortcut={hides ? "x" : cancelKey} />}
			{model.canInject(record) && <Button label={tr("coda.ui.panel.injectIntoMain")} act="inject" shortcut={model.injectKey} />}
			{model.canBranch(record) && <Button label={tr("coda.ui.panel.branchToChat")} act="branch" shortcut="b" />}
			{model.canCopy(record) && [
				<Button label={copied ? tr("coda.ui.view.copyAgain") : tr("coda.ui.panel.copyAnswer")} act="copy-answer" shortcut="c" />,
				copied && <text role="omp.btw.copied" spans={[{ s: "success", t: tr("coda.ui.panel.copied") }]} />,
			]}
			<spacer grow={1} />
			{/* Clicking Close always dismisses; its tooltip names Esc only where Esc does too. */}
			<Button label={tr("coda.ui.panel.close")} act="close" shortcut={running && !hides ? undefined : cancelKey} />
			{model.canFollowUp(record) && <Button label={tr("coda.ui.panel.followUp2")} act="follow-up" shortcut="f" accent />}
		</row>
	);
}

export function BtwHistoryPanel(props: { readonly model: BtwHistoryModel }): JSXNode {
	const { model } = props;
	return () => {
		model.rev();
		return untrack(() => {
			const record = model.selected();
			return (
				<col
					gap="none"
					role={rowsRole("omp.btw.sheet")}
					term={{ model, rev: untrack(model.rev) }}
					onKey={key => model.key(key)}
					onPaste={paste => {
						if (!model.composer) return false;
						model.paste(paste.text);
						return true;
					}}
					onAction={act => model.action(act)}
					onSelect={item => model.pick(item, false)}
					onActivate={item => model.pick(item, true)}
				>
					{record ? (
						<row key="body" role="omp.btw.body">
							{model.records.length > 1 && <HistoryList model={model} />}
							<col
								key="details"
								role="omp.btw.reader"
								grow={1}
								basis={0}
								min={{ w: 0 }}
								scroll={model.nativeScroll}
							>
								<Thread model={model} record={record} />
							</col>
						</row>
					) : (
						<col key="empty" role="omp.btw.empty" align="center" gap="sm">
							<text role="omp.btw.empty.title" text={tr("coda.ui.view.noSideQuestionsYet")} />
							<text
								role="omp.btw.empty.hint"
								spans={[
									{ t: tr("coda.ui.panel.askOneWith") },
									{ s: "code", t: "/btw <question>" },
									{ t: tr("coda.ui.panel.theAnswerStaysOutOfTheMain") },
								]}
								wrap="word"
							/>
						</col>
					)}
					<Actions model={model} record={record} />
				</col>
			);
		});
	};
}
