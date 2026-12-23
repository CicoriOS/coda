/** The settings window's pages: label and lead sentence per settings tab. */
import { t as tr } from "@oh-my-pi/pi-utils/coda-i18n";
import type { SettingTab } from "../../../config/settings-defs";

/** A settings page's title and the sentence under it. */
export interface SettingsPage {
	readonly label: string;
	readonly lead: string;
}

export const SETTINGS_PAGES: Readonly<Record<SettingTab, SettingsPage>> = {
	appearance: {
		get label() { return tr("coda.settings.page.appearance"); },
		get lead() { return tr("coda.settings.page.appearanceLead"); },
	},
	model: {
		get label() { return tr("coda.settings.page.model"); },
		get lead() { return tr("coda.settings.page.modelLead"); },
	},
	interaction: {
		get label() { return tr("coda.settings.page.interaction"); },
		get lead() { return tr("coda.settings.page.interactionLead"); },
	},
	context: {
		get label() { return tr("coda.settings.page.context"); },
		get lead() { return tr("coda.settings.page.contextLead"); },
	},
	memory: {
		get label() { return tr("coda.settings.page.memory"); },
		get lead() { return tr("coda.settings.page.memoryLead"); },
	},
	files: {
		get label() { return tr("coda.settings.page.files"); },
		get lead() { return tr("coda.settings.page.filesLead"); },
	},
	shell: {
		get label() { return tr("coda.settings.page.shell"); },
		get lead() { return tr("coda.settings.page.shellLead"); },
	},
	tools: {
		get label() { return tr("coda.settings.page.tools"); },
		get lead() { return tr("coda.settings.page.toolsLead"); },
	},
	tasks: {
		get label() { return tr("coda.settings.page.tasks"); },
		get lead() { return tr("coda.settings.page.tasksLead"); },
	},
	providers: {
		get label() { return tr("coda.settings.page.providers"); },
		get lead() { return tr("coda.settings.page.providersLead"); },
	},
};
