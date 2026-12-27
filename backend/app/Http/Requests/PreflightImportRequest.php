<?php

declare(strict_types=1);

namespace App\Http\Requests;

use App\DTOs\Vault\ImportPlanData;
use Illuminate\Foundation\Http\FormRequest;

/** POST /backup/import — what an import is about to write: counts and ciphertext bytes only. */
class PreflightImportRequest extends FormRequest
{
    public function authorize(): bool
    {
        return $this->user() !== null;
    }

    public function rules(): array
    {
        $count = ['required', 'integer', 'min:0', 'max:1000000'];

        return [
            'recipient_count' => $count,
            'item_count' => $count,
            'attachment_count' => $count,
            'attachment_bytes' => ['required', 'integer', 'min:0'],
        ];
    }

    public function toData(): ImportPlanData
    {
        $validated = $this->validated();

        return new ImportPlanData(
            recipientCount: (int) $validated['recipient_count'],
            itemCount: (int) $validated['item_count'],
            attachmentCount: (int) $validated['attachment_count'],
            attachmentBytes: (int) $validated['attachment_bytes'],
        );
    }
}
