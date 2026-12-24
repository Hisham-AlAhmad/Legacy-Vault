<?php

declare(strict_types=1);

namespace Tests\Feature;

use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Storage;
use Tests\Support\BuildsVault;
use Tests\Support\FakeClientVault;
use Tests\TestCase;

/**
 * GET /dashboard and POST /auth/sessions/reviewed — Phase 2e (DASH-1…6, CHECKIN-8;
 * docs/19_Decision_Log.md Decision #32). Content is created through the real API with
 * real client-side crypto, so the sealed fields in the aggregate can be opened again.
 */
class DashboardTest extends TestCase
{
    use BuildsVault;
    use RefreshDatabase;

    private FakeClientVault $vault;

    protected function setUp(): void
    {
        parent::setUp();
        $this->vault = new FakeClientVault();
        Storage::fake('attachments');
    }

    /** @return array<string, mixed> */
    private function dashboard(User $user): array
    {
        return $this->actingAs($user)->getJson('/api/v1/dashboard')->assertOk()->json();
    }

    /** @param array<string, mixed> $dashboard */
    private function check(array $dashboard, string $key): bool
    {
        foreach ($dashboard['security']['checks'] as $check) {
            if ($check['key'] === $key) {
                return $check['passed'];
            }
        }

        $this->fail("No security check named {$key}.");
    }

    public function test_it_requires_a_signed_in_active_account(): void
    {
        $this->getJson('/api/v1/dashboard')->assertUnauthorized();

        $this->actingAs(User::factory()->pending()->create())->getJson('/api/v1/dashboard')->assertForbidden();
    }

    public function test_an_empty_account_gets_an_honest_empty_aggregate(): void
    {
        $user = User::factory()->create();

        $dashboard = $this->dashboard($user);

        // CHECKIN-8: a placeholder until Phase 3 — no dates, and nothing about grace periods.
        $this->assertSame(
            ['state' => 'not_configured', 'last_check_in_at' => null, 'next_check_in_due_at' => null],
            $dashboard['checkin'],
        );
        $this->assertSame([], $dashboard['recipients']);
        $this->assertSame([], $dashboard['items']);
        $this->assertSame(['limit_bytes' => 10485760, 'used_bytes' => 0, 'trashed_bytes' => 0], $dashboard['storage']);
        $this->assertSame(1, $dashboard['security']['passed']); // only the Recovery Key
        $this->assertSame(4, $dashboard['security']['total']);
    }

    public function test_recipients_and_items_carry_derived_status_and_per_item_storage(): void
    {
        $user = User::factory()->create();
        $withFiles = $this->recipient($user, 'layla@example.com');
        $withText = $this->recipient($user, 'omar@example.com');
        $empty = $this->recipient($user, 'sami@example.com');

        $bundle = $this->createBundle($user, $withFiles, 'Documents');
        $first = $this->upload($user, $bundle, 'first file');
        $second = $this->upload($user, $bundle, 'the second, longer file');
        $message = $this->createMessage($user, $withText, 'Goodbye');

        $dashboard = $this->dashboard($user);

        // Recipients: oldest first, status derived from live items.
        $this->assertSame([$withFiles->id, $withText->id, $empty->id], array_column($dashboard['recipients'], 'id'));
        $byId = array_column($dashboard['recipients'], null, 'id');

        $this->assertSame('ready', $byId[$withFiles->id]['status']);
        $this->assertSame(1, $byId[$withFiles->id]['item_count']);
        $this->assertSame(2, $byId[$withFiles->id]['attachment_count']);
        $this->assertSame($first['size_bytes'] + $second['size_bytes'], $byId[$withFiles->id]['attachment_bytes']);

        $this->assertSame('ready', $byId[$withText->id]['status']);
        $this->assertSame(1, $byId[$withText->id]['item_count']);
        $this->assertSame(0, $byId[$withText->id]['attachment_bytes']);

        $this->assertSame('empty', $byId[$empty->id]['status']);
        $this->assertSame(0, $byId[$empty->id]['item_count']);

        // Sealed fields come back sealed and open with the user's keys (real crypto).
        $this->assertSame('Layla Haddad', $this->vault->openField($byId[$withFiles->id]['name_enc'], 'recipient.name', $user->id));
        $this->assertSame('Daughter', $this->vault->openField($byId[$withFiles->id]['relationship_enc'], 'recipient.relationship', $user->id));
        $this->assertArrayNotHasKey('email', $byId[$withFiles->id]); // no contact details in the aggregate
        $this->assertArrayNotHasKey('phone', $byId[$withFiles->id]);

        // Items: per-item storage, no body, titles open.
        $items = array_column($dashboard['items'], null, 'id');
        $this->assertSame([$bundle['id'], $message['id']], array_keys($items));
        $this->assertSame(2, $items[$bundle['id']]['attachment_count']);
        $this->assertSame($first['size_bytes'] + $second['size_bytes'], $items[$bundle['id']]['attachment_bytes']);
        $this->assertSame(0, $items[$message['id']]['attachment_bytes']);
        $this->assertArrayNotHasKey('content_enc', $items[$bundle['id']]);
        $this->assertSame(
            'Documents',
            $this->vault->decryptItem($items[$bundle['id']], $user->id, $withFiles->id, $bundle['id'])['title'] ?? null,
        );

        // Total storage is the quota figure.
        $this->assertSame($first['size_bytes'] + $second['size_bytes'], $dashboard['storage']['used_bytes']);
    }

