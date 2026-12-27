/**
 * Backup — VAULT-10, Flow 9, docs/19_Decision_Log.md Decision #33. Both halves need the
 * vault unlocked: export reads it, import writes into it under the current Master Key.
 */
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { useBlocker } from 'react-router-dom';
import { Alert } from '../../components/Alert';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { Dialog } from '../../components/Dialog';
import { Input } from '../../components/Input';
import { BackupFileError } from '../../crypto/backup';
import { BACKUP_FORMAT } from '../../crypto/constants';
import { ApiRequestError } from '../../lib/api/client';
import { saveBlob } from '../../lib/saveBlob';
import { formatBytes, formatDate } from '../vault/formatBytes';
import { VaultUnlockGate } from '../vault/VaultUnlockGate';
import { requireMasterKey, useUserId } from '../vault/vaultQueries';
import { exportBackup, StaleKeyError } from './exportBackup';
import { ImportInterruptedError, readBackup, writeBackup, type ImportProgress, type ReadBackup } from './importBackup';
import { VaultEntryError } from './vaultContents';
import './BackupPage.css';

export function Component() {
  return (
    <VaultUnlockGate>
      <BackupContent />
    </VaultUnlockGate>
  );
}

function BackupContent() {
  const { t } = useTranslation('backup');
  const userId = useUserId();

  return (
    <main className="page page--wide">
      <h1>{t('title')}</h1>
      <p className="muted">{t('intro')}</p>
      {userId !== undefined ? (
        <div className="backup-grid">
          <ExportCard userId={userId} />
          <ImportCard userId={userId} />
        </div>
      ) : null}
    </main>
  );
}

/** A translated message for anything export or import can throw. */
function useErrorText() {
  const { t } = useTranslation('backup');

  return (error: unknown): string => {
    if (error instanceof BackupFileError) {
      return t(`errors.${error.reason}`);
    }
    if (error instanceof StaleKeyError) {
      return t('errors.stale');
    }
    if (error instanceof VaultEntryError) {
      return t('errors.damagedEntry');
    }
    if (error instanceof ApiRequestError) {
      return error.error.code === 'QUOTA_EXCEEDED' ? t('errors.quota') : error.error.message;
    }
    return t('common:errors.generic');
  };
}

/** Ask before the tab is closed while something is half done. */
function useLeaveWarning(active: boolean) {
  useEffect(() => {
    if (!active) {
      return;
    }
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [active]);
}

function ExportCard({ userId }: { userId: number }) {
  const { t } = useTranslation('backup');
  const errorText = useErrorText();
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ recipients: number; items: number; files: number } | null>(null);
  useLeaveWarning(busy);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    setDone(null);
    setBusy(true);
    try {
      const result = await exportBackup(requireMasterKey(), userId, password);
      const name = `legacy-vault-${new Date().toISOString().slice(0, 10)}${BACKUP_FORMAT.extension}`;
      saveBlob(new Blob([result.file as BlobPart], { type: 'application/octet-stream' }), name);
      setDone({ recipients: result.recipientCount, items: result.itemCount, files: result.attachmentCount });
      setPassword('');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <h2>{t('export.title')}</h2>
      <p>{t('export.explain')}</p>
      <ul className="backup-notes muted">
        <li>{t('export.credentials')}</li>
        <li>{t('export.excluded')}</li>
        <li>{t('export.keepSafe')}</li>
      </ul>
      {error ? <Alert tone="error">{error}</Alert> : null}
      {done ? <Alert tone="success">{t('export.done', done)}</Alert> : null}
      {busy ? <Alert tone="info">{t('export.working')}</Alert> : null}
      <form className="stack" onSubmit={submit}>
        <Input
          label={t('export.password')}
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <Button type="submit" busy={busy}>
          {t('export.submit')}
        </Button>
      </form>
    </Card>
  );
}

type ImportState =
  | { step: 'choose' }
  | { step: 'checking' }
  | { step: 'ready'; backup: ReadBackup }
  | { step: 'writing'; progress: ImportProgress }
  | { step: 'done'; total: number };

