// A stand-in for `kiro-cli acp --agent-engine=v3`, driven by the words of a prompt. It keeps its sessions and a log of
// all it was asked in the folder FAKE_KIRO names, so a test reads there what really reached "Kiro".

import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

type Json = Record<string, unknown>;
const home = process.env.FAKE_KIRO ?? "";
const has = (flag: string) => existsSync(join(home, flag));
if (has("signed-out")) {
	console.error("error: You are not logged in, please log in with kiro-cli login");
	process.exit(1);
}
const log = (what: Json) => appendFileSync(join(home, "log"), `${JSON.stringify(what)}\n`);
log({ start: process.argv.slice(2), cwd: process.cwd() });

const write = (message: Json) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const waiting = new Map<number, (result: Json) => void>();
let asked = 0;
let cancelled = () => {};
const settings: Record<string, string> = {
	mode: "vibe",
	model: "auto",
	autopilot: "on",
	contentCollection: "enabled",
};
const offered: Record<string, Json[]> = {
	mode: [
		{ value: "vibe", name: "Default" },
		{ value: "autonomous", name: "Autonomous" },
	],
	model: [
		{ value: "auto", name: "Auto", _meta: { kiro: { rateMultiplier: 1 } } },
		{
			value: "haiku",
			name: "Haiku",
			_meta: { kiro: { rateMultiplier: 0.06, effortLevels: ["low", "medium", "high"] } },
		},
	],
	autopilot: [
		{ value: "on", name: "Autopilot" },
		{ value: "off", name: "Supervised" },
	],
	contentCollection: [
		{ value: "enabled", name: "Enabled" },
		{ value: "disabled", name: "Disabled" },
	],
	effortLevel: ["low", "medium", "high"].map((value) => ({ value, name: value })),
};
const configOptions = () =>
	Object.entries(settings).map(([id, currentValue]) => ({
		type: "select",
		id,
		name: id,
		currentValue,
		options: offered[id],
	}));

const sessionFile = (id: string) => join(home, `session-${id}`);
let session = "";
const update = (body: Json) => write({ method: "session/update", params: { sessionId: session, update: body } });
const say = (text: string, extra: Json = {}) =>
	update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text }, ...extra });
const tool = (toolCallId: string, more: Json, sessionUpdate = "tool_call_update") =>
	update({ sessionUpdate, toolCallId, ...more });

const OPTIONS = [
	{ optionId: "accept", name: "Allow", kind: "allow_once" },
	{ optionId: "always-accept", name: "Always allow", kind: "allow_always" },
	{ optionId: "reject", name: "Deny", kind: "reject_once" },
	{ optionId: "always-reject", name: "Always deny", kind: "reject_always" },
];

async function permission(toolCallId: string, resource: string, options = OPTIONS): Promise<string> {
	const id = 1000 + asked++;
	const answered = new Promise<Json>((resolve) => waiting.set(id, resolve));
	const params = {
		sessionId: session,
		toolCall: { toolCallId, title: `Write ${resource}` },
		options,
		_meta: { kiro: { consent: { capability: "fs_write", resource } } },
	};
	write({ id, method: "session/request_permission", params });
	const { outcome } = await answered;
	const chosen = String((outcome as Json).optionId ?? "cancelled");
	log({ permission: resource, chosen });
	return chosen;
}

async function writeFile(call: string, name: string, options = OPTIONS): Promise<string> {
	tool(call, { title: `Write ${name}`, kind: "edit", status: "pending", rawInput: { path: name } }, "tool_call");
	const chosen = await permission(call, name, options);
	if (chosen === "accept") {
		writeFileSync(join(process.cwd(), name), "hello\n");
		log({ wrote: name });
	}
	tool(call, { status: chosen === "accept" ? "completed" : "failed" });
	return chosen;
}

