<?php

declare(strict_types=1);

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

// docs/19_Decision_Log.md Decision #32: the dashboard's "trusted devices reviewed" check
// is an explicit act ("these are all my devices"), remembered here and lapsing after
// `legacyvault.devices_review_days`. Nullable: nobody has reviewed anything yet.
return new class extends Migration
{
    public function up(): void
    {
        Schema::table('users', function (Blueprint $table) {
            $table->timestamp('devices_reviewed_at')->nullable()->after('recovery_key_acknowledged_at');
        });
    }

    public function down(): void
    {
        Schema::table('users', function (Blueprint $table) {
            $table->dropColumn('devices_reviewed_at');
        });
    }
};
