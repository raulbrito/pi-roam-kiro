// The plugin's texts people read.

import { kiroPlugin } from "./plugin.ts";

export const messages = kiroPlugin.messages({
	en: {
		kindTitle: "Kiro",
		tickConfigure: "Choose folders",
		tickChat: "Chat with Kiro",
		intro: "Kiro works through kiro-cli on this device, with the account signed in there.",
		folders: "Folders Kiro may start in",
		foldersHelp:
			"One full path per line, with everything below it. Kiro starts nowhere else. This limits where Kiro starts, not what it can reach from there.",
		noFolders: "None yet: Kiro starts nowhere.",
		save: "Save",
		wantsTo: "Kiro asks for permission",
		allowOnce: "Allow once",
		denyOnce: "Deny once",
		cantAllow: "Kiro offers no way to allow this just once, so it can only be denied here.",
		notAnswered: "Your answer did not get through. Try again.",
		step: "Kiro",
		used: (count: number) => (count === 1 ? "1 Kiro step" : `${count} Kiro steps`),
	},
});
