/** File-system abstraction used by the sync engine (Obsidian vault or Node fs in tests). */
export interface VaultEntry {
	/** Vault-relative, '/'-separated path. */
	path: string;
	kind: "file" | "folder";
	/** Modification time in ms (0 for folders if unknown). */
	mtime: number;
}

export interface VaultAdapter {
	/** All entries under the top-level folder `root`, including `root` itself. Empty if it does not exist. */
	list(root: string): Promise<VaultEntry[]>;
	stat(path: string): Promise<VaultEntry | null>;
	read(path: string): Promise<string>;
	/** Overwrite an existing file. */
	write(path: string, content: string): Promise<void>;
	/** Create a new file; fails if it exists. Parent folder exists. */
	create(path: string, content: string): Promise<void>;
	/** Create a folder (no-op if it exists). Parent folder exists. */
	mkdir(path: string): Promise<void>;
	/** Rename/move a file or folder. Target parent exists, target does not. */
	rename(from: string, to: string): Promise<void>;
	/** Move to the (recoverable) trash. */
	trash(path: string): Promise<void>;
}
