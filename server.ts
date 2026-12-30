// Kiro on the server: made with the models kiro-cli offers, its folders, and the gate every chat passes before it uses
// Kiro (`open`, `begin`). Kiro's sign-in stays kiro-cli's own: nothing here reads it.

import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Caller,
	constant,
	contribute,
	defineFacet,
	epochNow,
	invalid,
	type JsonValue,
	type SessionId,
} from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import type { ModelsRefreshedAt } from "@earendil-works/pi-roam/v1/providers";
import { OneThing, serveRequestTypes, thingServer } from "@earendil-works/pi-roam/v1/server";
import { ModelDefinitions, modelDefinition } from "@earendil-works/pi-roam/v1/server/providers";
import { SessionRemoved } from "@earendil-works/pi-roam/v1/server/sessions";
import { definitionOf, type KiroModel, kiroModels } from "./catalog.ts";
import { KIRO_THING, KIRO_TYPE, type KiroId, KiroKind, PermissionRequest } from "./contract.ts";
import { checkedFolders, isAllowed } from "./folders.ts";
import { KiroSession } from "./kiro/session.ts";
import { kiroPlugin } from "./plugin.ts";
import { findKiro, startHere } from "./program.ts";
import { KiroModelRows, KiroStore, serveStore } from "./store.ts";

export default defineFacet((host, facet) => {
	serveStore(host);
	serveRequestTypes(facet, [PermissionRequest]);
	contribute(host, kiroPlugin.id("forget"), (part) => {
		const store = part.get(KiroStore, {});
		part.contribute(SessionRemoved, async (session, ctx) => void (await store.forgetSession({ session }, ctx)));
	});
	thingServer(host, KiroKind, {
		implement: ({ thing, caller, self }) => {
			const store = self.get(KiroStore, {});
			const device = self.get(OneThing, { kind: ThisDevice.name });
			const row = self.liveQuery(store.rows.one, { thing }, { first: 1 });
			return {
				info: constant({
					providerType: KIRO_TYPE,
					providerName: "Kiro",
					method: "oauth" as const,
					status: "signedIn" as const,
					catalog: { kind: "listed" as const },
				}),
				models: self.list("models", self.get(KiroModelRows, { thing }).rows).value,
				modelsRefreshedAt: self.derive([row], ([{ rows }]): ModelsRefreshedAt => {
					const at = rows[0]?.setup.refreshedAt;
					return at === undefined ? { kind: "never" } : { kind: "refreshed", at };
				}),
				folders: self.derive([row], ([{ rows }]) => [...(rows[0]?.setup.folders ?? [])]),
				// Keeping a cache warm would send Kiro requests nobody asked for.
				promptCache: constant({ retention: "short" as const, warm: false }),
				setPromptCache: async () => {
					throw invalid("args", "Kiro keeps its own prompt cache.");
				},
				signInAgain: async () => {
					throw invalid("args", "Sign in with `kiro-cli login` in a terminal on this device.");
				},
				authorize: async () => ({ auth: { apiKey: "none" }, env: { [KIRO_THING]: thing } }),
				refreshModels: async (_args, ctx) => {
					const models = await inWords(askModels());
					await store.setModels({ thing, models, refreshedAt: epochNow() }, ctx);
					return null;
				},
				setFolders: async ({ folders }, ctx) =>
					store.setFolders({ thing, folders: await inWords(checkedFolders(folders)) }, ctx),
				open: async ({ conversation, machine, folder }, ctx) => {
					const session = sessionOf(caller);
					await allowed(machine, folder, ctx);
					const { chat } = await store.chat({ thing, session, conversation }, ctx);
					return {
						program: await inWords(findKiro()),
						// Kiro's session belongs to the folder it was started in.
						kiro: chat?.folder === folder ? chat.kiro : "",
						sentThrough: chat?.sentThrough ?? 0,
					};
				},
				begin: async ({ conversation, machine, folder, kiro, through }, ctx) => {
					const session = sessionOf(caller);
					await allowed(machine, folder, ctx);
					return store.begin({ thing, session, conversation, folder, kiro, through }, ctx);
				},
			};

			async function allowed(
				machine: string,
				folder: string,
				ctx: Parameters<typeof store.setup>[1],
			): Promise<void> {
				if (device.thing.value === "" || machine !== device.thing.value)
					throw invalid("args", "Kiro works on This device only. Choose a folder there for this chat.");
				const folders = (await store.setup({ thing }, ctx)).setup?.folders ?? [];
				if (!(await isAllowed(folder, folders)))
					throw invalid(
						"args",
						`Kiro may not start in ${folder}. If it should, add the folder in Kiro's settings. Nothing was sent.`,
					);
			}
		},
		making: async ({ thing }, ctx) => {
			const store = await ctx.get(KiroStore, {});
			// Before kiro-cli starts; `made` checks again as it writes.
			await store.allowMake({ thing }, ctx);
			const setup = { models: await inWords(askModels()), folders: [], refreshedAt: epochNow() };
			await store.made({ thing, setup }, ctx);
		},
		deleted: async (thing, ctx) => {
			await (await ctx.get(KiroStore, {})).removed({ thing }, ctx);
		},
	});
	facet.contribute(ModelDefinitions, [
		{
			kind: KiroKind.name,
			definition: async (provider, model, ctx): Promise<JsonValue | undefined> => {
				// Asked for things of this kind only.
				const thing = provider as unknown as KiroId;
				const { setup } = await (await ctx.get(KiroStore, {})).setup({ thing }, ctx);
				const found = setup?.models.find(({ value }) => value === model);
				return found === undefined ? undefined : modelDefinition(definitionOf(found));
			},
		},
	]);
});

/** The models Kiro offers now: a session in an empty folder, asked nothing and deleted again. */
async function askModels(): Promise<KiroModel[]> {
	const folder = await realpath(await mkdtemp(join(tmpdir(), "kiro-models-")));
	try {
		const session = await KiroSession.open({
			start: startHere(await findKiro(), folder),
			folder,
			events: { update: () => {}, permission: async () => ({ outcome: { outcome: "cancelled" } }) },
		});
		try {
			const models = kiroModels(session.options);
			if (models.length === 0) throw new Error("Kiro lists no models.");
			await session.remove();
			return models;
		} finally {
			session.close();
		}
	} finally {
		await rm(folder, { recursive: true, force: true });
	}
}

function sessionOf(caller: Caller): SessionId {
	if (caller.kind !== "agent") throw invalid("args", "Only a session's chat talks to Kiro.");
	return caller.session;
}

/** Hands an error's words on to the person or chat that asked, instead of an unknown failure. */
async function inWords<T>(work: Promise<T>): Promise<T> {
	try {
		return await work;
	} catch (error) {
		throw invalid("args", error instanceof Error ? error.message : String(error));
	}
}
