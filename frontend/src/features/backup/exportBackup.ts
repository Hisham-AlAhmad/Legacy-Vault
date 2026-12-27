/**
 * Build and save a backup file — VAULT-10, Flow 9, docs/19_Decision_Log.md Decision #33.
 * Reads the vault through the ordinary endpoints, checks that every entry opens, and seals
 * it all under a key only the password or Recovery Key can reach. Nothing is uploaded.
 */
import { assertWrapVersion, sealBackup, type BackupKeyCopy } from '../../crypto/backup';
import { AttachmentIntegrityError } from '../../crypto/attachments';
import { ItemIntegrityError } from '../../crypto/items';
import { zeroize } from '../../crypto';
import { api, apiStream } from '../../lib/api/client';
import type {
  AttachmentRecord,
  RecipientRecord,
  VaultItemRecord,
  VaultItemSummaryRecord,
  WrappedKeyPayload,
} from '../../lib/api/types';
import { unwrapWithSecret } from '../auth/authApi';
import { reportAttachmentFailure, reportItemFailure, reportRecipientFieldFailure } from '../vault/integrityReporter';
import { manifestSchema, type BackupManifest } from './manifest';
import { withRateLimitRetry } from './rateLimit';
import { decryptVault, VaultEntryError } from './vaultContents';

/** The password-wrapped copy no longer opens (e.g. after a password reset) — recover first. */
export class StaleKeyError extends Error {
  constructor() {
    super('The password-wrapped key is out of date.');
    this.name = 'StaleKeyError';
  }
}

export interface ExportResult {
  file: Uint8Array;
  recipientCount: number;
  itemCount: number;
  attachmentCount: number;
}

const read = <T>(path: string) => withRateLimitRetry(() => api<T>('GET', path));

async function readFile(id: string, expectedBytes: number): Promise<Uint8Array> {
  const stream = await withRateLimitRetry(() => apiStream(`/attachments/${id}/content`));
  const bytes = new Uint8Array(expectedBytes);
  let filled = 0;
  for await (const piece of stream) {
    if (filled + piece.length > expectedBytes) {
      throw new AttachmentIntegrityError('attachment.chunk', 'more data than declared');
    }
    bytes.set(piece, filled);
    filled += piece.length;
  }
  if (filled !== expectedBytes) {
    throw new AttachmentIntegrityError('attachment.chunk', 'less data than declared');
  }
  return bytes;
}

async function collect(): Promise<{ manifest: BackupManifest; files: Uint8Array[] }> {
  const files: Uint8Array[] = [];
  const { recipients } = await read<{ recipients: RecipientRecord[] }>('/recipients');
  const manifest: BackupManifest = { recipients: [] };

  for (const recipient of recipients) {
    const { items } = await read<{ items: VaultItemSummaryRecord[] }>(`/recipients/${recipient.id}/items`);
    const entries: BackupManifest['recipients'][number]['items'] = [];

    for (const summary of items) {
      const { item } = await read<{ item: VaultItemRecord }>(`/vault-items/${summary.id}`);
      const { attachments } = await read<{ attachments: AttachmentRecord[] }>(`/vault-items/${summary.id}/attachments`);

      for (const attachment of attachments) {
        try {
          files.push(await readFile(attachment.id, attachment.sizeBytes));
        } catch (error) {
          if (error instanceof AttachmentIntegrityError) {
            reportAttachmentFailure(error, summary.id, attachment.id, 'download');
            throw new VaultEntryError({ recipientId: recipient.id, itemId: summary.id, attachmentId: attachment.id }, error);
          }
          throw error;
        }
      }

      entries.push({
        id: item.id,
        itemType: item.itemType,
        titleEnc: item.titleEnc,
        contentEnc: item.contentEnc,
        contentKeyWrapped: item.contentKeyWrapped,
        aadVersion: item.aadVersion,
        attachments: attachments.map((a) => ({
          id: a.id,
          filenameEnc: a.filenameEnc,
          mimeTypeEnc: a.mimeTypeEnc,
          attachmentKeyWrapped: a.attachmentKeyWrapped,
          sizeBytes: a.sizeBytes,
          chunkCount: a.chunkCount,
          aadVersion: a.aadVersion,
        })),
      });
    }

    manifest.recipients.push({
      id: recipient.id,
      nameEnc: recipient.nameEnc,
      relationshipEnc: recipient.relationshipEnc,
      email: recipient.email,
      phone: recipient.phone,
      preferredMethods: recipient.preferredMethods,
      items: entries,
    });
  }

  return { manifest, files };
}

/** A damaged entry is the user's own row, so it goes to the audit log like anywhere else (Decision #31). */
function report(error: VaultEntryError): void {
  const { recipientId, itemId, attachmentId, field } = error.entry;
  if (field) {
    reportRecipientFieldFailure(field, recipientId, 'recipients');
  } else if (error.cause instanceof AttachmentIntegrityError && itemId && attachmentId) {
    reportAttachmentFailure(error.cause, itemId, attachmentId, 'list');
  } else if (error.cause instanceof ItemIntegrityError && itemId) {
    reportItemFailure(error.cause, itemId, 'list');
  }
}

function toCopy(payload: WrappedKeyPayload): BackupKeyCopy {
  assertWrapVersion(payload.wrapVersion);
  if (!payload.kdfSalt) {
    throw new StaleKeyError();
  }
  return { ciphertext: payload.ciphertext, nonce: payload.nonce, kdfSalt: payload.kdfSalt };
}

export async function exportBackup(
  masterKey: Uint8Array,
  userId: number,
  password: string,
  now: Date = new Date(),
): Promise<ExportResult> {
  const keys = await api<{ passwordWrappedMasterKey: WrappedKeyPayload; recoveryWrappedMasterKey: WrappedKeyPayload }>(
    'POST',
    '/backup/export',
    { password },
  );

  // The file must open with this password: prove it before writing one.
  const unwrapped = await unwrapWithSecret(keys.passwordWrappedMasterKey, password);
  const matches = unwrapped !== null && unwrapped.every((byte, i) => byte === masterKey[i]);
  if (unwrapped) {
    zeroize(unwrapped);
  }
  if (!matches) {
    throw new StaleKeyError();
  }

  const { manifest, files } = await collect();
  let plan;
  try {
    plan = await decryptVault(manifestSchema.parse(manifest), concatBytes(files), masterKey, userId);
  } catch (error) {
    if (error instanceof VaultEntryError) {
      report(error);
    }
    throw error;
  }

  const file = await sealBackup(
    masterKey,
    {
      createdAt: now.toISOString(),
      userId,
      password: toCopy(keys.passwordWrappedMasterKey),
      recovery: toCopy(keys.recoveryWrappedMasterKey),
    },
    manifest,
    files,
  );

  return { file, recipientCount: plan.recipientCount, itemCount: plan.itemCount, attachmentCount: plan.attachmentCount };
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
