<?php
// Creates (idempotently) a fixed API token for the default admin user of a
// throw-away BookStack instance. Run with:
//   php /app/www/artisan tinker docker/bootstrap-token.php   (inside container)
// or pipe it through `php artisan tinker`.
$tokenId = getenv('BS_TOKEN_ID') ?: 'integrationtesttokenid';
$secret  = getenv('BS_TOKEN_SECRET') ?: 'integrationtesttokensecret';

$user = \BookStack\Users\Models\User::query()->where('email', 'admin@admin.com')->firstOrFail();
\BookStack\Api\ApiToken::query()->where('token_id', $tokenId)->delete();
$t = new \BookStack\Api\ApiToken();
$t->user_id = $user->id;
$t->name = 'integration-tests';
$t->token_id = $tokenId;
$t->secret = \Illuminate\Support\Facades\Hash::make($secret);
$t->expires_at = '2099-12-31';
$t->save();
echo "TOKEN_READY\n";
