import { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowCounterClockwise, CaretDown, Check, Download, KeyReturn, Lock, Password, Scales } from '../icons';
import { useAuth } from '../auth';
import { readResumablePhrase } from '../phraseAtRest';
import { isTrustedDevice } from '../trustStorage';
import { warmAuthEdgeFunctions } from '../devices';
import { ensureOwnStorageLoaded } from '../i18n';
import { PrivacyLadder } from '../PrivacyLadder';
import { isUnsyncedLocalVault } from '../localOnly';
import { isHomelabMode } from '../homelab';
import { HomelabServerPanel } from '../HomelabServerPanel';
import { marketingHomeHref } from '../siteLinks';
import { Badge, Button, ButtonRow, TextField } from '../ui';
import { isImeComposing } from '../imeComposing';
import { isInstalledApp, OAUTH_META, OAUTH_OFF, OAUTH_ORDER } from './shared';
import type { Mode } from './shared';

export function ChooseMode({ onPick }: { onPick: (m: Mode) => void }) {
  const { t } = useTranslation('auth');
  const { signInWithOAuth, completeDesktopOAuth, signInWithPhrase, unlockLocally } = useAuth();
  const [oauthPending, setOauthPending] = useState<null | 'google' | 'apple' | 'github'>(
    null
  );
  const [oauthError, setOauthError] = useState<string | null>(null);
  const [ladderOpen, setLadderOpen] = useState(false);
  // Non-null once a desktop sign-in is waiting for the code the browser is
  // showing. Desktop gets no callback of its own: no desktop operating system
  // can say which application owns a custom scheme, so the browser stops on
  // our own return page and the person carries the code across.
  const [pastedCode, setPastedCode] = useState<string | null>(null);
  const [pasteBusy, setPasteBusy] = useState(false);
  // Set when this install still holds a usable phrase while showing this
  // screen. A boot that could not finish its handshake lands here on purpose
  // and leaves the phrase alone, because an unreachable server is not a
  // verdict; a deliberate sign-out clears it first and never reaches this.
  const [resumable, setResumable] = useState<string | null>(null);
  const [resumeBusy, setResumeBusy] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void readResumablePhrase().then((p) => {
      if (cancelled) return;
      setResumable(p);
      // A held phrase makes the resume button the likely next click, and
      // it starts the handshake at once - unless this device holds a
      // local-only vault, which resumes offline without contacting the server.
      if (p && !isUnsyncedLocalVault()) warmAuthEdgeFunctions();
    });
    return () => { cancelled = true; };
  }, []);
  // In the apps the phrase can sit under a device key whose store failed for
  // a moment at boot (busy, or a keyring still locked). Coming back to the
  // window asks again, silently, so the resume button appears once it opens.
  useEffect(() => {
    if (resumable) return;
    let cancelled = false;
    function recheck(): void {
      if (document.visibilityState !== 'visible') return;
      void readResumablePhrase().then((p) => {
        if (cancelled || !p) return;
        setResumable(p);
        if (!isUnsyncedLocalVault()) warmAuthEdgeFunctions();
      });
    }
    window.addEventListener('focus', recheck);
    document.addEventListener('visibilitychange', recheck);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', recheck);
      document.removeEventListener('visibilitychange', recheck);
    };
  }, [resumable]);

  // Restore from my storage (S6): offered on a device that holds no account's data, and where this app cannot ask
  // for a storage's secret, a line that names the apps that can (restoreEntryHere). It does not wait for the server
  // switch (ownStorageRelease.ts): only a signed-in view reads that, and the restore needs nothing of ours.
  const [restoreEntry, setRestoreEntry] = useState<'offer' | 'apps' | null>(null);
  useEffect(() => {
    let cancelled = false;
    void import('../RestoreFromStorage')
      .then(async (restore) => {
        await ensureOwnStorageLoaded();
        const entry = await restore.restoreEntryHere();
        if (!cancelled) setRestoreEntry(entry);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  // Reset "Redirecting..." state when the user navigates back via browser
  // Back button. The OAuth redirect navigates away entirely; if the user
  // hits Back, the browser restores this page from bfcache (pageshow with
  // persisted=true) or re-renders it (popstate). Without this reset the
  // button stays stuck on "Redirecting..." until a manual refresh.
  // See: github.com/LifetimeLabsHQ/PrivacyNotes.app/issues/123
  useEffect(() => {
    function reset() { setOauthPending(null); }
    function handlePageShow(e: PageTransitionEvent) {
      if (e.persisted) reset();
    }
    window.addEventListener('pageshow', handlePageShow);
    window.addEventListener('popstate', reset);
    return () => {
      window.removeEventListener('pageshow', handlePageShow);
      window.removeEventListener('popstate', reset);
    };
  }, []);

  async function handleOAuth(provider: 'google' | 'apple' | 'github') {
    setOauthError(null);
    setOauthPending(provider);
    // The handshake follows the provider round trip, which gives the
    // isolates time to boot.
    warmAuthEdgeFunctions();
    const result = await signInWithOAuth(provider);
    // On failure we surface the error inline and clear the pending state so
    // the user can retry. On success the browser takes over, except on
    // desktop, where it stops on our return page and hands the code back
    // through the person: show the box that asks for it, or the button sits
    // on "Redirecting..." waiting for a callback that never arrives.
    if (!result.ok) {
      setOauthError(result.error);
      setOauthPending(null);
      return;
    }
    if (result.awaitPastedCode) {
      setOauthPending(null);
      setPastedCode('');
    }
  }

  async function handleResume() {
    if (!resumable || resumeBusy) return;
    setOauthError(null);
    setResumeBusy(true);
    // An unsynced local vault whose OS keyring was locked at boot resumes straight
    // into local mode without contacting any server.
    if (isUnsyncedLocalVault()) {
      if (!(await unlockLocally(resumable))) {
        setOauthError(t('signIn.failedUnexpectedly'));
      }
      setResumeBusy(false);
      return;
    }
    // Trust stays as this device already had it: the phrase is on disk
    // because a previous sign-in put it there, so carrying on is not a new
    // trust decision. A failure leaves the offer in place and says why.
    // The stored phrase, not one typed: a device the owner removed is signed
    // out rather than brought back (register-device `reactivate`).
    // The answer is an object, never falsy: its `ok` says whether it worked.
    const result = await signInWithPhrase(resumable, isTrustedDevice(), false, undefined, false);
    setResumeBusy(false);
    if (!result.ok) setOauthError(result.error || t('chooseMode.resumeFailed'));
  }

  async function handlePastedCode() {
    if (pasteBusy) return;
    setOauthError(null);
    setPasteBusy(true);
    const result = await completeDesktopOAuth(pastedCode ?? '');
    setPasteBusy(false);
    // A success replaces this whole screen, so only a failure needs handling:
    // keep the box open with the reason beside it, because the person is
    // looking at the box rather than at the buttons above it.
    if (!result.ok) setOauthError(result.error);
  }

  // ---------- Default: normal login options ----------
  const installed = isInstalledApp();

  // Deliberately quieter than the buttons around it: it is not a way to sign
  // in, and at equal weight it read as one.
  const compareToggle = (
    <button
      type="button"
      onClick={() => setLadderOpen((v) => !v)}
      aria-expanded={ladderOpen}
      aria-controls="pn-signin-ladder"
      className="w-full rounded-lg border border-[var(--wl-line)] hover:bg-[var(--wl-tint)] px-4 py-3 text-[var(--wl-sub)] flex items-center justify-center gap-2 transition"
    >
      <Scales aria-hidden="true" />
      {t('chooseMode.compareOptions')}
      <CaretDown
        aria-hidden="true"
        className={`transition-transform ${ladderOpen ? 'rotate-180' : ''}`}
      />
    </button>
  );

  return (
    <div className="space-y-6">
      <h3 className="text-display-3 sm:text-display-4 font-black tracking-tight text-[var(--wl-ink)]">
        {t('chooseMode.welcomeBack')}
      </h3>

      {resumable && (
        <div className="rounded-2xl border border-[var(--wl-line)] bg-[var(--wl-bg)] shadow-sm p-5 flex flex-col gap-3">
          <div>
            <div className="text-body font-semibold text-[var(--wl-ink)]">
              {t('chooseMode.resumeTitle')}
            </div>
            <div className="text-small text-[var(--wl-sub)] mt-0.5">
              {t('chooseMode.resumeSubtitle')}
            </div>
          </div>
          <Button
            action="next"
            variant="primary"
            disabled={resumeBusy}
            onClick={() => void handleResume()}
            className="w-full py-3"
          >
            {resumeBusy ? t('chooseMode.resumeWorking') : t('chooseMode.resumeAction')}
          </Button>
        </div>
      )}

      {/* Desktop OAuth stops on our return page, so the next step is here,
          above both cards and in the accent colour: it is the one thing left
          to do, and at the foot of a card it read as an afterthought. */}
      {pastedCode !== null && (
        <div className="rounded-2xl border-2 border-[var(--wl-pro)] bg-[var(--wl-tint-blue)] shadow-sm p-5 flex flex-col gap-3 sm:flex-row sm:items-center sm:gap-4">
          <div className="sm:w-56 sm:shrink-0">
            <div className="text-body font-semibold text-[var(--wl-ink)]">
              {t('chooseMode.desktopCodeTitle')}
            </div>
            <div className="text-small text-[var(--wl-sub)] mt-0.5">
              {t('chooseMode.desktopCodeHint')}
            </div>
          </div>
          <div className="flex-1 min-w-0 space-y-2">
            <TextField
              type="text"
              autoFocus
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
              value={pastedCode}
              onChange={(e) => setPastedCode(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !isImeComposing(e)) void handlePastedCode(); }}
              placeholder={t('chooseMode.desktopCodePlaceholder')}
              className="w-full font-mono"
            />
            <ButtonRow>
              <Button
                action="cancel"
                disabled={pasteBusy}
                onClick={() => { setPastedCode(null); setOauthError(null); }}
              />
              <Button
                action="next"
                variant="primary"
                disabled={pasteBusy || !pastedCode.trim()}
                onClick={() => void handlePastedCode()}
              >
                {pasteBusy ? t('auth:chooseMode.resumeWorking') : t('auth:chooseMode.resumeAction')}
              </Button>
            </ButtonRow>
            {oauthError && (
              <p className="text-body text-danger">{oauthError}</p>
            )}
          </div>
        </div>
      )}

      <div className="grid sm:grid-cols-2 gap-4">
        {/* Easy & Convenient - OAuth providers (or Homelab server setup in homelab mode) */}
        {isHomelabMode() ? (
          <HomelabServerPanel variant="card" />
        ) : (
        <div className="rounded-2xl border border-[var(--wl-line)] bg-[var(--wl-bg)] shadow-sm p-3.5 sm:p-5 flex flex-col gap-3">
          <div className="flex-1 flex flex-col items-center text-center">
            <div className="mb-2 flex flex-wrap items-center justify-center gap-1.5">
              <Badge tone="info">{t('chooseMode.oneClickLogin')}</Badge>
              <Badge tone="info">{t('chooseMode.syncsAcrossDevices')}</Badge>
            </div>
            <div className="text-body font-semibold text-[var(--wl-ink)]">
              {t('chooseMode.easyTitle')}
            </div>
            <div className="text-small text-[var(--wl-sub)] mt-0.5 text-balance">
              {t('chooseMode.easySubtitle')}
            </div>
          </div>
          <div className="space-y-2">
            {OAUTH_ORDER.map((p) => {
              const { Icon, labelKey } = OAUTH_META[p];
              return (
                <button
                  key={p}
                  type="button"
                  disabled={OAUTH_OFF || oauthPending !== null}
                  onClick={() => handleOAuth(p)}
                  className="w-full rounded-lg border border-[var(--wl-line)] bg-[var(--wl-card)] px-4 py-3 font-medium text-[var(--wl-ink)] flex items-center justify-center gap-2.5 hover:bg-[var(--wl-tint)] transition disabled:opacity-60 disabled:cursor-not-allowed"
                >
                  <Icon />
                  {oauthPending === p ? t('chooseMode.redirecting') : t(labelKey)}
                </button>
              );
            })}
          </div>
          {oauthError && pastedCode === null && (
            <p className="text-body text-danger">{oauthError}</p>
          )}
        </div>
        )}

        {/* Local-only (apps) / Anonymous phrase (web) */}
        <div className="rounded-2xl border border-[var(--wl-line)] bg-[var(--wl-bg)] shadow-sm p-3.5 sm:p-5 flex flex-col gap-3">
          <div className="flex-1 flex flex-col items-center text-center">
            <div className="mb-2 flex flex-wrap items-center justify-center gap-1.5">
              {installed ? (
                <>
                  <Badge tone="success">{t('chooseMode.noAccount')}</Badge>
                  <Badge tone="success">{t('chooseMode.worksOffline')}</Badge>
                  <Badge tone="success">{t('ladder.zeroKnowledge')}</Badge>
                </>
              ) : (
                <>
                  <Badge tone="success">{t('ladder.zeroKnowledge')}</Badge>
                  <Badge tone="success">{t('chooseMode.syncOptional')}</Badge>
                </>
              )}
            </div>
            <div className="text-body font-semibold text-[var(--wl-ink)]">
              {t(installed ? 'chooseMode.localVaultTitle' : 'chooseMode.anonymousTitle')}
            </div>
            <div className="text-small text-[var(--wl-sub)] mt-0.5 text-balance">
              {t(installed ? 'chooseMode.localVaultSubtitle' : 'chooseMode.anonymousSubtitle')}
            </div>
          </div>
          <div className="space-y-2">
            <Button
              variant="primary"
              icon={<Password aria-hidden="true" />}
              onClick={() => onPick('create')}
              className="w-full py-3"
            >
              {t(installed ? 'chooseMode.createLocalVault' : 'chooseMode.generatePhrase')}
            </Button>
            <Button
              variant="secondary"
              icon={<KeyReturn aria-hidden="true" />}
              onClick={() => onPick('import')}
              className="w-full py-3"
            >
              {t('chooseMode.signInExisting')}
            </Button>
            {/* Third row on this side, so the two cards stay the same height
                once GitHub makes three buttons of the other one. An installed
                app has the comparison here. The web has the way to the apps,
                where a vault needs no account and no server, and the
                comparison sits under both cards. The question sits above its
                button, never beside it: a translation runs longer than the
                English and has no room in half a card. */}
            {installed || isHomelabMode() ? compareToggle : (
              <div className="space-y-1.5">
                <p className="text-small text-[var(--wl-sub)] text-center text-balance">
                  {t('chooseMode.webLocalTitle')}
                </p>
                {/* The homepage's spinning-border hover (pn-fx-conic-tile in
                    FX_CSS, the download tiles' effect). Its border is 2px, so
                    the padding gives back 1px to keep the neighbours' height. */}
                <a
                  href={`${marketingHomeHref()}#downloads`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="pn-fx-conic-tile w-full rounded-lg px-[15px] py-[11px] text-body font-medium text-[var(--wl-ink)] flex items-center justify-center gap-1.5"
                >
                  <Download aria-hidden="true" className="shrink-0" />
                  {t('chooseMode.downloadApps')}
                </a>
              </div>
            )}
          </div>
        </div>

        {!installed && !isHomelabMode() && <div className="sm:col-span-2">{compareToggle}</div>}
      </div>

      {ladderOpen && <PrivacyLadder id="pn-signin-ladder" tone="washi" />}

      {(restoreEntry === 'offer') && (
        <Button variant="secondary" icon={<ArrowCounterClockwise aria-hidden="true" />} onClick={() => onPick('restore')} className="w-full py-3">
          {t('ownStorage:restore.entry')}
        </Button>
      )}
      {(restoreEntry === 'apps') && (
        <p className="text-small text-[var(--wl-sub)] text-center">{t('ownStorage:restore.apps')}</p>
      )}

      {/* Trust signals */}
      <div className="pt-4 border-t border-[var(--wl-line)] flex flex-col sm:flex-row sm:flex-wrap items-center justify-center gap-x-6 gap-y-1.5 text-meta text-[var(--wl-sub)]">
        <span className="inline-flex items-center gap-1.5">
          <svg data-ic="" viewBox="0 0 32 32" aria-hidden="true" className="shrink-0 rounded-[2px]">
            <rect width="32" height="32" fill="#da291c" />
            <rect x="13" y="6" width="6" height="20" fill="#fff" />
            <rect x="6" y="13" width="20" height="6" fill="#fff" />
          </svg>
          {t('chooseMode.trustSwitzerland')}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <Lock />
          {t('chooseMode.trustEncrypted')}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <Check className="text-success" />
          {t('chooseMode.trustAuditable')}
        </span>
      </div>
    </div>
  );
}
