<?php

declare(strict_types=1);

namespace App\DTOs\Vault;

/**
 * The dashboard aggregate (docs/08_API_Specification.md §GET /dashboard, Decision #32).
 *
 * Sealed fields travel as the same base64 envelopes the list endpoints return; the browser
 * opens them. The server adds only counts and ciphertext byte sizes it already stores in
 * the clear for quota and routing (AI_RULES.md #13).
 */
final readonly class DashboardDto
{
    /**
     * @param list<array<string, mixed>> $recipients
     * @param list<array<string, mixed>> $items
     * @param array{passed: int, total: int, checks: list<array{key: string, passed: bool}>} $security
     * @param list<array<string, mixed>> $devices
     */
    public function __construct(
        public array $recipients,
        public array $items,
        public StorageUsageDto $storage,
        public array $security,
        public array $devices,
    ) {
    }

    /** @return array<string, mixed> */
    public function toArray(): array
    {
        return [
            // Placeholder until Phase 3 makes check-ins real (CHECKIN-8, Decision #32). Same
            // keys then; never a grace-period or trigger time (docs/03 §7).
            'checkin' => [
                'state' => 'not_configured',
                'last_check_in_at' => null,
                'next_check_in_due_at' => null,
            ],
            'recipients' => $this->recipients,
            'items' => $this->items,
            'storage' => $this->storage->toArray(),
            'security' => $this->security,
            'devices' => $this->devices,
        ];
    }
}
