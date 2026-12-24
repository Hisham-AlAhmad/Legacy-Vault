/**
 * Dashboard data — Phase 2e (DASH-1…6, Decision #32). One request returns everything;
 * recipient names and item titles come back sealed and are opened here with the Master
 * Key, so the server never sees them (AI_RULES.md #13). A name or title that fails its
 * integrity check becomes `null` (shown as a warning, never as an empty string) and is
 * reported to the audit log with IDs and codes only (Decision #31).
 */
import { deriveMetadataKey, metadataAad, openField, zeroize } from '../../crypto';
import { decryptItemTitle, ItemIntegrityError } from '../../crypto/items';
import { api } from '../../lib/api/client';
import type { DashboardRecord } from '../../lib/api/types';
import { reportItemFailure, reportRecipientFieldFailure } from '../vault/integrityReporter';

/** What the dashboard shows for one recipient, names opened. */
export interface DashboardRecipientView {
  id: number;
  name: string | null;
  relationship: string | null;
  isEmergencyContact: boolean;
  status: string;
  itemCount: number;
  attachmentCount: number;
  attachmentBytes: number;
}

export interface DashboardItemView {
  id: string;
  recipientId: number;
  itemType: 'message' | 'file_bundle';
  title: string | null;
  attachmentCount: number;
  attachmentBytes: number;
}

export interface DashboardNames {
  recipients: DashboardRecipientView[];
  items: DashboardItemView[];
}

export function fetchDashboard(): Promise<DashboardRecord> {
  return api<DashboardRecord>('GET', '/dashboard');
}

/** "These are all my devices" — feeds the security score for a while (Decision #32). */
export async function markDevicesReviewed(): Promise<void> {
  await api('POST', '/auth/sessions/reviewed');
}

/**
 * Open the sealed names and titles. The item AAD uses the recipient the server filed the
 * item under, and the list groups items by that same ID: an item moved under another
 * recipient therefore fails authentication instead of showing as theirs (06 §9).
 */
export async function openDashboardNames(
  masterKey: Uint8Array,
  userId: number,
  dashboard: DashboardRecord,
): Promise<DashboardNames> {
  const metadataKey = await deriveMetadataKey(masterKey);
  let recipients: DashboardRecipientView[];

  try {
    recipients = await Promise.all(
      dashboard.recipients.map(async (record): Promise<DashboardRecipientView> => {
        const name = await openField(record.nameEnc, metadataKey, metadataAad('recipient.name', userId));
        const relationship = await openField(
          record.relationshipEnc,
          metadataKey,
          metadataAad('recipient.relationship', userId),
        );

        if (name === null) {
          reportRecipientFieldFailure('recipient.name', record.id, 'recipients');
        }
        if (relationship === null) {
          reportRecipientFieldFailure('recipient.relationship', record.id, 'recipients');
        }

        return {
          id: record.id,
          name,
          relationship,
          isEmergencyContact: record.isEmergencyContact,
          status: record.status,
          itemCount: record.itemCount,
          attachmentCount: record.attachmentCount,
          attachmentBytes: record.attachmentBytes,
        };
      }),
    );
  } finally {
    zeroize(metadataKey);
  }

  const items = await Promise.all(
    dashboard.items.map(async (record): Promise<DashboardItemView> => {
      let title: string | null;
      try {
        title = await decryptItemTitle(record, masterKey, {
          userId,
          recipientId: record.recipientId,
          itemId: record.id,
        });
      } catch (error) {
        if (!(error instanceof ItemIntegrityError)) {
          throw error;
        }
        reportItemFailure(error, record.id, 'list');
        title = null;
      }

      return {
        id: record.id,
        recipientId: record.recipientId,
        itemType: record.itemType,
        title,
        attachmentCount: record.attachmentCount,
        attachmentBytes: record.attachmentBytes,
      };
    }),
  );

  return { recipients, items };
}
