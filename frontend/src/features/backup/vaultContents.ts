/**
 * Decrypt and validate everything in a manifest — the single check both directions use
 * (docs/19_Decision_Log.md Decision #33). Export runs it so a backup never silently holds a
 * damaged entry; import runs it before the first write, so a bad file writes nothing.
 * Real authentication failures and anything the normal forms would refuse both throw.
 */
import { deriveMetadataKey, metadataAad, openField, zeroize } from '../../crypto';
import { decryptAttachment } from '../../crypto/attachments';
import { ITEM_LIMITS } from '../../crypto/constants';
import { decryptItem, decryptItemTitle, type ItemContext } from '../../crypto/items';
import type { RecipientInput } from '../vault/vaultApi';
import { itemSchema } from '../vault/itemSchema';
import { recipientSchema } from '../vault/recipientSchema';
import { sanitizeHtml } from '../vault/sanitizeHtml';
import { maxCiphertextBytes, type BackupManifest } from './manifest';

export interface PlainFile {
  filename: string;
  mimeType: string;
  content: Blob;
  /** Ciphertext bytes it will occupy again. */
  sizeBytes: number;
}

export interface PlainItem {
  itemType: 'message' | 'file_bundle';
  title: string;
  /** Sanitized HTML; null for a file bundle. */
  body: string | null;
  files: PlainFile[];
}

export interface PlainRecipient {
  input: RecipientInput;
  items: PlainItem[];
}

export interface VaultPlan {
  recipients: PlainRecipient[];
  recipientCount: number;
  itemCount: number;
  attachmentCount: number;
  attachmentBytes: number;
}

/** Which entry failed, by the IDs it has in the source account. */
export interface FailedEntry {
  recipientId: number;
  itemId?: string;
  attachmentId?: string;
  field?: 'recipient.name' | 'recipient.relationship';
}

export class VaultEntryError extends Error {
  readonly entry: FailedEntry;

  constructor(entry: FailedEntry, cause: unknown) {
    super('A vault entry could not be read.', { cause });
    this.name = 'VaultEntryError';
    this.entry = entry;
  }
}

async function guard<T>(entry: FailedEntry, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw error instanceof VaultEntryError ? error : new VaultEntryError(entry, error);
  }
}

async function openRecipientInput(
  recipient: BackupManifest['recipients'][number],
  metadataKey: Uint8Array,
  userId: number,
): Promise<RecipientInput> {
  const open = async (value: string, field: 'recipient.name' | 'recipient.relationship') => {
    const text = await openField(value, metadataKey, metadataAad(field, userId));
    if (text === null) {
      throw new VaultEntryError({ recipientId: recipient.id, field }, new Error('authentication failed'));
    }
    return text;
  };

  const input: RecipientInput = {
    name: await open(recipient.nameEnc, 'recipient.name'),
    relationship: await open(recipient.relationshipEnc, 'recipient.relationship'),
    email: recipient.email,
    phone: recipient.phone,
    preferredMethods: recipient.preferredMethods,
  };
  recipientSchema.parse(input);

  return input;
}

async function* once(bytes: Uint8Array) {
  yield bytes;
}

/**
 * `files` is the concatenation of every attachment's ciphertext in manifest order, and must
 * be used up exactly.
 */
export async function decryptVault(
  manifest: BackupManifest,
  files: Uint8Array,
  masterKey: Uint8Array,
  userId: number,
): Promise<VaultPlan> {
  const plan: VaultPlan = { recipients: [], recipientCount: 0, itemCount: 0, attachmentCount: 0, attachmentBytes: 0 };
  const metadataKey = await deriveMetadataKey(masterKey);
  let offset = 0;

  try {
    for (const recipient of manifest.recipients) {
      const input = await guard({ recipientId: recipient.id }, () => openRecipientInput(recipient, metadataKey, userId));
      const items: PlainItem[] = [];

      for (const item of recipient.items) {
        const context: ItemContext = { userId, recipientId: recipient.id, itemId: item.id };
        const plain = await guard({ recipientId: recipient.id, itemId: item.id }, async () => {
          if (item.itemType === 'file_bundle') {
            const title = await decryptItemTitle(item, masterKey, context);
            itemSchema.shape.title.parse(title);
            return { title, body: null };
          }
          if (item.contentEnc === null) {
            throw new Error('a message without a body');
          }
          const opened = await decryptItem({ ...item, contentEnc: item.contentEnc }, masterKey, context);
          const body = sanitizeHtml(opened.body);
          itemSchema.parse({ title: opened.title, body });
          if (new TextEncoder().encode(body).length > ITEM_LIMITS.contentEnvelopeBytes - 29) {
            throw new Error('message too large');
          }
          return { title: opened.title, body };
        });

        const plainFiles: PlainFile[] = [];
        for (const attachment of item.attachments) {
          const entry = { recipientId: recipient.id, itemId: item.id, attachmentId: attachment.id };
          plainFiles.push(
            await guard(entry, async () => {
              const end = offset + attachment.sizeBytes;
              if (attachment.sizeBytes > maxCiphertextBytes(attachment.chunkCount) || end > files.length) {
                throw new Error('file data does not match the manifest');
              }
              const parts: Blob[] = [];
              const { filename, mimeType } = await decryptAttachment(
                once(files.subarray(offset, end)),
                attachment,
                masterKey,
                { ...context, attachmentId: attachment.id },
                undefined,
                (chunk) => parts.push(new Blob([chunk as BlobPart])),
              );
              offset = end;
              return { filename, mimeType, content: new Blob(parts), sizeBytes: attachment.sizeBytes };
            }),
          );
          plan.attachmentCount++;
          plan.attachmentBytes += attachment.sizeBytes;
        }

        items.push({ itemType: item.itemType, ...plain, files: plainFiles });
        plan.itemCount++;
      }

      plan.recipients.push({ input, items });
      plan.recipientCount++;
    }
  } finally {
    zeroize(metadataKey);
  }

  if (offset !== files.length) {
    throw new VaultEntryError({ recipientId: 0 }, new Error('unexpected data after the last file'));
  }

  return plan;
}
