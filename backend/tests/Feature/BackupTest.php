<?php

declare(strict_types=1);

namespace Tests\Feature;

use App\Models\Attachment;
use App\Models\AuditLog;
use App\Models\EncryptedKey;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Hash;
use Illuminate\Support\Facades\Storage;
use Tests\Support\BuildsVault;
use Tests\Support\FakeClientVault;
use Tests\TestCase;

/**
 * Backup export/import server side — VAULT-10, docs/19_Decision_Log.md Decision #33.
 * Everything is created through the real API with real client-side encryption.
 */
class BackupTest extends TestCase
{
    use BuildsVault;
    use RefreshDatabase;

    private const PASSWORD = 'quiet lantern orbits 42 mango';

    private FakeClientVault $vault;

    protected function setUp(): void
    {
        parent::setUp();
        Storage::fake('attachments');
        $this->vault = new FakeClientVault();
    }

    public function test_export_releases_both_user_wrapped_copies_and_never_the_server_copy(): void
    {
        $user = $this->account();
        $recipient = $this->recipient($user);
        $item = $this->createBundle($user, $recipient);
        $this->upload($user, $item);

        $response = $this->actingAs($user)
            ->postJson('/api/v1/backup/export', ['password' => self::PASSWORD])
            ->assertOk()
            ->assertJsonPath('password_wrapped_master_key.key_type', EncryptedKey::TYPE_PASSWORD_WRAPPED)
            ->assertJsonPath('recovery_wrapped_master_key.key_type', EncryptedKey::TYPE_RECOVERY_WRAPPED);

        $server = $user->encryptedKeys()->where('key_type', EncryptedKey::TYPE_SERVER_WRAPPED)->firstOrFail();
        $this->assertStringNotContainsString(base64_encode($server->wrapped_key), $response->getContent());

        $log = AuditLog::query()->where('event_type', 'backup.exported')->firstOrFail();
        $this->assertSame(['recipient_count' => 1, 'item_count' => 1, 'attachment_count' => 1], $log->metadata);
    }

    public function test_export_refuses_a_wrong_password_and_audits_it(): void
    {
        $user = $this->account();

        $this->actingAs($user)
            ->postJson('/api/v1/backup/export', ['password' => 'not the password at all'])
            ->assertUnauthorized()
            ->assertJsonPath('error.code', 'INVALID_CREDENTIALS')
            ->assertJsonMissingPath('recovery_wrapped_master_key');

        $this->assertSame(1, AuditLog::query()->where('event_type', 'backup.export_failed')->count());
        $this->assertSame(0, AuditLog::query()->where('event_type', 'backup.exported')->count());
    }

    public function test_export_needs_a_session_and_is_rate_limited(): void
    {
        $this->postJson('/api/v1/backup/export', ['password' => self::PASSWORD])->assertUnauthorized();

        $user = $this->account();
        config(['legacyvault.backup.requests_per_hour' => 2]);
        $this->actingAs($user);
        $this->postJson('/api/v1/backup/export', ['password' => 'wrong'])->assertUnauthorized();
        $this->postJson('/api/v1/backup/export', ['password' => 'wrong'])->assertUnauthorized();
        $this->postJson('/api/v1/backup/export', ['password' => self::PASSWORD])
            ->assertStatus(429)
            ->assertJsonPath('error.code', 'RATE_LIMITED');
    }

    public function test_preflight_refuses_what_cannot_fit_and_records_nothing(): void
    {
        $user = $this->account();
        $plan = ['recipient_count' => 1, 'item_count' => 2, 'attachment_count' => 1];

        config(['legacyvault.attachment_quota_bytes' => 1000]);
        $this->actingAs($user)
            ->postJson('/api/v1/backup/import', [...$plan, 'attachment_bytes' => 1001])
            ->assertStatus(413)
            ->assertJsonPath('error.code', 'QUOTA_EXCEEDED');
        $this->assertSame(0, AuditLog::query()->where('event_type', 'backup.import_started')->count());

        $this->actingAs($user)
            ->postJson('/api/v1/backup/import', [...$plan, 'attachment_bytes' => 1000])
            ->assertOk()
            ->assertJsonPath('storage.limit_bytes', 1000);
        $this->assertSame(1, AuditLog::query()->where('event_type', 'backup.import_started')->count());
    }

