import { lazy, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { OAuthProvider } from '../auth';
import { detectPlatform } from '../devices';
import { isBetaHost } from '../hosts';
import { isHomelabMode } from '../homelab';
import { AppleIcon, GithubIcon, GoogleIcon, PROVIDER_CONTINUE_KEY, PROVIDER_ORDER } from '../providerIcons';
import { Checkbox } from '../ui';

/** Native (Tauri) build - desktop or mobile wrapper, not the web app.
 *  Checked dynamically so tests and embedded shells see the live runtime. */
export function isInstalledApp(): boolean {
  return detectPlatform() !== 'web';
}

export type Mode = 'choose' | 'create' | 'import' | 'signin' | 'restore';

/** Sign-in order: one list for every screen that offers the providers. */
export const OAUTH_ORDER = PROVIDER_ORDER;

/** The provider logins return to use.privacynotes.app, never to the beta
 *  site, so on beta the buttons stay disabled and only the phrase signs in
 *  (GitHub #847). */
export const OAUTH_OFF = isBetaHost() || isHomelabMode();

export const OAUTH_META: Record<OAuthProvider, {
  Icon: () => ReactNode;
  labelKey: string;
  /** The brand, printed untranslated in every language. */
  name: string;
}> = {
  google: { Icon: GoogleIcon, labelKey: PROVIDER_CONTINUE_KEY.google, name: 'Google' },
  apple: { Icon: AppleIcon, labelKey: PROVIDER_CONTINUE_KEY.apple, name: 'Apple' },
  github: { Icon: GithubIcon, labelKey: PROVIDER_CONTINUE_KEY.github, name: 'GitHub' },
};

/**
 * The length choice of a new account (security/PhraseLengthChoice.tsx), loaded
 * only when it shows: onboarding is on the boot path, and before launch only a
 * dev build shows the choice (phraseLaunch.ts).
 */
export const PhraseLengthChoice = lazy(() => import('../security/PhraseLengthChoice').then((m) => ({ default: m.PhraseLengthChoice })));

/** A sign-up option: a checkbox with a bold label and one line under it. */
function OptionCheckbox({ checked, onChange, label, description, tone, disabled }: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  description: string;
  /** A line that names a risk (warning) or a safe state (success). */
  tone?: 'warning' | 'success';
  disabled?: boolean;
}) {
  return (
    <Checkbox
      card
      checked={checked}
      disabled={disabled}
      onChange={(e) => onChange(e.target.checked)}
      label={<span className="font-medium">{label}</span>}
      description={
        <span className={`leading-relaxed text-pretty ${tone === 'warning' ? 'text-warning' : tone === 'success' ? 'text-success' : ''}`}>
          {description}
        </span>
      }
    />
  );
}

export function TrustDeviceCheckbox({
  trustDevice,
  onTrustDeviceChange,
  disabled,
  description,
}: {
  trustDevice: boolean;
  onTrustDeviceChange: (v: boolean) => void;
  disabled?: boolean;
  description?: string;
}) {
  const { t } = useTranslation('auth');
  return (
    <OptionCheckbox
      checked={trustDevice}
      onChange={onTrustDeviceChange}
      label={t('trustDevice.label')}
      description={description ?? t('trustDevice.description')}
      disabled={disabled}
    />
  );
}

/**
 * Whether a new account's notes sync, set as the sync pause
 * before the sign-in. The line under it says what each state means: off, the
 * notes live only in this browser or app; on, `restoreBy` brings them back.
 */
export function SyncCheckbox({ syncOn, onSyncOnChange, restoreBy, localOnly = false }: {
  syncOn: boolean;
  onSyncOnChange: (v: boolean) => void;
  restoreBy: 'phrase' | 'login';
  /** True on installed apps for phrase creation: Sync off starts completely
   *  offline without contacting our servers. */
  localOnly?: boolean;
}) {
  const { t } = useTranslation('auth');
  const off = detectPlatform() === 'web'
    ? 'syncChoice.offWeb'
    : localOnly
      ? 'syncChoice.offAppLocalOnly'
      : 'syncChoice.offApp';
  const on = restoreBy === 'login' ? 'syncChoice.onLogin' : 'syncChoice.onPhrase';
  return (
    <OptionCheckbox
      checked={syncOn}
      onChange={onSyncOnChange}
      label={t('syncChoice.label')}
      description={t(syncOn ? on : off)}
      tone={syncOn ? 'success' : localOnly ? undefined : 'warning'}
    />
  );
}
