// Kiro in a real session: a real server and session worker, with a stand-in for `kiro-cli` (`fake/kiro.ts`) that logs
// all it gets. What matters most here is what reached "Kiro", so the cases read its log, not only the chat.
import assert from "node:assert/strict";
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	idOf,
	type PiRoamPrincipal,
	Request,
	type RequestId,
	RequestInbox,
	type SessionId,
	sessionOf,
	ThingsList,
	until,
	uuidv7,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { makeThing, makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	ids,
	owner as machineOwner,
	type PagePerson,
	TEST_MODEL_PROVIDER,
	type TestServer,
	testModelProvider,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import type { ConversationView } from "@earendil-works/pi-roam/v1/web";
import { WORDS } from "../answer.ts";
import { type KiroId, KiroKind } from "../contract.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const PATH = process.env.PATH;

let t: TestServer;
let root: string;
let fake: string;
let folder: string;
let owner: PagePerson;
let home: WorkspaceId;
let kiro: KiroId;

beforeEach(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), "kiro-test-")));
	fake = join(root, "fake");
	folder = join(root, "work");
	for (const dir of ["fake", "work", "bin"]) await mkdir(join(root, dir));
	const script = fileURLToPath(new URL("fake/kiro.ts", import.meta.url));
	const command = join(root, "bin/kiro-cli");
	await writeFile(command, `#!/bin/sh\nFAKE_KIRO='${fake}' exec '${process.execPath}' '${script}' "$@"\n`);
	await chmod(command, 0o755);
	process.env.PATH = `${join(root, "bin")}:${PATH}`;
	// A copy without its node_modules: a build refuses the files of a Pi Roam installed inside the plugin's own folder.
	const plugin = join(root, "plugin");
	const left = ["node_modules", ".git", "test"].map((name) => join(ROOT, name));
	await cp(ROOT, plugin, { recursive: true, filter: (path) => !left.includes(path) });
	t = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, context);
	owner = await machineOwner(t, context);
	await asServer(async (ctx) => {
		const things = await ctx.get(Things, {});
		const by = { kind: "person", person: owner.person } as const;
		const workspace = await things.pi({}, ctx);
		const input = { folder: ids.folder(folder) };
		home = (await makeWorkspace(things, Project, { workspace, name: "Home", input, by }, ctx)).workspace;
		kiro = (await makeThing(things, KiroKind, { workspace: home, name: "Kiro", input: {}, by }, ctx)).thing;
	});
	await setFolders([folder]);
});

afterEach(async () => {
	process.env.PATH = PATH;
	await t?.close(context);
	await rm(root, { recursive: true, force: true });
});

it("answers in the chat, set to ask first, with the chosen model and effort", async () => {
	const session = await sessionWith("haiku", "high");
	assert.match(await chat(session, "hello"), /You said: hello/);
	const [prompt] = await prompts();
	assert.equal(prompt?.prompt, "hello");
	assert.deepEqual(prompt?.settings, {
		mode: "vibe",
		model: "haiku",
		autopilot: "off",
		contentCollection: "disabled",
		effortLevel: "high",
	});
	const starts = (await log()).filter(({ start }) => start !== undefined);
	assert.deepEqual(starts.at(-1), { start: ["acp", "--agent-engine=v3"], cwd: folder });
	// The same Kiro goes on.
	assert.match(await chat(session, "again"), /You said: again/);
	assert.deepEqual((await log()).filter(({ start }) => start !== undefined).length, starts.length);
	assert.equal(new Set((await prompts()).map((one) => one.session)).size, 1);
});

it("shows what Kiro does as steps, with its output", async () => {
	const text = await chat(await sessionWith(), "read");
	assert.match(text, /kiro_step/);
	assert.match(text, /Read a\.txt/);
	assert.match(text, /in a/);
	assert.match(text, /Read\./);
});

it("lets Kiro act once a person allows it, once", async () => {
	const session = await sessionWith();
	const answered = chat(session, "write");
	const request = await asked();
	assert.equal(await there("new.txt"), false, "nothing before the answer");
	await reply(request, true);
	assert.match(await answered, /Answer: accept/);
	assert.equal(await there("new.txt"), true);
});