/** Plays a prompt; answers its stop reason. */
async function play(text: string): Promise<string> {
	const last = text.split("\n").at(-1) ?? "";
	switch (last.split(" ")[0]) {
		case "read":
			tool("r1", { title: "Read a.txt", kind: "read", status: "in_progress" }, "tool_call");
			tool("r1", { status: "completed", content: [{ type: "content", content: { type: "text", text: "in a" } }] });
			say("Read.");
			return "end_turn";
		case "write":
			say(`Answer: ${await writeFile("w1", "new.txt")}.`);
			return "end_turn";
		case "twice": {
			// One action that asks for two files.
			tool("w1", { title: "Write two files", kind: "edit", status: "pending" }, "tool_call");
			const first = await permission("w1", "one.txt");
			const second = await permission("w1", "two.txt");
			tool("w1", { status: "completed" });
			say(`Answers: ${first}, ${second}.`);
			return "end_turn";
		}
		case "nested": {
			// An action inside another that is still running.
			tool("sub", { title: "Subagent", kind: "other", status: "in_progress" }, "tool_call");
			const answer = await writeFile("w1", "inner.txt");
			tool("sub", { status: "completed" });
			say(`Inner: ${answer}.`);
			return "end_turn";
		}
		case "only-always": {
			const always = OPTIONS.filter(({ kind }) => kind !== "allow_once");
			say(`Answer: ${await writeFile("w1", "always.txt", always)}.`);
			return "end_turn";
		}
		case "crash":
			tool("w1", { title: "Write half.txt", kind: "edit", status: "in_progress" }, "tool_call");
			writeFileSync(join(process.cwd(), "half.txt"), "half");
			console.error("panic: 503 service unavailable, connection lost");
			setTimeout(() => process.exit(1), 50);
			return new Promise(() => {});
		case "crash-asking":
			tool("w1", { title: "Write new.txt", kind: "edit", status: "pending" }, "tool_call");
			setTimeout(() => process.exit(1), 1_500);
			await permission("w1", "new.txt");
			return new Promise(() => {});
		case "slow":
			say("Working");
			return new Promise((resolve) => {
				cancelled = () => resolve("cancelled");
			});
		case "stuck":
			say("Working");
			return new Promise(() => {});
		case "refuse":
			return "refusal";
		case "full":
			update({
				sessionUpdate: "session_info_update",
				_meta: { kiro: { kind: "context_usage", usagePercentage: 99.5 } },
			});
			say("Full.");
			return "end_turn";
		default:
			say(`You said: ${text}`);
			return "end_turn";
	}
}

async function handle(method: string, params: Json): Promise<Json> {
	switch (method) {
		case "initialize":
			return {
				protocolVersion: 1,
				agentCapabilities: { loadSession: true, promptCapabilities: { image: !has("no-images") } },
			};
		case "session/new":
			session = `s${Date.now()}-${process.pid}`;
			writeFileSync(sessionFile(session), "");
			return { sessionId: session, configOptions: configOptions() };
		case "session/load": {
			const id = String(params.sessionId);
			if (!existsSync(sessionFile(id))) throw new Error("Session not found");
			session = id;
			for (const text of readFileSync(sessionFile(id), "utf8").split("\n"))
				if (text !== "") say(`REPLAY ${text}`, { _meta: { kiro: { replay: true } } });
			return { configOptions: configOptions() };
		}
		case "session/delete":
			return {};
		case "session/set_config_option": {
			const id = String(params.configId);
			// Kiro answers a value it doesn't take without an error.
			if (!has(`stubborn-${id}`)) settings[id] = String(params.value);
			if (id === "model") {
				if (settings.model === "haiku") settings.effortLevel ??= "medium";
				else delete settings.effortLevel;
			}
			return { configOptions: configOptions() };
		}
		case "session/prompt": {
			const blocks = params.prompt as { type: string; text?: string }[];
			const text = blocks.map((block) => block.text ?? `[${block.type}]`).join("\n");
			log({ prompt: text, settings: { ...settings }, session });
			appendFileSync(sessionFile(session), `${text}\n`);
			return { stopReason: await play(text) };
		}
		default:
			throw new Error(`Method not found: ${method}`);
	}
}

createInterface({ input: process.stdin }).on("line", async (line) => {
	const message = JSON.parse(line) as Json;
	if (message.method === undefined) {
		waiting.get(Number(message.id))?.((message.result ?? {}) as Json);
		return;
	}
	if (message.id === undefined) {
		log({ note: message.method });
		if (message.method === "session/cancel") cancelled();
		return;
	}
	try {
		write({ id: message.id, result: await handle(String(message.method), message.params as Json) });
	} catch (error) {
		write({ id: message.id, error: { code: -32603, message: String(error) } });
	}
});
process.stdin.on("end", () => process.exit(0));