    public function test_batch_declaration_passes_the_single_upload_limit_and_chunks_complete_normally(): void
    {
        config(['legacyvault.attachments.uploads_per_hour' => 1]);
        $user = $this->account();
        $item = $this->createBundle($user, $this->recipient($user));
        $files = [$this->encryptFile($user, $item, 'first'), $this->encryptFile($user, $item, 'second'), $this->encryptFile($user, $item, 'third')];

        $this->actingAs($user)
            ->postJson('/api/v1/backup/import/attachments', ['attachments' => $this->batch($item, $files)])
            ->assertCreated();

        foreach ($files as $file) {
            $this->sendChunk($file['declare']['id'], 0, 1, $file['chunks'][0])->assertOk()->assertJsonPath('attachment.status', 'complete');
        }
    }

    public function test_batch_declaration_is_all_or_nothing_when_the_quota_runs_out(): void
    {
        $user = $this->account();
        $item = $this->createBundle($user, $this->recipient($user));
        $files = [$this->encryptFile($user, $item, str_repeat('a', 100)), $this->encryptFile($user, $item, str_repeat('b', 100))];
        config(['legacyvault.attachment_quota_bytes' => $files[0]['declare']['size_bytes'] + 10]);

        $this->actingAs($user)
            ->postJson('/api/v1/backup/import/attachments', ['attachments' => $this->batch($item, $files)])
            ->assertStatus(413);

        $this->assertSame(0, Attachment::query()->count());
    }

    public function test_batch_declaration_cannot_reach_another_users_item(): void
    {
        $owner = $this->account();
        $theirs = $this->createBundle($owner, $this->recipient($owner));
        $this->flushSession(); // a second user: drop the first one's session and cached guard
        $this->app['auth']->forgetGuards();
        $user = $this->account('other@example.com');
        $mine = $this->createBundle($user, $this->recipient($user, 'omar@example.com'));
        $files = [$this->encryptFile($user, $mine, 'mine')];
        $entries = [...$this->batch($mine, $files), ...$this->batch($theirs, [$this->encryptFile($user, $theirs, 'x')])];

        $this->actingAs($user)
            ->postJson('/api/v1/backup/import/attachments', ['attachments' => $entries])
            ->assertNotFound();

        $this->assertSame(0, Attachment::query()->count());
    }

    public function test_batch_declaration_validates_every_entry(): void
    {
        $user = $this->account();
        $item = $this->createBundle($user, $this->recipient($user));
        $entries = $this->batch($item, [$this->encryptFile($user, $item, 'content')]);
        $entries[0]['size_bytes'] = 5; // no chunk count adds up to this

        $this->actingAs($user)
            ->postJson('/api/v1/backup/import/attachments', ['attachments' => $entries])
            ->assertStatus(422);
        $this->actingAs($user)
            ->postJson('/api/v1/backup/import/attachments', ['attachments' => []])
            ->assertStatus(422);
        $this->actingAs($user)
            ->postJson('/api/v1/backup/import/attachments', ['attachments' => array_fill(0, 101, $entries[0])])
            ->assertStatus(422);

        $this->assertSame(0, Attachment::query()->count());
    }

    /** An active account with its three wrapped Master Key copies. */
    private function account(string $email = 'owner@example.com'): User
    {
        $user = User::factory()->create(['email' => $email, 'password_hash' => Hash::make(self::PASSWORD)]);

        foreach ([
            EncryptedKey::TYPE_PASSWORD_WRAPPED => $this->vault->wrapMasterKeyWith(self::PASSWORD),
            EncryptedKey::TYPE_RECOVERY_WRAPPED => $this->vault->wrapMasterKeyWith('RECOVERYKEY'),
        ] as $type => $wrapped) {
            $user->encryptedKeys()->create([
                'key_type' => $type,
                'wrapped_key' => base64_decode($wrapped['ciphertext']),
                'wrap_nonce' => base64_decode($wrapped['nonce']),
                'kdf_salt' => base64_decode($wrapped['kdf_salt']),
                'wrap_version' => 1,
            ]);
        }
        $user->encryptedKeys()->create([
            'key_type' => EncryptedKey::TYPE_SERVER_WRAPPED,
            'wrapped_key' => random_bytes(48),
            'wrap_nonce' => random_bytes(12),
            'wrap_version' => 1,
        ]);

        return $user;
    }

    /**
     * @param array<string, mixed> $item
     * @param list<array{declare: array<string, mixed>}> $files
     * @return list<array<string, mixed>>
     */
    private function batch(array $item, array $files): array
    {
        return array_map(fn (array $file): array => ['item_id' => $item['id'], ...$file['declare']], $files);
    }
}