it("denies when a person says no, or closes the question", async () => {
	const session = await sessionWith();
	for (const close of [false, true]) {
		const answered = chat(session, "write");
		const request = await asked();
		if (close) await as(async (ctx) => (await ctx.get(Request, { request })).decline!({}, ctx));
		else await reply(request, false);
		assert.match(await answered, /Answer: reject/);
	}
	assert.equal(await there("new.txt"), false);
});

it("asks again for a second permission in one action: a yes counts for one question", async () => {
	const answered = chat(await sessionWith(), "twice");
	const first = await asked();
	await reply(first, true);
	const second = await asked(first);
	await reply(second, false);
	assert.match(await answered, /Answers: accept, reject\./);
});

it("shows a question from inside an action that is still running", async () => {
	const answered = chat(await sessionWith(), "nested");
	await reply(await asked(), true);
	assert.match(await answered, /Inner: accept\./);
});

it("never picks an answer that would last", async () => {
	const answered = chat(await sessionWith(), "only-always");
	await reply(await asked(), true);
	assert.match(await answered, /Answer: reject\./);
});

it("sends nothing when Kiro won't be set to ask first", async () => {
	await writeFile(join(fake, "stubborn-autopilot"), "");
	assert.match(await chat(await sessionWith(), "hello"), /did not take .*off.* for .*autopilot/);
	assert.deepEqual(await prompts(), []);
});

it("starts nowhere but in the folders listed", async () => {
	await setFolders([]);
	const before = (await log()).length;
	const session = await sessionWith();
	assert.match(await chat(session, "hello"), /Kiro may not start in/);
	assert.equal((await log()).length, before, "Kiro was not even started");
	// Listed now: what was asked before never went, so it goes along.
	await setFolders([folder]);
	assert.match(await chat(session, "please"), /You said: hello\\nplease/);
});

it("says that nobody is signed in, and sends the message once someone is", async () => {
	const session = await sessionWith();
	await writeFile(join(fake, "signed-out"), "");
	assert.match(await chat(session, "hello"), /Kiro is not signed in/);
	assert.deepEqual(await prompts(), []);
});

it("stops Kiro's turn", async () => {
	const session = await sessionWith();
	void chat(session, "slow").catch(() => {});
	await logged(({ prompt }) => prompt === "slow");
	await stop(session);
	await logged(({ note }) => note === "session/cancel");
	assert.match(await chat(session, "next"), /You said: next/);
	assert.deepEqual(
		(await prompts()).map(({ prompt }) => prompt),
		["slow", "next"],
	);
});

it("ends a Kiro that doesn't stop, and restores its session after (slow)", async () => {
	const session = await sessionWith();
	void chat(session, "stuck").catch(() => {});
	await logged(({ prompt }) => prompt === "stuck");
	await stop(session);
	const text = await chat(session, "next");
	assert.match(text, /You said: next/);
	const all = await prompts();
	assert.equal(all[0]?.session, all[1]?.session);
});

it("says so when Kiro breaks off, and sends nothing again", async () => {
	const session = await sessionWith();
	const text = await chat(session, "crash");
	assert.ok(text.includes(WORDS.lost));
	// The first of Pi Roam's own retries would come after 2 s.
	await new Promise((resolve) => setTimeout(resolve, 3_000));
	assert.deepEqual(
		(await prompts()).map(({ prompt }) => prompt),
		["crash"],
	);
	const after = await chat(session, "go on");
	assert.match(after, /You said: go on/);
	assert.doesNotMatch(after, /REPLAY/);
	const all = await prompts();
	assert.equal(all[0]?.session, all[1]?.session, "the same session, restored");
});

it("takes its question back when Kiro ends while it waits (slow)", async () => {
	const session = await sessionWith();
	const answered = chat(session, "crash-asking");
	await asked();
	// The step looks every 15 s whether Kiro still waits.
	assert.ok((await answered).includes(WORDS.lost));
	assert.equal(await as(async (ctx) => (await ctx.get(RequestInbox, {})).count({}, ctx)), 0);
});

