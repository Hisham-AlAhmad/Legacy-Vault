// @vitest-environment jsdom
/**
 * Backup export and import — VAULT-10, docs/19_Decision_Log.md Decision #33.
 *
 * Real Argon2id, HKDF and AES-GCM throughout (AI_RULES.md #6). One account is filled with
 * real ciphertext in a fake API that stores what it is sent, exported, then restored into a
 * second account with a different Master Key; what arrives there is decrypted and compared.
 * (jsdom: the body sanitizer needs a DOM.)
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { deriveKeyFromPassword, deriveMetadataKey, generateKdfSalt, generateMasterKey, metadataAad, openField, sealField, toBase64, wrapKey } from '../../crypto';
import { decryptAttachment, prepareAttachment } from '../../crypto/attachments';
import { BackupFileError, openBackup } from '../../crypto/backup';
import { createBundle, createItem, decryptItem, decryptItemTitle } from '../../crypto/items';
import { generateRecoveryKey } from '../../crypto/recoveryKey';
import type { AttachmentRecord, RecipientRecord, VaultItemRecord, WrappedKeyPayload } from '../../lib/api/types';

const { server, reportItemFailure, reportAttachmentFailure, reportRecipientFieldFailure, FakeApiError } = vi.hoisted(() => {
  class FakeApiError extends Error {
    readonly status: number;
    readonly error: { code: string; message: string; fields: Record<string, string[]> };

    constructor(status: number, error: { code: string; message: string; fields: Record<string, string[]> }) {
      super(error.message);
      this.status = status;
      this.error = error;
    }
  }
  return {
    server: { api: vi.fn(), apiStream: vi.fn(), apiUploadBytes: vi.fn() },
    reportItemFailure: vi.fn(),
    reportAttachmentFailure: vi.fn(),
    reportRecipientFieldFailure: vi.fn(),
    FakeApiError,
  };
});
vi.mock('../../lib/api/client', () => ({ ...server, ApiRequestError: FakeApiError }));
vi.mock('../vault/integrityReporter', () => ({ reportItemFailure, reportAttachmentFailure, reportRecipientFieldFailure }));

const { exportBackup, StaleKeyError } = await import('./exportBackup');
const { ImportInterruptedError, readBackup, writeBackup } = await import('./importBackup');
const { VaultEntryError } = await import('./vaultContents');
const { withRateLimitRetry } = await import('./rateLimit');

// Most cases run Argon2id at full cost (64 MiB), which outlasts the default limit on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const PASSWORD = 'quiet lantern orbits 42 mango';
const STAMP = '2026-12-27T10:00:00Z';
const ALICE = 4;
const BOB = 9;
const EMAIL = 'layla.marker@example.com';
const PHONE = '+962791234567';

interface Account {
  recipients: RecipientRecord[];
  items: VaultItemRecord[];
  attachments: AttachmentRecord[];
  files: Map<string, Uint8Array[]>;
}

const emptyAccount = (): Account => ({ recipients: [], items: [], attachments: [], files: new Map() });

let account: Account;
let calls: string[];
let passwordCopy: WrappedKeyPayload;
let recoveryCopy: WrappedKeyPayload;
let recoveryDisplay: string;
let aliceKey: Uint8Array;
let nextRecipientId: number;

async function wrapped(masterKey: Uint8Array, secret: string): Promise<WrappedKeyPayload> {
  const salt = generateKdfSalt();
  const { ciphertext, nonce } = await wrapKey(masterKey, await deriveKeyFromPassword(secret, salt));
  return { ciphertext: toBase64(ciphertext), nonce: toBase64(nonce), kdfSalt: toBase64(salt), wrapVersion: 1 };
}

const concat = (parts: Uint8Array[]) => Uint8Array.from(parts.flatMap((p) => [...p]));

/** A fake API over `account`, storing exactly what it is sent. */
function serve() {
  server.api.mockImplementation(async (method: string, path: string, body?: Record<string, never>) => {
    calls.push(`${method} ${path}`);
    const data = body as never as Record<string, never>;
    let match: RegExpMatchArray | null;
    if (path === '/backup/export') {
      return { passwordWrappedMasterKey: passwordCopy, recoveryWrappedMasterKey: recoveryCopy };
    }
    if (path === '/backup/import') {
      return {};
    }
    if (path === '/backup/import/attachments') {
      for (const entry of data.attachments as never as AttachmentRecord[]) {
        account.attachments.push({ ...entry, receivedChunks: 0, status: 'uploading', createdAt: STAMP, updatedAt: STAMP });
        account.files.set(entry.id, []);
      }
      return {};
    }
    if (path === '/recipients' && method === 'GET') {
      return { recipients: account.recipients };
    }
    if (path === '/recipients') {
      const recipient = { ...(data as object), id: nextRecipientId++, isEmergencyContact: false } as RecipientRecord;
      account.recipients.push(recipient);
      return { recipient };
    }
    if ((match = path.match(/^\/recipients\/(\d+)\/items$/))) {
      const recipientId = Number(match[1]);
      if (method === 'GET') {
        return { items: account.items.filter((i) => i.recipientId === recipientId) };
      }
      account.items.push({ contentEnc: null, ...(data as object), recipientId, position: account.items.length } as VaultItemRecord);
      return {};
    }
    if ((match = path.match(/^\/vault-items\/([0-9a-f-]+)\/attachments$/))) {
      return { attachments: account.attachments.filter((a) => a.itemId === match![1] && a.status === 'complete') };
    }
    if ((match = path.match(/^\/vault-items\/([0-9a-f-]+)$/))) {
      return { item: account.items.find((i) => i.id === match![1]) };
    }
    if (method === 'DELETE' && (match = path.match(/^\/attachments\/([0-9a-f-]+)$/))) {
      account.attachments = account.attachments.filter((a) => a.id !== match![1]);
      return {};
    }
    throw new Error(`unexpected ${method} ${path}`);
  });
  server.apiStream.mockImplementation(async (path: string) => {
    const chunks = account.files.get(path.match(/^\/attachments\/([0-9a-f-]+)\/content$/)![1])!;
    return (async function* () {
      yield* chunks;
    })();
  });
  server.apiUploadBytes.mockImplementation(async (path: string, bytes: Uint8Array) => {
    const id = path.match(/^\/attachments\/([0-9a-f-]+)\/chunks$/)![1];
    const record = account.attachments.find((a) => a.id === id)!;
    account.files.get(id)!.push(bytes.slice());
    record.receivedChunks++;
    if (record.receivedChunks < record.chunkCount) {
      return { receivedChunk: record.receivedChunks - 1 };
    }
    record.status = 'complete';
    return { receivedChunk: record.receivedChunks - 1, attachment: record, storage: {} };
  });
}

