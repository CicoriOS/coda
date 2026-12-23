/** @jsxImportSource @oh-my-pi/pi-tui */
import { getOAuthProvider } from "@oh-my-pi/pi-ai/oauth";
import { signal, untrack } from "@oh-my-pi/pi-tui";
import { CHORUS, t } from "@oh-my-pi/pi-utils/coda-i18n";
import { listKeyId } from "../../../config/keybindings/matchers";
import { actionKeyId } from "../../keys/hints";
import { LoginDialog, LoginDialogState } from "../../overlays/panels/login-dialog";
import type { SetupScene } from "../types";
import { keyLabel } from "./choice";

export const signInScene: SetupScene = {
	id: "providers",
	get title() { return t("coda.auth.login", { brand: CHORUS }); },
	get subtitle() {
		return t("coda.auth.setup", { key: keyLabel(actionKeyId("tui.select.cancel", "escape")) });
	},
	get step() { return t("coda.auth.step"); },
	minVersion: 1,
	mount(context) {
		const { host } = context;
		const dialog = signal<LoginDialogState | undefined>(undefined);
		const error = signal("");
		const lifetime = new AbortController();
		const login = async () => {
			if (untrack(dialog) || lifetime.signal.aborted) return;
			error.set("");
			if (!getOAuthProvider("cgs")) {
				error.set(t("coda.auth.unavailable", { brand: CHORUS }));
				return;
			}
			const state = new LoginDialogState("cgs", () => dialog.set(undefined), url => host.openInBrowser?.(url));
			const signal = AbortSignal.any([state.signal, lifetime.signal]);
			dialog.set(state);
			try {
				const identity = await host.authStorage.oauth.login("cgs", {
					signal,
					onAuth: info => state.showAuth(info.url, info.instructions, info.launchUrl, info.deviceCode),
					onPrompt: prompt => state.showPrompt(prompt),
					onProgress: message => state.showProgress(message),
				});
				if (signal.aborted) return;
				if (!identity) {
					error.set(t("coda.auth.empty"));
					return;
				}
				await host.refreshScopedModels?.();
				if (!signal.aborted) context.finish("done");
			} catch {
				if (!signal.aborted) error.set(t("coda.auth.failed"));
			} finally {
				if (!signal.aborted) dialog.set(undefined);
			}
		};
		return {
			body: (
				<col>
					{() => {
						const state = dialog();
						if (state) return <LoginDialog state={state} />;
						return (
							<col role="omp.setup.sign-in" gap="sm" onKey={key => {
								if (listKeyId(key) === "escape") context.finish("skipped");
								else if (listKeyId(key) === "enter") void login();
								else return false;
								return true;
							}}>
								<button text={t("coda.auth.login", { brand: CHORUS })} variant="primary" keys={["enter"]} onAction={() => void login()} />
								{() => error() ? <text tone="error" wrap="word" text={error} /> : null}
							</col>
						);
					}}
				</col>
			),
			focusTarget: body => body.children()[0],
			dispose: () => lifetime.abort(),
		};
	},
};
