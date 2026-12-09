#!/usr/bin/env node
/**
 * CI release step, run on tags (after the build job):
 *
 *   X.Y.Z        stable: tag must equal manifest.json / package.json version and be in versions.json
 *   X.Y.Z-rc.N   release candidate: built from the tagged commit, the version is only written
 *                into the shipped manifest.json (the repository manifest is not bumped)
 *
 * Produces dist/ with main.js, manifest.json and bookstack-sync-<version>.zip (a
 * `bookstack-sync/` folder ready to extract into `<vault>/.obsidian/plugins/`), uploads them
 * to the generic package registry and creates the GitLab release with download links.
 *
 *   node scripts/release.mjs --check <tag>     version checks only
 *   node scripts/release.mjs --package <tag>   checks + dist/ (no upload)
 *   node scripts/release.mjs                   full release (CI, uses CI_COMMIT_TAG)
 */
import { mkdirSync, readFileSync, writeFileSync } from "fs";

const PLUGIN_ID = "bookstack-sync";
const STABLE = /^\d+\.\d+\.\d+$/;
const RC = /^(\d+\.\d+\.\d+)-rc\.\d+$/;
const read = (f) => JSON.parse(readFileSync(f, "utf8"));

export function checkVersions(tag) {
	const errors = [];
	const manifest = read("manifest.json");
	const pkg = read("package.json");
	if (STABLE.test(tag)) {
		const versions = read("versions.json");
		if (manifest.version !== tag) errors.push(`manifest.json version ${manifest.version} != tag ${tag} (run: npm version ${tag})`);
		if (pkg.version !== tag) errors.push(`package.json version ${pkg.version} != tag ${tag}`);
		if (versions[tag] !== manifest.minAppVersion) {
			errors.push(`versions.json["${tag}"] should be "${manifest.minAppVersion}" (manifest minAppVersion)`);
		}
	} else if (!RC.test(tag)) {
		errors.push(`tag "${tag}" is neither X.Y.Z nor X.Y.Z-rc.N (no "v" prefix)`);
	}
	return errors;
}

export function changelogSection(version) {
	let text;
	try {
		text = readFileSync("CHANGELOG.md", "utf8");
	} catch {
		return "";
	}
	const lines = text.split(/\r?\n/);
	const start = lines.findIndex((l) => new RegExp(`^## \\[?${version.replace(/\./g, "\\.")}\\]?(\\s|$)`).test(l));
	if (start === -1) return "";
	let end = lines.findIndex((l, i) => i > start && /^## /.test(l));
	if (end === -1) end = lines.length;
	return lines.slice(start + 1, end).join("\n").trim();
}

// ---------------------------------------------------------------- zip (store, no deps)

const CRC_TABLE = (() => {
	const t = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		t[n] = c >>> 0;
	}
	return t;
})();

function crc32(buf) {
	let c = 0xffffffff;
	for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

/** Minimal ZIP writer (stored entries). files: [{ name, data: Buffer }] */
export function makeZip(files) {
	const locals = [];
	const centrals = [];
	let offset = 0;
	for (const f of files) {
		const name = Buffer.from(f.name, "utf8");
		const crc = crc32(f.data);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4); // version needed
		local.writeUInt16LE(0x0800, 6); // utf-8 names
		local.writeUInt16LE(0, 8); // stored
		local.writeUInt32LE(0, 10); // time/date
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(f.data.length, 18);
		local.writeUInt32LE(f.data.length, 22);
		local.writeUInt16LE(name.length, 26);
		local.writeUInt16LE(0, 28);
		locals.push(local, name, f.data);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(0x0800, 8);
		central.writeUInt16LE(0, 10);
		central.writeUInt32LE(0, 12);
		central.writeUInt32LE(crc, 16);
		central.writeUInt32LE(f.data.length, 20);
		central.writeUInt32LE(f.data.length, 24);
		central.writeUInt16LE(name.length, 28);
		central.writeUInt32LE(0, 30); // extra + comment length
		central.writeUInt16LE(0, 34);
		central.writeUInt16LE(0, 36);
		central.writeUInt32LE(0, 38);
		central.writeUInt32LE(offset, 42);
		centrals.push(central, name);
		offset += 30 + name.length + f.data.length;
	}
	const centralSize = centrals.reduce((n, b) => n + b.length, 0);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(files.length, 8);
	end.writeUInt16LE(files.length, 10);
	end.writeUInt32LE(centralSize, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, ...centrals, end]);
}

