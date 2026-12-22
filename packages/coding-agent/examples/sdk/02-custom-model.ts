/**
 * Custom Model Selection
 *
 * Shows how to select a model registered by the session extensions.
 */
import { createAgentSession } from "@oh-my-pi/pi-coding-agent";

const { session } = await createAgentSession();
const available = session.modelRegistry.getAvailable();
console.log(
	"Available models:",
	available.map(m => `${m.provider}/${m.id}`),
);

if (available.length > 0) {
	await session.setModel(available[0], "default", { persist: false });

	session.subscribe(event => {
		if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
			process.stdout.write(event.assistantMessageEvent.delta);
		}
	});

	await session.prompt("Say hello in one sentence.");
	console.log();
}
