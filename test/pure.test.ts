// The rules that need no server: which messages go to Kiro, where it may start, and words Pi Roam won't retry on.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import type { AssistantMessage, Message } from "@earendil-works/pi-roam/v1/worker";
import { WORDS } from "../answer.ts";
import { definitionOf } from "../catalog.ts";
import { KIRO_API } from "../contract.ts";
import { changedLines } from "../diff.ts";
import { checkedFolders, isAllowed } from "../folders.ts";
import { toSend } from "../to-send.ts";

const user = (content: string, timestamp: number): Message => ({ role: "user", content, timestamp });
const said = (api: string, timestamp: number, stopReason: AssistantMessage["stopReason"] = "stop"): Message =>
	({ role: "assistant", api, content: [], stopReason, timestamp }) as unknown as Message;
const texts = (messages: Message[], sentThrough: number, fresh = false) => {
	const next = toSend(messages, sentThrough, fresh);
	return next && [next.blocks.map((block) => (block.type === "text" ? block.text : block.type)), next.leftOut];
};

it("sends only the newest message, and says when another model's chat is left out", () => {
	const chat = [user("secret", 1), said("other", 2), user("hello", 3)];
	assert.deepEqual(texts(chat, 0, true), [["hello"], true]);
	assert.deepEqual(texts([user("a", 1), said(KIRO_API, 2), user("b", 3)], 1), [["b"], false]);
	// To Kiro, to another model, then to Kiro again.
	const mixed = [user("a", 1), said(KIRO_API, 2), user("secret", 3), said("other", 4), user("b", 5)];
	assert.deepEqual(texts(mixed, 1), [["b"], true]);
});

it("never sends a message twice, and sends one that failed before it went", () => {
	assert.equal(texts([user("a", 1)], 1), undefined);
	assert.equal(texts([user("a", 1), said(KIRO_API, 2, "error")], 1), undefined);
	assert.deepEqual(texts([user("a", 1), said(KIRO_API, 2, "error"), user("b", 3)], 1), [["b"], false]);
	assert.deepEqual(texts([user("a", 1), said(KIRO_API, 2, "error"), user("b", 3)], 0, true), [["a", "b"], false]);
});

it("leaves out who wrote a message", () => {
	const message = '<sender kind="person" person="1" name="Raul"/>\nhello <sender>';
	assert.deepEqual(texts([user(message, 1)], 0), [["hello <sender>"], false]);
});

it("allows a listed folder and those below it, by their real paths", async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "kiro-folders-")));
	t.after(() => rm(root, { recursive: true, force: true }));
	for (const dir of ["home/work/a", "home/work-other", "home/private"])
		await mkdir(join(root, dir), { recursive: true });
	await symlink(join(root, "home/private"), join(root, "home/work/link"));
	const home = join(root, "home");
	const folders = await checkedFolders(["~/work", "", ` ${home}/work `], home);
	assert.deepEqual(folders, [join(home, "work")]);
	const allowed = (path: string) => isAllowed(join(home, path), folders);
	assert.deepEqual(
		await Promise.all(["work", "work/a", "work-other", "private", "work/link", "work/none"].map(allowed)),
		[true, true, false, false, false, false],
	);
	assert.equal(await isAllowed(join(home, "work"), []), false);
	for (const bad of ["~", root, "/", "work", "~/none"]) await assert.rejects(checkedFolders([bad], home), bad);
});

it("says nothing in a failure that Pi Roam would retry on", async () => {
	// pi-ai isn't a dependency of this plugin: its rule is read from the Pi Roam it is tested with.
	const retry = await import(
		new URL("../node_modules/@earendil-works/pi-ai/dist/utils/retry.js", import.meta.url).href
	);
	for (const errorMessage of [WORDS.lost, WORDS.alreadySent, WORDS.notImages])
		assert.equal(retry.isRetryableAssistantError({ stopReason: "error", errorMessage }), false, errorMessage);
	assert.equal(retry.isRetryableAssistantError({ stopReason: "error", errorMessage: "503" }), true);
});

it("shows a change's own lines, and lists a model with its rate and levels", () => {
	assert.equal(changedLines("a\nb\nc", "a\nx\nc"), "  (1 unchanged)\n- b\n+ x\n  (1 unchanged)");
	assert.equal(changedLines("", "new"), "+ new");
	const { name, thinkingLevelMap } = definitionOf({ value: "h", name: "Haiku", rate: 0.06, efforts: ["low", "max"] });
	assert.equal(name, "Haiku (0.06x credits)");
	assert.deepEqual([thinkingLevelMap?.off, thinkingLevelMap?.low, thinkingLevelMap?.high], [null, "low", null]);
});
