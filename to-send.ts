// Which of a chat's messages go to Kiro: only what people wrote for it since the last time. What was said to another
// model stays here: Kiro works with an account of its own, and that chat may be about something it must not see.

import type { Message } from "@earendil-works/pi-roam/v1/worker";
import { KIRO_API } from "./contract.ts";
import type { PromptBlock } from "./kiro/session.ts";

export type ToSend = {
	readonly blocks: PromptBlock[];
	/** The newest message's time: what is recorded as sent. */
	readonly through: number;
	/** Something was said since the last message to Kiro that it doesn't get. */
	readonly leftOut: boolean;
};

const failed = (message: Message) =>
	message.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted");
const byKiro = (message: Message) => message.role === "assistant" && message.api === KIRO_API;

/**
 * The person's messages at the end of `messages`, none sent before (`sentThrough`): back to the last answer, but over
 * answers of Kiro's that failed (what was asked then may never have reached it). `undefined`: none. `newSession`: Kiro
 * starts anew here, so it doesn't know its own earlier answers either.
 */
export function toSend(messages: readonly Message[], sentThrough: number, newSession: boolean): ToSend | undefined {
	const fresh: Message[] = [];
	let at = messages.length - 1;
	for (; at >= 0; at--) {
		const message = messages[at];
		if (message === undefined) break;
		if (message.role === "user") {
			if (message.timestamp > sentThrough) fresh.unshift(message);
		} else if (message.role !== "system" && !(byKiro(message) && failed(message))) break;
	}
	if (fresh.length === 0) return undefined;
	const blocks = fresh.flatMap(blocksOf);
	const through = Math.max(...fresh.map(({ timestamp }) => timestamp));
	const leftOut = messages.some(
		(message) =>
			message.role === "assistant" &&
			(byKiro(message) ? newSession && !failed(message) : message.timestamp > sentThrough),
	);
	return blocks.length === 0 ? undefined : { blocks, through, leftOut };
}

function blocksOf(message: Message): PromptBlock[] {
	if (message.role !== "user") return [];
	if (typeof message.content === "string") return textBlock(withoutSender(message.content));
	return message.content.flatMap((part, index): PromptBlock[] => {
		if (part.type === "text") return textBlock(index === 0 ? withoutSender(part.text) : part.text);
		if (part.type === "image") return [{ type: "image", data: part.data, mimeType: part.mimeType }];
		return [];
	});
}

const textBlock = (text: string): PromptBlock[] => (text.trim() === "" ? [] : [{ type: "text", text }]);

/** Pi Roam puts who wrote a message, with their ids here, before it: nothing Kiro needs. */
const withoutSender = (text: string) => text.replace(/^<sender\b[^>]*?(?:\/>|>[\s\S]*?<\/sender>)\s*/, "");
