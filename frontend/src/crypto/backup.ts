/**
 * Encrypted backup file, format version 1 — docs/06_Cryptography.md §21–22,
 * docs/19_Decision_Log.md Decision #33.
 *
 *   "LVBK" ‖ 0x01 ‖ header length (u32 BE) ‖ header JSON ‖ nonce (12) ‖ AES-256-GCM payload
 *   payload = manifest length (u32 BE) ‖ manifest JSON ‖ attachment ciphertexts
 *
 * The payload key is HKDF(Master Key); the Master Key is recovered from one of the two
 * wrapped copies in the header with the password or the Recovery Key. Every byte before the
 * nonce is bound as AAD. The KDF parameters are implied by the version and never read from
 * the file — a hostile file can't choose how much work the browser does.
 *
 * This module knows the container only. What the manifest means is features/backup's job.
 */
import { z } from 'zod';
import { AES_GCM, BACKUP_FORMAT, KDF_SALT_LENGTH_BYTES, WRAP_VERSION } from './constants';
import {
  decryptContent,
  deriveKeyFromPassword,
  encryptContent,
  fromBase64,
  unwrapKey,
  zeroize,
} from './index';
import { normalizeAndValidateRecoveryKey } from './recoveryKey';

export type BackupFailure =
  | 'too_large'
  | 'not_a_backup'
  | 'unsupported_version'
  | 'bad_recovery_key'
  | 'wrong_secret'
  | 'damaged';

export class BackupFileError extends Error {
  readonly reason: BackupFailure;

  constructor(reason: BackupFailure) {
    super(`Backup file rejected: ${reason}`);
    this.name = 'BackupFileError';
    this.reason = reason;
  }
}

/** A wrapped Master Key copy as it sits in the header (base64). */
export interface BackupKeyCopy {
  ciphertext: string;
  nonce: string;
  kdfSalt: string;
}

export interface BackupHeader {
  format: typeof BACKUP_FORMAT.name;
  version: typeof BACKUP_FORMAT.version;
  createdAt: string;
  /** The exporting account's ID — needed to rebuild the AAD of what is inside. */
  userId: number;
  password: BackupKeyCopy;
  recovery: BackupKeyCopy;
}

export type BackupSecret = { password: string } | { recoveryKey: string };

const PREFIX_BYTES = 4 + 1 + 4;
const TAG_BYTES = AES_GCM.tagLengthBits / 8;
const utf8 = new TextEncoder();

const base64Of = (bytes: number) =>
  z
    .string()
    .regex(/^[A-Za-z0-9+/]+={0,2}$/)
    .length(Math.ceil(bytes / 3) * 4);

const keyCopySchema = z.strictObject({
  ciphertext: base64Of(AES_GCM.keyLengthBytes + TAG_BYTES),
  nonce: base64Of(AES_GCM.nonceLengthBytes),
  kdfSalt: base64Of(KDF_SALT_LENGTH_BYTES),
});

const headerSchema = z.strictObject({
  format: z.literal(BACKUP_FORMAT.name),
  version: z.literal(BACKUP_FORMAT.version),
  createdAt: z.string().max(40),
  userId: z.number().int().positive(),
  password: keyCopySchema,
  recovery: keyCopySchema,
});

/** Backup Key = HKDF-SHA256(Master Key, info "legacy-vault/v1/backup-key"). */
async function deriveBackupKey(masterKey: Uint8Array): Promise<Uint8Array> {
  const ikm = await globalThis.crypto.subtle.importKey('raw', masterKey as BufferSource, 'HKDF', false, ['deriveBits']);
  const bits = await globalThis.crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: utf8.encode(BACKUP_FORMAT.hkdfInfo) },
    ikm,
    AES_GCM.keyLengthBytes * 8,
  );

  return new Uint8Array(bits);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function uint32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value);
  return bytes;
}

const readUint32 = (bytes: Uint8Array, offset: number) => new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0);