it("sends a message once, also when Pi Roam restarts in the middle", async () => {
	const session = await sessionWith();
	void chat(session, "slow").catch(() => {});
	await logged(({ prompt }) => prompt === "slow");
	t = await t.restart(context);
	assert.ok((await settled(session)).includes(WORDS.alreadySent));
	assert.deepEqual(
		(await prompts()).map(({ prompt }) => prompt),
		["slow"],
	);
	const text = await chat(session, "go on");
	assert.match(text, /You said: go on/);
	assert.doesNotMatch(text, /REPLAY/);
	const all = await prompts();
	assert.deepEqual(
		all.map(({ prompt }) => prompt),
		["slow", "go on"],
	);
	assert.equal(all[0]?.session, all[1]?.session);
});

it("drops a question when Pi Roam restarts: a late yes does nothing", async () => {
	const session = await sessionWith();
	void chat(session, "write").catch(() => {});
	await asked();
	t = await t.restart(context);
	assert.match(await settled(session), /Kiro was stopped before this was over/);
	assert.equal(await as(async (ctx) => (await ctx.get(RequestInbox, {})).count({}, ctx)), 0);
	assert.equal(await there("new.txt"), false);
	assert.deepEqual(
		(await prompts()).map(({ prompt }) => prompt),
		["write"],
	);
	assert.match(await chat(session, "go on"), /You said: go on/);
});

it("hands Kiro what a person writes meanwhile once its turn ended, once", async () => {
	const session = await sessionWith();
	const answered = chat(session, "write");
	const request = await asked();
	const second = chat(session, "also this");
	await reply(request, true);
	await answered;
	assert.match(await second, /You said: also this/);
	assert.deepEqual(
		(await prompts()).map(({ prompt }) => prompt),
		["write", "also this"],
	);
});

it("doesn't show Kiro what was said to another model", async () => {
	const by = { workspace: home, by: owner, script: ["A private answer."] };
	const provider = await testModelProvider(t, by, context);
	const session = await sessionWith("faux-1", "off", provider);
	await chat(session, "a private question");
	await as(async (ctx) => {
		const agent = await agentOf(session, ctx);
		const model = { provider: kiro, model: ids.model("auto"), thinking: "off" } as const;
		await withTicks(agent, "configure")!.setModel({ conversation: agent.main.value!, model }, ctx);
		// The session's worker has it once it reports it.
		await until(
			withTicks(agent, "read")!.conversations,
			(all) => JSON.stringify(all).includes(kiro),
			within("the model", ctx),
		);
	});
	assert.ok((await chat(session, "hello")).includes("only your message"));
	assert.deepEqual(
		(await prompts()).map(({ prompt }) => prompt),
		["hello"],
	);
});

it("doesn't let a full context make Pi Roam ask Kiro for a summary", async () => {
	const session = await sessionWith();
	await chat(session, "full");
	assert.match(await chat(session, "next"), /You said: next/);
	assert.deepEqual(
		(await prompts()).map(({ prompt }) => prompt),
		["full", "next"],
	);
});

it("refuses a summary asked for by hand: only the chat goes to Kiro", async () => {
	const session = await sessionWith();
	for (const words of ["one", "two", "three"]) await chat(session, `${words} ${"long ".repeat(20_000)}`);
	const before = (await prompts()).length;
	await as(async (ctx) => {
		const main = await mainOf(session, ctx);
		await assert.rejects(withTicks(main, "configure")!.compact({}, ctx), /Kiro only answers in the chat/);
	});
	assert.equal((await prompts()).length, before);
});

type Line = {
	readonly start?: string[];
	readonly cwd?: string;
	readonly prompt?: string;
	readonly settings?: Record<string, string>;
	readonly session?: string;
	readonly note?: string;
};

async function log(): Promise<Line[]> {
	const text = await readFile(join(fake, "log"), "utf8").catch(() => "");
	return text
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line) as Line);
}

const prompts = async () => (await log()).filter(({ prompt }) => prompt !== undefined);

/** Waits for a line of the stand-in's log: a file, so it is looked at again and again. */
async function logged(is: (line: Line) => boolean): Promise<void> {
	while (!(await log()).some(is)) await new Promise((resolve) => setTimeout(resolve, 20));
}

