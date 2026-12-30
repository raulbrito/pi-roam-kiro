// A change of a file as lines to read: what the two texts share at their start and end is left out, and said so.

export function changedLines(before: string, after: string): string {
	const old = before === "" ? [] : before.split("\n");
	const now = after === "" ? [] : after.split("\n");
	let start = 0;
	while (start < old.length && start < now.length && old[start] === now[start]) start++;
	let end = 0;
	while (
		end < old.length - start &&
		end < now.length - start &&
		old[old.length - 1 - end] === now[now.length - 1 - end]
	)
		end++;
	const same = (count: number) => (count === 0 ? [] : [`  (${count} unchanged)`]);
	return [
		...same(start),
		...old.slice(start, old.length - end).map((line) => `- ${line}`),
		...now.slice(start, now.length - end).map((line) => `+ ${line}`),
		...same(end),
	].join("\n");
}
