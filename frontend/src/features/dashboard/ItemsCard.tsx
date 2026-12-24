import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { isolate } from '../vault/bidi';
import { formatBytes } from '../vault/formatBytes';
import type { DashboardItemView, DashboardRecipientView } from './dashboardApi';

/**
 * Every message and file bundle with the storage its files use (DASH-3). The size is the
 * ciphertext bytes of the item's completed files — the unit the quota counts (Decision #32).
 */
export function ItemsCard({
  items,
  recipients,
}: {
  items: DashboardItemView[];
  recipients: DashboardRecipientView[];
}) {
  const { t, i18n } = useTranslation('dashboard');
  const names = new Map(recipients.map((recipient) => [recipient.id, recipient.name]));

  return (
    <>
      {items.length === 0 ? <p className="muted">{t('items.empty')}</p> : null}
      <ul className="dashboard-rows">
        {items.map((item) => {
          const recipientName = names.get(item.recipientId) ?? null;
          const route = item.itemType === 'file_bundle' ? 'files' : 'messages';
          return (
            <li key={item.id} className="dashboard-rows__item">
              <div className="dashboard-rows__main">
                <Link to={`/recipients/${item.recipientId}/${route}/${item.id}`}>
                  <bdi>{item.title ?? t('items.unreadable')}</bdi>
                </Link>
                <span className="muted">
                  {' · '}
                  {t(`items.${item.itemType}`)}
                  {recipientName !== null ? (
                    <>
                      {' · '}
                      {t('items.forRecipient', { name: isolate(recipientName) })}
                    </>
                  ) : null}
                </span>
              </div>
              <div className="dashboard-rows__meta muted">
                {item.attachmentCount > 0 ? (
                  <span>
                    {t('items.fileCount', { n: item.attachmentCount })} · {formatBytes(item.attachmentBytes, i18n.language)}
                  </span>
                ) : (
                  <span>{t('items.noFiles')}</span>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </>
  );
}
