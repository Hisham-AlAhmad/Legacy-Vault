<?php

declare(strict_types=1);

namespace App\Http\Controllers\Api\V1;

use App\Actions\Vault\DeclareImportedAttachmentsAction;
use App\Actions\Vault\ExportBackupKeysAction;
use App\Actions\Vault\PreflightImportAction;
use App\Http\Controllers\Controller;
use App\Http\Requests\DeclareImportedAttachmentsRequest;
use App\Http\Requests\ExportBackupRequest;
use App\Http\Requests\PreflightImportRequest;
use App\Services\Vault\StorageQuota;
use Illuminate\Http\JsonResponse;

/**
 * Backup export/import — docs/08_API_Specification.md §Backup. The backup file is built and
 * opened in the browser; the server never receives it (docs/06_Cryptography.md §21–22).
 */
class BackupController extends Controller
{
    public function __construct(private readonly StorageQuota $quota)
    {
    }

    /** POST /api/v1/backup/export — password step-up. */
    public function export(ExportBackupRequest $request, ExportBackupKeysAction $action): JsonResponse
    {
        $keys = $action->execute($request->user(), $request->validated('password'), $request->ip());

        return response()->json([
            'password_wrapped_master_key' => $keys['password']->toArray(),
            'recovery_wrapped_master_key' => $keys['recovery']->toArray(),
        ]);
    }

    /** POST /api/v1/backup/import */
    public function preflight(PreflightImportRequest $request, PreflightImportAction $action): JsonResponse
    {
        $action->execute($request->user(), $request->toData(), $request->ip());

        return response()->json(['storage' => $this->quota->usageFor($request->user())->toArray()]);
    }

    /** POST /api/v1/backup/import/attachments */
    public function declareAttachments(DeclareImportedAttachmentsRequest $request, DeclareImportedAttachmentsAction $action): JsonResponse
    {
        $action->execute($request->user(), $request->toData());

        return response()->json(['storage' => $this->quota->usageFor($request->user())->toArray()], 201);
    }
}
