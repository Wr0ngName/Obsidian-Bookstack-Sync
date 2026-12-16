/**
 * Screenshots for the README, taken in a real Obsidian with realistic content. Runs only on
 * request: README_SHOTS=1 (saved to docs/screenshots/). Not part of the normal test runs.
 */
import { $, browser } from "@wdio/globals";
import { createBook, createChapter, createPage, createShelf, updatePage, uploadImage, wipe, PNG } from "../support/bookstack";
import { backgroundSync, isMobile, modalText, modify, openNote, syncNow, until } from "../support/obsidian";

const SHOTS = process.env.README_SHOTS === "1";
const DIR = "/app/docs/screenshots";
const NOTE = "Homelab/Network & Servers/Raspberry Pi/Initial setup.md";

/** notices from the setup (token moved, sync results) would cover the dialogs */
const clearNotices = () => browser.execute(() => document.querySelectorAll(".notice").forEach((n) => n.remove()));

const REMOTE = [
	"# Initial setup",
	"",
	"Flash **Raspberry Pi OS Lite** (64-bit) with the Imager, then enable SSH.",
	"",
	"## Network",
	"",
	"- Static IP: `192.168.1.20`",
	"- Hostname: `pi-gateway`",
	"- DNS: Pi-hole on the same box",
	"",
	"## Next steps",
	"",
	"See [Backups](http://bookstack/link/BACKUPS) once the system is up.",
].join("\n");

(SHOTS ? describe : describe.skip)("README screenshots", () => {
	let pageId = 0;

	before(async () => {
		await wipe();
		const book = await createBook("Network & Servers");
		const docs = await createBook("Documentation");
		await createShelf("Homelab", [book.id, docs.id]);
		const chapter = await createChapter(book.id, "Raspberry Pi");
		const backups = await createPage({ book_id: book.id }, "Backups", "# Backups\n\nNightly `restic` snapshots to the NAS. #backup");
		const page = await createPage({ chapter_id: chapter.id }, "Initial setup", "placeholder");
		pageId = page.id;
		const img = await uploadImage(page.id, "rack.png", PNG);
		await updatePage(page.id, {
			markdown: `${REMOTE.replace("BACKUPS", String(backups.id))}\n\n![rack.png](${img.url})`,
			tags: [{ name: "homelab", value: "" }, { name: "status", value: "in progress" }],
		});
		await createPage({ chapter_id: chapter.id }, "Monitoring", "# Monitoring\n\nGrafana + Prometheus. #monitoring");
		await createPage({ book_id: docs.id }, "How we write docs", "# How we write docs\n\nOne page per task.");
		await browser.executeObsidian(async ({ app }) => {
			const v = app.vault as any;
			v.setConfig("attachmentFolderPath", "./_attachments");
			v.setConfig("showInlineTitle", false);
			const p = (app as any).plugins.plugins["bookstack-sync"];
			Object.assign(p.settings, { syncTargets: ["Homelab"], syncRoot: "" });
			await p.saveSettings();
		});
		await syncNow();
	});

	it("a synced note, with its status", async () => {
		if (await isMobile()) return;
		await openNote(NOTE);
		await browser.executeObsidian(({ app }, p) => {
			const explorer = (app as any).workspace.getLeavesOfType("file-explorer")[0]?.view;
			explorer?.revealInFolder?.(app.vault.getFileByPath(p));
		}, NOTE);
		await browser.pause(1500);
		await clearNotices();
		await browser.saveScreenshot(`${DIR}/note.png`);
	});

	it("the settings", async () => {
		if (await isMobile()) return;
		const before = await browser.getWindowHandles();
		await browser.executeObsidian(async ({ app }) => {
			// neutral connection values in the picture (no sync runs after this)
			const p = (app as any).plugins.plugins["bookstack-sync"];
			Object.assign(p.settings, { baseUrl: "https://docs.example.com", apiTokenId: "Kx8fQ2mZpL0vR7sT" });
			await p.saveSettings();
			(app as any).setting.open();
			(app as any).setting.openTabById("bookstack-sync");
		});
		await browser.waitUntil(async () => (await browser.getWindowHandles()).length > before.length, { timeout: 10000 });
		const main = before[0];
		await browser.switchToWindow((await browser.getWindowHandles()).find((h) => !before.includes(h))!);
		await $("button=Test").waitForDisplayed({ timeout: 10000 });
		await browser.pause(800);
		await clearNotices();
		await browser.saveScreenshot(`${DIR}/settings.png`);
		await browser.execute(() => {
			const h = [...document.querySelectorAll(".setting-group-heading, .setting-item-heading, h3, h2, .setting-item-name")].find((e) => e.textContent?.trim() === "Sync");
			h?.scrollIntoView({ block: "start" });
		});
		await browser.pause(500);
		await browser.saveScreenshot(`${DIR}/settings-sync.png`);
		await browser.execute(() => {
			const h = [...document.querySelectorAll(".setting-group-heading, .setting-item-heading, h3, h2, .setting-item-name")].find((e) => e.textContent?.trim() === "Synced shelves");
			h?.scrollIntoView({ block: "start" });
		});
		await browser.pause(500);
		await browser.saveScreenshot(`${DIR}/settings-shelves.png`);
		await browser.switchToWindow(main);
		await browser.executeObsidian(async ({ app }) => {
			(app as any).setting.close();
			const p = (app as any).plugins.plugins["bookstack-sync"];
			Object.assign(p.settings, { baseUrl: "http://bookstack", apiTokenId: "integrationtesttokenid" });
			await p.saveSettings();
		});
	});

	it("a conflict, with the side-by-side differences", async () => {
		const local = (await browser.executeObsidian(({ app }, p) => app.vault.adapter.read(p), NOTE))
			.replace("- Static IP: `192.168.1.20`", "- Static IP: `192.168.1.25`")
			.replace("- DNS: Pi-hole on the same box", "- DNS: Pi-hole on the same box\n- NTP: `pool.ntp.org`");
		await modify(NOTE, local);
		await updatePage(pageId, {
			markdown: (await (await import("../support/bookstack")).getPage(pageId)).markdown
				.replace("(64-bit) with the Imager", "(64-bit) with Raspberry Pi Imager")
				.replace("- Hostname: `pi-gateway`", "- Hostname: `gateway-01`"),
		});
		await backgroundSync();
		await until(async () => (await modalText()).includes("Sync conflict"), "the conflict dialog");
		await browser.pause(1200); // the dialog has slid in
		await clearNotices();
		await browser.saveScreenshot(`${DIR}/conflict${(await isMobile()) ? "-phone" : ""}.png`);
	});
});
