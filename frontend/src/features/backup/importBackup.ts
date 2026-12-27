/**
 * Restore a backup file — VAULT-10, Flow 9, docs/19_Decision_Log.md Decision #33.
 *
 * Two steps. `readBackup` opens, decrypts and validates the whole file and writes nothing.
 * `writeBackup` then adds it to the signed-in account through the ordinary endpoints, with
 * new IDs, keys and nonces under the current Master Key. Nothing existing is changed.
 */
import { deriveMetadataKey, metadataAad, sealField, zeroize } from '../../crypto';
import { prepareAttachment, type PreparedAttachment } from '../../crypto/attachments';
import { BackupFileError, openBackup, type BackupSecret } from '../../crypto/backup';
import { BACKUP_FORMAT } from '../../crypto/constants';
import { createBundle, createItem } from '../../crypto/items';
import { api } from '../../lib/api/client';
import { sendChunks } from '../vault/attachmentsApi';
import { manifestSchema } from './manifest';
import { withRateLimitRetry } from './rateLimit';
import { decryptVault, VaultEntryError, type VaultPlan } from './vaultContents';

/** How many files one batch declaration may carry (docs/08_API_Specification.md §Backup). */
export const DECLARE_BATCH = 100;

export interface ReadBackup {
  plan: VaultPlan;
  createdAt: string;
}

/** Open and check a file. Throws BackupFileError; never writes and never reports. */
export async function readBackup(file: Blob, secret: BackupSecret): Promise<ReadBackup> {
  if (file.size > BACKUP_FORMAT.maxBytes) {
    throw new BackupFileError('too_large');
  }
  const opened = await openBackup(new Uint8Array(await file.arrayBuffer()), secret);
  try {
    const manifest = manifestSchema.safeParse(opened.manifest);
    if (!manifest.success) {
      throw new BackupFileError('damaged');
    }
    // Failures here are not sent to /vault/integrity-events: these IDs aren't this account's rows.
    const plan = await decryptVault(manifest.data, opened.files, opened.masterKey, opened.header.userId);
    return { plan, createdAt: opened.header.createdAt };
  } catch (error) {
    throw error instanceof VaultEntryError ? new BackupFileError('damaged') : error;
  } finally {
    zeroize(opened.masterKey);
  }
}

export interface ImportProgress {
  /** Recipients, items and files written so far, and in all. */
  done: number;
  total: number;
}

/** Part of the backup is in the account; `done` of `total` entries were written. */
export class ImportInterruptedError extends Error {
  readonly progress: ImportProgress;

  constructor(progress: ImportProgress, cause: unknown) {
    super('The import stopped part-way.', { cause });
    this.name = 'ImportInterruptedError';
    this.progress = progress;
  }
}

const post = <T>(path: string, body: Record<string, unknown>) => withRateLimitRetry(() => api<T>('POST', path, body));

interface PendingFile {
  itemId: string;
  prepared: PreparedAttachment;
}

export async function writeBackup(
  plan: VaultPlan,
  masterKey: Uint8Array,
  userId: number,
  onProgress: (progress: ImportProgress) => void = () => undefined,
): Promise<ImportProgress> {
  // Refuses here, before anything is written, if the files can't fit.
  await post('/backup/import', {
    recipientCount: plan.recipientCount,
    itemCount: plan.itemCount,
    attachmentCount: plan.attachmentCount,
    attachmentBytes: plan.attachmentBytes,
  });

  const progress: ImportProgress = { done: 0, total: plan.recipientCount + plan.itemCount + plan.attachmentCount };
  const advance = () => {
    progress.done++;
    onProgress({ ...progress });
  };
  const pending: PendingFile[] = [];
  const metadataKey = await deriveMetadataKey(masterKey);
  /** Declared on the server but not yet complete — released if we stop. */
  const unfinished = new Set<string>();

  try {
    for (const { input, items } of plan.recipients) {
      const { recipient } = await post<{ recipient: { id: number } }>('/recipients', {
        nameEnc: await sealField(input.name, metadataKey, metadataAad('recipient.name', userId)),
        relationshipEnc: await sealField(input.relationship, metadataKey, metadataAad('recipient.relationship', userId)),
        email: input.email,
        phone: input.phone,
        preferredMethods: input.preferredMethods,
      });
      advance();

      for (const item of items) {
        const owner = { userId, recipientId: recipient.id };
        const { itemId, encrypted } =
          item.body === null
            ? await createBundle(item.title, masterKey, owner)
            : await createItem({ title: item.title, body: item.body }, masterKey, owner);
        await post(`/recipients/${recipient.id}/items`, { id: itemId, itemType: item.itemType, ...encrypted });
        advance();

        for (const file of item.files) {
          const prepared = await prepareAttachment(file.content, { name: file.filename, type: file.mimeType }, masterKey, {
            ...owner,
            itemId,
          });
          pending.push({ itemId, prepared });
        }
      }
    }

    for (let start = 0; start < pending.length; start += DECLARE_BATCH) {
      const batch = pending.slice(start, start + DECLARE_BATCH);
      await post('/backup/import/attachments', {
        attachments: batch.map(({ itemId, prepared }) => ({
          itemId,
          id: prepared.attachmentId,
          ...prepared.header,
          sizeBytes: prepared.sizeBytes,
          chunkCount: prepared.chunkCount,
        })),
      });
      batch.forEach(({ prepared }) => unfinished.add(prepared.attachmentId));

      for (const { prepared } of batch) {
        await sendChunks(prepared, { signal: new AbortController().signal, onProgress: () => undefined });
        unfinished.delete(prepared.attachmentId);
        advance();
      }
    }

    return progress;
  } catch (error) {
    for (const id of unfinished) {
      // Best effort: the server discards unfinished uploads after 24 hours anyway.
      await api('DELETE', `/attachments/${id}`).catch(() => undefined);
    }
    throw new ImportInterruptedError({ ...progress }, error);
  } finally {
    pending.forEach(({ prepared }) => prepared.dispose());
    zeroize(metadataKey);
  }
}