    public function test_unfinished_and_deleted_files_count_towards_the_quota_but_not_towards_an_item(): void
    {
        $user = User::factory()->create();
        $recipient = $this->recipient($user);
        $bundle = $this->createBundle($user, $recipient);
        $kept = $this->upload($user, $bundle, 'kept');
        $removed = $this->upload($user, $bundle, 'removed');

        // An upload that has been declared but not finished: a quota reservation.
        $pending = $this->encryptFile($user, $bundle, random_bytes(FakeClientVault::CHUNK_PLAINTEXT_BYTES + 3));
        $this->postJson("/api/v1/vault-items/{$bundle['id']}/attachments", $pending['declare'])->assertCreated();
        $this->sendChunk($pending['declare']['id'], 0, 2, $pending['chunks'][0])->assertOk();

        $this->deleteJson("/api/v1/attachments/{$removed['id']}")->assertOk();

        $dashboard = $this->dashboard($user);

        $this->assertSame(1, $dashboard['items'][0]['attachment_count']);
        $this->assertSame($kept['size_bytes'], $dashboard['items'][0]['attachment_bytes']);
        $this->assertGreaterThan($kept['size_bytes'], $dashboard['storage']['used_bytes']);
        $this->assertSame($removed['size_bytes'], $dashboard['storage']['trashed_bytes']);
    }

    public function test_deleted_recipients_and_items_are_not_listed(): void
    {
        $user = User::factory()->create();
        $gone = $this->recipient($user, 'gone@example.com');
        $stays = $this->recipient($user, 'stays@example.com');
        $goneItem = $this->createMessage($user, $gone);
        $staysItem = $this->createMessage($user, $stays, 'Stays');
        $removedItem = $this->createMessage($user, $stays, 'Removed');

        $this->deleteJson("/api/v1/vault-items/{$removedItem['id']}")->assertOk();
        $this->deleteJson("/api/v1/recipients/{$gone->id}", ['password' => 'correct horse battery staple 9!'])->assertOk();

        $dashboard = $this->dashboard($user);

        $this->assertSame([$stays->id], array_column($dashboard['recipients'], 'id'));
        $this->assertSame(1, $dashboard['recipients'][0]['item_count']);
        $this->assertSame([$staysItem['id']], array_column($dashboard['items'], 'id'));
        $this->assertNotContains($goneItem['id'], array_column($dashboard['items'], 'id'));
    }

