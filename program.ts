// kiro-cli on this device: where it is, and starting it from the server, which asks it for its models. A session's
// worker starts it through Pi Roam's own starter instead (`worker.ts`).

import { spawn } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { StartProgram } from "./kiro/rpc.ts";
import { kiroCommand } from "./kiro/session.ts";

/** kiro-cli's full path: on the server's PATH, else where its installer and Homebrew put it. */
export async function findKiro(): Promise<string> {
	const usual = [join(homedir(), ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin"];
	for (const dir of [...(process.env.PATH ?? "").split(":"), ...usual]) {
		if (!isAbsolute(dir)) continue;
		const file = join(dir, "kiro-cli");
		const there = await access(file, constants.X_OK).then(
			() => true,
			() => false,
		);
		if (there) return file;
	}
	throw new Error("kiro-cli was not found on this device. Install it, sign in, then try again.");
}

/** Starts Kiro in `folder` as a child of this process, in a group of its own that goes with it. */
export function startHere(program: string, folder: string): StartProgram {
	return ({ onStdout, onStderr }) =>
		new Promise((resolve, reject) => {
			const [file = program, ...args] = kiroCommand(program);
			const child = spawn(file, args, { cwd: folder, detached: true, stdio: ["pipe", "pipe", "pipe"] });
			const kill = () => {
				try {
					if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
				} catch {
					// Already gone.
				}
			};
			const ended = new Promise<void>((over) => {
				child.once("close", () => {
					process.off("exit", kill);
					over();
				});
			});
			child.stdin.on("error", () => {});
			child.stdout.on("data", onStdout);
			child.stderr.on("data", onStderr);
			child.once("error", reject);
			child.once("spawn", () => {
				process.once("exit", kill);
				resolve({ write: (text) => void child.stdin.write(text), close: kill, ended });
			});
		});
}
