// Kiro on the page: its Settings (folders, models), the form its questions are answered with, and how its steps read.

import { Button, Stack, Text, TextArea } from "@earendil-works/elanor-react";
import { checkValue, defineFacet, type JsonValue, type Static, Translations } from "@earendil-works/pi-roam/v1";
import {
	ErrorLine,
	type RequestFormProps,
	RowList,
	RowNote,
	requestForm,
	SmartToyIcon,
	type ThingSettingsProps,
	thingPage,
	useAction,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { ModelsRefreshedRow, ModelsRow } from "@earendil-works/pi-roam/v1/web/providers";
import { type CardCall, type Label, type ToolCall, toolCard } from "@earendil-works/pi-roam/v1/web/transcript";
import { useState } from "react";
import { type FileChange, KiroKind, PermissionRequest, STEP_TOOL, StepArgs, StepDetails } from "./contract.ts";
import { changedLines } from "./diff.ts";
import styles from "./kiro.module.css";
import { messages } from "./messages.ts";

const SETTINGS_READ = ["folders", "models", "modelsRefreshedAt"] as const;

export default defineFacet((_host, self) => {
	thingPage(self, KiroKind, {
		title: messages.message("kindTitle"),
		icon: SmartToyIcon,
		views: [],
		configuration: true,
		settings: { component: KiroSettings, read: SETTINGS_READ },
	});
	requestForm(self, PermissionRequest, PermissionForm);
	toolCard(self, STEP_TOOL, {
		describe: label,
		summary: (count) => ({ message: messages.message("used", count), count }),
		input: () => null,
		detail: StepDetail,
	});
	self.contribute(Translations, messages.translations);
});

function KiroSettings({ held, readOnly }: ThingSettingsProps<typeof KiroKind, typeof SETTINGS_READ>) {
	const { folders, models, modelsRefreshedAt } = held.data;
	const { t } = useMessages(messages);
	const action = useAction(held);
	const refresh = useAction(held);
	const configure = readOnly ? undefined : held.can.configure;
	const manage = readOnly ? undefined : held.can.manage;
	// What was typed and isn't saved yet; none: the folders as they are.
	const [draft, setDraft] = useState<string>();
	const kept = folders.join("\n");
	const save = async () => {
		if (configure === undefined || draft === undefined) return;
		const sent = draft;
		const result = await action.run((ctx) => configure.setFolders({ folders: sent.split("\n") }, ctx));
		if (result.kind === "done") setDraft((now) => (now === sent ? undefined : now));
	};
	return (
		<Stack align="stretch" gap="small">
			<RowNote>{t("intro")}</RowNote>
			<Text>{t("folders")}</Text>
			{configure === undefined ? (
				<pre className={styles.code}>{kept || t("noFolders")}</pre>
			) : (
				<>
					<TextArea
						aria-label={t("folders")}
						data-kiro-folders
						onValueChange={setDraft}
						placeholder={t("noFolders")}
						rows={4}
						value={draft ?? kept}
					/>
					<Button data-kiro-save disabled={draft === undefined} onClick={save} pending={action.pending}>
						{t("save")}
					</Button>
				</>
			)}
			<ErrorLine text={action.error} />
			<RowNote>{t("foldersHelp")}</RowNote>
			<RowList>
				<ModelsRow models={models.rows} providerName="Kiro" />
				<ModelsRefreshedRow
					refreshedAt={modelsRefreshedAt}
					{...(manage === undefined
						? {}
						: {
								refresh: {
									run: () => void refresh.run((ctx) => manage.refreshModels({}, ctx)),
									pending: refresh.pending,
								},
							})}
				/>
			</RowList>
			<ErrorLine text={refresh.error} />
		</Stack>
	);
}

type FormProps = RequestFormProps<Static<typeof PermissionRequest.input>, Static<typeof PermissionRequest.answer>>;

/** All that Kiro asks, whole, then the two answers. */
export function PermissionForm({ input, status, canAnswer, pending, refreshing, failed, answer }: FormProps) {
	const { t } = useMessages(messages);
	const off = !canAnswer || pending || refreshing;
	return (
		<Stack align="stretch" gap="small">
			<Text>{input.title}</Text>
			{input.resource === "" ? null : <pre className={styles.code}>{input.resource}</pre>}
			{input.input === "" ? null : <pre className={styles.code}>{input.input}</pre>}
			<Changes changes={input.changes} />
			<Text>{input.folder}</Text>
			{status !== "open" ? null : (
				<>
					{input.canAllow ? null : <Text>{t("cantAllow")}</Text>}
					<Stack direction="row" gap="small">
						<Button
							data-kiro-allow
							disabled={off || !input.canAllow}
							onClick={() => void answer({ allow: true })}
						>
							{t("allowOnce")}
						</Button>
						<Button
							data-kiro-deny
							disabled={off}
							hierarchy="secondary"
							onClick={() => void answer({ allow: false })}
						>
							{t("denyOnce")}
						</Button>
					</Stack>
					{failed ? <ErrorLine text={t("notAnswered")} /> : null}
				</>
			)}
		</Stack>
	);
}

function Changes({ changes }: { readonly changes: readonly Static<typeof FileChange>[] }) {
	return changes.map((change, index) => (
		// biome-ignore lint/suspicious/noArrayIndexKey: a list that never changes, whose paths may repeat
		<div key={index}>
			<Text>{change.path}</Text>
			<pre className={styles.code}>{changedLines(change.before, change.after)}</pre>
		</div>
	));
}

const KINDS: Readonly<Record<string, Label["kind"]>> = {
	read: "read",
	edit: "edit",
	delete: "edit",
	move: "edit",
	search: "search",
	execute: "command",
};

function label({ args }: CardCall): Label {
	const given = args.kind === "object" && checkValue(StepArgs, args.value) === undefined ? args.value : undefined;
	const { title, kind } = (given ?? { title: "", kind: "" }) as StepArgs;
	const verb = messages.message("step");
	return title === "" ? { kind: "tool", verb } : { kind: KINDS[kind] ?? "tool", verb, object: title };
}

function StepDetail({ call }: { readonly call: ToolCall }) {
	const { changes } = detailsOf(call.details);
	return (
		<Stack align="stretch" gap="small">
			<Changes changes={changes} />
			{call.output === "" ? null : <pre className={styles.code}>{call.output}</pre>}
		</Stack>
	);
}

function detailsOf(details: JsonValue | undefined): Static<typeof StepDetails> {
	if (checkValue(StepDetails, details) !== undefined) return { title: "", changes: [] };
	return details as Static<typeof StepDetails>;
}
