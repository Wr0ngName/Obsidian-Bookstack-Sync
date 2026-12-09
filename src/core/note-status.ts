/**
 * Where does a note stand with BookStack? Shown for the active note in the status bar so a
 * note that cannot (or could not) be synced is visible right where the user is working.
 */
import { roleOf } from "./engine";
import type { Refusal } from "./state";

export type NoteStatusKind = "synced" | "pending" | "unsyncable" | "refused" | "outside";

export interface NoteStatus {
	kind: NoteStatusKind;
	/** short status-bar text */
	text: string;
	/** full explanation (tooltip / notice) */
	detail: string;
}

export interface NoteStatusInput {
	/** path relative to the sync folder ("/…" = outside it) */
	rel: string;
	/** a sync folder other than the vault root is configured */
	hasSyncFolder: boolean;
	targets: string[];
	linked: boolean;
	refusals: Refusal[];
	/** reasons reported by the last sync for this path */
	notSynced: string[];
	ignored: boolean;
}

export function noteStatus(i: NoteStatusInput): NoteStatus | null {
	if (!i.rel.toLowerCase().endsWith(".md")) return null;
	if (i.rel.startsWith("/")) return null; // outside the sync folder: not BookStack's business
	if (i.ignored) return null;
	const segs = i.rel.split("/");
	if (i.linked && i.notSynced.length > 0) {
		// a synced note moved somewhere it cannot sync: the sync said what happens to it
		return { kind: "unsyncable", text: "BookStack: not synced", detail: i.notSynced.join("\n") };
	}
	if (segs.length === 1) {
		// directly in the sync folder (only relevant when a dedicated sync folder is used)
		if (!i.hasSyncFolder) return null;
		return {
			kind: "unsyncable",
			text: "BookStack: not synced",
			detail: "This note is directly in the sync folder. BookStack pages must be inside a book: Shelf/Book/Note.md or Shelf/Book/Chapter/Note.md.",
		};
	}
	if (!i.targets.includes(segs[0])) {
		if (!i.hasSyncFolder) return null; // an ordinary vault folder
		return {
			kind: "unsyncable",
			text: "BookStack: not synced",
			detail: `The shelf folder "${segs[0]}" is not selected for syncing (plugin settings → Synced shelves).`,
		};
	}
	if (roleOf(i.rel, "file") !== "page") {
		return {
			kind: "unsyncable",
			text: "BookStack: not synced",
			detail: "BookStack pages must be inside a book: Shelf/Book/Note.md or Shelf/Book/Chapter/Note.md. This note is not, so it is not synced.",
		};
	}
	if (i.refusals.length > 0) {
		return { kind: "refused", text: "BookStack: refused", detail: i.refusals.map((r) => r.message).join("\n") };
	}
	if (i.notSynced.length > 0) {
		return { kind: "unsyncable", text: "BookStack: not synced", detail: i.notSynced.join("\n") };
	}
	if (i.linked) return { kind: "synced", text: "BookStack: synced", detail: "This note is linked to a BookStack page." };
	return { kind: "pending", text: "BookStack: not yet synced", detail: "This note will be created in BookStack at the next sync." };
}
