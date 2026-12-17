import { IS_MAC_TITLEBAR, MAC_DRAG_PROPS } from './macTitlebar';
import { lazy, Suspense, useState, useEffect, useRef, type ReactNode } from 'react';
import { useAuth } from './auth';
import { warmAuthEdgeFunctions } from './devices';
import { keyboardViewportHeightClass, useKeyboardOpen } from './useKeyboardOpen';
import { applyStoredTheme } from './theme';
import { LoadingScreen } from './LoadingScreen';
import { LandingPage, FX_CSS } from './LandingPage';
import { LogoIcon } from './LogoIcon';
import { Brand } from './Brand';
import { isInstalledApp } from './onboarding/shared';
import { hasHomelabSyncServer, isHomelabMode } from './homelab';
import type { Mode } from './onboarding/shared';
import { ChooseMode } from './onboarding/ChooseMode';
import { KeyCustodyChoice, OAuthHandoffStep } from './onboarding/OAuthSteps';
import { CreatePhrase } from './onboarding/CreatePhrase';
import { ImportPhrase } from './onboarding/ImportPhrase';
import { SignInStep } from './onboarding/SignInStep';

// Restore from my storage: lazy-loaded only when the server launch switch opens.
const RestoreFromStorage = lazy(() => import('./RestoreFromStorage').then((m) => ({ default: m.RestoreFromStorage })));


/**
 * Minimal full-screen wrapper for post-OAuth steps (custody choice,
 * phrase entry for returning users). Shows only the logo + a centered
 * card - no hero text, feature pillars, or pricing. Gives the user a
 * clear visual break after the provider redirect.
 *
 * Scrolls internally inside a viewport-bounded box so iOS `scroll_pin.rs`
 * never traps tall steps (such as custody choice or phrase entry with the
 * keyboard up), and uses `my-auto` on the inner column instead of
 * `justify-center` on the scroll container so top overflow is never clipped.
 */
function OAuthSetupScreen({
  scrollResetKey,
  children,
}: {
  scrollResetKey?: string;
  children: ReactNode;
}) {
  useKeyboardOpen();
  const scrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [scrollResetKey]);
  const heightClass = keyboardViewportHeightClass();
  return (
    <div
      ref={scrollRef}
      className={`pn-washi ${heightClass} overflow-y-auto overflow-x-hidden bg-[var(--wl-bg)] text-[var(--wl-ink)] flex flex-col pl-[calc(var(--pn-safe-left,0px)+1.25rem)] pr-[calc(var(--pn-safe-right,0px)+1.25rem)] pt-[calc(var(--pn-safe-top)+1rem)] sm:pt-[calc(var(--pn-safe-top)+2.5rem)] pb-[calc(var(--pn-safe-bottom)+1.5rem)] sm:pb-[calc(var(--pn-safe-bottom)+2.5rem)]`} /* rtl-ok: physical hardware safe-area insets */
    >
      {/* The washi variables live in FX_CSS; this screen renders without
          the LandingPage shell, so it brings the style tag itself. */}
      <style>{FX_CSS}</style>
      {IS_MAC_TITLEBAR && <div {...MAC_DRAG_PROPS} className="fixed top-0 inset-x-0 h-14 z-10" />}
      <div className="my-auto mx-auto shrink-0 w-full max-w-md flex flex-col items-center">
        {/* Logo */}
        <div className="flex items-center gap-3 mb-5 sm:mb-8">
          <LogoIcon size={56} className="text-accent w-14 h-14" />
          <span className="text-display-3 tracking-tight">
            <Brand />
          </span>
        </div>
        {/* Step card */}
        <div className="w-full">
          <div className="rounded-2xl border border-[var(--wl-line)] bg-[var(--wl-card)] shadow-sm p-4 sm:p-6">
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}


/** Detect OAuth redirect tokens in the URL hash on mount. */
function hasOAuthHashTokens(): boolean {
  try {
    return window.location.hash.includes('access_token=');
  } catch { return false; }
}

