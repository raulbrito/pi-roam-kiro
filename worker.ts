// Kiro on a session's worker: its models' request code, which is a chat with Kiro, and the step tool. One Kiro runs per
// session at most, in the folder the session works in, started where Pi Roam starts the agents' other programs.

import {
	BACKGROUND_CONTEXT,
	type Context,
	contribute,
	defineFacet,
	type Provider,
	uuidv7,
} from "@earendil-works/pi-roam/v1";
import { type ConversationKey, conversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
	GenerationTask,
	hook,
	type Message,
	WorkerBusy,
	WorkerRuntime,
	withChordHost,
} from "@earendil-works/pi-roam/v1/worker";
import { MachineProcesses, type MachineProcessStarter } from "@earendil-works/pi-roam/v1/worker/environments";
import {
	againWhen,
	type OpenHarness,
	SessionHarness,
	SessionSettings,
	thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import { answer, type Turn, WORDS } from "./answer.ts";
import { KIRO_THING, KiroKind } from "./contract.ts";
import { KiroChat } from "./kiro/chat.ts";
import type { StartProgram } from "./kiro/rpc.ts";
import { kiroCommand } from "./kiro/session.ts";
import { kiroPlugin } from "./plugin.ts";
import { type KeptStep, stepTool } from "./step-tool.ts";

/** How long a Kiro nobody talks to stays running; it is restored at the next message. */
const IDLE_MS = 10 * 60_000;

type OpenArgs = { conversation: string; machine: string; folder: string };
/** The gate on the server, for one held Kiro (`KiroKind`'s `open` and `begin`). */
type Gate = {
	open(args: OpenArgs, context: Context): Promise<{ program: string; kiro: string; sentThrough: number }>;
	begin(args: OpenArgs & { kiro: string; through: number }, context: Context): Promise<unknown>;
};

type Kept = {
	readonly chat: KiroChat;
	readonly folder: string;
	idle?: NodeJS.Timeout;
};

/** What the parts of this worker share. */
type Desk = {
	context: Context;
	harness: () => OpenHarness | undefined;
	starter: () => MachineProcessStarter | undefined;
	settings: () => SessionSettings | null | undefined;
	busy: () => void;
	readonly gates: Map<string, Gate>;
	readonly chats: Map<string, Kept>;
	readonly steps: Map<string, KeptStep>;
};

export default defineFacet((host, self) => {
	// What marks a request as a chat's own answer, with its conversation: a provider isn't told either. Pi Roam's other
	// requests (a summary, a title) have no mark.
	const mark = `\u0001raulbrito.kiro:${uuidv7()}:`;
	const desk: Desk = {
		context: BACKGROUND_CONTEXT,
		harness: () => undefined,
		starter: () => undefined,
		settings: () => undefined,
		busy: () => {},
		gates: new Map(),
		chats: new Map(),
		steps: new Map(),
	};
	contribute(host, kiroPlugin.id("desk"), (part) => {
		const harness = part.registry(SessionHarness);
		const runtime = part.registry(WorkerRuntime);
		const starter = part.registry(MachineProcesses);
		const settings = part.registry(SessionSettings);
		const busy = part.writable(0);
		// Kiro working, or waiting for an answer, keeps this worker: Kiro ends with it.
		part.contribute(WorkerBusy, busy);
		part.onLive(async (ctx) => {
			desk.context = withChordHost(runtime.value.host, ctx);
			desk.harness = () => harness.value;
			desk.starter = () => starter.value;
			desk.settings = () => settings.value;
			desk.busy = () => {
				const now = [...desk.chats.values()].some(({ chat }) => chat.working) ? 1 : 0;
				if (busy.value !== now) busy.set(now);
			};
			try {
				await new Promise<void>((resolve) => {
					if (ctx.abortSignal?.aborted !== false) resolve();
					else ctx.abortSignal.addEventListener("abort", () => resolve(), { once: true });
				});
			} finally {
				desk.busy = () => {};
				for (const { chat, idle } of desk.chats.values()) {
					clearTimeout(idle);
					chat.close();
				}
				desk.chats.clear();
				desk.steps.clear();
			}
		});
		thingHarness(part, KiroKind, (things) => {
			desk.gates.clear();
			for (const { thing, ref } of things) {
				const { open, begin } = ref;
				if (open !== undefined && begin !== undefined) desk.gates.set(thing, { open, begin });
			}
			if (things.length === 0) return {};
			const inUse = (known: SessionSettings | null | undefined): boolean => {
				if (known?.known !== true) return false;
				const models = [known.model, ...[...known.conversations.values()].map(({ model }) => model)];
				return models.some((model) => model != null && desk.gates.has(model.provider));
			};
			return {
				again: againWhen([settings], inUse),
				// Only where Kiro answers: other models have no use for it.
				tools: inUse(settings.value) ? [stepTool(runtime.value.session, desk.steps)] : [],
				hooks: [
					hook(GenerationTask, {
						beforeRequest: async ({ messages }, api, context) => {
							const { model } = await api.agent(context);
							if (model === undefined || !desk.gates.has(model.provider)) return undefined;
							const content = `${mark}${conversationKey(api.conversationId)}`;
							return { messages: [...messages, { role: "user", content, timestamp: 0 }] };
						},
					}),
				],
			};
		});
	});
	self.contribute(ModelProviderCode, [{ kind: KiroKind.name, load: async () => provider(desk, mark) }]);
});

function provider(desk: Desk, mark: string): Provider {
	const streamSimple: Provider["streamSimple"] = (model, { messages }, options) =>
		answer(model, options?.signal, () =>
			turnOf(desk, mark, {
				messages,
				thing: options?.env?.[KIRO_THING] ?? "",
				model: model.id,
				effort: model.thinkingLevelMap?.[options?.reasoning ?? "off"] ?? undefined,
			}),
		);
	return {
		id: "raulbrito-kiro",
		name: "Kiro",
		auth: { apiKey: { name: "Kiro", resolve: async () => ({ auth: {} }) } },
		getModels: () => [],
		// Pi Roam asks through `streamSimple`; both take what this one reads.
		stream: streamSimple as Provider["stream"],
		streamSimple,
	};
}

type Asked = {
	readonly messages: readonly Message[];
	readonly thing: string;
	readonly model: string;
	readonly effort: string | undefined;
};

async function turnOf(desk: Desk, mark: string, asked: Asked): Promise<Turn> {
	const marked = asked.messages.find(
		(message) => message.role === "user" && typeof message.content === "string" && message.content.startsWith(mark),
	);
	if (marked === undefined || typeof marked.content !== "string")
		throw new Error("Kiro only answers in the chat. Nothing else Pi Roam asks a model for is sent to it.");
	const conversation = marked.content.slice(mark.length) as ConversationKey;
	const messages = asked.messages.filter((message) => message !== marked);
	const settings = desk.settings();
	const harness = desk.harness();
	const gate = desk.gates.get(asked.thing);
	if (harness === undefined || settings?.known !== true || gate === undefined)
		throw new Error("The session is still starting. Send your message again.");
	if (settings.main !== conversation)
		throw new Error("Kiro only answers in a session's main chat, not as a subagent. Nothing was sent.");
	const at = await harness.location(conversation, desk.context);
	if (at === undefined) throw new Error("Kiro needs a folder to work in. Choose one for this chat.");
	const args = { conversation, machine: at.machine, folder: at.folder };
	const { program, kiro, sentThrough } = await gate.open(args, desk.context);

	const key = `${asked.thing}/${conversation}`;
	let kept = desk.chats.get(key);
	if (kept !== undefined && kept.folder !== at.folder) {
		await kept.chat.stop();
		kept.chat.close();
		clearTimeout(kept.idle);
		kept = undefined;
	}
	if (kept === undefined) {
		const start: StartProgram = async ({ onStdout, onStderr }) => {
			const env = await harness.env(at, desk.context);
			const starter = desk.starter();
			if (env === undefined || starter === undefined) throw new Error("This device isn't there now.");
			const child = await starter.start(env, { argv: kiroCommand(program), onStdout, onStderr }, desk.context);
			return { write: (text) => child.write(text), close: () => child.close(), ended: child.exited };
		};
		const chat = new KiroChat({
			start,
			folder: at.folder,
			resume: kiro === "" ? undefined : kiro,
			activity: () => desk.busy(),
		});
		kept = { chat, folder: at.folder };
		desk.chats.set(key, kept);
	}
	rest(kept);
	const { chat, folder } = kept;
	return {
		chat,
		messages,
		sentThrough,
		kiro,
		model: asked.model,
		effort: asked.effort,
		begin: async (session, through) => {
			try {
				await gate.begin({ ...args, kiro: session, through }, desk.context);
			} catch (error) {
				if (error instanceof Error && error.message.includes("was sent to Kiro already"))
					throw new Error(WORDS.alreadySent);
				throw error;
			}
		},
		step: (step) => void desk.steps.set(step.id, { step, folder }),
	};
}

/** Ends an idle Kiro after a while; the next message restores its session. */
function rest(kept: Kept): void {
	clearTimeout(kept.idle);
	kept.idle = setTimeout(() => {
		if (kept.chat.working) rest(kept);
		else kept.chat.close();
	}, IDLE_MS);
	kept.idle.unref();
}
