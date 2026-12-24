import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Alert } from '../../components/Alert';
import { formatBytes } from '../vault/formatBytes';
import type { DashboardRecipientView } from './dashboardApi';

const KNOWN_STATUSES = ['ready', 'empty'] as const;

/**
 * Recipients with a derived status (DASH-2, Decision #32). The status is words plus an icon;
 * an unknown value (a later phase's delivery state) is shown neutrally, never guessed at.
 */
export function RecipientsCard({ recipients }: { recipients: DashboardRecipientView[] }) {
  const { t, i18n } = useTranslation('dashboard');
  const damaged = recipients.some((recipient) => recipient.name === null || recipient.relationship === null);

  return (
    <>
      {damaged ? <Alert tone="warning">{t('recipients.integrity')}</Alert> : null}
      {recipients.length === 0 ? <p className="muted">{t('recipients.empty')}</p> : null}
      <ul className="dashboard-rows">
        {recipients.map((recipient) => {
          const status = (KNOWN_STATUSES as readonly string[]).includes(recipient.status) ? recipient.status : 'unknown';
          return (
            <li key={recipient.id} className="dashboard-rows__item">
              <div className="dashboard-rows__main">
                <Link to={`/recipients/${recipient.id}/messages`}>
                  <bdi>{recipient.name ?? t('recipients.unreadableName')}</bdi>
                </Link>
                {recipient.relationship ? (
                  <span className="muted">
                    {' · '}
                    <bdi>{recipient.relationship}</bdi>
                  </span>
                ) : null}
                {recipient.isEmergencyContact ? (
                  <span className="dashboard-badge">{t('recipients.emergency')}</span>
                ) : null}
              </div>
              <div className="dashboard-rows__meta muted">
                <span className={`dashboard-status dashboard-status--${status}`}>{t(`recipients.status.${status}`)}</span>
                <span>{t('recipients.itemCount', { n: recipient.itemCount })}</span>
                {recipient.attachmentCount > 0 ? (
                  <span>
                    {t('recipients.fileCount', { n: recipient.attachmentCount })} ·{' '}
                    {formatBytes(recipient.attachmentBytes, i18n.language)}
                  </span>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
      <Link to="/recipients">{t('recipients.manage')}</Link>
    </>
  );
}
