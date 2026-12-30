// A turn with Kiro as a model's answer in Pi Roam's stream. Kiro's actions end an answer as calls of the step tool
// (`step-tool.ts`), which shows them and asks what Kiro asks; Pi Roam then wants the next answer, and the turn goes on.

import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
	type Message,
	type Model,
} from "@earendil-works/pi-roam/v1/worker";
import { CONTEXT_WINDOW } from "./catalog.ts";
import { STEP_TOOL, type StepArgs } from "./contract.ts";
import type { KiroChat, Step } from "./kiro/chat.ts";
import { toSend } from "./to-send.ts";

/** What people read. None may read as a passing failure to pi-ai (`isRetryableAssistantError`): Pi Roam would retry. */
export const WORDS = {
	leftOut: "*Kiro doesn't see what was said earlier in this chat, only your message.*\n\n",
	newSession: "*Kiro could not restore its earlier session: it only knows your last message.*\n\n",
	lost: "Kiro stopped before it finished. It may already have changed something: check, then send a new message to go on. Nothing is sent again by itself.",
	alreadySent:
		"Your message was sent to Kiro before, and what came of it is not known here. Kiro may already have acted: check, then send a new message to go on. Nothing is sent again by itself.",
	notImages: "This Kiro takes no pictures. Nothing was sent.",
	stopped: "Stopped",
} as const;

/** What an answer needs. */
export type Turn = {
	readonly chat: KiroChat;
	readonly messages: readonly Message[];
	readonly sentThrough: number;
	/** Kiro's session the chat went to before, "" for none. */
	readonly kiro: string;
	readonly model: string;
	readonly effort: string | undefined;
	/** Records the messages up to `through` as sent to Kiro's session; throws when they were before. */
	begin(kiro: string, through: number): Promise<void>;
	/** Keeps a step for the step tool to find. */
	step(step: Step): void;
};

export function answer(
	model: Model<Api>,
	signal: AbortSignal | undefined,
	open: () => Promise<Turn>,
): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	const message: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
	const parts = partsOf(message, stream);
	const done = (reason: "stop" | "toolUse") => {
		parts.close();
		message.stopReason = reason;
		stream.push({ type: "done", reason, message });
		stream.end();
	};
	const fail = (reason: "error" | "aborted", errorMessage: string) => {
		parts.close();
		message.stopReason = reason;
		message.errorMessage = errorMessage;
		stream.push({ type: "error", reason, error: message });
		stream.end();
	};
	void (async () => {
		let turn: Turn | undefined;
		try {
			signal?.throwIfAborted();
			turn = await open();
			stream.push({ type: "start", partial: message });
			await run(turn, signal, parts, message, done, fail);
		} catch (error) {
			if (signal?.aborted === true) {
				await turn?.chat.stop();
				fail("aborted", WORDS.stopped);
				return;
			}
			// Nothing of Kiro's goes on unseen.
			await turn?.chat.stop();
			fail("error", error instanceof Error ? error.message : String(error));
		}
	})();
	return stream;
}

type Parts = ReturnType<typeof partsOf>;

async function run(
	turn: Turn,
	signal: AbortSignal | undefined,
	parts: Parts,
	message: AssistantMessage,
	done: (reason: "stop" | "toolUse") => void,
	fail: (reason: "error" | "aborted", words: string) => void,
): Promise<void> {
	const { chat, messages } = turn;
	let { sentThrough, kiro } = turn;
	const send = async (): Promise<boolean> => {
		const next = toSend(messages, sentThrough, kiro === "");
		if (next === undefined) return false;
		const session = await unlessAborted(chat.session(), signal);
		if (!session.images && next.blocks.some(({ type }) => type === "image")) throw new Error(WORDS.notImages);
		await unlessAborted(session.prepare({ model: turn.model, effort: turn.effort }), signal);
		// Recorded before it goes: if this stops in between, the message is lost, never sent twice.
		await turn.begin(session.id, next.through);
		signal?.throwIfAborted();
		sentThrough = next.through;
		chat.prompt(next.blocks);
		const lost = kiro !== "" && kiro !== session.id;
		kiro = session.id;
		if (lost) parts.say("text", WORDS.newSession);
		else if (next.leftOut) parts.say("text", WORDS.leftOut);
		return true;
	};
	// After a step the turn goes on; what a person wrote meanwhile goes to Kiro once it ended.
	const goesOn =
		(chat.working || chat.unread) && messages.findLast(({ role }) => role !== "user")?.role === "toolResult";
	if (!goesOn) {
		if (chat.working || chat.unread) await chat.stop();
		if (!(await send())) {
			fail("error", WORDS.alreadySent);
			return;
		}
	}
	for (;;) {
		const event = await chat.next(signal);
		// Any number above 0 keeps Pi Roam from estimating the chat's size itself.
		message.usage.totalTokens = Math.max(1, Math.round((Math.min(chat.contextPercent, 90) / 100) * CONTEXT_WINDOW));
		if (event.kind === "text" || event.kind === "thought") {
			parts.say(event.kind, event.text);
			continue;
		}
		if (event.kind === "step") {
			for (const step of [event.step, ...chat.moreSteps()]) {
				turn.step(step);
				parts.call(step);
			}
			done("toolUse");
			return;
		}
		if (event.lost !== undefined) {
			if (event.lost !== "") parts.say("text", `\n\nKiro's last words: ${event.lost}`);
			fail("error", WORDS.lost);
			return;
		}
		if (event.reason !== "end_turn") parts.say("text", `\n\n*Kiro ended its turn early (${event.reason}).*`);
		if (await send()) {
			parts.say("text", "\n\n");
			continue;
		}
		message.rawStopReason = event.reason;
		done("stop");
		return;
	}
}

function unlessAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (signal === undefined) return work;
	return new Promise((resolve, reject) => {
		const aborted = () => reject(signal.reason);
		if (signal.aborted) aborted();
		signal.addEventListener("abort", aborted, { once: true });
		work.then(resolve, reject).finally(() => signal.removeEventListener("abort", aborted));
	});
}

/** Builds the message piece by piece, telling the stream each. */
function partsOf(message: AssistantMessage, stream: AssistantMessageEventStream) {
	const { content } = message;
	let open = false;
	const close = () => {
		const part = content.at(-1);
		if (!open || part === undefined) return;
		open = false;
		const contentIndex = content.length - 1;
		if (part.type === "text") stream.push({ type: "text_end", contentIndex, content: part.text, partial: message });
		if (part.type === "thinking")
			stream.push({ type: "thinking_end", contentIndex, content: part.thinking, partial: message });
	};
	return {
		close,
		say(kind: "text" | "thought", delta: string): void {
			const type = kind === "text" ? "text" : "thinking";
			let part = content.at(-1);
			if (!open || part?.type !== type) {
				close();
				part = type === "text" ? { type, text: "" } : { type, thinking: "" };
				content.push(part);
				open = true;
				stream.push({ type: `${type}_start`, contentIndex: content.length - 1, partial: message });
			}
			if (part.type === "text") part.text += delta;
			if (part.type === "thinking") part.thinking += delta;
			stream.push({ type: `${type}_delta`, contentIndex: content.length - 1, delta, partial: message });
		},
		call(step: Step): void {
			close();
			const args: StepArgs = { step: step.id, title: step.title, kind: step.kind };
			const toolCall = { type: "toolCall" as const, id: step.id, name: STEP_TOOL, arguments: args };
			content.push(toolCall);
			const contentIndex = content.length - 1;
			stream.push({ type: "toolcall_start", contentIndex, partial: message });
			stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: message });
		},
	};
}
