<?php

declare(strict_types=1);

namespace App\Http\Controllers\Api\V1;

use App\Actions\Vault\BuildDashboardAction;
use App\Http\Controllers\Controller;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;

/** Dashboard aggregate — DASH-1…6 (docs/19_Decision_Log.md Decision #32). Always the caller's own data. */
class DashboardController extends Controller
{
    /** GET /api/v1/dashboard */
    public function show(Request $request, BuildDashboardAction $action): JsonResponse
    {
        return response()->json($action->execute($request->user(), $request)->toArray());
    }
}
