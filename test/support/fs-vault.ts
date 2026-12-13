import { promises as fs } from "fs";
import * as nodePath from "path";
import { resolveLinkAmong, VaultAdapter, VaultEntry } from "../../src/core/vault";

/** VaultAdapter over a real directory; trash goes to <root>/.trash like Obsidian's "vault trash". */
export class FsVault implements VaultAdapter {
	constructor(public readonly root: string) {}

	private abs(p: string): string {
		return nodePath.join(this.root, ...p.split("/"));
	}

	async list(top: string): Promise<VaultEntry[]> {
		const out: VaultEntry[] = [];
		const walk = async (rel: string) => {
			let st;
			try {
				st = await fs.stat(this.abs(rel));
			} catch {
				return;
			}
			if (st.isDirectory()) {
				out.push({ path: rel, kind: "folder", mtime: st.mtimeMs });
				for (const name of await fs.readdir(this.abs(rel))) await walk(`${rel}/${name}`);
			} else {
				out.push({ path: rel, kind: "file", mtime: st.mtimeMs });
			}
		};
		await walk(top);
		return out;
	}
	async stat(p: string): Promise<VaultEntry | null> {
		try {
			const st = await fs.stat(this.abs(p));
			return { path: p, kind: st.isDirectory() ? "folder" : "file", mtime: st.mtimeMs };
		} catch {
			return null;
		}
	}
	read(p: string): Promise<string> {
		return fs.readFile(this.abs(p), "utf8");
	}
	async write(p: string, content: string): Promise<void> {
		await fs.writeFile(this.abs(p), content, "utf8");
	}
	/** test hook: called between reading and writing in replace() (simulates an edit saved meanwhile) */
	beforeReplace?: (p: string) => Promise<void>;
	async replace(p: string, expected: string, content: string): Promise<boolean> {
		if (this.beforeReplace) await this.beforeReplace(p);
		if ((await fs.readFile(this.abs(p), "utf8")) !== expected) return false;
		await fs.writeFile(this.abs(p), content, "utf8");
		return true;
	}
	async create(p: string, content: string): Promise<void> {
		await fs.writeFile(this.abs(p), content, { encoding: "utf8", flag: "wx" });
	}
	async mkdir(p: string): Promise<void> {
		await fs.mkdir(this.abs(p), { recursive: true });
	}
	/**
	 * Behave like Obsidian with "Automatically update internal links" on: renaming a note rewrites
	 * the [[wikilinks]] to it in every note ([[Old]], [[Old|alias]], [[Old#heading]]).
	 */
	updateLinksOnRename = false;

	async rename(from: string, to: string): Promise<void> {
		if (await this.stat(to)) throw new Error(`Destination exists: ${to}`);
		await fs.rename(this.abs(from), this.abs(to));
		if (!this.updateLinksOnRename || !/\.md$/i.test(from)) return;
		const stem = (p: string) => (p.split("/").pop() ?? p).replace(/\.md$/i, "");
		const [oldName, newName] = [stem(from), stem(to)];
		if (oldName === newName) return;
		const escRe = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const wiki = new RegExp(`\\[\\[${escRe(oldName)}(?=[\\]|#])`, "g");
		// markdown links: ](<Old.md…>) and ](Old%20name.md…)
		const angle = new RegExp(`\\]\\(<${escRe(oldName)}\\.md`, "g");
		const enc = (x: string) => encodeURI(x).replace(/\(/g, "%28").replace(/\)/g, "%29");
		const plain = new RegExp(`\\]\\(${escRe(enc(oldName))}\\.md`, "g");
		for (const f of await this.tree()) {
			if (!f.endsWith(".md")) continue;
			const text = await this.read(f);
			const next = text
				.replace(wiki, `[[${newName}`)
				.replace(angle, `](<${newName}.md`)
				.replace(plain, `](${enc(newName)}.md`);
			if (next !== text) await this.write(f, next);
		}
	}
	async trash(p: string): Promise<void> {
		const dest = nodePath.join(this.root, ".trash", `${Date.now()}-${p.replace(/\//g, "__")}`);
		await fs.mkdir(nodePath.dirname(dest), { recursive: true });
		await fs.rename(this.abs(p), dest);
	}

