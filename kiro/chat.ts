// A chat with Kiro: its session, the turn under way and what comes of it, in order, for a reader that takes it piece by
// piece. Each action of Kiro's is a `Step`. Knows nothing of Pi Roam.

import { isObject, type Json, type StartProgram } from "./rpc.ts";
import { KiroSession, type PermissionAnswer, type PromptBlock } from "./session.ts";

export type FileChange = { readonly path: string; readonly before: string; readonly after: string };

/**
 * One action of Kiro's as the chat shows it, asked about once at most. Kiro may ask again within one action (for its
 * next file, say): that gives a new step, so no answer ever counts for two questions.
 */
export class Step {
	readonly id: string;
	title = "";
	/** ACP's tool kind: read, edit, execute, ... */
	kind = "other";
	/** What it is about to do, as Kiro gave it: a command, or its input as JSON. */
	input = "";
	output = "";
	changes: readonly FileChange[] = [];
	state: "running" | "done" | "failed" = "running";
	/** What a person may answer, while Kiro waits for it. */
	asking: { readonly canAllow: boolean; answer(allow: boolean): void } | undefined;
	asked = false;
	/** What Kiro says the question is about ("shell: npm test"), where it says so. */
	resource = "";
	readonly #chat: KiroChat;

	constructor(id: string, chat: KiroChat) {
		this.id = id;
		this.#chat = chat;
	}

	/**
	 * Waits until there is something to do: it ended, it asks, or another step not shown yet asks (an action inside
	 * this one: its question must be seen for this one to go on). Rejects when `signal` aborts.
	 */
	wait(signal?: AbortSignal): Promise<void> {
		return this.#chat.when(
			() => this.state !== "running" || this.asking !== undefined || this.#chat.asksUnshown,
			signal,
		);
	}

	/** Stops the whole turn: ACP can't stop one action. */
	stop(): Promise<void> {
		return this.#chat.stop();
	}
}

export type ChatEvent =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "thought"; readonly text: string }
	| { readonly kind: "step"; readonly step: Step }
	/** The turn's end: Kiro's reason, or `lost`: Kiro ended without one, so what it did is not known. */
	| { readonly kind: "end"; readonly reason: string; readonly lost?: string };

const STOP_MS = 5_000;

export class KiroChat {
	readonly #open: (resume: string | undefined) => Promise<KiroSession>;
	#session: KiroSession | undefined;
	#turn: Promise<void> | undefined;
	#events: ChatEvent[] = [];
	#steps = new Map<string, Step>();
	#made = 0;
	#stopping = false;
	readonly #lookers = new Set<() => void>();
	readonly #stopMs: number;
	/** The session to restore when Kiro has to be started again. */
	#known: string | undefined;
	/** The share of its context the session uses, in percent, as Kiro last said. */
	contextPercent = 0;
	/** Told whenever `working` may have changed. */
	readonly #activity: () => void;

	constructor(at: {
		readonly start: StartProgram;
		readonly folder: string;
		readonly resume?: string | undefined;
		readonly activity?: () => void;
		readonly stopMs?: number;
	}) {
		this.#known = at.resume;
		this.#stopMs = at.stopMs ?? STOP_MS;
		this.#activity = at.activity ?? (() => {});
		this.#open = (resume) =>
			KiroSession.open({
				start: at.start,
				folder: at.folder,
				resume,
				events: { update: (update) => this.#update(update), permission: (request) => this.#permission(request) },
			});
	}

	get working(): boolean {
		return this.#turn !== undefined;
	}

	/** Whether something of the last prompt is still to be read. */
	get unread(): boolean {
		return this.#events.length > 0;
	}

	/** Whether a step nobody has been shown yet asks. */
	get asksUnshown(): boolean {
		return this.#events.some((event) => event.kind === "step" && event.step.asking !== undefined);
	}

	/** Kiro's session, started or restored if it isn't running. */
	async session(): Promise<KiroSession> {
		if (this.#session === undefined || this.#session.gone) {
			this.#session = undefined;
			const session = await this.#open(this.#known);
			this.#session = session;
			this.#known = session.id;
		}
		return this.#session;
	}

	/** Sends a prompt on the running session. What comes of it is read with `next`. */
	prompt(blocks: readonly PromptBlock[]): void {
		const session = this.#session;
		if (session === undefined || this.#turn !== undefined) throw new Error("Kiro is not ready for a message.");
		this.#stopping = false;
		this.#turn = (async () => {
			let end: ChatEvent;
			try {
				end = { kind: "end", reason: await session.prompt(blocks) };
			} catch (error) {
				const said = error instanceof Error ? error.message : String(error);
				end = { kind: "end", reason: "lost", lost: session.gone ? session.lastWords || said : said };
			}
			for (const step of this.#steps.values()) {
				step.asking?.answer(false);
				if (step.state === "running") step.state = end.reason === "end_turn" ? "done" : "failed";
			}
			this.#steps.clear();
			this.#turn = undefined;
			this.#tell(end);
			this.#activity();
		})();
		this.#activity();
	}

