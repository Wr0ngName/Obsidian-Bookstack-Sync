/**
 * Editable model of a BookStack item's permissions (what the permissions dialog shows).
 * Pure: loaded from / saved to the content-permissions API by the caller.
 */
import type {
	ApiContentPermissions,
	ApiPermissionFlags,
	ApiPermissionsUpdate,
	ApiRole,
	PermissionTarget,
} from "./bookstack-api";

export type Action = keyof ApiPermissionFlags;
export const ACTIONS: Action[] = ["view", "create", "update", "delete"];

/** BookStack has no "create" permission on pages (nothing can be created inside a page). */
export function actionsFor(type: PermissionTarget): Action[] {
	return type === "page" ? ["view", "update", "delete"] : ACTIONS;
}

export interface RoleRow extends ApiPermissionFlags {
	roleId: number;
	name: string;
}

const NONE: ApiPermissionFlags = { view: false, create: false, update: false, delete: false };

export class PermissionsForm {
	inheriting: boolean;
	/** "Everyone else": applies to roles without their own row (when not inheriting). */
	fallback: ApiPermissionFlags;
	roles: RoleRow[];
	readonly owner: string;
	private readonly initial: string;

	constructor(
		readonly type: PermissionTarget,
		data: ApiContentPermissions,
		/** All roles, when the token may list them; otherwise only those already configured. */
		readonly availableRoles: ApiRole[] | null,
	) {
		const f = data.fallback_permissions;
		this.inheriting = f.inheriting;
		this.fallback = {
			view: f.view === true,
			create: f.create === true,
			update: f.update === true,
			delete: f.delete === true,
		};
		this.roles = data.role_permissions
			.map((r) => ({
				roleId: r.role_id,
				name: r.role?.display_name ?? availableRoles?.find((a) => a.id === r.role_id)?.display_name ?? `Role #${r.role_id}`,
				view: r.view,
				create: r.create,
				update: r.update,
				delete: r.delete,
			}))
			.sort((a, b) => a.name.localeCompare(b.name));
		this.owner = data.owner?.name ?? "";
		this.initial = JSON.stringify(this.toPayload());
	}

	get dirty(): boolean {
		return JSON.stringify(this.toPayload()) !== this.initial;
	}

	/** Roles that can still be given their own row (admins always have full access). */
	addableRoles(): ApiRole[] {
		if (!this.availableRoles) return [];
		const used = new Set(this.roles.map((r) => r.roleId));
		return this.availableRoles
			.filter((r) => r.system_name !== "admin" && !used.has(r.id))
			.sort((a, b) => a.display_name.localeCompare(b.display_name));
	}

	setInheriting(v: boolean): void {
		this.inheriting = v;
	}

	setFallback(action: Action, v: boolean): void {
		this.fallback = withImplied({ ...this.fallback, [action]: v }, action, v);
	}

	addRole(role: ApiRole): void {
		if (this.roles.some((r) => r.roleId === role.id)) return;
		// start from what that role effectively had through "everyone else"
		this.roles.push({ roleId: role.id, name: role.display_name, ...this.fallback });
		this.roles.sort((a, b) => a.name.localeCompare(b.name));
	}

	removeRole(roleId: number): void {
		this.roles = this.roles.filter((r) => r.roleId !== roleId);
	}

	setRole(roleId: number, action: Action, v: boolean): void {
		const r = this.roles.find((x) => x.roleId === roleId);
		if (!r) return;
		Object.assign(r, withImplied(r, action, v));
	}

	toPayload(): ApiPermissionsUpdate {
		const allowed = actionsFor(this.type);
		const clean = (f: ApiPermissionFlags): ApiPermissionFlags => ({
			view: f.view,
			create: allowed.includes("create") ? f.create : false,
			update: f.update,
			delete: f.delete,
		});
		return {
			fallback_permissions: this.inheriting ? { inheriting: true } : { inheriting: false, ...clean(this.fallback) },
			role_permissions: this.roles.map((r) => ({ role_id: r.roleId, ...clean(r) })),
		};
	}
}

/** Any write action implies view; removing view removes everything. */
function withImplied(f: ApiPermissionFlags, action: Action, v: boolean): ApiPermissionFlags {
	if (action === "view" && !v) return { ...NONE };
	if (action !== "view" && v) return { ...f, [action]: true, view: true };
	return { ...f, [action]: v };
}