	async readBinary(p: string): Promise<Uint8Array> {
		return new Uint8Array(await fs.readFile(this.abs(p)));
	}
	/** Attachment folder used by attachmentPath() (Obsidian's "In the folder specified below"). */
	attachmentFolder = "_attachments";

	async createBinary(p: string, data: Uint8Array): Promise<void> {
		await fs.mkdir(nodePath.dirname(this.abs(p)), { recursive: true });
		await fs.writeFile(this.abs(p), data, { flag: "wx" });
	}
	async attachmentPath(filename: string, notePath: string): Promise<string> {
		const dot = filename.lastIndexOf(".");
		const stem = dot > 0 ? filename.slice(0, dot) : filename;
		const ext = dot > 0 ? filename.slice(dot) : "";
		// "./sub" = Obsidian's "In subfolder under current folder"
		const noteDir = notePath.includes("/") ? notePath.slice(0, notePath.lastIndexOf("/")) : "";
		const folder = this.attachmentFolder.startsWith("./")
			? [noteDir, this.attachmentFolder.slice(2)].filter(Boolean).join("/")
			: this.attachmentFolder;
		for (let i = 0; ; i++) {
			const p = `${folder}/${i === 0 ? stem : `${stem} ${i}`}${ext}`;
			if (!(await this.stat(p))) return p;
		}
	}
	async fullLinkPath(path: string): Promise<string> {
		return path;
	}
	async resolveLink(linkpath: string, fromPath: string): Promise<string | null> {
		const files = (await this.tree()).filter((f) => !f.endsWith("/"));
		return resolveLinkAmong(linkpath, fromPath, files);
	}
	/** Like Obsidian's defaults: wikilinks, "shortest path when possible" (the name if unique). */
	async noteLink(path: string, _fromPath: string, subpath: string, alias: string): Promise<string> {
		const name = (path.split("/").pop() ?? path).toLowerCase();
		const same = (await this.tree()).filter((f) => (f.split("/").pop() ?? f).toLowerCase() === name);
		const text = (same.length <= 1 ? (path.split("/").pop() ?? path) : path).replace(/\.md$/i, "");
		if (/[#|^[\]]/.test(text)) {
			// such names cannot be wikilinks: Obsidian writes a markdown link
			return `[${alias || text}](<${text}.md${subpath}>)`;
		}
		return `[[${text}${subpath}${alias ? `|${alias}` : ""}]]`;
	}

	// ---- test helpers (bypass the engine, like a user editing files)
	async put(p: string, content: string | Uint8Array): Promise<void> {
		await fs.mkdir(nodePath.dirname(this.abs(p)), { recursive: true });
		await fs.writeFile(this.abs(p), content);
		// make sure mtime differs from any recorded baseline
		const t = new Date(Date.now() + Math.floor(Math.random() * 1000) + 1000);
		await fs.utimes(this.abs(p), t, t);
	}
	async rm(p: string): Promise<void> {
		await fs.rm(this.abs(p), { recursive: true, force: true });
	}
	async exists(p: string): Promise<boolean> {
		return (await this.stat(p)) !== null;
	}
	async tree(): Promise<string[]> {
		const out: string[] = [];
		const walk = async (rel: string) => {
			for (const name of await fs.readdir(this.abs(rel || "."))) {
				if (name === ".trash") continue;
				const child = rel ? `${rel}/${name}` : name;
				const st = await fs.stat(this.abs(child));
				out.push(st.isDirectory() ? child + "/" : child);
				if (st.isDirectory()) await walk(child);
			}
		};
		await walk("");
		return out.sort();
	}
}
