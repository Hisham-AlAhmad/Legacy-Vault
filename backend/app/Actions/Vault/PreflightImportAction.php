<?php

declare(strict_types=1);

namespace App\Actions\Vault;

use App\DTOs\Vault\ImportPlanData;
use App\Exceptions\ApiException;
use App\Models\User;
use App\Services\AuditLogger;
use App\Services\Vault\StorageQuota;

/**
 * POST /backup/import — refuses an import that can't fit before the browser writes any of
 * it (docs/19_Decision_Log.md Decision #33). Reserves nothing: the quota is enforced again,
 * under a lock, when the attachments are declared. Audit: backup.import_started.
 */
final class PreflightImportAction
{
    public function __construct(
        private readonly StorageQuota $quota,
        private readonly AuditLogger $audit,
    ) {
    }

    public function execute(User $user, ImportPlanData $plan, ?string $ipAddress): void
    {
        if ($plan->attachmentBytes > 0 && ! $this->quota->hasRoomFor($user, $plan->attachmentBytes)) {
            throw new ApiException('QUOTA_EXCEEDED', 'legacyvault.vault.quota_exceeded', 413);
        }

        $this->audit->log($user->id, 'user', 'backup.import_started', [
            'recipient_count' => $plan->recipientCount,
            'item_count' => $plan->itemCount,
            'attachment_count' => $plan->attachmentCount,
            'size_bytes' => $plan->attachmentBytes,
        ], $ipAddress);
    }
}