const FILE_BYTES = new Uint8Array(1_048_576 + 7).map((_, i) => i % 251); // two chunks

/** Alice: one recipient with a message and a file collection. */
async function fillAlice(): Promise<Account> {
  const data = emptyAccount();
  const metadataKey = await deriveMetadataKey(aliceKey);
  const owner = { userId: ALICE, recipientId: 7 };
  data.recipients.push({
    id: 7,
    nameEnc: await sealField('Layla Marker — ليلى', metadataKey, metadataAad('recipient.name', ALICE)),
    relationshipEnc: await sealField('Daughter', metadataKey, metadataAad('recipient.relationship', ALICE)),
    email: EMAIL,
    phone: PHONE,
    preferredMethods: ['email', 'sms'],
    isEmergencyContact: true,
    createdAt: STAMP,
    updatedAt: STAMP,
  });

  const message = await createItem({ title: 'A letter', body: '<p dir="auto">Dear Layla</p>' }, aliceKey, owner);
  data.items.push({ id: message.itemId, recipientId: 7, itemType: 'message', position: 0, createdAt: STAMP, updatedAt: STAMP, ...message.encrypted });

  const bundle = await createBundle('Documents', aliceKey, owner);
  data.items.push({ id: bundle.itemId, recipientId: 7, itemType: 'file_bundle', position: 1, contentEnc: null, createdAt: STAMP, updatedAt: STAMP, ...bundle.encrypted });

  const prepared = await prepareAttachment(new Blob([FILE_BYTES]), { name: 'deed.pdf', type: 'application/pdf' }, aliceKey, {
    ...owner,
    itemId: bundle.itemId,
  });
  const chunks = [await prepared.encryptChunk(0), await prepared.encryptChunk(1)];
  data.attachments.push({
    id: prepared.attachmentId,
    itemId: bundle.itemId,
    ...prepared.header,
    sizeBytes: prepared.sizeBytes,
    chunkCount: 2,
    receivedChunks: 2,
    status: 'complete',
    createdAt: STAMP,
    updatedAt: STAMP,
  });
  data.files.set(prepared.attachmentId, chunks);
  prepared.dispose();

  return data;
}

