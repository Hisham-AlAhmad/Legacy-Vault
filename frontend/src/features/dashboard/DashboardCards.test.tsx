// @vitest-environment jsdom
/**
 * The dashboard's presentational cards — Phase 2e (DASH-2, DASH-3, DASH-5, Decision #32).
 * Rendered with react-dom in jsdom. Checks the things easy to get wrong: status and
 * done/to-do are always words (never colour or icon alone), an unknown status is neutral,
 * damaged names are flagged instead of shown as blanks, sizes are formatted per locale,
 * and names stay direction-safe.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import i18n from '../../i18n';
import type { DashboardRecord } from '../../lib/api/types';
import type { DashboardItemView, DashboardRecipientView } from './dashboardApi';
import { ItemsCard } from './ItemsCard';
import { RecipientsCard } from './RecipientsCard';
import { SecurityChecklist } from './SecurityChecklist';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

async function render(node: React.ReactNode) {
  await act(async () => root.render(<MemoryRouter>{node}</MemoryRouter>));
}

const recipient = (overrides: Partial<DashboardRecipientView> = {}): DashboardRecipientView => ({
  id: 7,
  name: 'Layla',
  relationship: 'Daughter',
  isEmergencyContact: false,
  status: 'ready',
  itemCount: 2,
  attachmentCount: 3,
  attachmentBytes: 2048,
  ...overrides,
});

const item = (overrides: Partial<DashboardItemView> = {}): DashboardItemView => ({
  id: '0b7f3a52-6c1e-4d8a-9f2b-3c4d5e6f7a8b',
  recipientId: 7,
  itemType: 'file_bundle',
  title: 'Documents',
  attachmentCount: 2,
  attachmentBytes: 1536,
  ...overrides,
});

const security = (passedKeys: string[]): DashboardRecord['security'] => {
  const keys = ['recovery_key_acknowledged', 'two_factor', 'emergency_contact', 'devices_reviewed'] as const;
  return {
    passed: passedKeys.length,
    total: 4,
    checks: keys.map((key) => ({ key, passed: passedKeys.includes(key) })),
  };
};

describe('dashboard cards', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  describe('SecurityChecklist', () => {
    it('shows "n of 4" and says done or to-do in words for every check', async () => {
      await render(<SecurityChecklist security={security(['recovery_key_acknowledged', 'two_factor'])} />);

      expect(container.querySelector('.dashboard-score')!.textContent).toBe('2 of 4 done');
      const rows = [...container.querySelectorAll('li')].map((li) => li.textContent);
      expect(rows[0]).toContain('Recovery Key saved — Done');
      expect(rows[1]).toContain('Two-factor authentication — Done');
      expect(rows[2]).toContain('Emergency contact set — To do');
      expect(rows[3]).toContain('Devices reviewed recently — To do');
    });

    it('links each unfinished check to where it is fixed, and nothing for finished ones', async () => {
      await render(<SecurityChecklist security={security(['recovery_key_acknowledged'])} />);

      const links = [...container.querySelectorAll('a')].map((a) => [a.textContent, a.getAttribute('href')]);
      expect(links).toEqual([
        ['Set it up', '/security'],
        ['Add one', '/recipients'],
        ['Review them below', '#trusted-devices'],
      ]);
    });

    it('is complete in Arabic too', async () => {
      await i18n.changeLanguage('ar');
      await render(<SecurityChecklist security={security([])} />);

      expect(container.querySelector('.dashboard-score')!.textContent).toBe('أُنجز 0 من 4');
      expect(container.textContent).not.toContain('securityScore.'); // no raw keys leaking through
    });
  });

  describe('RecipientsCard', () => {
    it('shows name, relationship, status in words, counts and size', async () => {
      await render(<RecipientsCard recipients={[recipient({ isEmergencyContact: true })]} />);

      const text = container.textContent!;
      expect(text).toContain('Layla');
      expect(text).toContain('Daughter');
      expect(text).toContain('Ready to deliver');
      expect(text).toContain('Items: 2');
      expect(text).toContain('Files: 3 · 2 kB');
      expect(text).toContain('Emergency contact');
      expect(container.querySelector('a')!.getAttribute('href')).toBe('/recipients/7/messages');
      expect(container.querySelector('li bdi')!.textContent).toBe('Layla'); // direction-isolated
    });

    it('treats a recipient with nothing written as empty, and an unknown status neutrally', async () => {
      await render(
        <RecipientsCard
          recipients={[
            recipient({ id: 1, status: 'empty', itemCount: 0, attachmentCount: 0, attachmentBytes: 0 }),
            recipient({ id: 2, status: 'delivered_somehow' }),
          ]}
        />,
      );

      const statuses = [...container.querySelectorAll('.dashboard-status')].map((s) => s.textContent);
      expect(statuses).toEqual(['Nothing written yet', 'Status unavailable']);
      expect(container.textContent).not.toContain('Files: 0');
    });

    it('flags a name that failed its integrity check instead of showing a blank', async () => {
      await render(<RecipientsCard recipients={[recipient({ name: null })]} />);

      expect(container.textContent).toContain('Unreadable name');
      expect(container.textContent).toContain('could not be decrypted and may have been altered');
    });

    it('says so when there are no recipients', async () => {
      await render(<RecipientsCard recipients={[]} />);

      expect(container.textContent).toContain('No recipients yet.');
    });
  });

  describe('ItemsCard', () => {
    it('shows each item with its recipient, type and storage, linking to the right editor', async () => {
      await render(
        <ItemsCard
          recipients={[recipient()]}
          items={[
            item(),
            item({ id: '1c8e4b63-7d2f-4e9b-8a3c-4d5e6f7a8b9c', itemType: 'message', title: 'Goodbye', attachmentCount: 0, attachmentBytes: 0 }),
          ]}
        />,
      );

      const rows = [...container.querySelectorAll('li')];
      expect(rows[0].textContent).toContain('Documents');
      expect(rows[0].textContent).toContain('Files');
      expect(rows[0].textContent).toContain('For ⁨Layla⁩');
      expect(rows[0].textContent).toContain('Files: 2 · 1.5 kB');
      expect(rows[1].textContent).toContain('Message');
      expect(rows[1].textContent).toContain('No files');

      const hrefs = [...container.querySelectorAll('a')].map((a) => a.getAttribute('href'));
      expect(hrefs).toEqual([
        '/recipients/7/files/0b7f3a52-6c1e-4d8a-9f2b-3c4d5e6f7a8b',
        '/recipients/7/messages/1c8e4b63-7d2f-4e9b-8a3c-4d5e6f7a8b9c',
      ]);
    });

    it('shows an unreadable title as a flagged entry, not an empty link', async () => {
      await render(<ItemsCard recipients={[recipient()]} items={[item({ title: null })]} />);

      expect(container.querySelector('a')!.textContent).toBe('Unreadable entry');
    });

    it('formats sizes with Western digits in Arabic', async () => {
      await i18n.changeLanguage('ar');
      await render(<ItemsCard recipients={[recipient()]} items={[item({ attachmentBytes: 1536 })]} />);

      expect(container.textContent).toMatch(/1\.5/);
      expect(container.textContent).not.toMatch(/[٠-٩]/);
    });

    it('says so when nothing has been written', async () => {
      await render(<ItemsCard recipients={[]} items={[]} />);

      expect(container.textContent).toContain('Nothing written yet.');
    });
  });
});
