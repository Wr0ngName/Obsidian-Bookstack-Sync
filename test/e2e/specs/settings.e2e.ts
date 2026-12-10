import { $, browser, expect } from "@wdio/globals";
import { clickWhenStill } from "../support/obsidian";

/** Obsidian answers a trivial command within `ms` (a frozen renderer does not). */
async function responsive(ms = 3000): Promise<boolean> {
	return Promise.race([
		browser.executeObsidian(() => true).catch(() => false),
		new Promise<boolean>((r) => setTimeout(() => r(false), ms)),
	]);
}

let mainWindow = "";
let settingsWindow = "";

/**
 * Obsidian 1.13+ on desktop opens Settings in its own window: open our tab and switch to that
 * window. On mobile the settings are in the app's window.
 */
async function openPluginSettings(): Promise<void> {
	mainWindow ||= await browser.getWindowHandle();
	const before = await browser.getWindowHandles();
	await browser.executeObsidian(({ app }) => {
		const setting = (app as unknown as { setting: { open(): void; openTabById(id: string): void } }).setting;
		setting.open();
		setting.openTabById("bookstack-sync");
	});
	if (await browser.executeObsidian(({ obsidian }) => obsidian.Platform.isMobile)) {
		settingsWindow = mainWindow;
	} else {
		await browser.waitUntil(async () => (await browser.getWindowHandles()).length > before.length, { timeout: 10000 });
		settingsWindow = (await browser.getWindowHandles()).find((h) => !before.includes(h))!;
	}
	await browser.switchToWindow(settingsWindow);
	await $("button=Test").waitForDisplayed({ timeout: 10000 });
}

async function closeSettings(): Promise<void> {
	await browser.switchToWindow(mainWindow);
	await browser.executeObsidian(({ app }) => (app as unknown as { setting: { close(): void } }).setting.close());
	await browser.waitUntil(async () => (await browser.getWindowHandles()).length === 1, { timeout: 10000 });
}

/** Notices shown in the settings window (Obsidian shows them in the window you are in). */
async function noticesInSettings(): Promise<string> {
	await browser.switchToWindow(settingsWindow);
	return (await browser.execute(() => [...document.querySelectorAll(".notice")].map((n) => n.textContent ?? ""))).join("\n");
}

/** Click "Test", then check every half second for 3 s that Obsidian still answers. */
async function clickTestAndStayResponsive(): Promise<void> {
	await browser.switchToWindow(settingsWindow);
	await clickWhenStill($("button=Test"));
	for (let i = 0; i < 6; i++) {
		await browser.switchToWindow(mainWindow);
		expect(await responsive()).toBe(true);
		await browser.pause(500);
	}
}

async function setToken(secret: string): Promise<void> {
	await browser.executeObsidian(async ({ app }, s) => {
		const plugin = (app as unknown as { plugins: { plugins: Record<string, { settings: { apiTokenSecret: string }; saveSettings(): Promise<void> }> } }).plugins.plugins["bookstack-sync"];
		plugin.settings.apiTokenSecret = s;
		await plugin.saveSettings();
	}, secret);
}

describe("settings (real Obsidian)", () => {
	afterEach(async () => {
		await closeSettings();
	});

	it("renders every group of the settings tab", async () => {
		await openPluginSettings();
		const text = await $("body").getText();
		for (const s of ["Connection", "BookStack URL", "Test connection", "Sync", "Synced shelves", "Advanced"]) {
			expect(text).toContain(s);
		}
	});

	it("Test connection succeeds without freezing Obsidian (regression: froze the whole app)", async () => {
		await openPluginSettings();
		await clickTestAndStayResponsive();
		expect(await noticesInSettings()).toMatch(/BookStack: connected/);
		// the button works again and the settings are still usable
		expect(await $("button=Test").isEnabled()).toBe(true);
	});

	it("Test connection with a wrong token: a clear message, no freeze", async () => {
		await setToken("wrong-secret");
		try {
			await openPluginSettings();
			await clickTestAndStayResponsive();
			expect(await noticesInSettings()).toMatch(/rejected the API token/);
			expect(await $("button=Test").isEnabled()).toBe(true);
		} finally {
			await browser.switchToWindow(mainWindow);
			await setToken("integrationtesttokensecret");
		}
	});
});
