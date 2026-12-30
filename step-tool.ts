// The tool a chat shows Kiro's actions with. It runs nothing: Kiro does. It waits until the action is over and answers
// what came of it, and where Kiro asks for permission it asks the people of the session and hands Kiro their answer.
// It is a tool because Pi Roam lets a plugin ask people only from inside a tool call.

import type { SessionId } from "@earendil-works/pi-roam/v1";
import { type Context, checkValue, obj, type RequestId, SessionRequestWrites, str } from "@earendil-works/pi-roam/v1";
import { chord, RequestSettled, type RequestSettledValue, raiseAsAgents } from "@earendil-works/pi-roam/v1/worker";
import { defineTool } from "@earendil-works/pi-roam/v1/worker/harness";
import { ASK_MAX, PermissionRequest, STEP_TOOL, StepArgs } from "./contract.ts";
import type { Step } from "./kiro/chat.ts";

const OUTPUT_MAX = 50_000;

/** How often a waiting question looks whether Kiro still waits for it. */
const LOOK_MS = 15_000;

/** A step on this worker, with the folder its Kiro works in. */
export type KeptStep = { readonly step: Step; readonly folder: string };

const Asked = obj({ request: str() });

export function stepTool(session: SessionId, steps: Map<string, KeptStep>) {
	return defineTool({
		name: STEP_TOOL,
		direct: true,
		description: "Shows what Kiro did. Only Pi Roam itself calls it.",
		parameters: StepArgs,
		execute: async ({ step: id }, api, context) => {
			const kept = steps.get(id);
			const asked =
				checkValue(Asked, api.checkpoint) === undefined
					? (api.checkpoint as { request: RequestId }).request
					: undefined;
			if (kept === undefined) {
				if (asked !== undefined) await withdraw(session, asked, context);
				return {
					output: [{ type: "text", text: "Kiro was stopped before this was over. It may already have acted." }],
					isError: true,
				};
			}
			const { step, folder } = kept;
			if (asked !== undefined && step.asking !== undefined) {
				const settled = await api.readSignal(RequestSettled, asked, context);
				if (settled === undefined) return parked(asked, api.now());
				step.asking.answer(settled.kind === "value" && isYes(settled.value));
			} else if (asked !== undefined) await withdraw(session, asked, context);
			await step.wait(context.abortSignal);
			if (step.asking !== undefined) {
				const { asking } = step;
				const input = {
					title: step.title.slice(0, 2_000),
					resource: step.resource,
					input: step.input,
					changes: [...step.changes],
					folder,
					canAllow: asking.canAllow,
				};
				if (JSON.stringify([input.resource, input.input, input.changes]).length > ASK_MAX) {
					asking.answer(false);
					step.output = "Denied: what Kiro asked is too long to show whole.";
				} else {
					try {
						const { request, status } = await raiseAsAgents(PermissionRequest, { input, why: "Kiro" }, context);
						// Closed already (the session is archived, say): nobody will answer.
						if (status === "open" || status === "resolved") return parked(request, api.now());
						asking.answer(false);
					} catch (error) {
						// Not asked is not allowed.
						asking.answer(false);
						throw error;
					}
				}
				await step.wait(context.abortSignal);
			}
			if (step.state !== "running") steps.delete(id);
			const text = step.output.length > OUTPUT_MAX ? `${step.output.slice(0, OUTPUT_MAX)}\n[...]` : step.output;
			return {
				output: [{ type: "text", text: text || step.title || "Done" }],
				details: { title: step.title, changes: detailsOf(step) },
				isError: step.state === "failed",
			};
		},
		cancel: async ({ step: id }) => {
			await steps.get(id)?.step.stop();
			steps.delete(id);
		},
	});
}

const parked = (request: RequestId, now: number) => ({
	kind: "sleep" as const,
	checkpoint: { request },
	signals: [RequestSettled.key(request)],
	until: now + LOOK_MS,
});

function isYes({ status, result }: RequestSettledValue): boolean {
	return status === "resolved" && typeof result === "object" && result !== null && "allow" in result
		? result.allow === true
		: false;
}

/** The changes kept with the call: none when they are too long to keep. */
function detailsOf(step: Step) {
	return JSON.stringify(step.changes).length > OUTPUT_MAX * 4 ? [] : step.changes.map((change) => ({ ...change }));
}

/** Takes back a question Kiro no longer waits for. */
async function withdraw(session: SessionId, request: RequestId, context: Context): Promise<void> {
	try {
		await chord(async (ctx) => {
			await (await ctx.get(SessionRequestWrites, { session })).withdraw({ request }, ctx);
		}, context);
	} catch {
		// Answered or closed meanwhile.
	}
}
