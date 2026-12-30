// One Kiro session over `kiro-cli acp --agent-engine=v3`: started or restored, set to ask before it acts, prompted and
// cancelled. Field names follow ACP version 1 and Kiro's v3 options. Knows nothing of Pi Roam.

import { Gone, isObject, type Json, notSupported, Rpc, type StartProgram } from "./rpc.ts";

/** How Kiro is started. v3 is named: without it `kiro-cli` picks an engine by the machine's settings. */
export const kiroCommand = (program: string): string[] => [program, "acp", "--agent-engine=v3"];

/** One of Kiro's settings of a session (`configOptions`). */
export type Option = {
	readonly id: string;
	readonly value: string;
	readonly choices: readonly { readonly value: string; readonly name: string; readonly kiro: Json }[];
};

export type PromptBlock =
	| { readonly type: "text"; readonly text: string }
	| { readonly type: "image"; readonly data: string; readonly mimeType: string };

export type PermissionAnswer = { outcome: { outcome: "cancelled" } | { outcome: "selected"; optionId: string } };

/** What the session's user gets from Kiro, only for this session and never while it is being restored. */
export type SessionEvents = {
	update(update: Json): void;
	permission(request: Json): Promise<PermissionAnswer>;
};

/** Kiro could not be used; nothing was sent to it. The words are for people. */
export class NotReady extends Error {}

const START_MS = 60_000;

/** What every prompt needs, checked with Kiro's own answer. `required`: Kiro must offer the setting at all. */
const SETTINGS = [
	// "Agent asks for approval before file changes"; Kiro's default is on: "executes tools without confirmation".
	{ id: "autopilot", value: "off", required: true },
	// Kiro's normal agent, never its "autonomous" one.
	{ id: "mode", value: "vibe", required: true },
	{ id: "contentCollection", value: "disabled", required: false },
] as const;

export function optionsOf(result: unknown): Option[] | undefined {
	if (!isObject(result) || !Array.isArray(result.configOptions)) return undefined;
	return result.configOptions.flatMap((option: unknown) => {
		if (!isObject(option) || typeof option.id !== "string" || typeof option.currentValue !== "string") return [];
		const choices = (Array.isArray(option.options) ? option.options : []).flatMap((choice: unknown) => {
			if (!isObject(choice) || typeof choice.value !== "string") return [];
			const meta = isObject(choice._meta) && isObject(choice._meta.kiro) ? choice._meta.kiro : {};
			return [{ value: choice.value, name: String(choice.name ?? choice.value), kiro: meta }];
		});
		return [{ id: option.id, value: option.currentValue, choices }];
	});
}

export class KiroSession {
	readonly id: string;
	/** Whether this is the session asked for, with what was said in it. */
	readonly restored: boolean;
	readonly images: boolean;
	readonly #rpc: Rpc;
	#options: Option[];

	private constructor(rpc: Rpc, at: { id: string; restored: boolean; images: boolean; options: Option[] }) {
		this.#rpc = rpc;
		this.id = at.id;
		this.restored = at.restored;
		this.images = at.images;
		this.#options = at.options;
	}

