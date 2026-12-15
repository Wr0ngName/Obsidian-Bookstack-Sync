/** The plugin's settings tab, as the user opens it: its own window on desktop, the app's window on phones. */
import { $, browser } from "@wdio/globals";
import { clickWhenStill } from "./obsidian";

type AnyApp = any;
let mainWindow = "";
let settingsWindow = "";

export async function openPluginSettings(): Promise<void> {
	mainWindow ||= await browser.getWindowHandle();
	const before = await browser.getWindowHandles();
	await browser.executeObsidian(({ app }) => {
		(app as AnyApp).setting.open();
		(app as AnyApp).setting.openTabById("bookstack-sync");
	});
	if (await browser.executeObsidian(({ obsidian }) => obsidian.Platform.isMobile)) settingsWindow = mainWindow;
	else {
		await browser.waitUntil(async () => (await browser.getWindowHandles()).length > before.length, { timeout: 10000 });
		settingsWindow = (await browser.getWindowHandles()).find((h) => !before.includes(h))!;
	}
	await browser.switchToWindow(settingsWindow);
	await $("button=Test").waitForDisplayed({ timeout: 10000 });
}

export async function closeSettings(): Promise<void> {
	await browser.switchToWindow(mainWindow);
	await browser.executeObsidian(({ app }) => (app as AnyApp).setting.close());
	if (settingsWindow !== mainWindow) await browser.waitUntil(async () => (await browser.getWindowHandles()).length === 1, { timeout: 10000 });
}

export const toMainWindow = () => browser.switchToWindow(mainWindow);
export const toSettingsWindow = () => browser.switchToWindow(settingsWindow);

/** Run checks in the main window (the plugin, the vault), then come back to the settings. */
export async function inMainWindow<T>(fn: () => Promise<T>): Promise<T> {
	await browser.switchToWindow(mainWindow);
	try {
		return await fn();
	} finally {
		await browser.switchToWindow(settingsWindow);
	}
}

/** Notices shown in the settings window (Obsidian shows them in the window you are in). */
export async function settingsNotices(): Promise<string> {
	await browser.switchToWindow(settingsWindow);
	return (await browser.execute(() => [...document.querySelectorAll(".notice")].map((n) => n.textContent ?? ""))).join("\n");
}

/** Type into a text field of the settings with the keyboard, as a person does, and press Enter (applied then). */
export async function typeInto(selector: string, value: string): Promise<void> {
	const input = $(selector);
	await input.waitForExist({ timeout: 10000 });
	await input.scrollIntoView({ block: "center" });
	await clickWhenStill(input);
	await browser.keys(["Control", "a"]); // select what is there
	await browser.keys(value === "" ? ["Backspace"] : [...value]);
	await browser.keys(["Enter"]);
}

/** The text field of a setting, by the setting's name (no single quote in it). */
export const fieldOf = (settingName: string) =>
	`//div[contains(concat(" ", @class, " "), " setting-item ") and .//div[contains(@class, "setting-item-name") and normalize-space()='${settingName}']]//input`;
