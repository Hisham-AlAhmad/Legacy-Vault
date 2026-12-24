import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import type { DashboardRecord, SecurityCheckKey } from '../../lib/api/types';

/** Where each unfinished check is fixed (DASH-5). */
const FIX_LINK: Partial<Record<SecurityCheckKey, string>> = {
  two_factor: '/security',
  emergency_contact: '/recipients',
  devices_reviewed: '#trusted-devices',
};

/**
 * The security score as a plain checklist — "n of 4", one line per check, and a way to fix
 * each one (DASH-5, Decision #32). Done/to-do is carried by an icon AND a text label, never
 * by colour alone (docs/03_UI_UX_Guidelines.md §6).
 */
export function SecurityChecklist({ security }: { security: DashboardRecord['security'] }) {
  const { t } = useTranslation('dashboard');

  return (
    <>
      <p className="dashboard-score" aria-live="polite">
        {t('securityScore.summary', { passed: security.passed, total: security.total })}
      </p>
      <ul className="dashboard-checklist">
        {security.checks.map((check) => {
          const fix = FIX_LINK[check.key];
          return (
            <li
              key={check.key}
              className={`dashboard-checklist__item${check.passed ? ' dashboard-checklist__item--done' : ''}`}
            >
              {t(`securityScore.checks.${check.key}`)}
              <span className="dashboard-checklist__state">
                {' '}
                — {check.passed ? t('securityScore.done') : t('securityScore.todo')}
              </span>
              {!check.passed && fix ? (
                <>
                  {' '}
                  {fix.startsWith('#') ? (
                    <a href={fix}>{t(`securityScore.fix.${check.key}`)}</a>
                  ) : (
                    <Link to={fix}>{t(`securityScore.fix.${check.key}`)}</Link>
                  )}
                </>
              ) : null}
            </li>
          );
        })}
      </ul>
    </>
  );
}