/** dist/ contents for a tag. */
export function packageRelease(tag) {
	const manifest = read("manifest.json");
	manifest.version = tag; // RCs: the shipped manifest carries the RC version
	const manifestBuf = Buffer.from(JSON.stringify(manifest, null, "\t") + "\n");
	const mainBuf = readFileSync("main.js");
	if (mainBuf.length === 0) throw new Error("main.js is empty — run the build first");
	const stylesBuf = readFileSync("styles.css");
	mkdirSync("dist", { recursive: true });
	const zipName = `${PLUGIN_ID}-${tag}.zip`;
	const zip = makeZip([
		{ name: `${PLUGIN_ID}/main.js`, data: mainBuf },
		{ name: `${PLUGIN_ID}/manifest.json`, data: manifestBuf },
		{ name: `${PLUGIN_ID}/styles.css`, data: stylesBuf },
	]);
	writeFileSync("dist/main.js", mainBuf);
	writeFileSync("dist/manifest.json", manifestBuf);
	writeFileSync("dist/styles.css", stylesBuf);
	writeFileSync(`dist/${zipName}`, zip);
	return { zipName, files: ["main.js", "manifest.json", "styles.css", zipName] };
}

async function api(method, path, body, headers = {}) {
	const url = `${process.env.CI_API_V4_URL}${path}`;
	const res = await fetch(url, { method, headers: { "JOB-TOKEN": process.env.CI_JOB_TOKEN, ...headers }, body });
	const text = await res.text();
	if (!res.ok) throw new Error(`${method} ${path} → HTTP ${res.status}: ${text.slice(0, 500)}`);
	return text ? JSON.parse(text) : null;
}

async function main() {
	const args = process.argv.slice(2);
	const mode = args[0] === "--check" ? "check" : args[0] === "--package" ? "package" : "release";
	const tag = mode === "release" ? process.env.CI_COMMIT_TAG : args[1];
	if (!tag) throw new Error("no tag (CI_COMMIT_TAG unset)");
	const errors = checkVersions(tag);
	if (errors.length) {
		for (const e of errors) console.error(`✗ ${e}`);
		process.exit(1);
	}
	const rc = RC.test(tag);
	console.log(`✓ ${rc ? "release candidate" : "stable"} ${tag}`);
	if (mode === "check") return;

	const { zipName, files } = packageRelease(tag);
	console.log(`✓ dist/: ${files.join(", ")}`);
	if (mode === "package") return;

	const project = process.env.CI_PROJECT_ID;
	const base = `/projects/${project}/packages/generic/${PLUGIN_ID}/${tag}`;
	const links = [];
	for (const file of files) {
		await api("PUT", `${base}/${encodeURIComponent(file)}`, readFileSync(`dist/${file}`), {
			"Content-Type": "application/octet-stream",
		});
		// stable direct paths: /-/releases/<tag>/downloads/<name> and /-/releases/permalink/latest/downloads/<name>
		const direct = file === zipName ? `/${PLUGIN_ID}.zip` : `/${file}`;
		links.push({
			name: file,
			url: `${process.env.CI_API_V4_URL}${base}/${encodeURIComponent(file)}`,
			direct_asset_path: direct,
			link_type: "package",
		});
		console.log(`uploaded ${file}`);
	}

	const notes = changelogSection(rc ? RC.exec(tag)[1] : tag);
	const description = [
		rc ? "> **Release candidate** — test build. Only the latest RC is kept; it is removed when the stable version ships.\n" : "",
		"### Install / update",
		`1. Download **${zipName}**.`,
		"2. Close Obsidian (or disable the plugin), then extract the zip into `<vault>/.obsidian/plugins/` — it replaces `main.js`, `manifest.json` and `styles.css` in `bookstack-sync/`; your settings (`data.json`) and sync state (`bookstack-sync.json`) are kept.",
		"3. Start Obsidian / re-enable the plugin, then run **Sync now** once.",
		"",
		notes ? `### Changes\n${notes}` : "",
	]
		.filter((l, i, a) => l !== "" || a[i - 1] !== "")
		.join("\n");

	await api(
		"POST",
		`/projects/${project}/releases`,
		JSON.stringify({
			name: `BookStack Sync ${tag}${rc ? " (release candidate)" : ""}`,
			tag_name: tag,
			description,
			assets: { links },
		}),
		{ "Content-Type": "application/json" },
	);
	console.log(`release ${tag} created`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
	main().catch((e) => {
		console.error(e.message ?? e);
		process.exit(1);
	});
}
