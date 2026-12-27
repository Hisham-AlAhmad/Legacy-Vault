<?php

declare(strict_types=1);

namespace App\Actions\Vault;

use App\DTOs\Vault\ImportedAttachmentData;
use App\Models\User;
use Illuminate\Support\Facades\DB;

/**
 * POST /backup/import/attachments — declares many uploads at once, all or none
 * (docs/19_Decision_Log.md Decision #33). Each one goes through the single-upload action,
 * so ID, per-item and quota checks are identical. Items resolve only within the caller's
 * own live rows; anything else is a 404 for the whole batch.
 */
final class DeclareImportedAttachmentsAction
{
    public function __construct(private readonly DeclareAttachmentUploadAction $declare)
    {
    }

    /** @param list<ImportedAttachmentData> $entries */
    public function execute(User $user, array $entries): void
    {
        DB::transaction(function () use ($user, $entries): void {
            $items = [];
            foreach ($entries as $entry) {
                $items[$entry->itemUuid] ??= $user->vaultItems()
                    ->where('uuid', $entry->itemUuid)
                    ->whereHas('recipient')
                    ->firstOrFail();

                $this->declare->execute($user, $items[$entry->itemUuid], $entry->attachment);
            }
        });
    }
}
