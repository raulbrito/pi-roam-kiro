// Kiro's models as Pi Roam lists them, made of what Kiro offers for a session.

import { type Api, arr, type Model, num, obj, type Static, str } from "@earendil-works/pi-roam/v1";
import { THINKING_LEVELS } from "@earendil-works/pi-roam/v1/harness";
import { KIRO_API, KIRO_TYPE } from "./contract.ts";
import type { Option } from "./kiro/session.ts";

/** One of Kiro's models: its credit rate (0: not known) and its effort levels. */
export const KiroModel = obj({ value: str(), name: str(), rate: num(), efforts: arr(str()) });
export type KiroModel = Static<typeof KiroModel>;

/**
 * The context window every model is listed with. Kiro says how full its context is in percent only and shortens it by
 * itself; Pi Roam would shorten a chat near the end of the window, with a request of its own. A wide one keeps that
 * from happening.
 */
export const CONTEXT_WINDOW = 1_000_000;

export function kiroModels(options: readonly Option[]): KiroModel[] {
	const choices = options.find(({ id }) => id === "model")?.choices ?? [];
	return choices.map(({ value, name, kiro }) => ({
		value,
		name,
		rate: typeof kiro.rateMultiplier === "number" ? kiro.rateMultiplier : 0,
		efforts: Array.isArray(kiro.effortLevels)
			? kiro.effortLevels.filter((level): level is string => typeof level === "string")
			: [],
	}));
}

export function definitionOf({ value, name, rate, efforts }: KiroModel): Model<Api> {
	// Kiro's levels have Pi Roam's names, but "none" for off.
	const levels = THINKING_LEVELS.map((level) => {
		const effort = level === "off" ? "none" : level;
		return [level, efforts.includes(effort) ? effort : null] as const;
	});
	return {
		id: value,
		name: rate === 0 ? name : `${name} (${rate}x credits)`,
		api: KIRO_API,
		provider: KIRO_TYPE,
		baseUrl: "http://localhost",
		reasoning: efforts.length > 0,
		thinkingLevelMap: Object.fromEntries(levels),
		input: ["text", "image"],
		// Credits, not money: Pi Roam's prices can't say them.
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: CONTEXT_WINDOW,
		maxTokens: 64_000,
	};
}
