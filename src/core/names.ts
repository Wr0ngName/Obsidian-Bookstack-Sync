/** Path / name helpers. Vault paths are always '/'-separated and relative (no leading '/'). */

const INVALID = /[\\/*"<>:|?]/g; // kept identical to v1 so existing files keep matching
// eslint-disable-next-line no-control-regex -- matching control characters is the point: they are invalid in file names
const CONTROL = /[\u0000-\u001f\u007f]/g;
const MAX_SEGMENT = 200;

/**
 * "#" cannot be part of a name Obsidian can link to: in a link it always starts a heading,
 * encoded or not (verified in Obsidian 1.15 — even the links Obsidian writes itself break).
 * Names created from BookStack use the full-width "＃" instead, which looks the same;
 * BookStack keeps "#" (see remoteNameOf).
 */
const FULLWIDTH_HASH = "＃";

/** Turn a BookStack name into a safe, linkable file/folder name (no extension). */
export function sanitizeName(name: string | undefined | null): string {
	// names Windows reserves for devices ("CON", "aux.txt"…) cannot be files there: "CON_"
	return legacySanitizeName(String(name ?? "").replace(/#/g, FULLWIDTH_HASH)).replace(WINDOWS_RESERVED, "$1_");
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?=\.|$)/i;

/** The BookStack name for a local file/folder name ("＃" back to "#"). */
export function remoteNameOf(localName: string): string {
	return localName.replace(new RegExp(FULLWIDTH_HASH, "g"), "#");
}

/**
 * The BookStack name for a note or folder the user renamed in the vault: the characters a file
 * name cannot hold (":", "?", "/", "#"…, written "_" or "＃" locally) are kept from the BookStack
 * name wherever the user did not change them. "Q_ Why_" renamed "Q_ Why not_" → "Q: Why not?"
 * for a page named "Q: Why?"; a case-only rename keeps them all.
 */
export function remoteNameFor(localName: string, previousRemote: string): string {
	const orig = Array.from(previousRemote);
	const was = Array.from(sanitizeName(previousRemote));
	const now = Array.from(localName);
	// only when the local name was made character for character (nothing trimmed, cut or added)
	if (was.length !== orig.length) return remoteNameOf(localName);
	if (now.length === was.length) return now.map((c, i) => (c === was[i] ? orig[i] : remoteNameOf(c))).join("");
	let p = 0;
	while (p < now.length && p < was.length && now[p] === was[p]) p++;
	let q = 0;
	while (q < now.length - p && q < was.length - p && now[now.length - 1 - q] === was[was.length - 1 - q]) q++;
	return orig.slice(0, p).join("") + remoteNameOf(now.slice(p, now.length - q).join("")) + orig.slice(orig.length - q).join("");
}

/**
 * The name earlier versions (up to 1.0.2) gave a BookStack item, "#" kept: an existing note or
 * folder named that way is the same item (it is renamed once to the linkable name).
 */
export function legacySanitizeName(name: string | undefined | null): string {
	let n = String(name ?? "")
		.replace(CONTROL, "")
		.replace(INVALID, "_")
		.trim();
	n = n.replace(/[. ]+$/, ""); // Windows strips trailing dots/spaces
	if (n.startsWith(".")) n = "_" + n.slice(1); // dot-files are hidden from Obsidian
	// cut, then again no trailing dot/space: the cut may end on one
	if (Array.from(n).length > MAX_SEGMENT) n = Array.from(n).slice(0, MAX_SEGMENT).join("").replace(/[. ]+$/, "").trim();
	return n === "" ? "Untitled" : n;
}

export function normalizePath(p: string): string {
	return p
		.replace(/\\/g, "/")
		.replace(/\/{2,}/g, "/")
		.replace(/^\/+|\/+$/g, "");
}

/**
 * Like normalizePath, but keeps ONE leading "/": engine paths use it to mark files outside
 * the sync folder, and losing it would make an outside path look like an inside one.
 */
export function normalizeEnginePath(p: string): string {
	const outside = p.startsWith("/");
	const inner = normalizePath(p);
	return outside && inner !== "" ? "/" + inner : inner;
}

export function dirname(p: string): string {
	const i = p.lastIndexOf("/");
	return i === -1 ? "" : p.slice(0, i);
}

export function basename(p: string): string {
	const i = p.lastIndexOf("/");
	return i === -1 ? p : p.slice(i + 1);
}

export function joinPath(dir: string, name: string): string {
	return dir === "" ? name : `${dir}/${name}`;
}

export function stripMd(name: string): string {
	return name.toLowerCase().endsWith(".md") ? name.slice(0, -3) : name;
}

export function isMarkdown(p: string): boolean {
	return p.toLowerCase().endsWith(".md");
}

export function depth(p: string): number {
	return p === "" ? 0 : p.split("/").length;
}

export function isSameOrUnder(path: string, root: string): boolean {
	return path === root || path.startsWith(root + "/");
}

/** Replace `from` prefix with `to` if `path` is `from` or under it; otherwise null. */
export function rebase(path: string, from: string, to: string): string | null {
	if (path === from) return to;
	if (path.startsWith(from + "/")) return to + path.slice(from.length);
	return null;
}

/**
 * Pick a free path `dir/name[ (n)]ext`, comparing case-insensitively because
 * Windows and macOS file systems are case-insensitive.
 */
export function uniquePath(dir: string, name: string, ext: string, taken: (lowerPath: string) => boolean): string {
	for (let i = 1; i < 1000; i++) {
		const candidate = joinPath(dir, i === 1 ? `${name}${ext}` : `${name} (${i})${ext}`);
		if (!taken(candidate.toLowerCase())) return candidate;
	}
	throw new Error(`Cannot find a free name for ${joinPath(dir, name + ext)}`);
}

/**
 * The "Ignored files and folders" setting as a name matcher: `*` and `?` wildcards, matched
 * against one file/folder name, case-insensitive. One rule for the sync and the note status.
 */
export function ignoreMatcher(patterns: string[]): (name: string) => boolean {
	const res = patterns
		.map((g) => g.trim())
		.filter((g) => g !== "")
		.map((g) => new RegExp("^" + g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$", "i"));
	return (name) => res.some((re) => re.test(name));
}

/** Below a hidden folder (".…") or an ignored name, at any level: not BookStack's business. */
export function isIgnoredPath(path: string, ignored: (name: string) => boolean): boolean {
	return path.split("/").some((s) => s !== "" && (s.startsWith(".") || ignored(s)));
}
