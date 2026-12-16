import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import * as nodePath from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { wikilinkSafeFileName } from "../../src/core/engine";
import { isInsideRoot, Layout, normalizeRoot, RootedVault, rootAfterRename, SyncFolderMissingError, toEnginePath, toVaultPath } from "../../src/core/rooted-vault";
import { shelfMarkerCss } from "../../src/obsidian/shelf-marker";
import { isInTargets, normalizeSettings } from "../../src/settings";
import { FsVault } from "../support/fs-vault";

describe("normalizeRoot", () => {
	it.each([
		["", ""],
		["   ", ""],
		["/", ""],
		["BookStack", "BookStack"],
		["/BookStack/", "BookStack"],
		["Notes\\BookStack", "Notes/BookStack"],
		["Notes//BookStack/", "Notes/BookStack"],
		["My Notes/Book Stack", "My Notes/Book Stack"],
	])("%j → %j", (input, out) => {
		expect(normalizeRoot(input)).toBe(out);
	});

	it.each(["..", "a/../b", "./a", ".obsidian", "a/.hidden", "a/ b", "a /b"])("rejects %j", (input) => {
		expect(normalizeRoot(input)).toBeNull();
	});
});

describe("path mapping", () => {
	it("is the identity for the vault root", () => {
		expect(toEnginePath("", "Shelf/Book/x.md")).toBe("Shelf/Book/x.md");
		expect(toVaultPath("", "Shelf/Book/x.md")).toBe("Shelf/Book/x.md");
		expect(toVaultPath("", "/img.png")).toBe("img.png");
	});

	it("maps inside, the root itself, outside and look-alike folders", () => {
		const root = "Notes/BookStack";
		expect(toEnginePath(root, "Notes/BookStack/Shelf/x.md")).toBe("Shelf/x.md");
		expect(toEnginePath(root, "Notes/BookStack")).toBe("");
		expect(toEnginePath(root, "_attachments/a.png")).toBe("/_attachments/a.png");
		expect(toEnginePath(root, "Notes/BookStack2/x.md")).toBe("/Notes/BookStack2/x.md");
		expect(toEnginePath(root, "Notes")).toBe("/Notes");
		expect(toVaultPath(root, "Shelf/x.md")).toBe("Notes/BookStack/Shelf/x.md");
		expect(toVaultPath(root, "")).toBe("Notes/BookStack");
		expect(toVaultPath(root, "/_attachments/a.png")).toBe("_attachments/a.png");
		for (const p of ["Notes/BookStack/a/b.md", "elsewhere/c.png", "Notes/BookStack2/x"]) {
			expect(toVaultPath(root, toEnginePath(root, p))).toBe(p);
		}
		expect(isInsideRoot(root, "Notes/BookStack2/x")).toBe(false);
		expect(isInsideRoot(root, "Notes/BookStack/x")).toBe(true);
	});

	it("never treats outside paths as part of a shelf", () => {
		expect(isInTargets("/Shelf/x.md", ["Shelf"])).toBe(false);
		expect(isInTargets("Shelf/x.md", ["Shelf"])).toBe(true);
	});
});

