/**
 * Everyday actions in a real Obsidian with the tokens of users who may NOT do everything
 * (BookStack roles from docker/bootstrap-roles.php): what is allowed happens, what is refused
 * is reported and not retried by automatic syncs, nothing is lost, nothing is asked that is no
 * question — and Obsidian's own link updates never become conflicts.
 */
import { browser, expect } from "@wdio/globals";
import { BOOKSTACK_LINK, createPage, getPage, listPages, seed, updatePage, wipe } from "../support/bookstack";
import { backgroundSync, create, modalText, modify, read, rename, setSetting, syncNow, until } from "../support/obsidian";

type AnyApp = any;
type Role = "editor" | "viewer" | "nodelete" | "noupdate";
const CAN: Record<Role, { update: boolean; delete: boolean }> = {
	editor: { update: true, delete: true },
	viewer: { update: false, delete: false },
	nodelete: { update: true, delete: false },
	noupdate: { update: false, delete: true },
};

const useToken = (id: string, secret: string) =>
	browser.executeObsidian(
		async ({ app }, i, s) => {
			const p = (app as AnyApp).plugins.plugins["bookstack-sync"];
			(app as AnyApp).secretStorage.setSecret(p.settings.apiTokenSecretName, s);
			p.settings.apiTokenId = i;
			await p.saveSettings();
		},
		id,
		secret,
	);
const report = () =>
	browser.executeObsidian(({ app }) => {
		const r = (app as AnyApp).plugins.plugins["bookstack-sync"].lastReport;
		return r as { errors: unknown[]; refused: { op: string; held?: boolean }[]; pushed: number; pulled: number; createdLocal: number; createdRemote: number };
	});

for (const role of Object.keys(CAN) as Role[]) {
	const can = CAN[role];
	// a read-only user syncs in Pull only (the guest use case); the others both ways
	const direction = role === "viewer" ? "pull" : "both";

	describe(`as ${role} (${direction}), real Obsidian`, () => {
		let ids: Awaited<ReturnType<typeof seed>>;
		before(async () => {
			await wipe();
			ids = await seed();
			// this user starts from an empty vault and fresh sync data (the previous user's notes removed)
			await browser.executeObsidian(async ({ app }) => {
				const p = (app as AnyApp).plugins.plugins["bookstack-sync"];
				await p.resetState();
				for (const f of app.vault.getRoot().children.map((c) => c.path)) {
					if (f === "Shelf" || f.startsWith("Outside ")) await app.vault.adapter.rmdir(f, true);
				}
			});
			await browser.pause(500);
			await useToken(`${role}tokenid`, `${role}tokensecret`);
			await setSetting("syncDirection", direction);
			await syncNow();
			expect((await report()).errors).toEqual([]);
		});
		after(async () => {
			await setSetting("syncDirection", "both");
			await useToken("integrationtesttokenid", "integrationtesttokensecret");
		});

		it("an edit in Obsidian: sent if allowed, else refused, kept, and not retried by automatic syncs", async () => {
			await modify("Shelf/Book A/Intro.md", "Edited by " + role + "\n");
			await syncNow();
			const r = await report();
			expect(r.errors).toEqual([]);
			const remote = (await getPage(ids.intro.id)).markdown;
			if (direction === "pull") {
				expect(remote).toBe("# Hello\n\nSome **text**.");
				expect(r.refused).toEqual([]); // pull only never tries
			} else if (can.update) {
				expect(remote).toBe("Edited by " + role);
			} else {
				expect(r.refused.map((x) => x.op)).toContain("update");
				expect(remote).toBe("# Hello\n\nSome **text**.");
				await backgroundSync();
				expect((await report()).refused.every((x) => x.held)).toBe(true);
			}
			expect(await read("Shelf/Book A/Intro.md")).toContain("Edited by " + role); // never lost
			expect(await modalText()).toBe("");
		});

		it("a page renamed in BookStack while a page linking to it was edited there: Obsidian's link update is no question", async () => {
			const book = ids.book.id;
			const target = await createPage({ book_id: book }, "Link target ü & (1)", "Target");
			const linker = await createPage({ book_id: book }, "Zed linker", `See [x](${BOOKSTACK_LINK}/link/${target.id}) here.`);
			await browser.executeObsidian(({ app }) => (app.vault as AnyApp).setConfig("alwaysUpdateLinks", true));
			await syncNow();
			await updatePage(target.id, { name: "Renamed target ü & (2)" });
			await updatePage(linker.id, { markdown: `See [x](${BOOKSTACK_LINK}/link/${target.id}) here, edited in BookStack.` });
			await backgroundSync();
			await browser.pause(500);
			expect(await modalText()).toBe("");
			expect((await report()).errors).toEqual([]);
			expect(await read("Shelf/Book A/Zed linker.md")).toMatch(/ here, edited in BookStack\.\n$/);
			await until(
				async () =>
					(await browser.executeObsidian(({ app }) => Object.keys(app.metadataCache.resolvedLinks["Shelf/Book A/Zed linker.md"] ?? {}))).includes(
						"Shelf/Book A/Renamed target ü & (2).md",
					),
				"Obsidian resolves the link to the renamed note",
			);
		});

		it("a note renamed in Obsidian: renamed in BookStack if allowed, else refused; the note keeps its new name", async () => {
			const page = await createPage({ book_id: ids.book.id }, "Q: Why? ü", "Answer");
			await syncNow();
			await rename("Shelf/Book A/Q_ Why_ ü.md", "Shelf/Book A/Q_ Why not_ ü.md");
			await syncNow();
			expect((await report()).errors).toEqual([]);
			const name = (await getPage(page.id)).name;
			expect(name).toBe(direction !== "pull" && can.update ? "Q: Why not? ü" : "Q: Why? ü");
			expect(await read("Shelf/Book A/Q_ Why not_ ü.md")).toBe("Answer\n");
			expect(await modalText()).toBe("");
		});

		it("a note moved out of the synced shelves: its page leaves BookStack if allowed; the note is never touched", async () => {
			const page = await createPage({ book_id: ids.book.id }, "Leaving & ü", "Leaving text");
			await syncNow();
			await create(`Outside ${role}/Readme.md`, "x\n");
			await rename("Shelf/Book A/Leaving & ü.md", `Outside ${role}/Leaving & ü.md`);
			await syncNow();
			const r = await report();
			expect(r.errors).toEqual([]);
			const there = (await listPages()).some((p) => p.id === page.id);
			expect(there).toBe(!(direction !== "pull" && can.delete));
			if (direction !== "pull" && !can.delete) expect(r.refused.map((x) => x.op)).toContain("delete");
			expect(await read(`Outside ${role}/Leaving & ü.md`)).toBe("Leaving text\n");
			await syncNow();
			expect((await report()).errors).toEqual([]);
			expect(await modalText()).toBe("");
		});
	});
}
