/**
 * Links between notes ⇄ links between BookStack pages.
 *
 * Local (Obsidian)                  BookStack
 * [[Note]], [[Note|label]]          [label](<base>/link/<id>)          permanent link (survives renames/moves)
 * [[Note#Heading]]                  [Note > Heading](<base>/link/<id>#bkmrk-…)
 * [[#Heading]], [x](#Heading)       [Heading](#bkmrk-…)                same page
 * [label](Note.md), [l](<a b.md>)   [label](<base>/link/<id>)
 * ![[Note]]                         {{@<id>}}                          page include (shown inline)
 * ![[Note#Heading]], [[Note#^blk]]  link to the heading / the page     BookStack can't include a section or block
 * anything not synced (yet)         exactly as written                 e.g. [[Not synced]] stays visible as such
 *
 * Each conversion is recorded (local token ⇄ remote text) so a pull gives back the note
 * exactly as written. Links written in BookStack (permanent links, /books/…/page/… URLs,
 * includes) to synced pages become [[…]] links. Code is never touched.
 * Anchors are BookStack's real heading ids, read from the target page's HTML.
 */
import { markdownLinks, maskCode, wikiLinks } from "./markdown";
import { remoteNameOf } from "./names";

export interface NoteLink {
	token: string;
	start: number;
	end: number;
	embed: boolean;
	form: "wiki" | "md";
	/** target as written, decoded; "" = this note */
	linkpath: string;
	/** last heading of the subpath (#A#B → B) */
	heading: string | null;
	/** block id (#^abc → abc) */
	block: string | null;
	/** wiki alias, or the markdown link text */
	alias: string | null;
	/** the link's text is an image (`[![alt](img)](Note.md)`): `alias` is that image, kept as written */
	imageLabel?: boolean;
}

export interface LinkRecord {
	local: string;
	remote: string;
}

function decodeSeg(s: string): string {
	try {
		return decodeURIComponent(s);
	} catch {
		return s;
	}
}

function splitSubpath(sub: string): { heading: string | null; block: string | null } {
	const parts = sub.split("#").filter((p) => p.trim() !== "");
	const last = parts[parts.length - 1];
	if (last === undefined) return { heading: null, block: null };
	if (last.startsWith("^")) return { heading: null, block: last.slice(1) };
	return { heading: last.trim(), block: null };
}

/** Note links outside code, in order. Asset links are included too: resolution tells them apart. */
export function findNoteLinks(body: string): NoteLink[] {
	const masked = maskCode(body);
	const out: NoteLink[] = [];
	for (const w of wikiLinks(body, masked)) {
		const { token, index, embed, linkpath, alias } = w;
		out.push({ token, start: index, end: index + token.length, embed, form: "wiki", linkpath, ...splitSubpath(w.subpath), alias });
	}
	for (const l of markdownLinks(body, masked)) {
		const target = l.target;
		if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//")) continue; // external
		const hash = target.indexOf("#");
		const path = hash === -1 ? target : target.slice(0, hash);
		const linkpath = path.split("/").map(decodeSeg).join("/").trim();
		const sub = splitSubpath(hash === -1 ? "" : decodeSeg(target.slice(hash + 1)));
		out.push({
			token: l.token,
			start: l.index,
			end: l.index + l.token.length,
			embed: l.embed,
			form: "md",
			linkpath,
			...sub,
			alias: l.label,
			...(l.labelImage ? { imageLabel: true } : {}),
		});
	}
	return out.sort((a, b) => a.start - b.start);
}

// ------------------------------------------------------------------ headings

