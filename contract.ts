// Kiro in Pi Roam (`raulbrito.kiro.agent`): a model provider, so its models are in the model picker and its answers in a
// normal session's chat. Data only: every facet imports it.

import {
	arr,
	bool,
	editor,
	type IdOf,
	method,
	num,
	obj,
	participant,
	type Static,
	str,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { ModelProvider, type ProviderTypeId } from "@earendil-works/pi-roam/v1/providers";
import { messages } from "./messages.ts";
import { kiroPlugin } from "./plugin.ts";

/** Longest path a folder may have. */
const Path = str({ max: 4_000 });

const ConversationArgs = { conversation: str({ max: 200 }), machine: str({ max: 200 }), folder: Path };

/**
 * Kiro: `folders`, where it may start. A session's agents (Chat) ask before they use it: `open` whether it may start
 * in a folder, and what is known of the conversation there; `begin` right before a message goes to Kiro, refused for
 * one that went before.
 */
export const KiroKind = kiroPlugin.thing("agent", {
	implements: ModelProvider,
	version: 1,
	make: { atLeast: editor, for: "people" },
	state: { folders: arr(str()) },
	methods: {
		setFolders: method(obj({ folders: arr(Path) })),
		/** Refused where Kiro may not start. `kiro`: its session to restore, "" for none. */
		open: method(obj(ConversationArgs), obj({ program: str(), kiro: str(), sentThrough: num() })),
		/** Records that the conversation's messages up to time `through` go to Kiro session `kiro` now, once. */
		begin: method(obj({ ...ConversationArgs, kiro: str({ max: 500 }), through: num() })),
	},
	ticks: {
		configure: { label: messages.message("tickConfigure"), gives: ["setFolders"], for: "people" },
		chat: { label: messages.message("tickChat"), gives: ["open", "begin"], for: "agents", atLeast: viewer },
	},
	input: obj({}),
});

/** A Kiro's id. */
export type KiroId = IdOf<typeof KiroKind>;
export const KiroId = str<KiroId>();

/** The `api` of Kiro's models, and so of its answers in a chat. */
export const KIRO_API = "raulbrito-kiro-acp";

export const KIRO_TYPE = "raulbrito-kiro" as ProviderTypeId;

/** The variable a request's auth names the Kiro thing in. */
export const KIRO_THING = "RAULBRITO_KIRO_THING";

/** The tool a chat shows Kiro's actions with. It does nothing itself. */
export const STEP_TOOL = "kiro_step";
export const StepArgs = obj({ step: str(), title: str(), kind: str() });
export type StepArgs = Static<typeof StepArgs>;

export const FileChange = obj({ path: str(), before: str(), after: str() });
export const StepDetails = obj({ title: str(), changes: arr(FileChange) });

/** The longest question a person is shown: a longer one can't be read whole, so it is refused. */
export const ASK_MAX = 60_000;

/** Kiro's question whether it may do something, once. */
export const PermissionRequest = kiroPlugin.request("permission", {
	version: 1,
	input: obj({
		title: str({ max: 2_000 }),
		resource: str({ max: ASK_MAX }),
		input: str({ max: ASK_MAX }),
		changes: arr(FileChange),
		folder: Path,
		canAllow: bool(),
	}),
	answer: obj({ allow: bool() }),
	answeredBy: { atLeast: participant },
	raisedBy: "agents",
	workerRaise: true,
	// The step waiting for it learns the answer itself: no message to the agent.
	notice: false,
	title: messages.message("wantsTo"),
	describe: ({ title, resource }) => (resource === "" ? title : `${title} (${resource})`).slice(0, 2_000),
	waiting: "Waiting for an answer to Kiro",
});
