/**
 * Opening the dashboard's sealed names and titles — docs/19_Decision_Log.md Decisions #31,
 * #32. Real WebCrypto throughout (AI_RULES.md #6): recipients and items are sealed with the
 * real crypto module, exactly as the browser stores them. A name or title that fails its
 * integrity check must come back as `null` and be reported with IDs and codes only.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deriveMetadataKey, generateMasterKey, metadataAad, sealField, zeroize } from '../../crypto';
import { createBundle, createItem } from '../../crypto/items';
import type { DashboardItemRecord, DashboardRecipientRecord, DashboardRecord } from '../../lib/api/types';

const { apiMock, reportItemFailure, reportRecipientFieldFailure } = vi.hoisted(() => ({
  apiMock: vi.fn(),
  reportItemFailure: vi.fn(),
  reportRecipientFieldFailure: vi.fn(),
}));
vi.mock('../../lib/api/client', () => ({ api: apiMock }));
vi.mock('../vault/integrityReporter', () => ({ reportItemFailure, reportRecipientFieldFailure }));

const { fetchDashboard, markDevicesReviewed, openDashboardNames } = await import('./dashboardApi');

const USER = 4;
const LAYLA = 7;
const OMAR = 8;
const STAMP = '2026-12-20T10:00:00Z';

let masterKey: Uint8Array;

async function recipient(id: number, name: string, relationship: string, status = 'ready'): Promise<DashboardRecipientRecord> {
  const key = await deriveMetadataKey(masterKey);
  const record = {
    id,
    nameEnc: await sealField(name, key, metadataAad('recipient.name', USER)),
    relationshipEnc: await sealField(relationship, key, metadataAad('recipient.relationship', USER)),
    preferredMethods: ['email' as const],
    isEmergencyContact: false,
    status,
    itemCount: 1,
    attachmentCount: 0,
    attachmentBytes: 0,
  };
  zeroize(key);
  return record;
}

async function message(recipientId: number, title: string, position = 0): Promise<DashboardItemRecord> {
  const { itemId, encrypted } = await createItem({ title, body: '<p>x</p>' }, masterKey, { userId: USER, recipientId });
  return {
    id: itemId,
    recipientId,
    itemType: 'message',
    position,
    createdAt: STAMP,
    updatedAt: STAMP,
    titleEnc: encrypted.titleEnc,
    contentKeyWrapped: encrypted.contentKeyWrapped,
    aadVersion: encrypted.aadVersion,
    attachmentCount: 0,
    attachmentBytes: 0,
  };
}

async function bundle(recipientId: number, title: string, bytes: number): Promise<DashboardItemRecord> {
  const { itemId, encrypted } = await createBundle(title, masterKey, { userId: USER, recipientId });
  return {
    id: itemId,
    recipientId,
    itemType: 'file_bundle',
    position: 0,
    createdAt: STAMP,
    updatedAt: STAMP,
    titleEnc: encrypted.titleEnc,
    contentKeyWrapped: encrypted.contentKeyWrapped,
    aadVersion: encrypted.aadVersion,
    attachmentCount: 2,
    attachmentBytes: bytes,
  };
}

const dashboard = (recipients: DashboardRecipientRecord[], items: DashboardItemRecord[]): DashboardRecord => ({
  checkin: { state: 'not_configured', lastCheckInAt: null, nextCheckInDueAt: null },
  recipients,
  items,
  storage: { limitBytes: 10485760, usedBytes: 0, trashedBytes: 0 },
  security: { passed: 1, total: 4, checks: [] },
  devices: [],
});

describe('openDashboardNames', () => {
  beforeEach(() => {
    masterKey = generateMasterKey();
    vi.clearAllMocks();
  });

  it('opens names, relationships and titles, and carries the counts through', async () => {
    const docs = await bundle(LAYLA, 'Documents — وثائق', 4096);
    const data = dashboard(
      [await recipient(LAYLA, 'Layla Haddad', 'Daughter'), await recipient(OMAR, 'عمر', 'ابن', 'empty')],
      [docs, await message(LAYLA, 'Goodbye', 1)],
    );

    const opened = await openDashboardNames(masterKey, USER, data);

    expect(opened.recipients.map((r) => [r.id, r.name, r.relationship, r.status])).toEqual([
      [LAYLA, 'Layla Haddad', 'Daughter', 'ready'],
      [OMAR, 'عمر', 'ابن', 'empty'],
    ]);
    expect(opened.items.map((i) => [i.id, i.recipientId, i.title, i.attachmentBytes])).toEqual([
      [docs.id, LAYLA, 'Documents — وثائق', 4096],
      [data.items[1].id, LAYLA, 'Goodbye', 0],
    ]);
    expect(reportItemFailure).not.toHaveBeenCalled();
    expect(reportRecipientFieldFailure).not.toHaveBeenCalled();
  });

  it('shows a tampered name as null and reports the recipient by ID only', async () => {
    const damaged = await recipient(LAYLA, 'Layla', 'Daughter');
    // Flip a byte inside the sealed name's ciphertext.
    const raw = Uint8Array.from(atob(damaged.nameEnc), (c) => c.charCodeAt(0));
    raw[raw.length - 3] ^= 0xff;
    damaged.nameEnc = btoa(String.fromCharCode(...raw));

    const opened = await openDashboardNames(masterKey, USER, dashboard([damaged], []));

    expect(opened.recipients[0].name).toBeNull();
    expect(opened.recipients[0].relationship).toBe('Daughter');
    expect(reportRecipientFieldFailure).toHaveBeenCalledExactlyOnceWith('recipient.name', LAYLA, 'recipients');
  });

  it('refuses a name sealed for another account', async () => {
    const key = await deriveMetadataKey(masterKey);
    const foreign = await recipient(LAYLA, 'x', 'y');
    foreign.nameEnc = await sealField('Layla', key, metadataAad('recipient.name', USER + 1));
    zeroize(key);

    const opened = await openDashboardNames(masterKey, USER, dashboard([foreign], []));

    expect(opened.recipients[0].name).toBeNull();
    expect(reportRecipientFieldFailure).toHaveBeenCalledWith('recipient.name', LAYLA, 'recipients');
  });

  it('shows an item filed under the wrong recipient as unreadable and reports it', async () => {
    const stolen = await message(LAYLA, 'Meant for Layla');
    stolen.recipientId = OMAR; // the server re-points it; the AAD still says Layla

    const opened = await openDashboardNames(masterKey, USER, dashboard([await recipient(OMAR, 'Omar', 'Son')], [stolen]));

    expect(opened.items[0].title).toBeNull();
    expect(reportItemFailure).toHaveBeenCalledTimes(1);
    const [error, itemId, surface] = reportItemFailure.mock.calls[0];
    expect(error.part).toBeDefined();
    expect(itemId).toBe(stolen.id);
    expect(surface).toBe('list');
  });

  it('shows a tampered title as null without hiding the other items', async () => {
    const good = await message(LAYLA, 'Fine', 0);
    const bad = await message(LAYLA, 'Broken', 1);
    const raw = Uint8Array.from(atob(bad.titleEnc), (c) => c.charCodeAt(0));
    raw[raw.length - 2] ^= 0x01;
    bad.titleEnc = btoa(String.fromCharCode(...raw));

    const opened = await openDashboardNames(masterKey, USER, dashboard([await recipient(LAYLA, 'Layla', 'Daughter')], [good, bad]));

    expect(opened.items.map((i) => i.title)).toEqual(['Fine', null]);
  });
});

describe('dashboard requests', () => {
  it('fetches the aggregate and posts the device review without a body', async () => {
    apiMock.mockResolvedValue({ ok: true });

    await fetchDashboard();
    await markDevicesReviewed();

    expect(apiMock).toHaveBeenNthCalledWith(1, 'GET', '/dashboard');
    expect(apiMock).toHaveBeenNthCalledWith(2, 'POST', '/auth/sessions/reviewed');
  });
});
