<?php

declare(strict_types=1);

namespace App\Actions\Vault;

use App\DTOs\Auth\WrappedKeyDto;
use App\Exceptions\ApiException;
use App\Models\EncryptedKey;
use App\Models\User;
use App\Services\AuditLogger;
use Illuminate\Support\Facades\Hash;
use SensitiveParameter;

/**
 * POST /backup/export — VAULT-10, docs/19_Decision_Log.md Decision #33. Releases the
 * password- and recovery-wrapped Master Key copies, which go into the backup file's header,
 * only after the password is re-verified. The server-wrapped copy is never queried here
 * (docs/06_Cryptography.md §21). Audit: backup.exported / backup.export_failed.
 */
final class ExportBackupKeysAction
{
    public function __construct(private readonly AuditLogger $audit)
    {
    }

    /** @return array{password: WrappedKeyDto, recovery: WrappedKeyDto} */
    public function execute(User $user, #[SensitiveParameter] string $password, ?string $ipAddress): array
    {
        if (! Hash::check($password, $user->password_hash)) {
            $this->audit->log($user->id, 'user', 'backup.export_failed', [], $ipAddress);
            throw ApiException::invalidCredentials();
        }

        $copy = fn (string $type): WrappedKeyDto => WrappedKeyDto::fromModel(
            $user->encryptedKeys()->where('key_type', $type)->firstOrFail(),
        );

        $keys = [
            'password' => $copy(EncryptedKey::TYPE_PASSWORD_WRAPPED),
            'recovery' => $copy(EncryptedKey::TYPE_RECOVERY_WRAPPED),
        ];

        // Counts only (docs/05_Security_Architecture.md §17).
        $liveItem = fn ($item) => $item->whereHas('recipient');
        $this->audit->log($user->id, 'user', 'backup.exported', [
            'recipient_count' => $user->recipients()->count(),
            'item_count' => $user->vaultItems()->whereHas('recipient')->count(),
            'attachment_count' => $user->attachments()->whereNotNull('completed_at')->whereHas('vaultItem', $liveItem)->count(),
        ], $ipAddress);

        return $keys;
    }
}
