/**
 * Shelves placed outside the sync folder (setting "Location"), against the real BookStack: the
 * sync folder is "Wiki", shelf "Home" is in it, shelf "Team" is placed in "Work/Projects".
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { changes, Ctx, makeClient, makeCtx, seedRemote, waitForBookStack, wipeBookStack } from "../support/harness";

const TEAM = "Work/Projects/Team";
let ctx: Ctx;
let team: Awaited<ReturnType<typeof seedRemote>>;
let homeBook: { id: number };
let recipes: { id: number };

beforeAll(async () => {
	await waitForBookStack();
});
beforeEach(async () => {
	await wipeBookStack(makeClient());
	ctx = await makeCtx(["Team", "Home"], { root: "Wiki" });
	ctx.places = { Team: "Work/Projects" };
	await ctx.vault.put("Wiki/.keep", ""); // the sync folder and the location exist
	await ctx.vault.put("Work/Projects/.keep", "");
	team = await seedRemote(ctx.api, "Team");
	const home = await ctx.api.createShelf("Home");
	homeBook = await ctx.api.createBook("Home book");
	await ctx.api.setShelfBooks(home.id, [homeBook.id]);
	recipes = await ctx.api.createPage({ book_id: homeBook.id }, "Recipes", "Pancakes", []);
	const r = await ctx.sync();
	expect(r.errors).toEqual([]);
});
afterEach(async () => {
	await ctx.cleanup();
});

describe("shelves in different places", () => {
	it("each shelf is pulled into its own folder, wherever it is; nothing else is touched", async () => {
		expect(await ctx.vault.read(`${TEAM}/Book A/Intro.md`)).toContain("Some **text**.");
		expect(await ctx.vault.read(`${TEAM}/Book A/Chapter 1/Details.md`)).toContain("Chapter page body");
		expect(await ctx.vault.read("Wiki/Home/Home book/Recipes.md")).toContain("Pancakes");
		expect(await ctx.vault.exists("Wiki/Team")).toBe(false);
		expect(await ctx.vault.exists("Team")).toBe(false);
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("a note written in a shelf placed elsewhere becomes a page of its book; an edit is sent", async () => {
		await ctx.vault.put(`${TEAM}/Book A/New.md`, "Written in Work\n");
		let r = await ctx.sync();
		expect(r.errors).toEqual([]);
		const page = (await ctx.api.listPages()).find((p) => p.name === "New")!;
		expect(page.book_id).toBe(team.book.id);
		await ctx.vault.put(`${TEAM}/Book A/New.md`, "Edited in Work\n");
		r = await ctx.sync();
		expect(r.pushed).toBe(1);
		expect((await ctx.api.getPageContent(page.id)).markdown).toContain("Edited in Work");
	});

	it("a note moved from one shelf to another in a different place: the same page moves book", async () => {
		await ctx.vault.rename(`${TEAM}/Book A/Intro.md`, "Wiki/Home/Home book/Intro.md");
		ctx.hint("Team/Book A/Intro.md", "Home/Home book/Intro.md");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.deletedRemote).toBe(0);
		expect((await ctx.api.getPage(team.p1.id)).book_id).toBe(homeBook.id);
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("links between shelves in different places lead to the page in BookStack, and come back unchanged", async () => {
		const text = "See [[Intro]] and [[Details|the details]].\n";
		await ctx.vault.put("Wiki/Home/Home book/Recipes.md", text);
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		const md = (await ctx.api.getPageContent(recipes.id)).markdown;
		expect(md).toContain(`/link/${team.p1.id})`);
		expect(md).toContain(`[the details](`);
		expect(md).toContain(`/link/${team.p2.id})`);
		expect(changes(await ctx.sync())).toBe(0);
		expect(await ctx.vault.read("Wiki/Home/Home book/Recipes.md")).toBe(text);
	});

	it("a shelf placed elsewhere renamed in BookStack: its folder is renamed where it is", async () => {
		await ctx.api.renameShelf(team.shelf.id, "Team two");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(ctx.targets).toEqual(["Team two", "Home"]);
		expect(ctx.places).toEqual({ "Team two": "Work/Projects" });
		expect(await ctx.vault.read("Work/Projects/Team two/Book A/Intro.md")).toContain("Some **text**.");
		expect(await ctx.vault.exists(TEAM)).toBe(false);
		expect(await ctx.vault.exists("Wiki/Team two")).toBe(false);
		expect((await ctx.api.listPages()).map((p) => p.id).sort()).toEqual([team.p1.id, team.p2.id, recipes.id].sort());
		expect(changes(await ctx.sync())).toBe(0);
	});

	it('a folder in the sync folder named like a shelf placed elsewhere ("Wiki/Team") is not that shelf: never synced, never deleted', async () => {
		await ctx.vault.put("Wiki/Team/Book A/Other.md", "Not the Team shelf\n");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(changes(r)).toBe(0);
		expect((await ctx.api.listPages()).some((p) => p.name === "Other")).toBe(false);
		expect(await ctx.vault.read("Wiki/Team/Book A/Other.md")).toBe("Not the Team shelf\n");
	});

	it("a book created in BookStack on a shelf placed elsewhere is pulled into that shelf's folder", async () => {
		const book = await ctx.api.createBook("Book B");
		await ctx.api.setShelfBooks(team.shelf.id, [team.book.id, book.id]);
		await ctx.api.createPage({ book_id: book.id }, "Plan", "The plan", []);
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(await ctx.vault.read(`${TEAM}/Book B/Plan.md`)).toContain("The plan");
	});
});