describe("rootAfterRename", () => {
	// vault state AFTER the rename (Obsidian fires events once the vault is updated)
	const folders = (...paths: string[]) => (p: string) => paths.includes(p);

	it("follows a rename of the sync folder, from its own event or any descendant's", () => {
		const after = folders("Docs", "Docs/Shelf");
		expect(rootAfterRename("BookStack", "BookStack", "Docs", after)).toBe("Docs");
		expect(rootAfterRename("BookStack", "BookStack/Shelf", "Docs/Shelf", after)).toBe("Docs");
		expect(rootAfterRename("BookStack", "BookStack/Shelf/Book/x.md", "Docs/Shelf/Book/x.md", after)).toBe("Docs");
	});

	it("follows moving the sync folder into another folder, and renames of an ancestor", () => {
		expect(rootAfterRename("BookStack", "BookStack", "Notes/BookStack", folders("Notes", "Notes/BookStack"))).toBe(
			"Notes/BookStack",
		);
		const after = folders("Z", "Z/B");
		expect(rootAfterRename("A/B", "A", "Z", after)).toBe("Z/B");
		expect(rootAfterRename("A/B", "A/B/Shelf/x.md", "Z/B/Shelf/x.md", after)).toBe("Z/B");
		// a sibling's event alone is not evidence (it could be an unrelated move)
		expect(rootAfterRename("A/B", "A/other.md", "Z/other.md", after)).toBeNull();
	});

	it("recognises every per-file event of moving the folder into / out of other folders", () => {
		const into = folders("Notes", "Notes/BookStack", "Notes/BookStack/Shelf");
		expect(rootAfterRename("BookStack", "BookStack/Shelf/x.md", "Notes/BookStack/Shelf/x.md", into)).toBe("Notes/BookStack");
		expect(rootAfterRename("BookStack", "BookStack/Shelf", "Notes/BookStack/Shelf", into)).toBe("Notes/BookStack");
		const ancestorInto = folders("X", "X/A", "X/A/B");
		expect(rootAfterRename("A/B", "A", "X/A", ancestorInto)).toBe("X/A/B");
		expect(rootAfterRename("A/B", "A/B/S/x.md", "X/A/B/S/x.md", ancestorInto)).toBe("X/A/B");
		const outOf = folders("BookStack");
		expect(rootAfterRename("Notes/BookStack", "Notes/BookStack", "BookStack", outOf)).toBe("BookStack");
		expect(rootAfterRename("Notes/BookStack", "Notes/BookStack/S/x.md", "BookStack/S/x.md", outOf)).toBe("BookStack");
	});

	it("never moves the sync folder while it still exists", () => {
		expect(rootAfterRename("BookStack", "BookStack/a.md", "Docs/a.md", folders("BookStack", "Docs"))).toBeNull();
	});

	it("is not fooled by a single note moved to a sibling folder (same tail, root still there)", () => {
		const after = folders("A", "A/B", "A/C");
		expect(rootAfterRename("A/B", "A/B/x.md", "A/C/x.md", after)).toBeNull();
		expect(rootAfterRename("A/B", "A/other.md", "Z/other.md", folders("A", "A/B", "Z"))).toBeNull();
	});

	it("handles case-only renames and ignores look-alikes and unrelated renames", () => {
		expect(rootAfterRename("BookStack", "BookStack", "bookstack", folders("bookstack"))).toBe("bookstack");
		expect(rootAfterRename("Book", "BookStack", "X", folders("Book", "X"))).toBeNull();
		expect(rootAfterRename("BookStack", "Other/a.md", "Other/b.md", folders("BookStack", "Other"))).toBeNull();
		expect(rootAfterRename("BookStack", "BookStack/Shelf/a.md", "BookStack/Shelf/b.md", folders("BookStack"))).toBeNull();
		expect(rootAfterRename("", "a", "b", folders("b"))).toBeNull();
	});

	it("is idempotent once the setting was updated", () => {
		const after = folders("Docs");
		const root = rootAfterRename("BookStack", "BookStack", "Docs", after)!;
		expect(rootAfterRename(root, "BookStack/Shelf/x.md", "Docs/Shelf/x.md", after)).toBeNull();
	});
});

