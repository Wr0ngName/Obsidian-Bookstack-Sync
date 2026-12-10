/**
 * Decisions in a real Obsidian: automatic syncs open the conflict and deletion dialogs right
 * away; the user's click is what happens, and "Cancel" stays visible without nagging.
 */
import { browser, expect } from "@wdio/globals";
import { getPage, listPages, seed, updatePage, wipe } from "../support/bookstack";
import {
	backgroundSync,
	buttonsOffScreen,
	clickModalButton,
	finishSync,
	isMobile,
	modalText,
	modify,
	notices,
	read,
	setSetting,
	startSyncNow,
	statusBar,
	syncNow,
	trash,
	until,
} from "../support/obsidian";

let ids: Awaited<ReturnType<typeof seed>>;
const INTRO = "Shelf/Book A/Intro.md";

describe("dialogs (real Obsidian)", () => {
	before(async () => {
		await wipe();
		ids = await seed();
		await syncNow();
	});

	it("a conflict found by an automatic sync opens its dialog; 'Keep Obsidian version' is applied", async () => {
		await modify(INTRO, "Mine, from Obsidian\n");
		await updatePage(ids.intro.id, { markdown: "Theirs, from BookStack" });
		await backgroundSync();
		await until(async () => (await modalText()).includes("Sync conflict"), "the conflict dialog");
		expect(await modalText()).toContain("Mine, from Obsidian");
		expect(await modalText()).toContain("Theirs, from BookStack");
		expect(await buttonsOffScreen()).toEqual([]);
		await clickModalButton("Keep Obsidian version");
		await until(async () => (await getPage(ids.intro.id)).markdown === "Mine, from Obsidian", "BookStack gets the Obsidian version");
		expect(await read(INTRO)).toContain("Mine, from Obsidian");
	});

	it("a mass deletion found by an automatic sync asks first; Cancel deletes nothing and is not asked again", async () => {
		await setSetting("deletionGuard", 1);
		await trash("Shelf/Book A/Chapter 1");
		await trash(INTRO);
		await backgroundSync();
		await until(async () => (await modalText()).includes("Confirm deletion"), "the deletion dialog");
		expect(await buttonsOffScreen()).toEqual([]);
		await clickModalButton("Cancel (keep everything)");
		await until(async () => (await modalText()) === "", "the dialog closes");
		expect((await listPages()).map((p) => p.name).sort()).toEqual(["Details", "Intro"]);
		if (!(await isMobile())) {
			await until(async () => /⚠/.test(await statusBar()), "the status bar shows what waits");
		} else {
			// no status bar on phones: a notice says what now waits…
			await until(async () => /nothing was deleted — \d+ deletion\(s\) wait for your confirmation/.test(await notices()), "the notice after Cancel");
			// …and coming back to Obsidian later reminds of it (the 30-minute quiet time is skipped here)
			await browser.executeObsidian(({ app }) => {
				(app as any).plugins.plugins["bookstack-sync"].lastWaitingNotice = 0;
				document.dispatchEvent(new Event("visibilitychange"));
			});
			await until(async () => /still waiting — \d+ deletion\(s\) waiting for your confirmation/.test(await notices()), "the reminder when coming back");
		}
		// the next automatic sync does not ask again
		await backgroundSync();
		await browser.pause(1000);
		expect(await modalText()).toBe("");
	});

	it("'Sync now' asks again; Delete applies exactly the list shown", async () => {
		// "Sync now" waits for the answer: start it, answer, then let it finish
		await startSyncNow();
		await until(async () => (await modalText()).includes("Confirm deletion"), "the deletion dialog");
		await clickModalButton("Delete");
		await finishSync();
		await until(async () => (await listPages()).length === 0, "the pages are deleted in BookStack");
	});
});
