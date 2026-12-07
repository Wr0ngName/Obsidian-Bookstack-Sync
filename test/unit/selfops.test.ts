import { describe, expect, it } from "vitest";
import { SelfOps } from "../../src/obsidian/adapters";

describe("SelfOps", () => {
	it("matches a folder rename and all descendant events", () => {
		const s = new SelfOps();
		s.expectRename("S/Book A", "S/Book B");
		expect(s.isOwnRename("S/Book A", "S/Book B")).toBe(true);
		expect(s.isOwnRename("S/Book A/Ch/p.md", "S/Book B/Ch/p.md")).toBe(true);
		expect(s.isOwnRename("S/Book AB/p.md", "S/Book BB/p.md")).toBe(false);
		expect(s.isOwnRename("S/Book A/p.md", "S/Other/p.md")).toBe(false);
	});

	it("consumes exactly one event per single-file change", () => {
		const s = new SelfOps();
		s.expectChange("S/B/p.md");
		expect(s.isOwnChange("S/B/p.md")).toBe(true);
		// a user edit right after our write must NOT be swallowed
		expect(s.isOwnChange("S/B/p.md")).toBe(false);
	});

	it("matches trashed subtrees until expiry", () => {
		let t = 1000;
		const s = new SelfOps(() => t, 100);
		s.expectChange("S/B", true);
		expect(s.isOwnChange("S/B/p.md")).toBe(true);
		expect(s.isOwnChange("S/B")).toBe(true);
		t += 101;
		expect(s.isOwnChange("S/B/q.md")).toBe(false);
	});

	it("forgets a rename that failed", () => {
		const s = new SelfOps();
		s.expectRename("a", "b");
		s.forgetRename("a", "b");
		expect(s.isOwnRename("a", "b")).toBe(false);
	});
});
