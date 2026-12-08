import { describe, expect, it } from "vitest";
import { noteStatus, NoteStatusInput } from "../../src/core/note-status";

const base: NoteStatusInput = {
	rel: "Shelf/Book/Note.md",
	hasSyncFolder: true,
	targets: ["Shelf"],
	linked: false,
	refusals: [],
	notSynced: [],
	ignored: false,
};
const st = (o: Partial<NoteStatusInput>) => noteStatus({ ...base, ...o });

describe("noteStatus", () => {
	it("says where a note stands", () => {
		expect(st({ linked: true })?.kind).toBe("synced");
		expect(st({})?.kind).toBe("pending");
		expect(st({ rel: "Shelf/Book/Chapter/Note.md", linked: true })?.kind).toBe("synced");
	});

	it("explains notes that can never sync where they are", () => {
		expect(st({ rel: "Note.md" })).toMatchObject({ kind: "unsyncable", detail: expect.stringMatching(/directly in the sync folder/) });
		expect(st({ rel: "Shelf/Note.md" })).toMatchObject({ kind: "unsyncable", detail: expect.stringMatching(/inside a book/) });
		expect(st({ rel: "Shelf/B/C/D/Note.md" })?.kind).toBe("unsyncable");
		expect(st({ rel: "Other/Book/Note.md" })).toMatchObject({ kind: "unsyncable", detail: expect.stringMatching(/"Other" is not selected/) });
		expect(st({ notSynced: ["its folder is not in BookStack"] })).toMatchObject({ kind: "unsyncable" });
	});

	it("shows refusals first", () => {
		const refusal = { op: "update" as const, path: base.rel, sig: "x", message: "BookStack refused …", at: "" };
		expect(st({ linked: true, refusals: [refusal] })).toMatchObject({ kind: "refused", detail: "BookStack refused …" });
	});

	it("stays out of the way for everything that is not BookStack's business", () => {
		expect(st({ rel: "/Elsewhere/Note.md" })).toBeNull(); // outside the sync folder
		expect(st({ rel: "Shelf/Book/pic.png" })).toBeNull();
		expect(st({ ignored: true })).toBeNull();
		// vault-root syncing: ordinary vault folders/notes are not flagged
		expect(st({ hasSyncFolder: false, rel: "Daily/2026-12-09.md" })).toBeNull();
		expect(st({ hasSyncFolder: false, rel: "Inbox.md" })).toBeNull();
		expect(st({ hasSyncFolder: false, rel: "Shelf/Loose.md" })?.kind).toBe("unsyncable");
	});
});
