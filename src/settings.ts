/** Plugin settings (pure module: no Obsidian imports, unit-tested). */
import type { LogLevel } from "./core/logger";
import { normalizeRoot } from "./core/rooted-vault";

export type SyncMode = "live" | "manual";
export type SyncDirection = "none" | "pull" | "push" | "both";
export type ConflictPolicy = "ask" | "local" | "remote" | "skip";

export interface BookStackSyncSettings {
	baseUrl: string;
	apiTokenId: string;
	/**
	 * Name of the API token secret in Obsidian's secret storage (per device, outside the vault).
	 * The secret itself is never written to the plugin's data.json.
	 */
	apiTokenSecretName: string;
	syncMode: SyncMode;
	syncDirection: SyncDirection;
	hasRunBefore: boolean;
	logLevel: LogLevel;
	/** Top-level vault folders mirrored as BookStack shelves. */
	syncTargets: string[];
	conflictPolicy: ConflictPolicy;
	/** Live mode: full sync interval (catches remote changes). */
	pullIntervalSec: number;
	/** Live mode: delay after the last local edit before syncing. */
	debounceSec: number;
	/** Ask for confirmation when one sync would delete more items than this. */
	deletionGuard: number;
	/** File/folder names never synced (`*`/`?` wildcards). */
	ignorePatterns: string[];
	/** Largest image/attachment downloaded from BookStack, in MB (0 = never download). */
	maxDownloadMB: number;
	/** Vault folder whose subfolders are the shelves ("" = vault root). */
	syncRoot: string;
	/**
	 * Shelves placed outside the sync folder: shelf name → the vault folder its shelf folder is in
	 * ("" = vault root). Optional: a shelf not listed is in the sync folder.
	 */
	shelfFolders: Record<string, string>;
	/** Set when the sync folder was changed by hand: the next sync confirms every deletion. */
	confirmNextDeletions: boolean;
	/** Write `bookstack: page/<id>` into each synced note (recovery anchor; off by default). */
	idProperty: boolean;
}

export const DEFAULT_SETTINGS: BookStackSyncSettings = {
	baseUrl: "",
	apiTokenId: "",
	apiTokenSecretName: "",
	syncMode: "manual",
	syncDirection: "none",
	hasRunBefore: false,
	logLevel: "error",
	syncTargets: [],
	conflictPolicy: "ask",
	pullIntervalSec: 120,
	debounceSec: 5,
	deletionGuard: 10,
	ignorePatterns: ["*.excalidraw.md"],
	maxDownloadMB: 20,
	syncRoot: "",
	shelfFolders: {},
	confirmNextDeletions: false,
	idProperty: false,
};

export const LIMITS = {
	pullIntervalSec: { min: 15, max: 86400 },
	debounceSec: { min: 1, max: 600 },
	deletionGuard: { min: 0, max: 100000 },
	maxDownloadMB: { min: 0, max: 2048 },
};

function oneOf<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
	return typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
	const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
	if (!Number.isFinite(n)) return fallback;
	return Math.min(max, Math.max(min, Math.round(n)));
}

/** Validate/repair settings loaded from disk (including v1 data). */
export function normalizeSettings(raw: unknown): BookStackSyncSettings {
	const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
	const d = DEFAULT_SETTINGS;
	let direction = r.syncDirection;
	// v1 first-run modal stored "nothing" for "None" — which v1 then treated as push-capable.
	if (direction === "nothing") direction = "none";
	const targets = Array.isArray(r.syncTargets)
		? Array.from(
				new Set(
					r.syncTargets
						.filter((t): t is string => typeof t === "string")
						.map((t) => t.replace(/^\/+|\/+$/g, "").trim())
						.filter((t) => t !== "" && !t.includes("/")),
				),
			)
		: [];
	return {
		baseUrl: typeof r.baseUrl === "string" ? r.baseUrl.trim() : d.baseUrl,
		apiTokenId: typeof r.apiTokenId === "string" ? r.apiTokenId.trim() : d.apiTokenId,
		apiTokenSecretName: typeof r.apiTokenSecretName === "string" ? r.apiTokenSecretName.trim() : d.apiTokenSecretName,
		syncMode: oneOf(r.syncMode, ["live", "manual"] as const, d.syncMode),
		syncDirection: oneOf(direction, ["none", "pull", "push", "both"] as const, d.syncDirection),
		hasRunBefore: r.hasRunBefore === true,
		logLevel: oneOf(r.logLevel, ["error", "warn", "info", "debug"] as const, d.logLevel),
		syncTargets: targets,
		conflictPolicy: oneOf(r.conflictPolicy, ["ask", "local", "remote", "skip"] as const, d.conflictPolicy),
		pullIntervalSec: clampInt(r.pullIntervalSec, LIMITS.pullIntervalSec.min, LIMITS.pullIntervalSec.max, d.pullIntervalSec),
		debounceSec: clampInt(r.debounceSec, LIMITS.debounceSec.min, LIMITS.debounceSec.max, d.debounceSec),
		deletionGuard: clampInt(r.deletionGuard, LIMITS.deletionGuard.min, LIMITS.deletionGuard.max, d.deletionGuard),
		ignorePatterns: Array.isArray(r.ignorePatterns)
			? Array.from(
					new Set(
						r.ignorePatterns
							.filter((x): x is string => typeof x === "string")
							.map((x) => x.trim())
							.filter((x) => x !== "" && !x.includes("/")),
					),
				)
			: [...d.ignorePatterns],
		maxDownloadMB: clampInt(r.maxDownloadMB, LIMITS.maxDownloadMB.min, LIMITS.maxDownloadMB.max, d.maxDownloadMB),
		syncRoot: (typeof r.syncRoot === "string" ? normalizeRoot(r.syncRoot) : null) ?? d.syncRoot,
		shelfFolders: shelfFolders(r.shelfFolders, targets),
		confirmNextDeletions: r.confirmNextDeletions === true,
		idProperty: r.idProperty === true,
	};
}

/** Locations of selected shelves only (unselecting a shelf forgets where it was). */
function shelfFolders(v: unknown, targets: string[]): Record<string, string> {
	const out: Record<string, string> = {};
	if (!v || typeof v !== "object" || Array.isArray(v)) return out;
	for (const [shelf, folder] of Object.entries(v as Record<string, unknown>)) {
		const norm = typeof folder === "string" ? normalizeRoot(folder) : null;
		if (norm !== null && targets.includes(shelf) && shelf !== "__proto__") out[shelf] = norm;
	}
	return out;
}

/** `path` is an engine path (starts with the shelf's name); a leading "/" marks a path outside every shelf. */
export function isInTargets(path: string, targets: string[]): boolean {
	if (path.startsWith("/")) return false;
	const top = path.split("/")[0];
	return top !== "" && targets.includes(top);
}

/**
 * The API token secret as earlier versions stored it: in plain text in data.json (synced with
 * the vault). It is moved into Obsidian's secret storage on load; "" when there is none.
 */
export function legacyTokenSecret(raw: unknown): string {
	const v = (raw as { apiTokenSecret?: unknown } | null)?.apiTokenSecret;
	return typeof v === "string" ? v.trim() : "";
}