describe("RootedVault", () => {
	let dir: string;
	let fsv: FsVault;
	beforeEach(async () => {
		dir = await mkdtemp(nodePath.join(tmpdir(), "bsync-root-"));
		fsv = new FsVault(dir);
		await fsv.put("Notes/BookStack/Shelf/Book/a.md", "a");
		await fsv.put("Notes/BookStack/Shelf/Book/pic.png", "P");
		await fsv.put("pic.png", "root decoy");
		await fsv.put("Shelf/Book/outside.md", "x");
	});
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("lists and operates relative to the sync folder", async () => {
		const v = new RootedVault(fsv, "Notes/BookStack");
		expect((await v.list("Shelf")).map((e) => e.path).sort()).toEqual([
			"Shelf",
			"Shelf/Book",
			"Shelf/Book/a.md",
			"Shelf/Book/pic.png",
		]);
		expect(await v.read("Shelf/Book/a.md")).toBe("a");
		expect((await v.stat("Shelf/Book/a.md"))!.path).toBe("Shelf/Book/a.md");
		await v.rename("Shelf/Book/a.md", "Shelf/Book/b.md");
		expect(await fsv.exists("Notes/BookStack/Shelf/Book/b.md")).toBe(true);
		await v.createBinary("/_attachments/n.png", new Uint8Array([1]));
		expect(await fsv.exists("_attachments/n.png")).toBe(true);
		expect(await v.read("/Shelf/Book/outside.md")).toBe("x");
	});

	it("returns outside files as /vault/path and links by full vault path", async () => {
		const v = new RootedVault(fsv, "Notes/BookStack");
		expect(await v.attachmentPath("x.png", "Shelf/Book/a.md")).toBe("/_attachments/x.png");
		expect(await v.resolveLink("pic.png", "Shelf/Book/a.md")).toBe("Shelf/Book/pic.png"); // same folder wins
		expect(await v.resolveLink("pic.png", "Shelf/a.md")).toBe("/pic.png");
		expect(await v.fullLinkPath("Shelf/Book/pic.png")).toBe("Notes/BookStack/Shelf/Book/pic.png");
		expect(await v.fullLinkPath("/_attachments/x.png")).toBe("_attachments/x.png");
	});
});

describe("wikilinkSafeFileName", () => {
	it.each([
		["photo.png", "photo.png"],
		["plan #2 [v1].png", "plan _2 _v1_.png"],
		["a|b^c.jpg", "a_b_c.jpg"],
		["x:y?.pdf", "x_y_.pdf"],
		["noext", "noext"],
		["weird.p#g", "weird.pg"],
		[".hidden.png", "_hidden.png"],
	])("%j → %j", (input, out) => {
		expect(wikilinkSafeFileName(input)).toBe(out);
	});
});

describe("settings", () => {
	it("normalises the sync folder and falls back to the vault root when invalid", () => {
		expect(normalizeSettings({ syncRoot: "/Notes\\BookStack/" }).syncRoot).toBe("Notes/BookStack");
		expect(normalizeSettings({ syncRoot: "../x" }).syncRoot).toBe("");
		expect(normalizeSettings({}).syncRoot).toBe("");
	});
});

