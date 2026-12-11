<?php
// Test-only: non-admin users with API access, one per permission profile, each with a token
// "<key>tokenid" / "<key>tokensecret". Idempotent.
use BookStack\Users\Models\Role;
use BookStack\Users\Models\User;
use BookStack\Permissions\Models\RolePermission;
use BookStack\Api\ApiToken;

$api = RolePermission::query()->where('name', 'access-api')->value('id');
$editor = Role::query()->where('display_name', 'Editor')->firstOrFail();
$viewer = Role::query()->where('display_name', 'Viewer')->firstOrFail();
$editorPerms = $editor->permissions()->pluck('name')->all();

$profiles = [
    // key => [role display name, permission names]
    'editor' => ['Editor', null],                // BookStack's default Editor role
    'viewer' => ['Viewer', null],                // BookStack's default Viewer role (read-only)
    'noshelf' => ['T No Shelf Edit', array_values(array_filter($editorPerms, fn($p) => !str_starts_with($p, 'bookshelf-update')))],
    'nodelete' => ['T No Delete', array_values(array_filter($editorPerms, fn($p) => !str_contains($p, '-delete-')))],
    'nocreate' => ['T No Create', array_values(array_filter($editorPerms, fn($p) => !str_contains($p, '-create-')))],
    // may create pages but not edit them (nor anything else)
    'noupdate' => ['T No Update', array_values(array_filter($editorPerms, fn($p) => !str_contains($p, '-update-')))],
    // may create books but neither put them on a shelf nor delete them again
    'noshelfnodelete' => ['T No Shelf No Delete', array_values(array_filter($editorPerms, fn($p) => !str_starts_with($p, 'bookshelf-update') && !str_contains($p, '-delete-')))],
    // may manage item permissions, but not "Manage roles" (so cannot list all roles) — a usual non-admin manager
    'permmanager' => ['T Permission Manager', array_values(array_unique(array_merge($editorPerms, ['restrictions-manage-all', 'restrictions-manage-own'])))],
];

foreach ($profiles as $key => [$roleName, $perms]) {
    $role = Role::query()->where('display_name', $roleName)->first();
    if (!$role) {
        $role = new Role();
        $role->forceFill(['display_name' => $roleName, 'description' => 'integration tests']);
        $role->save();
    }
    $ids = $perms === null ? $role->permissions()->pluck('role_permissions.id')->all()
        : RolePermission::query()->whereIn('name', $perms)->pluck('id')->all();
    $role->permissions()->sync(array_values(array_unique(array_merge($ids, [$api]))));
    app(\BookStack\Permissions\JointPermissionBuilder::class)->rebuildForRole($role);

    $email = "$key@test.local";
    $user = User::query()->where('email', $email)->first();
    if (!$user) {
        $user = new User();
        $user->forceFill(['name' => "T $key", 'slug' => "t-$key", 'email' => $email, 'password' => bcrypt("{$key}password"), 'email_confirmed' => true]);
        $user->save();
    }
    $user->roles()->sync([$role->id]);

    ApiToken::query()->where('token_id', "{$key}tokenid")->delete();
    $t = new ApiToken();
    $t->user_id = $user->id; $t->name = "tests-$key"; $t->token_id = "{$key}tokenid";
    $t->secret = \Illuminate\Support\Facades\Hash::make("{$key}tokensecret"); $t->expires_at = '2099-12-31'; $t->save();
}
echo "ROLES_READY\n";