let alice: Account;
let backup: Uint8Array;

const blobOf = (bytes: Uint8Array) => new Blob([bytes as BlobPart]);

beforeAll(async () => {
  aliceKey = generateMasterKey();
  const recovery = await generateRecoveryKey();
  recoveryDisplay = recovery.display;
  passwordCopy = await wrapped(aliceKey, PASSWORD);
  recoveryCopy = await wrapped(aliceKey, recovery.normalized);
  alice = await fillAlice();

  account = alice;
  calls = [];
  serve();
  backup = (await exportBackup(aliceKey, ALICE, PASSWORD)).file;
}, 60_000);

beforeEach(() => {
  vi.clearAllMocks();
  calls = [];
  nextRecipientId = 100;
  account = emptyAccount();
  serve();
});

describe('export', () => {
  it('writes a file that shows nothing about the content or who it is for', () => {
    const text = new TextDecoder('latin1').decode(backup);
    expect(text.startsWith('LVBK')).toBe(true);
    for (const secret of [EMAIL, PHONE, 'Layla', 'Daughter', 'A letter', 'deed.pdf', alice.attachments[0].id, alice.recipients[0].nameEnc]) {
      expect(text).not.toContain(secret);
    }
  });

  it('refuses when the password-wrapped key no longer opens with the password', async () => {
    account = alice;
    await expect(exportBackup(aliceKey, ALICE, 'some other password')).rejects.toBeInstanceOf(StaleKeyError);
    expect(calls).toEqual(['POST /backup/export']);
  });

  it('stops, and reports it, when an entry is damaged', async () => {
    account = { ...alice, items: alice.items.map((item) => ({ ...item })) };
    account.items[0].contentEnc = account.items[1].titleEnc; // swapped ciphertext

    await expect(exportBackup(aliceKey, ALICE, PASSWORD)).rejects.toBeInstanceOf(VaultEntryError);
    expect(reportItemFailure).toHaveBeenCalledWith(expect.anything(), account.items[0].id, 'list');
  });
});

