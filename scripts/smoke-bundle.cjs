// Load the production bundle (main.js) the way Obsidian does — as CommonJS with
// `obsidian` provided by the host — and check the plugin starts and stops cleanly.
// Usage (after `npm run build`):
//   npx esbuild test/support/obsidian-mock.ts --bundle --platform=node --format=cjs --outfile=.smoke/obsidian.cjs
//   node scripts/smoke-bundle.cjs
const fs = require("fs");
const path = require("path");
const Module = require("module");

const dir = path.resolve(".smoke");
fs.mkdirSync(dir, { recursive: true });
fs.copyFileSync("main.js", path.join(dir, "main.cjs")); // repo package.json says "type": "module"
const mock = require(path.join(dir, "obsidian.cjs"));
const load = Module._load;
Module._load = function (request, ...rest) {
	if (request === "obsidian") return mock;
	if (Module.builtinModules.includes(request.replace(/^node:/, ""))) {
		throw new Error(`bundle requires Node builtin "${request}" — would break Obsidian mobile`);
	}
	return load.call(this, request, ...rest);
};

(async () => {
	const Plugin = require(path.join(dir, "main.cjs")).default;
	if (typeof Plugin !== "function") throw new Error("main.js has no default export class");
	const app = new mock.App();
	const plugin = new Plugin(app, { id: "bookstack-sync", dir: ".obsidian/plugins/bookstack-sync", version: "smoke" });
	plugin.data = { syncDirection: "nothing", hasRunBefore: true, syncTargets: ["X"] }; // v1-style data
	await plugin.onload();
	app.workspace.fireLayoutReady();
	await plugin.syncNow(); // direction none → must return without network
	const ids = plugin.commands.map((c) => c.id).sort().join(",");
	if (ids !== "batch-sync-notes,bookstack-permissions,show-last-report") throw new Error(`unexpected commands: ${ids}`);
	if (plugin.settings.syncDirection !== "none") throw new Error("v1 settings not normalised");
	plugin.onunload();
	console.log("bundle smoke test OK");
})().catch((e) => {
	console.error("bundle smoke test FAILED:", e);
	process.exit(1);
});
