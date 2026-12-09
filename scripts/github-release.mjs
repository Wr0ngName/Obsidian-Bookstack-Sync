/**
 * Publish a stable version as a GitHub release — where Obsidian's community plugin directory
 * downloads plugins from: the release tag equals manifest.json's version, and main.js,
 * manifest.json and styles.css are attached as individual files.
 *
 * Runs in CI after `release` (uses its dist/). The tag reaches GitHub through GitLab's push
 * mirror: this waits for it and checks it points at this very commit. Idempotent: re-running
 * replaces the assets of an existing release.
 *
 *   GITHUB_REPO   owner/name
 *   GITHUB_TOKEN  fine-grained token, "Contents: read and write" on that repository
 */
import { readFileSync } from "fs";
import { changelogSection } from "./release.mjs";

const API = "https://api.github.com";
const UPLOADS = "https://uploads.github.com";
const STABLE = /^\d+\.\d+\.\d+$/;
const ASSETS = ["main.js", "manifest.json", "styles.css"];

const { GITHUB_REPO: repo, GITHUB_TOKEN: token, CI_COMMIT_TAG: tag, CI_COMMIT_SHA: sha } = process.env;
const WAIT_MS = Number(process.env.GITHUB_TAG_WAIT_SECONDS ?? 900) * 1000;

async function gh(method, url, body, headers = {}) {
	const res = await fetch(url.startsWith("http") ? url : `${API}${url}`, {
		method,
		headers: {
			Authorization: `Bearer ${token}`,
			Accept: "application/vnd.github+json",
			"X-GitHub-Api-Version": "2022-11-28",
			"User-Agent": "bookstack-sync-release",
			...headers,
		},
		body,
	});
	const text = await res.text();
	return { status: res.status, ok: res.ok, data: text ? JSON.parse(text) : null };
}

function must(r, what) {
	if (!r.ok) throw new Error(`${what}: HTTP ${r.status} ${JSON.stringify(r.data).slice(0, 400)}`);
	return r.data;
}

/** Commit the tag points to on GitHub (annotated tags are dereferenced), or null if absent. */
async function tagCommit() {
	const ref = await gh("GET", `/repos/${repo}/git/ref/tags/${encodeURIComponent(tag)}`);
	if (ref.status === 404) return null;
	let obj = must(ref, "read tag").object;
	for (let i = 0; obj.type === "tag" && i < 5; i++) obj = must(await gh("GET", `/repos/${repo}/git/tags/${obj.sha}`), "read tag object").object;
	return obj.sha;
}

async function main() {
	if (!repo || !token) throw new Error("GITHUB_REPO and GITHUB_TOKEN must be set");
	if (!tag || !STABLE.test(tag)) throw new Error(`not a stable tag: "${tag}"`);
	const manifest = JSON.parse(readFileSync("dist/manifest.json", "utf8"));
	if (manifest.version !== tag) throw new Error(`dist/manifest.json is ${manifest.version}, tag is ${tag}`);

	// wait for the push mirror to bring the tag over
	const deadline = Date.now() + WAIT_MS;
	let commit = await tagCommit();
	while (commit === null && Date.now() < deadline) {
		console.log(`waiting for tag ${tag} on github.com/${repo} (push mirror)…`);
		await new Promise((r) => setTimeout(r, 20000));
		commit = await tagCommit();
	}
	if (commit === null) throw new Error(`tag ${tag} never appeared on github.com/${repo}: check the GitLab push mirror`);
	if (sha && commit !== sha) throw new Error(`tag ${tag} on GitHub points to ${commit}, not ${sha}: refusing to publish`);

	let release = await gh("GET", `/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`);
	if (release.status === 404) {
		release = await gh(
			"POST",
			`/repos/${repo}/releases`,
			JSON.stringify({
				tag_name: tag,
				name: tag,
				body: changelogSection(tag) || `BookStack Sync ${tag}`,
				draft: false,
				prerelease: false,
				make_latest: "true",
			}),
			{ "Content-Type": "application/json" },
		);
		console.log(`created GitHub release ${tag}`);
	} else {
		console.log(`GitHub release ${tag} exists: replacing its assets`);
	}
	const rel = must(release, "release");

	for (const name of ASSETS) {
		const old = (rel.assets ?? []).find((a) => a.name === name);
		if (old) must(await gh("DELETE", `/repos/${repo}/releases/assets/${old.id}`), `delete old ${name}`);
		const data = readFileSync(`dist/${name}`);
		must(
			await gh("POST", `${UPLOADS}/repos/${repo}/releases/${rel.id}/assets?name=${encodeURIComponent(name)}`, data, {
				"Content-Type": "application/octet-stream",
			}),
			`upload ${name}`,
		);
		console.log(`uploaded ${name}`);
	}
	console.log(`done: https://github.com/${repo}/releases/tag/${tag}`);
}

main().catch((e) => {
	console.error(e.message ?? e);
	process.exit(1);
});