describe('import', () => {
  it.each([
    ['the password', () => ({ password: PASSWORD })],
    ['the Recovery Key', () => ({ recoveryKey: recoveryDisplay.toLowerCase() })],
  ])('restores everything into another account with %s', async (_label, secret) => {
    const bobKey = generateMasterKey();
    const { plan } = await readBackup(blobOf(backup), secret());
    expect(calls).toEqual([]); // reading writes nothing

    const result = await writeBackup(plan, bobKey, BOB);

    expect(result).toEqual({ done: 4, total: 4 });
    expect(calls[0]).toBe('POST /backup/import');
    const [recipient] = account.recipients;
    expect([recipient.id, recipient.email, recipient.phone, recipient.preferredMethods]).toEqual([100, EMAIL, PHONE, ['email', 'sms']]);
    const metadataKey = await deriveMetadataKey(bobKey);
    expect(await openField(recipient.nameEnc, metadataKey, metadataAad('recipient.name', BOB))).toBe('Layla Marker — ليلى');

    const [message, bundle] = account.items;
    const context = (itemId: string) => ({ userId: BOB, recipientId: 100, itemId });
    expect(message.id).not.toBe(alice.items[0].id); // new IDs, so importing into the source account can't collide
    expect(await decryptItem({ ...message, contentEnc: message.contentEnc! }, bobKey, context(message.id))).toEqual({
      title: 'A letter',
      body: '<p dir="auto">Dear Layla</p>',
    });
    expect(await decryptItemTitle(bundle, bobKey, context(bundle.id))).toBe('Documents');

    const [attachment] = account.attachments;
    expect(attachment.status).toBe('complete');
    const stored = concat(account.files.get(attachment.id)!);
    const opened = await decryptAttachment(
      (async function* () {
        yield stored;
      })(),
      attachment,
      bobKey,
      { ...context(bundle.id), attachmentId: attachment.id },
    );
    expect(opened.filename).toBe('deed.pdf');
    const restored = concat(opened.chunks);
    expect(restored.length === FILE_BYTES.length && restored.every((byte, i) => byte === FILE_BYTES[i])).toBe(true);
  }, 60_000);

  it.each([
    ['a wrong password', () => backup, { password: 'not it' }, 'wrong_secret'],
    ['a mistyped Recovery Key', () => backup, { recoveryKey: 'ABCD-EFGH' }, 'bad_recovery_key'],
    ['another file', () => new TextEncoder().encode('PK\u0003\u0004 a zip'), { password: PASSWORD }, 'not_a_backup'],
    ['an unknown version', () => flip(backup, 4), { password: PASSWORD }, 'unsupported_version'],
    ['a changed header', () => changeHeader(backup), { password: PASSWORD }, 'damaged'],
    ['a changed payload', () => flip(backup, backup.length - 40), { password: PASSWORD }, 'damaged'],
    ['a truncated file', () => backup.subarray(0, backup.length - 1), { password: PASSWORD }, 'damaged'],
  ])('rejects %s and writes nothing', async (_label, file, secret, reason) => {
    const error = await readBackup(blobOf(file()), secret).then(
      () => null,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(BackupFileError);
    expect((error as InstanceType<typeof BackupFileError>).reason).toBe(reason);
    expect(calls).toEqual([]);
    expect(reportItemFailure).not.toHaveBeenCalled();
    expect(reportAttachmentFailure).not.toHaveBeenCalled();
    expect(reportRecipientFieldFailure).not.toHaveBeenCalled();
  });

  it('rejects a well-sealed file whose contents the app would not accept', async () => {
    // Built by someone who holds the keys: the container authenticates, the contents don't pass.
    const { sealBackup } = await import('../../crypto/backup');
    const { header } = await openBackup(backup, { password: PASSWORD });
    const forged = await sealBackup(aliceKey, header, { recipients: [{ id: 1, surprise: true }] }, []);

    await expect(readBackup(blobOf(forged), { password: PASSWORD })).rejects.toMatchObject({ reason: 'damaged' });
    expect(calls).toEqual([]);
  });

  it('writes nothing when the server says the files will not fit', async () => {
    const { plan } = await readBackup(blobOf(backup), { password: PASSWORD });
    server.api.mockImplementationOnce(async () => {
      throw new FakeApiError(413, { code: 'QUOTA_EXCEEDED', message: 'No room.', fields: {} });
    });

    await expect(writeBackup(plan, generateMasterKey(), BOB)).rejects.toBeInstanceOf(FakeApiError);
    expect(account.recipients).toEqual([]);
    expect(server.apiUploadBytes).not.toHaveBeenCalled();
  });

  it('says how far it got and releases unfinished uploads when it is interrupted', async () => {
    const { plan } = await readBackup(blobOf(backup), { password: PASSWORD });
    server.apiUploadBytes.mockRejectedValue(new FakeApiError(403, { code: 'FORBIDDEN', message: 'No.', fields: {} }));

    const error = await writeBackup(plan, generateMasterKey(), BOB).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ImportInterruptedError);
    expect((error as InstanceType<typeof ImportInterruptedError>).progress).toEqual({ done: 3, total: 4 });
    expect(account.attachments).toEqual([]);
    expect(account.items).toHaveLength(2);
  });
});

describe('rate limit retry', () => {
  const limited = () => new FakeApiError(429, { code: 'RATE_LIMITED', message: 'Slow down.', fields: {} });

  it('waits and repeats a refused request', async () => {
    const run = vi.fn().mockRejectedValueOnce(limited()).mockResolvedValue('ok');
    const wait = vi.fn().mockResolvedValue(undefined);

    await expect(withRateLimitRetry(run, wait)).resolves.toBe('ok');
    expect(wait).toHaveBeenCalledTimes(1);
  });

  it('gives up eventually, and never repeats other errors', async () => {
    const wait = vi.fn().mockResolvedValue(undefined);
    const always = vi.fn().mockImplementation(async () => {
      throw limited();
    });
    await expect(withRateLimitRetry(always, wait)).rejects.toBeInstanceOf(FakeApiError);
    expect(always).toHaveBeenCalledTimes(8);

    const broken = vi.fn().mockRejectedValue(new Error('boom'));
    await expect(withRateLimitRetry(broken, wait)).rejects.toThrow('boom');
    expect(broken).toHaveBeenCalledTimes(1);
  });
});

function flip(bytes: Uint8Array, index: number): Uint8Array {
  const copy = bytes.slice();
  copy[index] ^= 0x01;
  return copy;
}

/** Change a header value that still parses, so only authentication can catch it. */
function changeHeader(bytes: Uint8Array): Uint8Array {
  const copy = bytes.slice();
  const at = new TextDecoder('latin1').decode(copy.subarray(0, 600)).indexOf('"createdAt":"') + '"createdAt":"'.length;
  copy[at] = copy[at] === 0x32 ? 0x33 : 0x32;
  return copy;
}