/** Heading text as Obsidian and BookStack would both recognise it (for matching only). */
export function headingKey(text: string): string {
	return text
		.replace(/[#|^:[\]%*_`~=]/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.toLowerCase();
}

export interface PageHeading {
	/** BookStack's id, as stored (percent-encoded) */
	anchor: string;
	/** the heading as written in the page's markdown (falls back to the rendered text) */
	text: string;
	/** the heading as BookStack shows it (formatting removed) */
	rendered: string;
}

function decodeEntities(s: string): string {
	return s
		.replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
		.replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
		.replace(/&nbsp;/g, " ")
		.replace(/&quot;/g, '"')
		.replace(/&#039;|&apos;/g, "'")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&amp;/g, "&");
}

function markdownHeadings(markdown: string): string[] {
	// headings are found where code is masked (no "#" lines inside fences), read from the original
	const masked = maskCode(markdown).split("\n");
	const original = markdown.split("\n");
	const out: string[] = [];
	masked.forEach((line, i) => {
		if (!/^ {0,3}#{1,6}[ \t]/.test(line)) return;
		const m = /^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(original[i]);
		if (m) out.push(m[1]);
	});
	return out;
}

/** The headings of a BookStack page with their real anchors (from its stored HTML). */
export function pageHeadings(rawHtml: string, markdown?: string): PageHeading[] {
	const found: PageHeading[] = [];
	for (const m of rawHtml.matchAll(/<h([1-6])\b[^>]*?\bid="([^"]+)"[^>]*>([\s\S]*?)<\/h\1>/gi)) {
		const rendered = decodeEntities(m[3].replace(/<[^>]*>/g, "")).trim();
		found.push({ anchor: m[2], text: rendered, rendered });
	}
	// same markdown, same headings in the same order: use the text as written (Obsidian links to that)
	const md = markdown === undefined ? [] : markdownHeadings(markdown);
	if (md.length === found.length) return found.map((h, i) => ({ ...h, text: md[i] }));
	return found;
}

export function anchorOf(headings: PageHeading[], heading: string): string | null {
	const k = headingKey(heading);
	return (
		headings.find((h) => headingKey(h.text) === k)?.anchor ?? headings.find((h) => headingKey(h.rendered) === k)?.anchor ?? null
	);
}

export function headingOf(headings: PageHeading[], anchor: string): string | null {
	const a = decodeSeg(anchor);
	return headings.find((h) => h.anchor === anchor || decodeSeg(h.anchor) === a)?.text ?? null;
}

// ------------------------------------------------------------------ to BookStack

export interface ResolvedTarget {
	/** the note's path (engine path), for dependencies */
	path: string;
	/** BookStack page id, null if the note is not synced */
	id: number | null;
}

export interface ToRemoteContext {
	/** BookStack base URL, without trailing slash */
	base: string;
	/** resolve a link to a NOTE of the vault (null: no such note, or not a note) */
	resolve(linkpath: string): Promise<ResolvedTarget | null>;
	/** headings of a synced page (with anchors) */
	headings(pageId: number): Promise<PageHeading[]>;
	/** headings of the note being converted, as BookStack knows its page (null if not created yet) */
	ownHeadings(): Promise<PageHeading[] | null>;
	/** the page's links at the last sync: a link still written the same way keeps BookStack's exact text */
	records?: LinkRecord[];
	/** page id for a /books/<book>/page/<page> URL (to tell whether a kept link still goes to the same page) */
	idOfSlug?(book: string, page: string): number | null;
}

/** The page a link written in BookStack goes to, when it says (/link/<id>, {{@<id>}}, /books/…/page/…). */
function linkedPageId(remote: string, ctx: ToRemoteContext): number | null {
	const m = /\{\{@(\d+)|\/link\/(\d+)|\/books\/([^/#?)\s]+)\/page\/([^/#?)\s]+)/.exec(remote);
	if (!m) return null;
	if (m[1] ?? m[2]) return Number(m[1] ?? m[2]);
	return ctx.idOfSlug?.(decodeSeg(m[3]), decodeSeg(m[4])) ?? null;
}

export interface LinkDep {
	linkpath: string;
	path: string | null;
	id: number | null;
}

export interface ToRemoteResult {
	markdown: string;
	records: LinkRecord[];
	/** what each link resolved to: a change later (target synced, deleted…) calls for a re-push */
	deps: LinkDep[];
}

function escapeLabel(s: string): string {
	return s.replace(/([[\]\\])/g, "\\$1");
}

function noteName(linkpath: string): string {
	const base = linkpath.split("/").pop() ?? linkpath;
	return base.replace(/\.md$/i, "");
}

export async function linksToRemote(body: string, ctx: ToRemoteContext): Promise<ToRemoteResult> {
	const records: LinkRecord[] = [];
	const deps: LinkDep[] = [];
	// what each local link was in BookStack last time (in order): written in BookStack's editor
	// ("/books/…/page/…", its own address), or by us: it stays exactly that
	const previous = new Map<string, string[]>();
	for (const r of ctx.records ?? []) previous.set(r.local, [...(previous.get(r.local) ?? []), r.remote]);
	let out = "";
	let last = 0;
	for (const l of findNoteLinks(body)) {
		if (l.start < last) continue;
		let rep: string | null = null;
		let targetId: number | null = null;
		if (l.linkpath === "") {
			// a heading of this very note
			if (!l.embed && l.heading) {
				const own = await ctx.ownHeadings();
				const anchor = own ? anchorOf(own, l.heading) : null;
				if (anchor) rep = `[${escapeLabel(l.alias || l.heading)}](#${anchor})`;
			}
		} else {
			const t = await ctx.resolve(l.linkpath);
			if (t === null) {
				if (l.form === "wiki" || /\.md$/i.test(l.linkpath)) deps.push({ linkpath: l.linkpath, path: null, id: null });
			} else {
				deps.push({ linkpath: l.linkpath, path: t.path, id: t.id });
				if (t.id !== null) {
					targetId = t.id;
					if (l.embed && !l.heading && !l.block) rep = `{{@${t.id}}}`;
					else {
						const anchor = l.heading ? anchorOf(await ctx.headings(t.id), l.heading) : null;
						// shown like Obsidian shows it: the link text as written ([[a/B]] reads "a/B")
						// (a note named with "＃" — the linkable "#" — reads "#" in BookStack)
						const name = remoteNameOf(l.form === "wiki" ? l.linkpath.replace(/\.md$/i, "") : noteName(t.path));
						const label = l.alias || (l.heading ? `${name} > ${l.heading}` : name);
						// an image as the link's text stays that image (already converted to its BookStack address)
						const text = l.imageLabel ? label : escapeLabel(label);
						rep = `[${text}](${ctx.base}/link/${t.id}${anchor ? `#${anchor}` : ""})`;
					}
				}
			}
		}
		if (rep === null) continue; // not a synced note: exactly as written
		// the text BookStack had for it — unless the note now resolves to another page (the note
		// it named was replaced): a kept link would still go to the old page
		const kept = previous.get(l.token)?.shift();
		if (kept !== undefined && (targetId === null || (linkedPageId(kept, ctx) ?? targetId) === targetId)) rep = kept;
		out += body.slice(last, l.start) + rep;
		last = l.end;
		records.push({ local: l.token, remote: rep });
	}
	return { markdown: out + body.slice(last), records, deps };
}

// ------------------------------------------------------------------ to Obsidian

export interface ToLocalContext {
	/** addresses of this BookStack (the configured URL, and the one its editor writes links with) */
	bases: string[];
	/** this page's id */
	selfId: number;
	/** records of the last push: remote text → the local token it came from */
	records: LinkRecord[] | undefined;
	/** synced page → its note's path (engine path), null if not synced */
	pathOf(pageId: number): string | null;
	/** page id for a /books/<book>/page/<page> URL */
	idOfSlug(book: string, page: string): number | null;
	headings(pageId: number): Promise<PageHeading[]>;
	/**
	 * A link to a note, written the way the user writes links (Obsidian's settings: wiki or
	 * markdown links, link format). `subpath`: "#Heading" or ""; `alias`: "" for the default text.
	 */
	link(path: string, subpath: string, alias: string): Promise<string>;
	/** this page's note */
	selfPath: string;
	/** the note a link target resolves to now (to tell whether a kept link still names its page's note) */
	targetOf?(linkpath: string): Promise<string | null>;
}

/** The page a BookStack link text goes to ({{@id}}, …/link/id, …/books/b/page/p), or null. */
function remotePageId(remote: string, idOfSlug: (book: string, page: string) => number | null): number | null {
	const m = /\{\{@(\d+)|\/link\/(\d+)|\/books\/([^/#?)\s]+)\/page\/([^/#?)\s]+)/.exec(remote);
	if (!m) return null;
	if (m[1] ?? m[2]) return Number(m[1] ?? m[2]);
	return idOfSlug(decodeSeg(m[3]), decodeSeg(m[4]));
}

export interface ToLocalResult {
	markdown: string;
	records: LinkRecord[];
	/** pages linked from BookStack that are not synced: a later sync of them calls for a re-pull */
	unresolved: number[];
}

function escapeRe(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Obsidian's heading link: characters it cannot have in a link become spaces. */
function subpathOf(heading: string | null): string {
	return heading
		? `#${heading
				.replace(/[#|^:[\]]/g, " ")
				.replace(/\s+/g, " ")
				.trim()}`
		: "";
}

/** A link to a note, with its own text only when it differs from what Obsidian shows anyway. */
async function noteLink(ctx: ToLocalContext, path: string, heading: string | null, label: string | null, embed: boolean): Promise<string> {
	const name = noteName(path);
	// what Obsidian shows anyway: "Note", "Note > Heading" (or just "Heading" within the same note);
	// BookStack writes the name of a note named with "＃" with "#"
	const shown = heading ? [`${name} > ${heading}`, ...(path === ctx.selfPath ? [heading] : [])] : [name];
	shown.push(...shown.map(remoteNameOf));
	const alias = !embed && label !== null && label !== "" && !shown.includes(label) ? label.replace(/[[\]|]/g, " ") : "";
	return (embed ? "!" : "") + (await ctx.link(path, subpathOf(heading), alias));
}

export async function linksToLocal(markdown: string, ctx: ToLocalContext): Promise<ToLocalResult> {
	const md = markdown;
	const masked = maskCode(md);
	const hits: { start: number; end: number; text: string }[] = [];
	// a range overlapping a conversion already made, or code (never touched)
	const taken = (s: number, e: number) => hits.some((h) => s < h.end && e > h.start) || masked.slice(s, e) !== md.slice(s, e);
	// 1. what we wrote ourselves goes back exactly as it was written. Matched in order: two
	//    links that look the same in BookStack ([[Details]], [[Shelf/…/Details]]) each get theirs.
	const byRemote = new Map<string, string[]>();
	for (const r of ctx.records ?? []) {
		// a link written as it was last time only while it still names that page's note: after
		// the note was renamed or moved, the old [[Old name]] would lead nowhere — written anew below
		const id = remotePageId(r.remote, (b, p) => ctx.idOfSlug(b, p));
		const l = findNoteLinks(r.local)[0];
		if (id !== null && l && l.linkpath !== "" && ctx.targetOf) {
			const want = ctx.pathOf(id);
			if (want !== null && (await ctx.targetOf(l.linkpath)) !== want) continue;
		}
		byRemote.set(r.remote, [...(byRemote.get(r.remote) ?? []), r.local]);
	}
	for (const remote of [...byRemote.keys()].sort((a, b) => b.length - a.length)) {
		const locals = byRemote.get(remote)!;
		let from = 0;
		for (let n = 0; ; n++) {
			const at = md.indexOf(remote, from);
			if (at === -1) break;
			from = at + remote.length;
			if (taken(at, from)) continue;
			// more occurrences than we sent (copied in BookStack): repeat the last one
			hits.push({ start: at, end: from, text: locals[Math.min(n, locals.length - 1)] });
		}
	}
	// 2. links written in BookStack
	const bases = ctx.bases
		.map((b) => b.trim().replace(/\/+$/, ""))
		.filter((b) => b !== "")
		.map(escapeRe)
		.join("|");
	const pageUrl = new RegExp(`^(?:${bases || "(?!)"})?/(?:link/(\\d+)|books/([^/#?]+)/page/([^/#?]+))/?(?:#(.+))?$`, "i");
	const records: LinkRecord[] = [];
	const unresolved = new Set<number>();
	// links (images are files: handled elsewhere). No lookbehind: older iOS cannot run it.
	const MDL = /(!?)\[((?:\\.|[^\]\n\\])*)\]\(\s*<?([^)\s>]+)>?\s*\)/g;
	for (const m of masked.matchAll(MDL)) {
		if (m[1] === "!") continue;
		const token = md.slice(m.index, m.index + m[0].length);
		if (taken(m.index, m.index + token.length)) continue;
		const label = m[2].replace(/\\([[\]\\])/g, "$1");
		const url = m[3];
		let text: string | null = null;
		if (url.startsWith("#")) {
			const h = headingOf(await ctx.headings(ctx.selfId), url.slice(1));
			if (h) text = await noteLink(ctx, ctx.selfPath, h, label, false);
		} else {
			const u = pageUrl.exec(url);
			if (!u) continue;
			const id = u[1] ? Number(u[1]) : ctx.idOfSlug(decodeSeg(u[2]), decodeSeg(u[3]));
			if (id === null) continue;
			const path = ctx.pathOf(id);
			if (path === null) {
				unresolved.add(id);
				continue;
			}
			const heading = u[4] ? headingOf(await ctx.headings(id), u[4]) : null;
			text = await noteLink(ctx, path, heading, label, false);
		}
		if (text !== null) hits.push({ start: m.index, end: m.index + token.length, text });
	}
	for (const m of masked.matchAll(/\{\{@(\d+)(?:#([^}\s]+))?\}\}/g)) {
		if (taken(m.index, m.index + m[0].length)) continue;
		const id = Number(m[1]);
		const path = ctx.pathOf(id);
		if (path === null) {
			unresolved.add(id);
			continue;
		}
		const heading = m[2] ? headingOf(await ctx.headings(id), m[2]) : null;
		hits.push({ start: m.index, end: m.index + m[0].length, text: await noteLink(ctx, path, heading, null, true) });
	}
	hits.sort((a, b) => a.start - b.start);
	let out = "";
	let last = 0;
	for (const h of hits) {
		if (h.start < last) continue;
		records.push({ local: h.text, remote: md.slice(h.start, h.end) });
		out += md.slice(last, h.start) + h.text;
		last = h.end;
	}
	return { markdown: out + md.slice(last), records, unresolved: [...unresolved] };
}



