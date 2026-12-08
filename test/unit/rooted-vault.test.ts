import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import * as nodePath from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { wikilinkSafeFileName } from "../../src/core/engine";
import { isInsideRoot, normalizeRoot, RootedVault, rootAfterRename, toEnginePath, toVaultPath } from "../../src/core/rooted-vault";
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
