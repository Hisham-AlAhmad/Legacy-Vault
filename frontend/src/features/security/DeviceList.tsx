import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Alert } from '../../components/Alert';
import { Button } from '../../components/Button';
import { Input } from '../../components/Input';
import { ApiRequestError } from '../../lib/api/client';
import type { SessionEntry } from '../../lib/api/types';
import { revokeSession } from '../auth/authApi';
import './DeviceList.css';

interface DeviceListProps {
  sessions: SessionEntry[];
  /** Called after a session was revoked, so the owner of the data can refetch it. */
  onRevoked: () => void;
}

/**
 * Trusted devices / active sessions with a revoke action — AUTH-6, DASH-6, Flow 10.
 * Revoking another session needs no password; revoking THIS one does (step 3 of Flow 10).
 * Shared by the Security page and the dashboard so both follow the same rules.
 */
export function DeviceList({ sessions, onRevoked }: DeviceListProps) {
  const { t } = useTranslation('dashboard');
  const [passwordFor, setPasswordFor] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);

  const revoke = useMutation({
    mutationFn: ({ id, pw }: { id: string; pw?: string }) => revokeSession(id, pw),
    onSuccess: () => {
      setPasswordFor(null);
      setPassword('');
      setError(null);
      onRevoked();
    },
    onError: (err) =>
      setError(err instanceof ApiRequestError ? err.error.message : t('common:errors.generic')),
  });

  return (
    <>
      {error ? <Alert tone="error">{error}</Alert> : null}
      {!sessions.length ? <p className="muted">{t('security.sessions.empty')}</p> : null}
      <ul className="device-list">
        {sessions.map((session) => (
          <li key={session.id} className="device-list__item">
            <div>
              <p>
                {session.deviceLabel ?? session.userAgent ?? '—'}{' '}
                {session.isCurrent ? <strong>· {t('security.sessions.current')}</strong> : null}
                {session.deviceTrusted ? <span className="muted"> · {t('security.sessions.trusted')}</span> : null}
              </p>
              <p className="muted">
                {session.ipAddress} · {t('security.sessions.lastActive')}:{' '}
                {new Date(session.lastActiveAt).toLocaleString()}
              </p>
              {passwordFor === session.id ? (
                <form
                  className="stack"
                  onSubmit={(e) => {
                    e.preventDefault();
                    revoke.mutate({ id: session.id, pw: password });
                  }}
                >
                  <Input
                    label={t('security.sessions.revokeCurrentNeedsPassword')}
                    type="password"
                    autoComplete="current-password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                  <Button type="submit" variant="secondary" busy={revoke.isPending}>
                    {t('security.sessions.revoke')}
                  </Button>
                </form>
              ) : (
                <Button
                  variant="ghost"
                  onClick={() => (session.isCurrent ? setPasswordFor(session.id) : revoke.mutate({ id: session.id }))}
                >
                  {t('security.sessions.revoke')}
                </Button>
              )}
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}