	/** The next piece; waits for one. Rejects when `signal` aborts. */
	async next(signal?: AbortSignal): Promise<ChatEvent> {
		await this.when(() => this.#events.length > 0, signal);
		return this.#events.shift()!;
	}

	/** The steps already here before any other piece. */
	moreSteps(): Step[] {
		const steps: Step[] = [];
		while (this.#events[0]?.kind === "step") {
			const event = this.#events.shift();
			if (event?.kind === "step") steps.push(event.step);
		}
		return steps;
	}

	/** Cancels the turn and waits for its end; a Kiro that doesn't end it is killed. What was unread is dropped. */
	async stop(): Promise<void> {
		const turn = this.#turn;
		if (turn !== undefined) {
			this.#stopping = true;
			this.#session?.cancel();
			// ACP: a cancelled turn's open questions are answered as cancelled.
			for (const step of this.#steps.values()) step.asking?.answer(false);
			let timer: NodeJS.Timeout | undefined;
			const late = new Promise<"late">((resolve) => {
				timer = setTimeout(() => resolve("late"), this.#stopMs);
			});
			if ((await Promise.race([turn, late])) === "late") {
				this.close();
				await turn;
			}
			clearTimeout(timer);
		}
		this.#events = [];
	}

	close(): void {
		this.#session?.close();
	}

	/** Waits until `done`, looked at again at every change. */
	when(done: () => boolean, signal?: AbortSignal): Promise<void> {
		return new Promise((resolve, reject) => {
			if (signal?.aborted === true) return reject(signal.reason);
			if (done()) return resolve();
			const over = () => {
				this.#lookers.delete(look);
				signal?.removeEventListener("abort", aborted);
			};
			const look = () => {
				if (!done()) return;
				over();
				resolve();
			};
			const aborted = () => {
				over();
				reject(signal?.reason);
			};
			this.#lookers.add(look);
			signal?.addEventListener("abort", aborted, { once: true });
		});
	}

	#changed(): void {
		for (const look of [...this.#lookers]) look();
	}

	#tell(event: ChatEvent): void {
		this.#events.push(event);
		this.#changed();
	}

	#update(update: Json): void {
		if (update.sessionUpdate === "session_info_update") {
			const meta = isObject(update._meta) && isObject(update._meta.kiro) ? update._meta.kiro : {};
			if (meta.kind === "context_usage" && typeof meta.usagePercentage === "number")
				this.contextPercent = meta.usagePercentage;
			return;
		}
		// Between turns nothing is shown: there is no answer it would belong to.
		if (this.#turn === undefined || this.#stopping) return;
		switch (update.sessionUpdate) {
			case "agent_message_chunk":
			case "agent_thought_chunk": {
				const { content } = update;
				if (
					!isObject(content) ||
					content.type !== "text" ||
					typeof content.text !== "string" ||
					content.text === ""
				)
					return;
				const kind = update.sessionUpdate === "agent_message_chunk" ? "text" : "thought";
				this.#tell({ kind, text: content.text });
				return;
			}
			case "tool_call":
			case "tool_call_update": {
				if (typeof update.toolCallId !== "string") return;
				const known = this.#steps.get(update.toolCallId);
				const step = known ?? this.#newStep(update.toolCallId);
				fill(step, update);
				if (known === undefined) this.#tell({ kind: "step", step });
				else this.#changed();
			}
		}
	}

	#permission(request: Json): Promise<PermissionAnswer> {
		const cancelled: PermissionAnswer = { outcome: { outcome: "cancelled" } };
		const call = isObject(request.toolCall) ? request.toolCall : {};
		if (this.#turn === undefined || this.#stopping || typeof call.toolCallId !== "string")
			return Promise.resolve(cancelled);
		const known = this.#steps.get(call.toolCallId);
		let step = known;
		if (step === undefined || step.asked || step.state !== "running") {
			step = this.#newStep(call.toolCallId);
			if (known !== undefined) {
				copy(known, step);
				// Its part is over: the new step carries the action on.
				known.asking?.answer(false);
				if (known.state === "running") known.state = "done";
			}
		}
		fill(step, call);
		step.asked = true;
		step.resource = resourceOf(request);
		// Only answers for this once: a lasting one would write a rule into Kiro's own settings.
		const options = (Array.isArray(request.options) ? request.options : []).filter(isObject);
		const idOf = (kind: string) => options.find((option) => option.kind === kind)?.optionId;
		const allow = idOf("allow_once");
		const deny = idOf("reject_once");
		const asked = step;
		const answered = new Promise<PermissionAnswer>((resolve) => {
			asked.asking = {
				canAllow: typeof allow === "string",
				answer: (yes) => {
					asked.asking = undefined;
					const chosen = yes && typeof allow === "string" ? allow : this.#stopping ? undefined : deny;
					resolve(typeof chosen === "string" ? { outcome: { outcome: "selected", optionId: chosen } } : cancelled);
					this.#changed();
				},
			};
		});
		if (step === known) this.#changed();
		else this.#tell({ kind: "step", step });
		return answered;
	}

	#newStep(call: string): Step {
		const step = new Step(`${call}#${++this.#made}`, this);
		this.#steps.set(call, step);
		return step;
	}
}

function copy(from: Step, to: Step): void {
	to.title = from.title;
	to.kind = from.kind;
	to.input = from.input;
	to.changes = from.changes;
}

/** Takes what an update says of a step; what it leaves out stays. */
function fill(step: Step, call: Json): void {
	if (typeof call.title === "string" && call.title !== "") step.title = call.title;
	if (typeof call.kind === "string") step.kind = call.kind;
	if (call.rawInput !== undefined && call.rawInput !== null) step.input = inputOf(call.rawInput);
	if (Array.isArray(call.content)) {
		const parts = call.content.filter(isObject);
		step.output = parts
			.flatMap((part) =>
				part.type === "content" && isObject(part.content) && typeof part.content.text === "string"
					? [part.content.text]
					: [],
			)
			.join("\n");
		const changes = parts.flatMap((part) =>
			part.type === "diff"
				? [{ path: String(part.path ?? ""), before: String(part.oldText ?? ""), after: String(part.newText ?? "") }]
				: [],
		);
		if (changes.length > 0) step.changes = changes;
	}
	if (call.status === "completed") step.state = "done";
	if (call.status === "failed") step.state = "failed";
}

/** Kiro's `consent`: which right is asked for, on what. */
function resourceOf({ _meta: meta }: Json): string {
	const consent = isObject(meta) && isObject(meta.kiro) && isObject(meta.kiro.consent) ? meta.kiro.consent : {};
	const on = consent.triggeringResource ?? consent.resource;
	return [consent.capability, on].filter((part) => typeof part === "string" && part !== "").join(": ");
}

function inputOf(raw: unknown): string {
	if (typeof raw === "string") return raw;
	return JSON.stringify(raw, null, 2);
}