describe("shelves placed outside the sync folder", () => {
	// sync folder "Wiki"; shelf "Eng" placed in "Work/Teams", shelf "Home" in the vault root, "Docs" in the sync folder
	const layout = new Layout("Wiki", { Eng: "Work/Teams", Home: "" });

	it("maps each shelf's folder wherever it is, and back", () => {
		expect(layout.toEngine("Work/Teams/Eng/Book/x.md")).toBe("Eng/Book/x.md");
		expect(layout.toEngine("Work/Teams/Eng")).toBe("Eng");
		expect(layout.toEngine("Home/Book/x.md")).toBe("Home/Book/x.md");
		expect(layout.toEngine("Wiki/Docs/Book/x.md")).toBe("Docs/Book/x.md");
		expect(layout.toVault("Eng/Book/x.md")).toBe("Work/Teams/Eng/Book/x.md");
		expect(layout.toVault("Home/Book/x.md")).toBe("Home/Book/x.md");
		expect(layout.toVault("Docs/Book/x.md")).toBe("Wiki/Docs/Book/x.md");
		expect(layout.toVault("")).toBe("Wiki");
		for (const p of ["Work/Teams/Eng/B/x.md", "Home/B/y.md", "Wiki/Docs/B/z.md", "Work/other.md", "_attachments/a.png"]) {
			expect(layout.toVault(layout.toEngine(p))).toBe(p);
		}
	});

	it("anything else is outside every shelf: next to a shelf, a same-named folder elsewhere, the folder holding it", () => {
		expect(layout.toEngine("Work/Teams/notes.md")).toBe("/Work/Teams/notes.md");
		expect(layout.toEngine("Work/Teams/Engineering/x.md")).toBe("/Work/Teams/Engineering/x.md"); // prefix, not the folder
		expect(layout.toEngine("Wiki/Eng/Book/x.md")).toBe("/Wiki/Eng/Book/x.md"); // "Eng" in the sync folder is not the shelf
		expect(layout.toEngine("Other/Home/x.md")).toBe("/Other/Home/x.md");
	});

	it("a shelf folder renamed by the sync stays where it is", () => {
		const l = new Layout("Wiki", { Eng: "Work" });
		l.follow("Eng", "Engineering");
		expect(l.toVault("Engineering/B/x.md")).toBe("Work/Engineering/B/x.md");
		l.follow("Docs", "Documents"); // in the sync folder: nothing to carry
		expect(l.toVault("Documents/B/x.md")).toBe("Wiki/Documents/B/x.md");
		l.follow("Eng/B", "Eng/C"); // not a shelf folder
		expect(l.places.has("Eng/C")).toBe(false);
	});

	it("a shelf folder inside another shelf's folder is refused (the sync would not know whose notes they are)", () => {
		expect(layout.problem(["Eng", "Home", "Docs"])).toBeNull();
		expect(new Layout("", { B: "A/Book" }).problem(["A", "B"])).toMatch(/the folder of shelf "B" \(A\/Book\/B\) is inside the folder of shelf "A"/);
		expect(new Layout("", { B: "a" }).problem(["A", "B"])).toMatch(/inside the folder of shelf "A"/); // whatever the capitals
		expect(new Layout("Wiki", { B: "Wiki/A" }).problem(["A", "B"])).toMatch(/shelf "B"/);
		expect(new Layout("", { B: "AB" }).problem(["A", "B"])).toBeNull(); // "AB/B" is not inside "A"
	});

	it("before a change in a shelf placed elsewhere, its folder's location must still exist", async () => {
		const dir = await mkdtemp(nodePath.join(tmpdir(), "bsync-places-"));
		try {
			const fsv = new FsVault(dir);
			await fsv.put("Work/Eng/Book/a.md", "a");
			const v = new RootedVault(fsv, new Layout("", { Eng: "Work" }));
			await v.write("Eng/Book/a.md", "b");
			expect(await fsv.read("Work/Eng/Book/a.md")).toBe("b");
			await fsv.rename("Work", "Elsewhere");
			await expect(v.write("Eng/Book/a.md", "c")).rejects.toThrow(SyncFolderMissingError);
			await expect(v.create("Eng/Book/n.md", "n")).rejects.toThrow(/the folder "Work" \(where shelf "Eng" is\) was moved or removed/);
			expect(await fsv.exists("Work")).toBe(false); // never recreated
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("settings: a location is kept for selected shelves only, and must be a valid folder path", () => {
		const s = normalizeSettings({ syncTargets: ["Eng", "Home", "Docs"], shelfFolders: { Eng: "/Work\\Teams/", Home: "/", Gone: "X", Docs: "../x" } });
		expect(s.shelfFolders).toEqual({ Eng: "Work/Teams", Home: "" });
		// a data.json crafted with "__proto__" never changes what the object is
		const odd = normalizeSettings({ syncTargets: ["__proto__"], shelfFolders: JSON.parse('{"__proto__": "X"}') });
		expect(Object.keys(odd.shelfFolders)).toEqual([]);
		expect(Object.getPrototypeOf(odd.shelfFolders)).toBe(Object.prototype);
		expect(normalizeSettings({ syncTargets: ["A"], shelfFolders: ["A"] }).shelfFolders).toEqual({});
		expect(normalizeSettings({}).shelfFolders).toEqual({});
	});
});

describe("the mark on shelf folders in the file explorer", () => {
	it("one rule for all of them, paths quoted exactly", () => {
		expect(shelfMarkerCss([])).toBe("");
		const css = shelfMarkerCss(["Work/Eng", 'Say "hi"\\x']);
		expect(css).toContain('.nav-folder-title[data-path="Work/Eng"] .nav-folder-title-content::after,');
		expect(css).toContain('.nav-folder-title[data-path="Say \\"hi\\"\\\\x"] .nav-folder-title-content::after {');
		expect(css.match(/\{/g)).toHaveLength(1);
	});
});
