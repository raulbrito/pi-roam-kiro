// What the server keeps: each Kiro's models and folders, and for each conversation Kiro's session and how far its
// messages were sent. The last is why no message goes to Kiro twice: Pi Roam asks again after a failure or a restart,
// when Kiro may already have acted on it.

import {
	arr,
	EpochMs,
	eq,
	type FacetHost,
	invalid,
	json,
	method,
	ne,
	num,
	obj,
	opt,
	type PiRoamPrincipal,
	queries,
	query,
	SessionId,
	str,
	type Tx,
} from "@earendil-works/pi-roam/v1";
import { ModelRows, modelInfo, modelRows } from "@earendil-works/pi-roam/v1/server/providers";
import { definitionOf, KiroModel } from "./catalog.ts";
import { KiroId } from "./contract.ts";
import { kiroPlugin } from "./plugin.ts";

const Setup = obj({ models: arr(KiroModel), folders: arr(str()), refreshedAt: EpochMs });
const Of = { thing: KiroId };
const Row = obj({ ...Of, setup: Setup });

const Chat = { thing: KiroId, session: SessionId, conversation: str() };
const Known = { folder: str(), kiro: str(), sentThrough: num() };

const Setups = kiroPlugin.table("setups", {
	version: 1,
	columns: { ...Of, setup: json(Setup, { version: 1 }) },
	key: ["thing"],
});

const Chats = kiroPlugin.table("chats", {
	version: 1,
	columns: { ...Chat, ...Known },
	key: ["thing", "session", "conversation"],
});

export const ALREADY_SENT = "raulbrito.kiro: this message was sent to Kiro already";

/** Every Kiro on this device would share kiro-cli's one sign-in and list the same models, so there is one. */
export const ONE_KIRO = "Kiro is set up already: there is one per device, because they all share kiro-cli's sign-in.";

export const KiroStore = kiroPlugin.local("store", {
	version: 1,
	params: {},
	members: {
		rows: queries(Row, { one: obj(Of) }),
		setup: method(obj(Of), obj({ setup: opt(Setup) })),
		/** Refused (`ONE_KIRO`) when another Kiro is made already. */
		allowMake: method(obj(Of)),
		/** Refused (`ONE_KIRO`) as `allowMake`. */
		made: method(Row),
		setModels: method(obj({ ...Of, models: arr(KiroModel), refreshedAt: EpochMs })),
		setFolders: method(obj({ ...Of, folders: arr(str()) })),
		removed: method(obj(Of)),
		chat: method(obj(Chat), obj({ chat: opt(obj(Known)) })),
		/** Refused (`ALREADY_SENT`) unless `through` is later than all that was sent before. */
		begin: method(obj({ ...Chat, folder: str(), kiro: str(), through: num() })),
		forgetSession: method(obj({ session: SessionId })),
	},
});

/** One Kiro's models, for its `models` list. */
export const KiroModelRows = kiroPlugin.local("model-rows", { version: 1, params: Of, members: { rows: ModelRows } });

export function serveStore(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(KiroStore, (_params, self) => {
		const setups = self.table(Setups);
		const chats = self.table(Chats);
		async function refuseAnother(tx: Tx, thing: KiroId): Promise<void> {
			const others = await tx.page(
				setups,
				query(Setups).where((row) => ne(row.thing, thing)),
				1,
			);
			if (others.items.length > 0) throw invalid("args", ONE_KIRO);
		}
		return {
			rows: self.queries(
				setups,
				{ map: (row) => row, reads: ["thing", "setup"] },
				{ one: ({ thing }: { thing: KiroId }) => query(Setups).where((row) => eq(row.thing, thing)) },
			),
			setup: ({ thing }, ctx) =>
				self.tx(async (tx) => {
					const setup = (await tx.get(setups, { thing }))?.setup;
					return setup === undefined ? {} : { setup };
				}, ctx),
			allowMake: ({ thing }, ctx) =>
				self.tx(async (tx) => {
					await refuseAnother(tx, thing);
					return null;
				}, ctx),
			made: (row, ctx) =>
				self.tx(async (tx) => {
					await refuseAnother(tx, row.thing);
					tx.put(setups, row);
					return null;
				}, ctx),
			setModels: ({ thing, models, refreshedAt }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(setups, { thing });
					if (row !== undefined) tx.put(setups, { thing, setup: { ...row.setup, models, refreshedAt } });
					return null;
				}, ctx),
			setFolders: ({ thing, folders }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(setups, { thing });
					if (row !== undefined) tx.put(setups, { thing, setup: { ...row.setup, folders } });
					return null;
				}, ctx),
			removed: ({ thing }, ctx) =>
				self.tx(async (tx) => {
					tx.delete(setups, { thing });
					tx.deleteWhere(chats, (row) => eq(row.thing, thing));
					return null;
				}, ctx),
			chat: (key, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(chats, key);
					if (row === undefined) return {};
					return { chat: { folder: row.folder, kiro: row.kiro, sentThrough: row.sentThrough } };
				}, ctx),
			begin: ({ thing, session, conversation, folder, kiro, through }, ctx) =>
				self.tx(async (tx) => {
					const key = { thing, session, conversation };
					const before = (await tx.get(chats, key))?.sentThrough ?? 0;
					if (through <= before) throw invalid("args", ALREADY_SENT);
					tx.put(chats, { ...key, folder, kiro, sentThrough: through });
					return null;
				}, ctx),
			forgetSession: ({ session }, ctx) =>
				self.tx(async (tx) => {
					tx.deleteWhere(chats, (row) => eq(row.session, session));
					return null;
				}, ctx),
		};
	});
	host.serve(KiroModelRows, ({ thing }, self) => {
		const row = self.liveQuery(self.get(KiroStore, {}).rows.one, { thing }, { first: 1 });
		return {
			rows: modelRows(
				self,
				self.derive([row], ([{ rows }]) =>
					(rows[0]?.setup.models ?? []).map((model) => modelInfo(definitionOf(model))),
				),
			),
		};
	});
}
