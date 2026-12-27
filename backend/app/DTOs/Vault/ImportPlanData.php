<?php

declare(strict_types=1);

namespace App\DTOs\Vault;

/** What an import is about to write (POST /backup/import) — numbers only. */
final readonly class ImportPlanData
{
    public function __construct(
        public int $recipientCount,
        public int $itemCount,
        public int $attachmentCount,
        public int $attachmentBytes,
    ) {
    }
}
