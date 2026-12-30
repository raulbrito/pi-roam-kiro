// What a person sees of Kiro's question, and that each button gives its own answer, in a page of a real browser.
import assert from "node:assert/strict";
import { it } from "node:test";
import type { RequestId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { PermissionForm } from "../web.tsx";

const input = {
	title: "Write new.txt",
	resource: "fs_write: new.txt",
	input: "",
	changes: [{ path: "/work/new.txt", before: "old line", after: "new line" }],
	folder: "/work",
	canAllow: true,
};

it("shows all of the question and answers it", async () => {
	const page = await componentPage({});
	const answers: boolean[] = [];
	const form = (more: object = {}) => (
		<PermissionForm
			answer={async ({ allow }) => void answers.push(allow)}
			asker="Kiro"
			canAnswer
			compact={false}
			decline={async () => {}}
			draft={undefined}
			failed={false}
			input={{ ...input, ...more }}
			mine={undefined}
			openSheet={() => {}}
			pending={false}
			place="Home"
			progress={{ answered: 0, declined: 0, of: 1 }}
			refreshing={false}
			request={"r" as RequestId}
			setDraft={() => {}}
			status="open"
			why="Kiro"
			workspace={"w" as WorkspaceId}
		/>
	);
	page.render(form());
	for (const text of ["Write new.txt", "fs_write: new.txt", "/work/new.txt", /- old line\n\+ new line/, "/work"])
		await page.screen.findByText(text, { normalizer: (words) => words });
	await page.user.click(await page.screen.findByRole("button", { name: "Allow once" }));
	await page.user.click(await page.screen.findByRole("button", { name: "Deny once" }));
	assert.deepEqual(answers, [true, false]);
	page.render(form({ canAllow: false }));
	await page.screen.findByText(/can only be denied/);
	const allow = await page.screen.findByRole("button", { name: "Allow once" });
	assert.equal((allow as HTMLButtonElement).disabled || allow.getAttribute("aria-disabled") === "true", true);
});