const there = (name: string) =>
	stat(join(folder, name)).then(
		() => true,
		() => false,
	);

async function setFolders(folders: string[]): Promise<void> {
	await as(async (ctx) => {
		const held = await ctx.get(KiroKind.contract, { workspace: home, thing: kiro });
		await withTicks(held, "configure")!.setFolders({ folders }, ctx);
		await until(held.folders!, (now) => now.length === folders.length, within("the folders", ctx));
	});
}

async function sessionWith(
	name = "auto",
	thinking: "off" | "high" = "off",
	provider: string = kiro,
): Promise<SessionId> {
	return asServer(async (ctx) => {
		const things = await ctx.get(Things, {});
		const model = { provider: provider as KiroId, model: ids.model(name), thinking };
		const by = { kind: "person", person: owner.person } as const;
		const made = { workspace: home, name: "Chat", input: { model }, by };
		return sessionOf((await makeWorkspace(things, SessionWorkspace, made, ctx)).workspace);
	});
}

/** Sends `text` and waits until the agent is done with it; everything the chat holds after it, as text. */
async function chat(session: SessionId, text: string): Promise<string> {
	return as(async (ctx) => {
		const main = await mainOf(session, ctx);
		const read = withTicks(main, "read")!;
		const count = (view: unknown) => ((view as ConversationView | null)?.entries ?? []).length;
		const before = count(read.view.value);
		await withTicks(main, "send")!.submit({ parts: [text], whenBusy: "steer", requestId: uuidv7() }, ctx);
		const view = await until(read.view, (now) => count(now) > before && isDone(now), within("the answer", ctx));
		return JSON.stringify((view as unknown as ConversationView).entries.slice(before));
	});
}

/** Waits until nothing goes on in the chat; all it holds. */
async function settled(session: SessionId): Promise<string> {
	return as(async (ctx) => {
		const read = withTicks(await mainOf(session, ctx), "read")!;
		const view = await until(read.view, isDone, within("the end", ctx));
		return JSON.stringify((view as unknown as ConversationView).entries);
	});
}

/** Whether nothing goes on after a person's message: no run, none waiting to start. */
function isDone(now: unknown): boolean {
	const view = now as ConversationView | null;
	const live = view?.docs["pi.live"] as { run?: unknown; queue?: unknown[] } | undefined;
	return view !== null && live?.run === undefined && (live?.queue ?? []).length === 0;
}

async function stop(session: SessionId): Promise<void> {
	await as(async (ctx) => withTicks(await mainOf(session, ctx), "stop")!.abort(ctx));
	await settled(session);
}

async function agentOf(session: SessionId, ctx: Ctx<PiRoamPrincipal>) {
	const things = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
	const [row] = (await until(things.list, (list) => list.rows.length > 0, within("the agent's row", ctx))).rows;
	return ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row!)! });
}

async function mainOf(session: SessionId, ctx: Ctx<PiRoamPrincipal>) {
	const agent = await agentOf(session, ctx);
	const main = (await until(agent.main, (key) => key !== null, within("the main conversation", ctx)))!;
	return ctx.get(AgentConversation, { session, conversation: main });
}

/** The question the owner may answer now, other than `but`: waits for it in their Inbox. */
function asked(but?: RequestId) {
	return as(async (ctx) => {
		const inbox = await ctx.get(RequestInbox, {});
		const watching = await inbox.revision.watch(ctx);
		try {
			for (;;) {
				const revision = inbox.revision.value;
				const row = (await inbox.actionablePage({ limit: 10 }, ctx)).rows.find(({ request }) => request !== but);
				if (row !== undefined) return row.request;
				await until(inbox.revision, (now) => now !== revision, within("Kiro's question", ctx));
			}
		} finally {
			await watching.stop();
		}
	});
}

async function reply(request: RequestId, allow: boolean): Promise<void> {
	await as(async (ctx) => (await ctx.get(Request, { request })).answer!({ answer: { allow } }, ctx));
}

function asServer<T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> {
	return t.host.root(fn, context);
}

async function as<T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> {
	return (await t.client(owner, context)).root(fn, context);
}