/** Build the file. `files` are attachment ciphertexts, in the order the manifest lists them. */
export async function sealBackup(
  masterKey: Uint8Array,
  details: Pick<BackupHeader, 'createdAt' | 'userId' | 'password' | 'recovery'>,
  manifest: unknown,
  files: Uint8Array[],
): Promise<Uint8Array> {
  const header: BackupHeader = headerSchema.parse({ format: BACKUP_FORMAT.name, version: BACKUP_FORMAT.version, ...details });
  const headerBytes = utf8.encode(JSON.stringify(header));
  const manifestBytes = utf8.encode(JSON.stringify(manifest));
  const prefix = concat([utf8.encode(BACKUP_FORMAT.magic), new Uint8Array([BACKUP_FORMAT.version]), uint32(headerBytes.length), headerBytes]);

  const payloadBytes = 4 + manifestBytes.length + files.reduce((total, file) => total + file.length, 0);
  if (prefix.length + AES_GCM.nonceLengthBytes + payloadBytes + TAG_BYTES > BACKUP_FORMAT.maxBytes) {
    throw new BackupFileError('too_large'); // never write a file that could not be imported
  }

  const payload = concat([uint32(manifestBytes.length), manifestBytes, ...files]);
  const key = await deriveBackupKey(masterKey);
  try {
    const { ciphertext, nonce } = await encryptContent(payload, key, prefix);
    return concat([prefix, nonce, ciphertext]);
  } finally {
    zeroize(key);
    zeroize(payload);
  }
}

export interface OpenedBackup {
  header: BackupHeader;
  /** The exporting account's Master Key. The caller zeroizes it. */
  masterKey: Uint8Array;
  /** Parsed JSON — still untrusted in shape; validate before use. */
  manifest: unknown;
  /** The attachment ciphertexts, concatenated. */
  files: Uint8Array;
}

/** Open a file with the password or Recovery Key that was current when it was made. */
export async function openBackup(bytes: Uint8Array, secret: BackupSecret): Promise<OpenedBackup> {
  if (bytes.length > BACKUP_FORMAT.maxBytes) {
    throw new BackupFileError('too_large');
  }
  if (bytes.length < PREFIX_BYTES || new TextDecoder().decode(bytes.subarray(0, 4)) !== BACKUP_FORMAT.magic) {
    throw new BackupFileError('not_a_backup');
  }
  if (bytes[4] !== BACKUP_FORMAT.version) {
    throw new BackupFileError('unsupported_version');
  }

  const headerLength = readUint32(bytes, 5);
  const prefixLength = PREFIX_BYTES + headerLength;
  if (headerLength > BACKUP_FORMAT.maxHeaderBytes || bytes.length < prefixLength + AES_GCM.nonceLengthBytes + TAG_BYTES) {
    throw new BackupFileError('damaged');
  }

  let header: BackupHeader;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(PREFIX_BYTES, prefixLength));
    header = headerSchema.parse(JSON.parse(text));
  } catch {
    throw new BackupFileError('damaged');
  }

  let typed: string;
  let copy: BackupKeyCopy;
  if ('password' in secret) {
    typed = secret.password;
    copy = header.password;
  } else {
    const normalized = await normalizeAndValidateRecoveryKey(secret.recoveryKey);
    if (normalized === null) {
      throw new BackupFileError('bad_recovery_key');
    }
    typed = normalized;
    copy = header.recovery;
  }

  const kek = await deriveKeyFromPassword(typed, fromBase64(copy.kdfSalt));
  const masterKey = await unwrapKey(fromBase64(copy.ciphertext), fromBase64(copy.nonce), kek);
  zeroize(kek);
  if (masterKey === null) {
    throw new BackupFileError('wrong_secret');
  }

  const key = await deriveBackupKey(masterKey);
  const nonceEnd = prefixLength + AES_GCM.nonceLengthBytes;
  const payload = await decryptContent(bytes.subarray(nonceEnd), bytes.subarray(prefixLength, nonceEnd), key, bytes.subarray(0, prefixLength));
  zeroize(key);

  try {
    if (payload === null || payload.length < 4) {
      throw new BackupFileError('damaged');
    }
    const manifestEnd = 4 + readUint32(payload, 0);
    if (manifestEnd > payload.length) {
      throw new BackupFileError('damaged');
    }
    let manifest: unknown;
    try {
      manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload.subarray(4, manifestEnd)));
    } catch {
      throw new BackupFileError('damaged');
    }

    return { header, masterKey, manifest, files: payload.subarray(manifestEnd) };
  } catch (error) {
    zeroize(masterKey);
    throw error;
  }
}

/** The stored wrap format this file's header copies must be in. */
export function assertWrapVersion(version: number | undefined): void {
  if (version !== undefined && version !== WRAP_VERSION) {
    throw new BackupFileError('unsupported_version');
  }
}
