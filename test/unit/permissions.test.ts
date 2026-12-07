import { describe, expect, it } from "vitest";
import type { ApiContentPermissions } from "../../src/core/bookstack-api";
import { actionsFor, PermissionsForm } from "../../src/core/permissions";

const ROLES = [
	{ id: 1, display_name: "Admin", system_name: "admin" },
	{ id: 2, display_name: "Editor", system_name: "" },
	{ id: 3, display_name: "Viewer", system_name: "" },
	{ id: 4, display_name: "Public", system_name: "public" },
];

const inheriting: ApiContentPermissions = {
	owner: { id: 1, name: "Admin" },
	role_permissions: [],
	fallback_permissions: { inheriting: true, view: null, create: null, update: null, delete: null },
};

const custom: ApiContentPermissions = {
	owner: { id: 1, name: "Admin" },
	role_permissions: [{ role_id: 2, view: true, create: false, update: true, delete: false, role: { id: 2, display_name: "Editor" } }],
	fallback_permissions: { inheriting: false, view: true, create: false, update: false, delete: false },
};

describe("PermissionsForm", () => {
	it("loads and round-trips an unchanged item without being dirty", () => {
		const f = new PermissionsForm("page", custom, ROLES);
		expect(f.dirty).toBe(false);
		expect(f.toPayload()).toEqual({
			fallback_permissions: { inheriting: false, view: true, create: false, update: false, delete: false },
			role_permissions: [{ role_id: 2, view: true, create: false, update: true, delete: false }],
		});
	});

	it("sends only `inheriting` when everyone else inherits", () => {
		const f = new PermissionsForm("book", inheriting, ROLES);
		expect(f.toPayload()).toEqual({ fallback_permissions: { inheriting: true }, role_permissions: [] });
	});

	it("restricts an item: stop inheriting, viewers lose access, editors may edit", () => {
		const f = new PermissionsForm("book", inheriting, ROLES);
		f.setInheriting(false);
		f.setFallback("view", true);
		f.addRole(ROLES[2]); // Viewer, starts from "everyone else"
		f.setRole(3, "view", false);
		f.addRole(ROLES[1]); // Editor
		f.setRole(2, "update", true);
		expect(f.dirty).toBe(true);
		expect(f.toPayload()).toEqual({
			fallback_permissions: { inheriting: false, view: true, create: false, update: false, delete: false },
			role_permissions: [
				{ role_id: 2, view: true, create: false, update: true, delete: false },
				{ role_id: 3, view: false, create: false, update: false, delete: false },
			],
		});
	});

	it("keeps flags coherent: edit implies view, no view means nothing", () => {
		const f = new PermissionsForm("chapter", inheriting, ROLES);
		f.addRole(ROLES[2]);
		f.setRole(3, "delete", true);
		expect(f.roles[0]).toMatchObject({ view: true, delete: true });
		f.setRole(3, "view", false);
		expect(f.roles[0]).toMatchObject({ view: false, create: false, update: false, delete: false });
	});

	it("never offers the admin role or roles already listed, and has no 'create' on pages", () => {
		const f = new PermissionsForm("page", custom, ROLES);
		expect(f.addableRoles().map((r) => r.display_name)).toEqual(["Public", "Viewer"]);
		expect(actionsFor("page")).toEqual(["view", "update", "delete"]);
		f.addRole(ROLES[2]);
		f.setRole(3, "create", true);
		expect(f.toPayload().role_permissions.find((r) => r.role_id === 3)!.create).toBe(false);
	});

	it("works without the role list (token may not list roles)", () => {
		const f = new PermissionsForm("page", custom, null);
		expect(f.roles.map((r) => r.name)).toEqual(["Editor"]);
		expect(f.addableRoles()).toEqual([]);
		f.removeRole(2);
		expect(f.toPayload().role_permissions).toEqual([]);
	});
});
