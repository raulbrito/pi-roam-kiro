// Where Kiro may start: folders a person listed, each with everything below it. Links are followed first, so a link
// inside a listed folder to one outside doesn't count as inside.

import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";

/** The folders as they are kept: real paths, each once. Throws, in words for people, for one that can't be used. */
export async function checkedFolders(typed: readonly string[], home = homedir()): Promise<string[]> {
	const folders: string[] = [];
	const realHome = await realpath(home).catch(() => home);
	for (const text of typed.map((line) => line.trim()).filter((line) => line !== "")) {
		const path = text === "~" || text.startsWith("~/") ? home + text.slice(1) : text;
		if (!isAbsolute(path)) throw new Error(`Give the full path: ${text}`);
		const real = await realpath(path).catch(() => undefined);
		if (real === undefined || !(await stat(real)).isDirectory()) throw new Error(`There is no folder ${text}`);
		// The home folder and those above it hold every project: listing one would limit nothing.
		if (isInside(realHome, real)) throw new Error(`Choose a folder inside your home folder instead of ${text}`);
		if (!folders.includes(real)) folders.push(real);
	}
	return folders;
}

export async function isAllowed(folder: string, folders: readonly string[]): Promise<boolean> {
	const real = await realpath(folder).catch(() => undefined);
	return real !== undefined && folders.some((allowed) => isInside(real, allowed));
}

/** Whether `path` is `folder` or below it. */
function isInside(path: string, folder: string): boolean {
	const way = relative(folder, path);
	return way === "" || (way !== ".." && !way.startsWith(`..${sep}`) && !isAbsolute(way));
}