function ImportCard({ userId }: { userId: number }) {
  const { t, i18n } = useTranslation('backup');
  const queryClient = useQueryClient();
  const errorText = useErrorText();
  const fileId = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [kind, setKind] = useState<'password' | 'recoveryKey'>('password');
  const [secret, setSecret] = useState('');
  const [state, setState] = useState<ImportState>({ step: 'choose' });
  const [error, setError] = useState<string | null>(null);
  useLeaveWarning(state.step === 'writing');
  // In-app links don't fire beforeunload; without this the outcome would be lost unseen.
  const blocker = useBlocker(state.step === 'writing');

  const reset = () => {
    setFile(null);
    setSecret('');
    if (fileInput.current) {
      fileInput.current.value = '';
    }
  };

  const check = async (event: FormEvent) => {
    event.preventDefault();
    if (!file) {
      return;
    }
    setError(null);
    setState({ step: 'checking' });
    try {
      const backup = await readBackup(file, kind === 'password' ? { password: secret } : { recoveryKey: secret });
      setSecret('');
      setState({ step: 'ready', backup });
    } catch (err) {
      setError(errorText(err));
      setState({ step: 'choose' });
    }
  };

  const restore = async (backup: ReadBackup) => {
    setError(null);
    const total = backup.plan.recipientCount + backup.plan.itemCount + backup.plan.attachmentCount;
    setState({ step: 'writing', progress: { done: 0, total } });
    try {
      const result = await writeBackup(backup.plan, requireMasterKey(), userId, (progress) => setState({ step: 'writing', progress }));
      setState({ step: 'done', total: result.total });
    } catch (err) {
      if (err instanceof ImportInterruptedError) {
        const cause = err.cause instanceof ApiRequestError ? ` ${errorText(err.cause)}` : '';
        setError(t('import.stopped', { ...err.progress }) + cause);
      } else {
        setError(errorText(err));
      }
      setState({ step: 'choose' });
    } finally {
      reset();
      // Recipients, items, storage and the dashboard may all have changed.
      void queryClient.invalidateQueries();
    }
  };

  return (
    <Card>
      <h2>{t('import.title')}</h2>
      <p>{t('import.explain')}</p>
      {error ? <Alert tone="error">{error}</Alert> : null}
      {state.step === 'done' ? <Alert tone="success">{t('import.done', { total: state.total })}</Alert> : null}

      {state.step === 'choose' || state.step === 'checking' || state.step === 'done' ? (
        <form className="stack" onSubmit={check}>
          <div className="field">
            <label className="field__label" htmlFor={fileId}>
              {t('import.file')}
            </label>
            <input
              ref={fileInput}
              id={fileId}
              className="backup-file"
              type="file"
              accept={BACKUP_FORMAT.extension}
              required
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            />
          </div>
          <fieldset className="backup-secret">
            <legend className="field__label">{t('import.secretLegend')}</legend>
            {(['password', 'recoveryKey'] as const).map((option) => (
              <label key={option} className="backup-secret__option">
                <input
                  type="radio"
                  name="backup-secret"
                  value={option}
                  checked={kind === option}
                  onChange={() => {
                    setKind(option);
                    setSecret('');
                  }}
                />
                {t(option === 'password' ? 'import.withPassword' : 'import.withRecoveryKey')}
              </label>
            ))}
          </fieldset>
          <Input
            label={t(kind === 'password' ? 'import.password' : 'import.recoveryKey')}
            type={kind === 'password' ? 'password' : 'text'}
            autoComplete="off"
            spellCheck={false}
            dir="ltr"
            required
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
          />
          {state.step === 'checking' ? <Alert tone="info">{t('import.checking')}</Alert> : null}
          <Button type="submit" variant="secondary" busy={state.step === 'checking'}>
            {t('import.check')}
          </Button>
        </form>
      ) : null}

      {state.step === 'ready' ? (
        <div className="stack">
          <p>{t('import.found', { date: formatDate(state.backup.createdAt, i18n.language, false) })}</p>
          <p>
            {t('import.counts', {
              recipients: state.backup.plan.recipientCount,
              items: state.backup.plan.itemCount,
              files: state.backup.plan.attachmentCount,
              size: formatBytes(state.backup.plan.attachmentBytes, i18n.language),
            })}
          </p>
          <ul className="backup-names">
            {state.backup.plan.recipients.map((recipient, index) => (
              <li key={index}>
                <bdi>{recipient.input.name}</bdi>
              </li>
            ))}
          </ul>
          <p className="muted">{t('import.emergency')}</p>
          <div className="backup-actions">
            <Button onClick={() => void restore(state.backup)}>{t('import.confirm')}</Button>
            <Button
              variant="ghost"
              onClick={() => {
                reset();
                setState({ step: 'choose' });
              }}
            >
              {t('import.cancel')}
            </Button>
          </div>
        </div>
      ) : null}

      {state.step === 'writing' ? (
        <div className="stack" role="status">
          <progress className="backup-progress" max={state.progress.total || 1} value={state.progress.done} aria-label={t('import.progressLabel')} />
          <p>{t('import.progress', { ...state.progress })}</p>
        </div>
      ) : null}

      <Dialog open={blocker.state === 'blocked'} title={t('import.leaveTitle')} onClose={() => blocker.reset?.()}>
        <p>{t('import.leaveBody')}</p>
        <div className="backup-actions">
          <Button onClick={() => blocker.reset?.()} autoFocus>
            {t('import.stay')}
          </Button>
          <Button variant="ghost" onClick={() => blocker.proceed?.()}>
            {t('import.leave')}
          </Button>
        </div>
      </Dialog>
    </Card>
  );
}
