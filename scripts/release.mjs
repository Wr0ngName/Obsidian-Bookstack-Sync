#!/usr/bin/env node
/**
 * CI release step (runs on tags X.Y.Z):
 *   1. checks tag == manifest.json version == package.json version, and versions.json
 *   2. uploads main.js + manifest.json to the project's generic package registry
 *   3. creates the GitLab release with links to those assets and the CHANGELOG section
 *
 * `node scripts/release.mjs --check <version>` only performs step 1 (used in tests/CI).
 */
import { readFileSync } from "fs";

const read = (f) => JSON.parse(readFileSync(f, "utf8"));

export function checkVersions(tag) {
	const errors = [];
	if (!/^\d+\.\d+\.\d+$/.test(tag)) errors.push(`tag "${tag}" is not X.Y.Z (Obsidian expects no "v" prefix)`);
	const manifest = read("manifest.json");
	const pkg = read("package.json");
	const versions = read("versions.json");
	if (manifest.version !== tag) errors.push(`manifest.json version ${manifest.version} != tag ${tag}`);
	if (pkg.version !== tag) errors.push(`package.json version ${pkg.version} != tag ${tag}`);
	if (versions[tag] !== manifest.minAppVersion) {
		errors.push(`versions.json["${tag}"] should be "${manifest.minAppVersion}" (manifest minAppVersion)`);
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
	const start = lines.findIndex((l) => new RegExp(`^## \\[?${version.replace(/\./g, "\\.")}\\]?`).test(l));
	if (start === -1) return "";
	let end = lines.findIndex((l, i) => i > start && /^## /.test(l));
	if (end === -1) end = lines.length;
	return lines.slice(start + 1, end).join("\n").trim();
}

async function api(method, path, body, headers = {}) {
	const url = `${process.env.CI_API_V4_URL}${path}`;
	const res = await fetch(url, {
		method,
		headers: { "JOB-TOKEN": process.env.CI_JOB_TOKEN, ...headers },
		body,
	});
	const text = await res.text();
	if (!res.ok) throw new Error(`${method} ${path} → HTTP ${res.status}: ${text.slice(0, 500)}`);
	return text ? JSON.parse(text) : null;
}

async function main() {
	const args = process.argv.slice(2);
	const tag = args[0] === "--check" ? args[1] : process.env.CI_COMMIT_TAG;
	if (!tag) throw new Error("no tag (CI_COMMIT_TAG unset)");
	const errors = checkVersions(tag);
	if (errors.length) {
		for (const e of errors) console.error(`✗ ${e}`);
		process.exit(1);
	}
	console.log(`✓ versions consistent for ${tag}`);
	if (args[0] === "--check") return;

	const project = process.env.CI_PROJECT_ID;
	const base = `/projects/${project}/packages/generic/bookstack-sync/${tag}`;
	const links = [];
	for (const file of ["main.js", "manifest.json"]) {
		await api("PUT", `${base}/${file}`, readFileSync(file), { "Content-Type": "application/octet-stream" });
		const url = `${process.env.CI_API_V4_URL}${base}/${file}`;
		links.push({ name: file, url, direct_asset_path: `/${file}`, link_type: "package" });
		console.log(`uploaded ${file}`);
	}

	const notes = changelogSection(tag);
	const description = [
		`## BookStack Sync ${tag}`,
		"",
		notes || "_See CHANGELOG.md._",
		"",
		"### Install / update",
		`Download \`main.js\` and \`manifest.json\` into \`<vault>/.obsidian/plugins/bookstack-sync/\`, then reload Obsidian.`,
	].join("\n");

	await api(
		"POST",
		`/projects/${project}/releases`,
		JSON.stringify({ name: `BookStack Sync ${tag}`, tag_name: tag, description, assets: { links } }),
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
