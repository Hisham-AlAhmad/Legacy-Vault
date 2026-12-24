import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Alert } from '../../components/Alert';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { getMasterKey, useVaultKey } from '../../lib/vaultKey';
import { fetchMe } from '../auth/authApi';
import { DeviceList } from '../security/DeviceList';
import { formatBytes } from '../vault/formatBytes';
import { StorageMeter } from '../vault/StorageMeter';
import { fetchDashboard, markDevicesReviewed, openDashboardNames } from './dashboardApi';
import { ItemsCard } from './ItemsCard';
import { RecipientsCard } from './RecipientsCard';
import { SecurityChecklist } from './SecurityChecklist';
import './DashboardPage.css';

/**
 * The dashboard — DASH-1…6, CHECKIN-8 (docs/19_Decision_Log.md Decision #32). One request
 * returns everything. The check-in panel stays the most prominent element
 * (docs/03_UI_UX_Guidelines.md §7) and is an honest placeholder until Phase 3 makes it real.
 *
 * Names and titles are sealed on the server; they are opened here while the vault is
 * unlocked. After a page reload the vault is locked (Decision #12): the parts that need no
 * key still show, and the lists say why they are not.
 */
export function DashboardPage() {
  const { t, i18n } = useTranslation('dashboard');
  const queryClient = useQueryClient();
  const { unlocked } = useVaultKey();
  const { data: user } = useQuery({ queryKey: ['me'], queryFn: fetchMe });
  const userId = user?.id;
  const [reviewNotice, setReviewNotice] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);

  // Keyed by `unlocked` so unlocking the vault re-opens the names. Always refetched on
  // mount: edits elsewhere would otherwise show up to 30 s late.
  const query = useQuery({
    queryKey: ['dashboard', userId, unlocked],
    enabled: userId !== undefined,
    staleTime: 0,
    refetchOnMount: 'always',
    queryFn: async () => {
      const dashboard = await fetchDashboard();
      const masterKey = getMasterKey();
      const names = masterKey ? await openDashboardNames(masterKey, userId!, dashboard) : null;
      return { dashboard, names };
    },
  });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
    void queryClient.invalidateQueries({ queryKey: ['sessions'] });
  };

  const review = useMutation({
    mutationFn: markDevicesReviewed,
    onSuccess: () => {
      setReviewNotice({ tone: 'success', text: t('devices.reviewedDone') });
      refresh();
    },
    onError: () => setReviewNotice({ tone: 'error', text: t('devices.reviewError') }),
  });

  const data = query.data;
  const dashboard = data?.dashboard;
  const names = data?.names ?? null;
  const itemBytes = dashboard?.items.reduce((sum, item) => sum + item.attachmentBytes, 0) ?? 0;
  const unaccounted = dashboard ? Math.max(0, dashboard.storage.usedBytes - itemBytes) : 0;

  return (
    <main className="page page--wide">
      <h1>{t('title')}</h1>

      {query.isError ? <Alert tone="error">{t('loadError')}</Alert> : null}

      <div className="dashboard-grid">
        <Card className="dashboard-grid__checkin">
          <h2>{t('checkin.title')}</h2>
          <p className="muted">{t('checkin.placeholder')}</p>
        </Card>

        {dashboard && dashboard.recipients.length === 0 ? (
          <Card>
            <h2>{t('empty.title')}</h2>
            <p className="muted">{t('empty.body')}</p>
            <Link to="/recipients">{t('empty.cta')}</Link>
          </Card>
        ) : null}

        {dashboard ? (
          <>
            <Card>
              <h2>{t('securityScore.title')}</h2>
              <SecurityChecklist security={dashboard.security} />
            </Card>

            <Card>
              <h2>{t('storage.title')}</h2>
              <StorageMeter storage={dashboard.storage} />
              {unaccounted > 0 ? (
                <p className="muted">
                  {t('storage.inItems', { size: formatBytes(itemBytes, i18n.language) })}{' '}
                  {t('storage.rest', { size: formatBytes(unaccounted, i18n.language) })}
                </p>
              ) : null}
            </Card>

            {names ? (
              <>
                <Card>
                  <h2>{t('recipients.title')}</h2>
                  <RecipientsCard recipients={names.recipients} />
                </Card>
                <Card>
                  <h2>{t('items.title')}</h2>
                  <ItemsCard items={names.items} recipients={names.recipients} />
                </Card>
              </>
            ) : (
              <Card className="dashboard-grid__wide">
                <h2>{t('locked.title')}</h2>
                <p className="muted">{t('locked.body')}</p>
                <p>{t('locked.counts', { recipients: dashboard.recipients.length, items: dashboard.items.length })}</p>
                <Link to="/recipients">{t('locked.cta')}</Link>
              </Card>
            )}

            <Card className="dashboard-grid__wide" id="trusted-devices">
              <h2>{t('devices.title')}</h2>
              <p className="muted">{t('devices.explain')}</p>
              {reviewNotice ? <Alert tone={reviewNotice.tone}>{reviewNotice.text}</Alert> : null}
              <DeviceList sessions={dashboard.devices} onRevoked={refresh} />
              <Button variant="secondary" busy={review.isPending} onClick={() => review.mutate()}>
                {t('devices.reviewed')}
              </Button>
            </Card>
          </>
        ) : null}
      </div>
    </main>
  );
}
