<?php

declare(strict_types=1);

namespace App\Actions\Vault;

use App\Actions\Auth\SessionActions;
use App\DTOs\Vault\DashboardDto;
use App\DTOs\Vault\VaultItemDto;
use App\Models\Recipient;
use App\Models\User;
use App\Models\VaultItem;
use App\Services\Vault\StorageQuota;
use Illuminate\Http\Request;
use Illuminate\Support\Collection;
use Illuminate\Support\Facades\DB;

/**
 * GET /dashboard — DASH-1…6 (docs/19_Decision_Log.md Decision #32).
 *
 * Reads the caller's own rows only. Nothing is decrypted: names and titles go back sealed,
 * attachment sizes are the ciphertext bytes the quota already tracks.
 */
final class BuildDashboardAction
{
    /** Item list columns — the body is never selected (same as ListVaultItemsAction). */
    private const ITEM_COLUMNS = [
        'id', 'uuid', 'user_id', 'recipient_id', 'item_type', 'title_enc',
        'content_key_wrapped', 'aad_version', 'position', 'created_at', 'updated_at',
    ];

    public function __construct(
        private readonly StorageQuota $quota,
        private readonly SessionActions $sessions,
    ) {
    }

    public function execute(User $user, Request $request): DashboardDto
    {
        $items = $user->vaultItems()
            ->select(self::ITEM_COLUMNS)
            ->orderBy('recipient_id')
            ->orderBy('position')
            ->orderBy('id')
            ->get();

        $files = $this->attachmentTotalsByItem($user);

        $itemRows = $items->map(function (VaultItem $item) use ($files): array {
            $totals = $files->get($item->id);

            return [
                ...VaultItemDto::summaryFromModel($item)->toArray(),
                'attachment_count' => $totals['count'] ?? 0,
                'attachment_bytes' => $totals['bytes'] ?? 0,
            ];
        })->values()->all();

        $recipientRows = $user->recipients()->orderBy('id')->get()
            ->map(function (Recipient $recipient) use ($items, $files): array {
                $own = $items->where('recipient_id', $recipient->id);

                return [
                    'id' => $recipient->id,
                    'name_enc' => base64_encode($recipient->name_enc),
                    'relationship_enc' => base64_encode($recipient->relationship_label_enc),
                    'preferred_methods' => array_values($recipient->preferred_methods),
                    'is_emergency_contact' => $recipient->is_emergency_contact,
                    // Derived, not stored; Phase 3 adds delivery states (Decision #32).
                    'status' => $own->isEmpty() ? 'empty' : 'ready',
                    'item_count' => $own->count(),
                    'attachment_count' => $own->sum(fn (VaultItem $item): int => $files->get($item->id)['count'] ?? 0),
                    'attachment_bytes' => $own->sum(fn (VaultItem $item): int => $files->get($item->id)['bytes'] ?? 0),
                ];
            })->values()->all();

        return new DashboardDto(
            recipients: $recipientRows,
            items: $itemRows,
            storage: $this->quota->usageFor($user),
            security: $this->securityChecklist($user),
            devices: $this->sessions->list($user, $request),
        );
    }

    /**
     * Completed, live attachments per item: count and ciphertext bytes. Uploads in progress
     * and deleted files are left out (they count towards the quota, not towards an item).
     *
     * @return Collection<int, array{count: int, bytes: int}> keyed by vault_items.id
     */
    private function attachmentTotalsByItem(User $user): Collection
    {
        return DB::table('attachments')
            ->where('user_id', $user->id)
            ->whereNull('deleted_at')
            ->whereNotNull('completed_at')
            ->groupBy('vault_item_id')
            ->selectRaw('vault_item_id, COUNT(*) as file_count, SUM(size_bytes) as total_bytes')
            ->get()
            ->mapWithKeys(fn (object $row): array => [
                (int) $row->vault_item_id => ['count' => (int) $row->file_count, 'bytes' => (int) $row->total_bytes],
            ]);
    }

    /** @return array{passed: int, total: int, checks: list<array{key: string, passed: bool}>} */
    private function securityChecklist(User $user): array
    {
        $reviewedAt = $user->devices_reviewed_at;
        $reviewDays = (int) config('legacyvault.devices_review_days');

        $checks = [
            ['key' => 'recovery_key_acknowledged', 'passed' => $user->recovery_key_acknowledged_at !== null],
            ['key' => 'two_factor', 'passed' => (bool) $user->two_factor_enabled],
            ['key' => 'emergency_contact', 'passed' => $user->emergencyContact()->exists()],
            ['key' => 'devices_reviewed', 'passed' => $reviewedAt !== null && $reviewedAt->gt(now()->subDays($reviewDays))],
        ];

        return [
            'passed' => count(array_filter($checks, fn (array $check): bool => $check['passed'])),
            'total' => count($checks),
            'checks' => $checks,
        ];
    }
}
