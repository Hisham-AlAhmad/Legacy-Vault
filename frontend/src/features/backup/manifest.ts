/**
 * What a backup holds (docs/19_Decision_Log.md Decision #33): the ciphertext the server
 * already stores, plus recipients' routing details. The schema is strict and bounded —
 * a backup file is untrusted input.
 */
import { z } from 'zod';
import { ATTACHMENT_FORMAT } from '../../crypto/constants';

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const sealed = z.string().max(400_000);
const positive = z.number().int().positive();

/** Server-side per-item cap (backend config legacyvault.attachments.max_per_item). */
const MAX_FILES_PER_ITEM = 20;
/** Server-side per-recipient cap (legacyvault.vault_items.max_per_recipient). */
const MAX_ITEMS_PER_RECIPIENT = 100;

const attachmentSchema = z.strictObject({
  id: uuid,
  filenameEnc: sealed,
  mimeTypeEnc: sealed,
  attachmentKeyWrapped: sealed,
  sizeBytes: positive,
  chunkCount: positive.max(65535),
  aadVersion: positive,
});

const itemSchema = z.strictObject({
  id: uuid,
  itemType: z.enum(['message', 'file_bundle']),
  titleEnc: sealed,
  contentEnc: sealed.nullable(),
  contentKeyWrapped: sealed,
  aadVersion: positive,
  attachments: z.array(attachmentSchema).max(MAX_FILES_PER_ITEM),
});

const recipientSchema = z.strictObject({
  id: positive,
  nameEnc: sealed,
  relationshipEnc: sealed,
  email: z.string().max(255).nullable(),
  phone: z.string().max(20).nullable(),
  preferredMethods: z.array(z.enum(['email', 'sms', 'link'])).max(3),
  items: z.array(itemSchema).max(MAX_ITEMS_PER_RECIPIENT),
});

export const manifestSchema = z.strictObject({
  recipients: z.array(recipientSchema).max(1000),
});

export type BackupManifest = z.infer<typeof manifestSchema>;
export type BackupAttachment = z.infer<typeof attachmentSchema>;

/** Largest ciphertext one attachment may claim — used to reject absurd sizes early. */
export const maxCiphertextBytes = (chunkCount: number) => chunkCount * ATTACHMENT_FORMAT.chunkBytes;