	/**
	 * Starts Kiro in `folder`, restoring session `resume` if given. One Kiro no longer has gives a new session, with
	 * `restored` false: the caller says so.
	 */
	static async open(at: {
		readonly start: StartProgram;
		readonly folder: string;
		readonly resume?: string | undefined;
		readonly events: SessionEvents;
		readonly startMs?: number;
	}): Promise<KiroSession> {
		let session: KiroSession | undefined;
		const mine = (params: Json) => session !== undefined && params.sessionId === session.id;
		let rpc: Rpc;
		try {
			rpc = await Rpc.start(at.start, {
				notified: (method, params) => {
					if (method !== "session/update" || !isObject(params.update) || !mine(params)) return;
					const { update } = params;
					if (update.sessionUpdate === "config_option_update") {
						const options = optionsOf(update);
						if (options !== undefined && session !== undefined) session.#options = options;
						return;
					}
					// History Kiro repeats as it restores a session: the chat has it already.
					const meta = isObject(update._meta) && isObject(update._meta.kiro) ? update._meta.kiro : {};
					if (meta.replay !== true) at.events.update(update);
				},
				request: async (method, params) => {
					if (method !== "session/request_permission") throw notSupported(method);
					return mine(params) ? at.events.permission(params) : { outcome: { outcome: "cancelled" } };
				},
			});
		} catch (error) {
			throw new NotReady(`Kiro could not be started: ${words(error)}`);
		}
		let timer: NodeJS.Timeout | undefined;
		try {
			const late = new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new NotReady("Kiro did not start in time.")), at.startMs ?? START_MS);
			});
			session = await Promise.race([KiroSession.#begin(rpc, at.folder, at.resume), late]);
			return session;
		} catch (error) {
			// The program's last words come with its end.
			const { stderr } = rpc;
			rpc.close();
			if (error instanceof NotReady) throw error;
			if (/not logged in|log ?in with/i.test(`${stderr} ${words(error)}`))
				throw new NotReady(
					"Kiro is not signed in. Run `kiro-cli login` in a terminal, then send your message again.",
				);
			throw new NotReady(`Kiro could not be started: ${lastLine(stderr) || words(error)}`);
		} finally {
			clearTimeout(timer);
		}
	}

	static async #begin(rpc: Rpc, folder: string, resume: string | undefined): Promise<KiroSession> {
		const hello = await rpc.call("initialize", {
			protocolVersion: 1,
			// Kiro reads, writes and runs by itself: this client offers it no files and no terminal.
			clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
			clientInfo: { name: "raulbrito.kiro", version: "0.1.0" },
		});
		const can = isObject(hello) && isObject(hello.agentCapabilities) ? hello.agentCapabilities : {};
		const images = isObject(can.promptCapabilities) && can.promptCapabilities.image === true;
		const at = { cwd: folder, mcpServers: [] };
		if (resume !== undefined && can.loadSession === true) {
			try {
				const loaded = await rpc.call("session/load", { ...at, sessionId: resume });
				const options = optionsOf(loaded);
				if (options === undefined) throw new Error("Kiro restored the session without its settings.");
				return new KiroSession(rpc, { id: resume, restored: true, images, options });
			} catch (error) {
				if (error instanceof Gone) throw error;
			}
		}
		const made = await rpc.call("session/new", at);
		if (!isObject(made) || typeof made.sessionId !== "string") throw new NotReady("Kiro gave no session.");
		return new KiroSession(rpc, { id: made.sessionId, restored: false, images, options: optionsOf(made) ?? [] });
	}

	get gone(): boolean {
		return this.#rpc.gone;
	}

	get options(): readonly Option[] {
		return this.#options;
	}

	/** The last line Kiro wrote to stderr, for a report. */
	get lastWords(): string {
		return lastLine(this.#rpc.stderr);
	}

	/**
	 * Sets the model and effort, then what every prompt needs (`SETTINGS`), each checked with what Kiro answers: Kiro
	 * takes a value it can't use without an error. Throws `NotReady` when one didn't take: then no prompt may go.
	 */
	async prepare({ model, effort }: { readonly model: string; readonly effort: string | undefined }): Promise<void> {
		await this.#set("model", model, true);
		// Offered only by a model that has it, and by its own levels.
		if (effort !== undefined && this.#offers("effortLevel", effort)) await this.#set("effortLevel", effort, true);
		for (const { id, value, required } of SETTINGS) await this.#set(id, value, required);
	}

	/** Sends a prompt; answers why the turn ended. Rejects with `Gone` when Kiro ended first. */
	async prompt(blocks: readonly PromptBlock[]): Promise<string> {
		for (const { id, value } of SETTINGS)
			if (this.#option(id) !== undefined && this.#option(id)?.value !== value)
				throw new NotReady(`Kiro changed its setting "${id}" just now. Nothing was sent.`);
		const result = await this.#rpc.call("session/prompt", { sessionId: this.id, prompt: [...blocks] });
		return isObject(result) && typeof result.stopReason === "string" ? result.stopReason : "unknown";
	}

	cancel(): void {
		this.#rpc.notify("session/cancel", { sessionId: this.id });
	}

	close(): void {
		this.#rpc.close();
	}

	/** Deletes the session at Kiro: for one made only to ask what Kiro offers. */
	async remove(): Promise<void> {
		await this.#rpc.call("session/delete", { sessionId: this.id }).catch(() => {});
	}

	#option(id: string): Option | undefined {
		return this.#options.find((option) => option.id === id);
	}

	#offers(id: string, value: string): boolean {
		return this.#option(id)?.choices.some((choice) => choice.value === value) === true;
	}

	async #set(id: string, value: string, required: boolean): Promise<void> {
		const option = this.#option(id);
		if (option === undefined && !required) return;
		if (option?.value === value) return;
		if (!this.#offers(id, value)) throw new NotReady(`Kiro does not offer "${value}" for "${id}". Nothing was sent.`);
		const result = await this.#rpc.call("session/set_config_option", { sessionId: this.id, configId: id, value });
		const now = optionsOf(result);
		if (now !== undefined) this.#options = now;
		if (this.#option(id)?.value !== value)
			throw new NotReady(`Kiro did not take "${value}" for "${id}". Nothing was sent.`);
	}
}

const words = (error: unknown) => (error instanceof Error ? error.message : String(error));
const lastLine = (text: string) => text.trim().split("\n").at(-1) ?? "";