    public function test_it_never_shows_another_accounts_data(): void
    {
        $owner = User::factory()->create();
        $recipient = $this->recipient($owner);
        $this->upload($owner, $this->createBundle($owner, $recipient));

        $other = User::factory()->create();
        $dashboard = $this->dashboard($other);

        $this->assertSame([], $dashboard['recipients']);
        $this->assertSame([], $dashboard['items']);
        $this->assertSame(0, $dashboard['storage']['used_bytes']);
    }

    public function test_the_security_checklist_follows_the_account(): void
    {
        Carbon::setTestNow('2026-12-01 09:00:00');
        $user = User::factory()->create();
        $this->actingAs($user);

        $dashboard = $this->dashboard($user);
        $this->assertTrue($this->check($dashboard, 'recovery_key_acknowledged'));
        $this->assertFalse($this->check($dashboard, 'two_factor'));
        $this->assertFalse($this->check($dashboard, 'emergency_contact'));
        $this->assertFalse($this->check($dashboard, 'devices_reviewed'));

        $user->forceFill(['two_factor_enabled' => true])->save();
        $this->postJson('/api/v1/emergency-contact', [
            'name_enc' => $this->vault->sealField('Nadia', 'emergency_contact.name', $user->id),
            'email' => 'nadia@example.com',
            'phone' => null,
        ])->assertOk();
        $this->postJson('/api/v1/auth/sessions/reviewed')->assertOk();

        $dashboard = $this->dashboard($user->fresh());
        $this->assertSame(4, $dashboard['security']['passed']);
        $this->assertTrue($this->check($dashboard, 'two_factor'));
        $this->assertTrue($this->check($dashboard, 'emergency_contact'));
        $this->assertTrue($this->check($dashboard, 'devices_reviewed'));

        // Removing the emergency contact takes its point away again.
        $this->deleteJson('/api/v1/emergency-contact', ['password' => 'correct horse battery staple 9!'])->assertOk();
        $this->assertFalse($this->check($this->dashboard($user->fresh()), 'emergency_contact'));
    }

    public function test_a_device_review_lapses_after_the_configured_days(): void
    {
        Carbon::setTestNow('2026-12-01 09:00:00');
        $user = User::factory()->create();
        $this->actingAs($user)->postJson('/api/v1/auth/sessions/reviewed')->assertOk();

        Carbon::setTestNow('2027-02-28 09:00:00'); // 89 days later
        $this->assertTrue($this->check($this->dashboard($user->fresh()), 'devices_reviewed'));

        Carbon::setTestNow('2027-03-02 09:00:00'); // 91 days later
        $this->assertFalse($this->check($this->dashboard($user->fresh()), 'devices_reviewed'));

        // Reviewing again renews it.
        $this->postJson('/api/v1/auth/sessions/reviewed')->assertOk();
        $this->assertTrue($this->check($this->dashboard($user->fresh()), 'devices_reviewed'));
    }

    public function test_reviewing_devices_is_audited_without_metadata(): void
    {
        $user = User::factory()->create();

        $this->actingAs($user)->postJson('/api/v1/auth/sessions/reviewed')->assertOk()->assertJsonPath('ok', true);

        $row = DB::table('audit_logs')->where('event_type', 'session.devices_reviewed')->first();
        $this->assertNotNull($row);
        $this->assertSame($user->id, $row->user_id);
        $this->assertSame('user', $row->actor_type);
        $this->assertSame([], json_decode($row->metadata, true));
        $this->assertNotNull($user->fresh()->devices_reviewed_at);
    }

    public function test_the_devices_list_is_the_session_list(): void
    {
        $user = User::factory()->create();

        // The test session is only written to the store once a request has finished.
        $this->actingAs($user)->getJson('/api/v1/auth/sessions')->assertOk();

        $dashboard = $this->dashboard($user);

        // The same shape as GET /auth/sessions (hashed IDs, never raw session tokens).
        $this->assertNotEmpty($dashboard['devices']);
        $this->assertSame(
            $this->getJson('/api/v1/auth/sessions')->assertOk()->json('sessions'),
            $dashboard['devices'],
        );
    }
}
