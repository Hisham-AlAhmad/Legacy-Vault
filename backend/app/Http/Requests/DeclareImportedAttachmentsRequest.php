<?php

declare(strict_types=1);

namespace App\Http\Requests;

use App\DTOs\Vault\ImportedAttachmentData;
use App\Models\Attachment;
use App\Models\VaultItem;
use Illuminate\Foundation\Http\FormRequest;
use Illuminate\Validation\Validator;

/**
 * POST /backup/import/attachments — a batch of the same declaration a single upload sends,
 * each naming its item (docs/19_Decision_Log.md Decision #33). Same rules per entry.
 */
class DeclareImportedAttachmentsRequest extends FormRequest
{
    public const MAX_PER_REQUEST = 100;

    public function authorize(): bool
    {
        return $this->user() !== null;
    }

    public function rules(): array
    {
        $rules = [
            'attachments' => ['required', 'array', 'list', 'min:1', 'max:'.self::MAX_PER_REQUEST],
            'attachments.*' => ['required', 'array'],
            'attachments.*.item_id' => ['required', 'string', 'regex:'.VaultItem::UUID_PATTERN],
        ];

        foreach (DeclareAttachmentUploadRequest::declarationRules() as $field => $fieldRules) {
            $rules["attachments.*.{$field}"] = $fieldRules;
        }

        return $rules;
    }

    public function after(): array
    {
        return [
            function (Validator $validator): void {
                // Only once every entry is structurally sound.
                if ($validator->errors()->isNotEmpty()) {
                    return;
                }

                foreach ((array) $this->input('attachments') as $index => $entry) {
                    if (! Attachment::isPossibleSize((int) $entry['size_bytes'], (int) $entry['chunk_count'])) {
                        $validator->errors()->add("attachments.{$index}.size_bytes", __('legacyvault.validation.attachment_size_mismatch'));
                    }
                }
            },
        ];
    }

    /** @return list<ImportedAttachmentData> */
    public function toData(): array
    {
        return array_map(
            fn (array $entry): ImportedAttachmentData => new ImportedAttachmentData(
                itemUuid: $entry['item_id'],
                attachment: DeclareAttachmentUploadRequest::dataFrom($entry),
            ),
            array_values($this->validated('attachments')),
        );
    }
}
