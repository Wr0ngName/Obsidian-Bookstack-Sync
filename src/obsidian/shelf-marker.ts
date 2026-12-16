/**
 * File explorer: a mark next to the name of each synced shelf folder, wherever it is in the
 * vault — so a shelf placed anywhere is recognised at a glance. Done with one style rule on the
 * folders' paths (Obsidian's explorer gives each row a data-path): nothing in Obsidian's own
 * elements is changed, and the mark survives every redraw of the tree, on desktop and phone.
 */

/** The rule marking these vault folders ("" when there are none). */
export function shelfMarkerCss(folders: string[]): string {
	if (folders.length === 0) return "";
	const quoted = (p: string) => `"${p.replace(/["\\]/g, (c) => `\\${c}`)}"`;
	const selectors = folders.map((f) => `.nav-folder-title[data-path=${quoted(f)}] .nav-folder-title-content::after`);
	return `${selectors.join(",\n")} {
	content: "";
	display: inline-block;
	width: var(--icon-xs);
	height: var(--icon-xs);
	margin-inline-start: var(--size-4-1);
	vertical-align: middle;
	background-color: var(--text-accent);
	-webkit-mask: var(--bsync-shelf-mark) center / contain no-repeat;
	mask: var(--bsync-shelf-mark) center / contain no-repeat;
}`;
}

/** Keeps the rule in every window that shows a file explorer (main window and pop-outs). */
export class ShelfMarker {
	private readonly styles = new Map<Document, HTMLStyleElement>();
	private css = "";

	attach(doc: Document): void {
		if (this.styles.has(doc)) return;
		const el = doc.createElement("style");
		el.id = "bookstack-sync-shelf-marker";
		el.textContent = this.css;
		doc.head.appendChild(el);
		this.styles.set(doc, el);
	}

	forget(doc: Document): void {
		this.styles.get(doc)?.remove();
		this.styles.delete(doc);
	}

	show(folders: string[]): void {
		this.css = shelfMarkerCss(folders);
		for (const el of this.styles.values()) el.textContent = this.css;
	}

	detach(): void {
		for (const el of this.styles.values()) el.remove();
		this.styles.clear();
	}
}
