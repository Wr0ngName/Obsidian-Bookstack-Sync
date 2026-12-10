import * as path from "path";

const root = path.resolve(import.meta.dirname, "../..");

const obsidian = (mobile: boolean) => ({
	browserName: "obsidian",
	browserVersion: process.env.OBSIDIAN_VERSION ?? "latest",
	"wdio:obsidianOptions": {
		installerVersion: "latest",
		plugins: [root],
		vault: path.resolve(import.meta.dirname, "vaults/basic"),
		emulateMobile: mobile,
	},
	"goog:chromeOptions": {
		args: ["--no-sandbox", "--disable-gpu"],
		// a phone-sized screen: Obsidian's phone UI (the tablet UI starts at 600px)
		...(mobile ? { mobileEmulation: { deviceMetrics: { width: 390, height: 844, pixelRatio: 3 } } } : {}),
	},
});

/**
 * The plugin in a real, throw-away Obsidian (downloaded by wdio-obsidian-service), with a
 * scratch vault, against the docker BookStack. Run in Linux with a virtual display (xvfb).
 * Then all again in Obsidian's mobile mode, phone-sized (no status bar, phone dialogs).
 */
export const config: WebdriverIO.Config = {
	runner: "local",
	framework: "mocha",
	specs: ["./specs/**/*.e2e.ts"],
	maxInstances: 1, // one BookStack for all tests
	capabilities: [obsidian(false), obsidian(true)],
	services: ["obsidian"],
	reporters: ["obsidian"],
	// downloaded Obsidian versions (a container volume in Docker: not on a Windows-shared folder)
	cacheDir: process.env.OBSIDIAN_CACHE ?? path.resolve(import.meta.dirname, ".obsidian-cache"),
	mochaOpts: { ui: "bdd", timeout: 120000 },
	logLevel: "warn",
};
