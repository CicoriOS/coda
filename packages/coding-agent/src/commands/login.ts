import { Command } from "@oh-my-pi/pi-utils/cli";
import { loginHelp as commandHelp } from "../cli/command-help";
import { runLoginCommand } from "../cli/login-cli";

export default class Login extends Command {
	static description = commandHelp.description;
	async run(): Promise<void> {
		await this.parse(Login);
		await runLoginCommand();
	}
}
