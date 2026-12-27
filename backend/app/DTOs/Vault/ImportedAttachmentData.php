<?php

declare(strict_types=1);

namespace App\DTOs\Vault;

/** One entry of the import's attachment batch: which item, and the usual declaration. */
final readonly class ImportedAttachmentData
{
    public function __construct(
        public string $itemUuid,
        public NewAttachmentData $attachment,
    ) {
    }
}