export function Onboarding({ onAuthedEnterApp }: { onAuthedEnterApp?: () => void } = {}) {
  const { auth, signOut } = useAuth();
  const [mode, setMode] = useState<Mode>('choose');
  const [pendingPhrase, setPendingPhrase] = useState<string | null>(null);
  // When false, session data goes into sessionStorage (cleared on tab close).
  const [trustDevice, setTrustDevice] = useState(true);
  // Whether a new phrase account syncs (GitHub #821): a phrase sign-up
  // starts on this device only, and SignInStep applies it as the sync pause.
  const [syncOn, setSyncOn] = useState(() => isHomelabMode() && hasHomelabSyncServer());

  // True while hydration is still running after an OAuth redirect. Shows
  // the setup screen with a spinner immediately so the user doesn't stare
  // at the marketing page wondering if the sign-in worked.
  const [oauthLoading, setOauthLoading] = useState(hasOAuthHashTokens);
  useEffect(() => {
    // Once auth resolves past 'loading', hydration is done.
    if (auth.status !== 'loading') setOauthLoading(false);
  }, [auth.status]);

  // Returning OAuth users: hydrate sets this flag so we show a focused
  // "enter your phrase" screen instead of the full landing page.
  // Once set, stays true through the entire import->signin flow so the
  // user never sees the marketing page mid-auth.
  const [oauthHandoff, setOauthHandoff] = useState(false);
  useEffect(() => {
    if (auth.status !== 'onboarding') return;
    try {
      if (sessionStorage.getItem('privacynotes.oauth.handoffPending') === '1') {
        setOauthHandoff(true);
        sessionStorage.removeItem('privacynotes.oauth.handoffPending');
      }
    } catch { /* ignore */ }
    // Depend on the whole `auth` object, not just `auth.status`: a native
    // OAuth handoff that lands while we are ALREADY on 'onboarding' (sign
    // out, then sign in again) re-runs setAuth('onboarding') with a fresh
    // object but an unchanged status string. Keying on the status string
    // alone would miss it and never show the phrase-entry handoff.
  }, [auth]);

  // Force light theme on the landing page - the marketing copy and brand
  // palette are designed for light mode. The OAuth setup screens (redirect
  // spinner, custody choice, returning-user phrase handoff) never show the
  // landing page, so they adopt the stored/system theme like the rest of
  // the app. On unmount (sign-in), restore the user's stored preference
  // from localStorage so the app gets the right theme even before
  // NotesView's useTheme hook runs.
  const inOAuthFlow = oauthLoading || oauthHandoff || auth.status === 'oauth_custody_choice';

  // Track which mode spawned the sign-in step so Back returns there.
  const [preSignInMode, setPreSignInMode] = useState<'create' | 'import'>('import');

  // Installed apps creating a phrase vault with Sync off start completely
  // offline and must not pre-warm backend edge functions.
  const isLocalOnlyCreate =
    ((mode === 'create' || (mode === 'signin' && preSignInMode === 'create')) &&
      !syncOn &&
      (isInstalledApp() || isHomelabMode())) ||
    (isHomelabMode() && !hasHomelabSyncServer());

  // Warm the NotesView chunk and the sign-in edge functions as soon as the
  // visitor commits to an auth flow (any phrase step, or any OAuth setup
  // screen). The chunk then downloads in parallel with the sign-in
  // round-trips, so the post-auth <Suspense> fallback in App.tsx resolves
  // instantly instead of showing a second full-screen typewriter while the
  // notes app downloads. Pure marketing visitors never trigger this, so the
  // code-split still pays off where it matters and they send nothing to the
  // sync backend. Repeat calls hit the module cache and the warm-up's guard.
  useEffect(() => {
    // A restore from the person's own storage asks our servers nothing (S6), so it warms nothing either.
    const restoring = mode === 'restore';
    if (inOAuthFlow || mode !== 'choose') {
      void import('./NotesView');
      if (!isLocalOnlyCreate && !restoring) warmAuthEdgeFunctions();
    }
  }, [inOAuthFlow, mode, isLocalOnlyCreate]);
  useEffect(() => {
    // The marketing page and the auth screens all follow the stored/system
    // theme, like the rest of the app; the landing header's ThemeToggle
    // pins an explicit choice. The landing was pinned light until the washi
    // redesign shipped a real dark palette for it (LandingPage FX_CSS).
    // This call still matters: it re-resolves the mode on entry, so a stale
    // paint from a previous view cannot survive into this one.
    applyStoredTheme();
  }, [inOAuthFlow]);

  // Re-resolve the stored theme on unmount as well. The Turnstile script is
  // deliberately not preloaded: it is fetched only if the server actually
  // asks for a challenge, so onboarding hits challenges.cloudflare.com only
  // when there is something to solve.
  useEffect(() => {
    return () => {
      applyStoredTheme();
    };
  }, []);

  function onPhraseReady(phrase: string) {
    setPreSignInMode(mode as 'create' | 'import');
    // Record whether this phrase came from "Sign in with existing
    // phrase" (import) vs a freshly generated one (create). NotesView's
    // welcome-note seed gate reads this: when an *imported* phrase turns
    // out to have no server data, the user expected an existing vault,
    // so we skip the onboarding seed and surface a "new vault created"
    // notice instead of silently fabricating content.
    try {
      if (mode === 'import') {
        sessionStorage.setItem('privacynotes.phraseImport', '1');
      } else {
        sessionStorage.removeItem('privacynotes.phraseImport');
      }
    } catch { /* ignore */ }
    setPendingPhrase(phrase);
    setMode('signin');
  }

  function handleSignInBack() {
    // Keep pendingPhrase when stepping back from a failed sign-in so
    // CreatePhrase shows the EXACT words the user already wrote down (SO-02)
    // and ImportPhrase keeps what they typed.
    setMode(preSignInMode);
  }

  // --- OAuth flows: full-screen setup screen, no marketing content ---

  // OAuth redirect in progress: show spinner immediately so the user
  // sees the setup screen instead of the marketing page during hydration.
  if (oauthLoading) {
    return (
      <OAuthSetupScreen scrollResetKey="loading">
        <LoadingScreen inline />
      </OAuthSetupScreen>
    );
  }

  // New OAuth user: custody choice
  if (auth.status === 'oauth_custody_choice') {
    return (
      <OAuthSetupScreen scrollResetKey="custody">
        <KeyCustodyChoice onBack={() => { void signOut(); }} />
      </OAuthSetupScreen>
    );
  }

  // Returning OAuth user: handoff screen or subsequent phrase entry/signin
  if (oauthHandoff) {
    let content: ReactNode;
    if (mode === 'choose') {
      // Initial handoff: "sign-in verified, enter your phrase"
      content = <OAuthHandoffStep onEnterPhrase={() => setMode('import')} onBack={() => setOauthHandoff(false)} />;
    } else if (mode === 'import') {
      content = (
        <ImportPhrase
          initialPhrase={preSignInMode === 'import' ? pendingPhrase ?? undefined : undefined}
          onReady={onPhraseReady}
          onBack={() => { setPendingPhrase(null); setMode('choose'); }}
          trustDevice={trustDevice}
          onTrustDeviceChange={setTrustDevice}
        />
      );
    } else if (mode === 'signin' && pendingPhrase) {
      content = <SignInStep phrase={pendingPhrase} trustDevice={trustDevice} freshVault={preSignInMode === 'create'} onBack={handleSignInBack} />;
    } else {
      content = null;
    }
    return (
      <OAuthSetupScreen scrollResetKey={`handoff:${mode}`}>
        {content}
      </OAuthSetupScreen>
    );
  }

  // --- Normal (non-OAuth) onboarding: full landing page ---
  return (
    <LandingPage onAuthedEnterApp={onAuthedEnterApp} scrollResetKey={mode}>
      {mode === 'choose' ? (
        <ChooseMode onPick={(next) => { setPendingPhrase(null); setMode(next); }} />
      ) : mode === 'create' ? (
        <CreatePhrase
          initialPhrase={preSignInMode === 'create' ? pendingPhrase ?? undefined : undefined}
          onReady={onPhraseReady}
          onBack={() => { setPendingPhrase(null); setMode('choose'); }}
          trustDevice={trustDevice}
          onTrustDeviceChange={setTrustDevice}
          syncOn={syncOn}
          onSyncOnChange={setSyncOn}
        />
      ) : mode === 'import' ? (
        <ImportPhrase
          initialPhrase={preSignInMode === 'import' ? pendingPhrase ?? undefined : undefined}
          onReady={onPhraseReady}
          onBack={() => { setPendingPhrase(null); setMode('choose'); }}
          trustDevice={trustDevice}
          onTrustDeviceChange={setTrustDevice}
        />
      ) : mode === 'restore' ? (
        <Suspense fallback={<LoadingScreen inline />}>
          <RestoreFromStorage onBack={() => setMode('choose')} />
        </Suspense>
      ) : pendingPhrase ? (
        <SignInStep phrase={pendingPhrase} trustDevice={trustDevice} freshVault={preSignInMode === 'create'} syncOn={preSignInMode === 'create' ? syncOn : undefined} onBack={handleSignInBack} />
      ) : null}
    </LandingPage>
  );
}
