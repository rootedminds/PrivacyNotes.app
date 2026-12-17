import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  createSupabaseClient,
  isValidPhrase,
  type SupabaseClient,
} from '@notes/shared';
import { clearLocalDataKey } from './localKey';
import './bridge/bridgeNative';
import {
  forgetResolveAnswers,
  PhraseReplacedError,
  registerIdentityClient,
} from './identity';
import { onPhraseReplaced } from './phraseReplaced';
import './keyRing';
import './phraseChangeEnv';
import type { ChangeActor, ChangeState, KeepList, PreparedChange } from './phraseChange';
import './massDelete';
import './notesRepo';
import './db';
import i18n from './i18n';
import {
  suspendSync,
  setRemintBlocked,
  SessionExpiredError,
  RateLimitedError,
} from './sync';
// PIN state is account-scoped: the hash rides in the synced settings
// blob, and clearPinCache (pin.ts) wipes every local PIN artifact at
// sign-out and on the owner-mismatch wipe.
import { clearTabPinWrapCopy, tabPinWrapKeys } from './userSettings';
import { isDemoMode } from './demo';
import { MfaPromptLayer } from './MfaPrompt';
import { useMfaPrompt, dismissMfaPrompt, mfaSessionChanged, withMfaAwareTimeout } from './mfaStep';
import { ConfirmModal } from './ConfirmModal';
import {
  trustAwareStorage,
  tabSecrets,
  purgeOlderTabCopies,
  isTrustedDevice,
} from './trustStorage';
import { wipeUntrustedLeftover } from './untrustedLeftover';
import { dropSessionSeal, setSessionStorageName } from './sessionSeal';
import { watchRestoredPage } from './localDataLock';

import './devices';
import type { DeviceRow } from './devices';
import './campaignSource';
import './accountPanelCache';
import {
  dropDoorsLeftBySignOut,
} from './biometric';
import {
  deviceKeyKnownMissing,
  isWrappedEnvelope,
  needsDeviceRewrap,
  persistStoredPhrase,
  rewrapUnderDeviceKey,
  unwrapStoredEnvelope,
} from './phraseAtRest';
import './credentialCopies';
import {
  finishInterruptedSignOut,
} from './signOutFinish';
import {
  adoptLiveSignIn,
  announceSignOut,
  endLiveSignIn,
  hasLiveSignIn,
  isWipeSignOutActive,
  signInStamp,
  signedOutSince,
  watchSignOutsElsewhere,
  type SignInStamp,
} from './liveSignIn';
import { PIN_CACHE_KEYS } from './pin';
import {
  PHRASE_STORAGE_KEY,
  OAUTH_FLAG_KEY,
  SHOW_PHRASE_ONCE_KEY,
  PHRASE_CHANGE_KEY,
  PUBKEY_OWNER_KEY,
  clearRegistrationMarker,
  hasPendingPhraseChange,
} from './authStorage';
import { answerSessionUnbound } from './sessionUnbound';
import './theme';
import { logAuthEvent } from './authDiag';
import { useProStatus } from './authProStatus';
import { useCustody } from './authCustody';
import { useOAuthFlows } from './authOAuth';
import './refusedPhrases';
import { accountOAuthFetch, supabaseAuthStorageKey } from './accountOAuth';
import { HOMELAB_ANON_KEY, HOMELAB_PLACEHOLDER_URL, isHomelabMode } from './homelab';
import './syncPause';
import './authOwnStorage';
import type { RestoredVault } from './authOwnStorage';
import {
  isUnsyncedLocalVault,
} from './localOnly';
// The modules below hold the provider's functions. An import above with no
// names is read only by them: it keeps its place so that every module loads in the order it always did.
import { buildDemoAuthState, phraseChangeModule, dropMeaningIndex } from './authLoaders';
import { buildHandshake } from './authHandshake';
import { buildSignOut } from './authSignOut';
import { buildFastBoot } from './authFastBoot';
import { buildDeviceLimit } from './authDeviceLimit';
import { buildReplacedState, buildPhraseAdoption } from './authPhraseReplaced';
import { buildPhraseSignIn } from './authPhraseSignIn';
import { buildLocalVault } from './authLocalVault';
import { buildPhraseChange } from './authPhraseChange';
import { buildCustodyChoice } from './authCustodyChoice';

/**
 * "Trust this device" storage model:
 *
 * The BIP-39 phrase is stored in localStorage (trusted) or sessionStorage
 * (untrusted) based on a checkbox the user ticks at sign-in, as an
 * AES-GCM envelope under a non-extractable WebCrypto key
 * (phraseAtRest.ts), with a readable fallback only where that key
 * cannot be created. This is a deliberate trade-off documented in
 * THREAT_MODEL.md: we assume a trusted device is not compromised, and
 * code running in this origin, or a forensic parser over a complete
 * profile copy, can still recover the phrase - an attacker at that
 * level could keylog it instead. Untrusted devices clear it on tab
 * close.
 *
 * When biometric unlock is enabled, the phrase is instead wrapped and the
 * device-key envelope is removed. Where the device can bind, the key is
 * never stored: a WebAuthn PRF output gives it, or the device's secure
 * hardware releases it after the biometric check. Elsewhere it is a random
 * AES-GCM key in localStorage behind a presence check only. See biometric.ts.
 */

// Same routing rule for the Supabase auth session: trusted devices keep
// it across reloads, untrusted devices drop it with the tab.
//
// Dev-only singleton: Vite HMR re-evaluates this module on every edit
// of auth.tsx or an accepted dependency, and each evaluation used to
// mint a fresh GoTrueClient plus another breadcrumb listener while the
// old ones stayed alive - the auth log caught 13 clients firing about
// 130 SIGNED_IN events in 800 ms after a hot-reload burst. Live
// duplicate clients also race each other's token refreshes, which can
// burn a rotated refresh token and kill the real session. Production
// evaluates this module exactly once, so the cache is inert there.
const hmrGlobal = globalThis as unknown as {
  __pnSupabase?: ReturnType<typeof createSupabaseClient>;
  __pnAuthDiagWired?: boolean;
};
// A sign-out or a wipe this browser began and did not end (the page closed
// in between) is finished here, before the auth library below reads a
// session and before App.tsx reads a phrase or a wrap (signOutFinish.ts,
// beta.privacynotes.app #211).
finishInterruptedSignOut();
const SUPABASE_BASE_URL = isHomelabMode()
  ? HOMELAB_PLACEHOLDER_URL
  : (import.meta.env.VITE_SUPABASE_URL || HOMELAB_PLACEHOLDER_URL);
const SUPABASE_ANON_KEY = isHomelabMode()
  ? HOMELAB_ANON_KEY
  : (import.meta.env.VITE_SUPABASE_ANON_KEY || HOMELAB_ANON_KEY);
const AUTH_STORAGE_KEY = supabaseAuthStorageKey(SUPABASE_BASE_URL);
/** At most one registration a minute after `session_unbound`: the sync poll asks every 30 seconds. */
const REGISTER_AGAIN_GAP_MS = 60_000;
// A tab that is not trusted keeps its secrets in memory (trustStorage.ts):
// what an older version kept in sessionStorage goes from there, and the
// database such a tab left is removed when nothing can sign in from it.
purgeOlderTabCopies([PHRASE_STORAGE_KEY, PHRASE_CHANGE_KEY, OAUTH_FLAG_KEY, SHOW_PHRASE_ONCE_KEY, ...PIN_CACHE_KEYS, ...tabPinWrapKeys()]);
void wipeUntrustedLeftover(AUTH_STORAGE_KEY);
watchRestoredPage();
// The session is stored sealed while the app lock is armed.
setSessionStorageName(AUTH_STORAGE_KEY);
const supabase =
  (import.meta.env.DEV && hmrGlobal.__pnSupabase) ||
  createSupabaseClient(
    SUPABASE_BASE_URL,
    SUPABASE_ANON_KEY,
    {
      storage: trustAwareStorage,
      storageKey: AUTH_STORAGE_KEY,
      fetch: accountOAuthFetch(SUPABASE_BASE_URL, AUTH_STORAGE_KEY),
      // PKCE for every OAuth flow, web and native: the provider returns a
      // one-time code that only the install holding the verifier can
      // exchange, so a callback URL is worthless to anyone who did not
      // start the flow, and no token ever travels in a URL. Native pairs
      // it with the pending-sign-in gate in authOAuth.ts. The library never
      // reads the address (detectSessionInUrl stays off, the shared
      // default): the callback handlers exchange the code after broker
      // preflight.
      flowType: 'pkce',
    },
  );
if (import.meta.env.DEV) hmrGlobal.__pnSupabase = supabase;
// The account-switch question asks the server which account a typed phrase
// signs for, through this client, and every such question goes out with the
// anon key rather than the session.
registerIdentityClient(supabase, SUPABASE_ANON_KEY);

// Breadcrumb every lifecycle event supabase-js emits - including the
// SIGNED_OUT that fires when a definitive refresh failure removes the
// session internally, which no app code observes otherwise. This is
// the central capture for the recurring session-expired reports; the
// call sites below add the "why" next to supabase-js's "what".
// Registered once per page, not once per module evaluation - see the
// HMR note above.
if (!hmrGlobal.__pnAuthDiagWired) {
  hmrGlobal.__pnAuthDiagWired = true;
  supabase.auth.onAuthStateChange((event, session) => {
    mfaSessionChanged(session);
    logAuthEvent(`supabase:${event}`, {
      hasSession: session !== null,
      uid: session?.user?.id?.slice(0, 8),
      pk: (session?.user?.app_metadata?.pubkey as string | undefined)?.slice(0, 8),
    });
  });
}

/**
 * How the current session was established. Drives one behaviour:
 *   - 'oauth' sessions show the recovery phrase once on first sign-in
 *     (per-device localStorage flag) so the user knows it exists and
 *     can write it down. The phrase is the only way to access data on
 *     another device - OAuth alone is identity, not key recovery.
 *
 * Note: the sign-out reminder fires for both methods. Previously
 * suppressed for OAuth on the assumption "user can always OAuth back
 * in," which was only true while the server derived their phrase from
 * a server-side secret.
 */
export type AuthMethod = 'phrase' | 'oauth';

export type AuthState =
  | { status: 'loading' }
  | { status: 'onboarding' }
  | {
      /**
       * OAuth hydration failed: the custodial lookup errored, or the
       * custodial authentication itself did. Deliberately loud - the
       * old silent fall-through offered existing users a fresh account
       * via the custody choice, which orphans their data. App.tsx
       * renders OAuthRetryScreen.
       */
      status: 'oauth_hydrate_failed';
      /** Trust choice the failed hydration ran with, reused on retry. */
      trust: boolean;
      /**
       * Set when the server refused the stored phrase to this session in a
       * way a retry cannot pass: too old a session (`sign_in_again`) or too
       * many new sessions today (`release_limit`). Only a new sign-in helps.
       */
      reason?: 'sign_in_again' | 'release_limit' | 'approval_needed' | 'approval_waiting' | 'approval_denied';
      /** For `approval_waiting`: when the wait ends (the server's time). */
      until?: string;
      /** For the approval: the short code the other device shows too. */
      code?: string;
    }
  | {
      status: 'oauth_custody_choice';
      /** Supabase access token from the OAuth session. */
      accessToken: string;
      /** Supabase auth.uid from the OAuth session. */
      authUid: string;
    }
  | {
      status: 'device_limit_reached';
      // Keep everything we need to retry registration after the user
      // revokes a device. Notably NOT the phrase in URL-addressable form
      // - this state is entirely in memory.
      method: AuthMethod;
      phrase: string;
      /** The account id. After a phrase change it is not the signing key. */
      pubkey: string;
      /** The public key the phrase signs with (identity.ts). */
      signingPubkey: string;
      encryptionKey: Uint8Array;
      signingPrivateKey: Uint8Array;
      /** Per-user device-fingerprint pepper. Derived client-side from the seed, never sent to the server. */
      fpPepper: Uint8Array;
      deviceId: string;
      limit: number;
      devices: DeviceRow[];
      /** True when a local-only vault reached the device cap during graduation. */
      localOnly?: boolean;
    }
  | {
      /**
       * The account changed its recovery phrase on another device, and this
       * device holds an earlier one (phrase change, section 7): a write the
       * key-epoch gate refused, the heartbeat, a settings row of a later key
       * epoch, or link-pubkey `resolve` at sign-in said so. Sync is stopped
       * and nothing is wiped. App.tsx renders PhraseReplacedScreen: enter the
       * new phrase, sign in with a provider (custodial accounts), export the
       * notes on this device, or sign out. Unsynced edits stay and push once
       * the new phrase is in.
       */
      status: 'phrase_replaced';
      method: AuthMethod;
      /** The replaced phrase, held as the open vault held it: a sign-out
       *  removes its stored copy. */
      phrase: string;
      /** The account id whose data this device holds under the replaced
       *  phrase; null when the data here is not that phrase's (or there is none). */
      pubkey: string | null;
      /** The replaced phrase's sync key, which seals the export of this
       *  device's notes; null with `pubkey`. */
      encryptionKey: Uint8Array | null;
      /** The account keeps its phrase with us, so a provider sign-in brings the new one. */
      isCustodial: boolean;
    }
  | {
      status: 'authenticated';
      method: AuthMethod;
      phrase: string;
      /**
       * The account id (hex): every row, claim, device id and cache is keyed
       * on it. It is the public key of the account's FIRST phrase, so after a
       * phrase change it is not the key the phrase signs with.
       */
      pubkey: string;
      /** The public key the phrase signs with; equal to `pubkey` until a phrase change. */
      signingPubkey: string;
      encryptionKey: Uint8Array;
      signingPrivateKey: Uint8Array;
      /** Per-user device-fingerprint pepper. Derived client-side from the seed, never sent to the server. */
      fpPepper: Uint8Array;
      /** Stable per-install device identifier for this session. */
      deviceId: string;
      /** Whether the user's pubkey is on the Pro allowlist. */
      isPro: boolean;
      /** True if the user bought Pro at the early-supporter discount. */
      isEarlySupporter: boolean;
      /** True if this user's phrase is stored server-side (custodial). */
      isCustodial: boolean;
      /** True when this vault was created locally without registering on our
       *  backend. */
      localOnly: boolean;
    };

export type OAuthProvider = 'google' | 'apple' | 'github';

/** What a phrase change came to on this device (AuthContextValue.changePhrase). */
export type PhraseChangeOutcome =
  | { ok: true; epoch: number }
  | { ok: false; reason: 'refused'; code: string }
  | { ok: false; reason: 'unknown' }
  | { ok: false; reason: 'sign_in'; error: string };

type AuthContextValue = {
  auth: AuthState;
  supabase: SupabaseClient;
  signInWithPhrase: (
    phrase: string,
    trust: boolean,
    /**
     * True ONLY when the phrase was generated seconds ago in this
     * onboarding flow. Defaults to false: every other entry point
     * (lock-screen unlock, QR sign-in, domain-move handoff) is by
     * definition an existing vault and must never seed.
     */
    freshVault?: boolean,
    /**
     * One-shot Cloudflare Turnstile token. Consumed by the web-only
     * gate on the link-pubkey call (the GoTrue `captchaToken` options
     * are also still threaded, in case Supabase Auth CAPTCHA is ever
     * re-enabled by mistake). Only web origins are ever asked for one;
     * callers without a widget (lock-screen unlock, stored-phrase boot)
     * omit it - a refused sign-in lands the user in onboarding, which
     * has the widget.
     */
    captchaToken?: string,
    /**
     * Whether the person signed in on this device by hand (the phrase typed
     * or scanned). Defaults to true; the lock screen's unlock and the
     * "carry on" of a stored phrase pass false, so a device the owner
     * removed is signed out instead of coming back (register-device).
     */
    byHand?: boolean,
  ) => Promise<
    | { ok: true }
    /**
     * `captchaRequired` means the server refused for want of a token,
     * not that anything is wrong with the phrase. The caller renders
     * the Turnstile widget and retries with the token it produces.
     */
    | { ok: false; error: string; captchaRequired?: boolean; phraseReplaced?: boolean }
  >;
  /**
   * From the `phrase_replaced` state: sign in with the account's new phrase.
   * The phrase must be the current one of the account this device holds;
   * a phrase of another account answers `switch` until the caller asked
   * today's account-switch question and passes `switchConfirmed`. Older
   * tabs of this browser end before the sign-in (section 6.6). On success
   * the state goes to `authenticated` without the account-switch wipe.
   */
  adoptNewPhrase: (
    phrase: string,
    trust: boolean,
    opts?: { switchConfirmed?: boolean },
  ) => Promise<{ ok: true } | { ok: false; reason: 'invalid' | 'replaced' | 'switch' | 'failed'; error?: string }>;
  /**
   * The open vault's session and keys, for the phrase change's client calls
   * (phraseChange.ts: readChangeState, prepareChange). Null when no vault is
   * open, in the demo, or when the session is not this vault's.
   */
  phraseChangeActor: () => Promise<ChangeActor | null>;
  /** The phrase change module (phraseChange.ts), loaded on first use with
   *  the boot functions it needs registered, for the wizard's own calls. */
  loadPhraseChange: () => ReturnType<typeof phraseChangeModule>;
  /**
   * Send a prepared phrase change and move this device to the new phrase
   * (section 6.6): sync stops, the change goes out, and once the server took
   * it the replaced phrase stops being the live sign-in, the new doors land,
   * older tabs end, and the new phrase signs in. `unknown`: the answer was
   * lost and the change may have landed; `continuePhraseChange` asks again.
   * `sign_in`: the change landed and the sign-in with the new phrase failed;
   * `continuePhraseChange` tries it again. Until either ends, sync stays
   * stopped in this tab. A refusal changes nothing and sync resumes.
   */
  changePhrase: (prepared: PreparedChange, keep: KeepList, state: ChangeState) => Promise<PhraseChangeOutcome>;
  continuePhraseChange: (prepared: PreparedChange) => Promise<PhraseChangeOutcome>;
  /** The wizard is gone (closed, or unmounted by the idle re-lock) while its
   *  change is `unknown` or at `sign_in`: the tab stops waiting for it. */
  leavePhraseChange: () => void;
  /** The lock screen's half of an unfinished change (LockScreen.tsx
   *  onPendingPhraseChange): the new phrase from the record's PIN wrap, once
   *  the server confirms the change landed; null otherwise. */
  finishPhraseChangeWithPin: (pin: string) => Promise<string | null>;
  /** From the `phrase_replaced` state of a custodial account: end older tabs,
   *  then the provider sign-in, which brings the new phrase from custody. */
  adoptWithProvider: (
    provider: OAuthProvider,
  ) => Promise<{ ok: true; awaitPastedCode?: boolean } | { ok: false; error: string }>;
  /**
   * Authenticate the app-lock screen from this device's own data.
   *
   * Enabling app lock strips the stored phrase, so a cold start carries
   * no session and nothing to auto-restore: the unlock IS the sign-in.
   * That made a reachable server a precondition for reading notes which
   * already sit in this browser, decrypted by the phrase the PIN or
   * biometric just unwrapped. This renders them from IndexedDB and
   * leaves the caller to establish the session behind the app.
   *
   * False means there is nothing local to render, and the caller falls
   * back to the network sign-in. Same eligibility and the same revoked
   * device trade as `tryFastBoot`, which does the work.
   */
  unlockLocally: (phrase: string) => Promise<boolean>;
  /**
   * Create an encrypted vault locally on an installed app with zero backend
   * traffic (GitHub #862). Sets `localOnly` + `neverSynced`, pauses sync,
   * defaults website icons off, persists the wrapped phrase and seeds the
   * welcome note offline.
   */
  createLocalVault: (
    phrase: string,
    /** A developer build only: a restore from the person's own storage filled this device (own-storage.md, S6). */
    opts?: { restored?: RestoredVault },
    /** `enter`, for a restored vault: everything is kept for the next start, and the app opens when this is called. */
  ) => Promise<{ ok: true; enter?: () => void } | { ok: false; error: string }>;
  /**
   * Register an existing local-only vault on our backend when the user turns
   * sync on or upgrades to Pro. When `enableSync` is false (Pro upgrade with
   * Sync kept off), clears `localOnly` while keeping `neverSynced` and
   * `syncPaused` true.
   */
  graduateLocalVault: (opts: {
    enableSync: boolean;
  }) => Promise<{ ok: true } | { ok: false; error: string }>;
  signInWithOAuth: (
    provider: OAuthProvider
  ) => Promise<{ ok: true; awaitPastedCode?: boolean } | { ok: false; error: string }>;
  /**
   * Finish a desktop sign-in from the code the person pasted back from the
   * return page. Desktop receives no callback of its own, because no desktop
   * operating system can say which application owns a custom scheme.
   */
  completeDesktopOAuth: (
    code: string
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  /**
   * True when boot-time background revalidation hit a definitive
   * CAPTCHA rejection: the cached session is dead and silent repair is
   * impossible. NotesView shows SessionExpiredModal off this. Cleared
   * on sign-out and on any successful re-authentication. #118
   */
  revalidationExpired: boolean;
  /** keepUnsyncedNotes: preserve dirty=1 rows through the local wipe.
   * Pass it on every sign-out the user did not explicitly choose
   * (forced by the server, or a dead-end state like the device cap) -
   * a failed final flush must not cost them their unsynced notes. */
  signOut: (opts?: { keepUnsyncedNotes?: boolean }) => Promise<void>;
  /**
   * From a `device_limit_reached` state: revoke one of the existing
   * registered devices, then retry registration. On success the state
   * transitions to `authenticated`. On failure surfaces the error.
   */
  resolveDeviceLimit: (
    targetDeviceId: string,
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  /** Exit `device_limit_reached` reached during `graduateLocalVault`, dropping
   *  the temporary backend session and returning to the open local-only vault. */
  cancelLocalOnlyGraduation: () => void;
  /** Force a fresh local sign-out + wipe. Public so sync can trigger it on soft-revoke. */
  forceSignOut: (reason?: string) => Promise<void>;
  /** Synchronously drop in-memory auth state, timers, MFA prompt, and AI index during a duress wipe. */
  clearAuthMemoryForDuress: () => void;
  /** Re-check pro_pubkeys and update isPro in-place. Called after Paddle
   *  checkout, and by the background recheck (boot + focus/visibility)
   *  while the account reads free.
   *  `silent` flips Pro if the server confirms it but suppresses the
   *  "payment received, activation pending" banner - used by the
   *  browser-checkout return path, which fires whether or not the user paid.
   *  `attempts` overrides the 6x3s webhook-latency poll (the background
   *  recheck passes 1). From `device_limit_reached`, a confirmed purchase
   *  retries registration and completes the sign-in. */
  refreshProStatus: (opts?: { silent?: boolean; attempts?: number }) => Promise<void>;
  /**
   * From an `oauth_custody_choice` state: user picked custodial or
   * self-custody. Generates phrase, authenticates, and optionally
   * stores phrase server-side.
   * Server encrypts the phrase with AES-256-GCM, key held outside the database.
   */
  completeCustodyChoice: (
    choice: 'custodial' | 'self-custody',
    /** The phrase length; only the self-custody path offers 24. */
    words?: 12 | 24,
  ) => Promise<{ ok: true; phrase: string } | { ok: false; error: string }>;
  /**
   * From an `oauth_hydrate_failed` state: re-run hydration against the
   * current Supabase session (supabase-js refreshes the token if it
   * can). A missing session cannot be retried - local sign-out, back
   * to the sign-in options.
   */
  retryOAuthHydration: (trust: boolean, opts?: { wait?: boolean }) => Promise<void>;
  /** From an `oauth_hydrate_failed` state: give up - local sign-out, back to sign-in options. */
  abandonOAuthHydration: () => Promise<void>;
  /**
   * Custodial -> self-custody. Deletes the server's copy of the phrase
   * and flips `isCustodial` to false. One-way: there is no inverse.
   *
   * Only call this after the user has seen their phrase and confirmed
   * they saved it. Once it returns, nothing on the server can recover
   * their notes.
   */
  releaseCustody: () => Promise<{ ok: true } | { ok: false; error: string }>;
  /**
   * Self-custody -> custodial. Hands the server an encrypted copy of
   * the phrase and flips `isCustodial` to true.
   *
   * This gives the server the ability to decrypt the user's notes: only from the person's own choice.
   */
  adoptCustody: () => Promise<{ ok: true } | { ok: false; error: string }>;
};

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [auth, setAuth] = useState<AuthState>({ status: 'loading' });
  const mfaPrompt = useMfaPrompt();

  /**
   * The account-switch question, for the two doors that cannot ask for
   * themselves. `_authenticateWithPhrase` clears the prior account's
   * data, and the OAuth flows reach it from a hook and from a callback,
   * neither of which renders anything. The provider does, so the promise
   * lives here and the flows await it.
   *
   * The phrase sign-in asks in its own component instead, because it
   * races its sign-in against a timeout that a person reading a dialog
   * would lose.
   */
  const [switchAsk, setSwitchAsk] = useState<{ resolve: (ok: boolean) => void } | null>(null);
  function askAccountSwitch(): Promise<boolean> {
    return new Promise<boolean>((resolve) => setSwitchAsk({ resolve }));
  }
  function answerAccountSwitch(ok: boolean): void {
    setSwitchAsk((pending) => {
      pending?.resolve(ok);
      return null;
    });
  }

  // Snapshot of the last known access token + authUid, kept in a ref so
  // `resolveDeviceLimit` can retry registration without re-deriving
  // everything from the phrase. Lives as long as the AuthProvider - we
  // clear it on sign-out.
  const sessionRef = useRef<{ accessToken: string; authUid: string } | null>(
    null,
  );

  // Set when boot-time background revalidation got a DEFINITIVE server
  // rejection (Auth CAPTCHA refused the tokenless session re-mint): the
  // cached session is dead and cannot be repaired silently. NotesView
  // renders SessionExpiredModal off this so the user is routed to
  // re-auth instead of sitting in an authenticated shell whose sync can
  // never work. Never set on network failures - offline stays
  // tolerated. Cleared on sign-out and on any successful re-auth. #118
  const [revalidationExpired, setRevalidationExpired] = useState(false);

  // Guard against concurrent authenticateWithPhrase calls. StrictMode
  // double-mounts the useEffect in dev, firing two calls that race
  // through link-pubkey + register-device. The second hits a unique
  // constraint violation on the devices table insert → "insert_failed".
  const authInFlight = useRef(false);
  // The hold a pass takes on this tab's replaced-phrase reports while a
  // session it minted is not bound yet (_authenticateWithPhrase); the
  // wrapper releases whatever the pass left.
  const ownRefusalHold = useRef<(() => void) | null>(null);
  // The stamp the running authentication took, and the account it signs in
  // once that is known. The storage listeners read it: a sign-out notice
  // older than this authentication must not cancel it, and another tab
  // taking the storage for a different account must.
  const authenticatingRef = useRef<{ stamp: SignInStamp; pubkey: string | null } | null>(null);
  // A removed device met at an automatic start (register-device answered
  // `device_revoked`): the account it went live as, once, so the sign-out
  // below runs from that live state, as a false heartbeat's does.
  const revokedAtRegister = useRef<string | null>(null);
  // Whether the handshake that parked at the device limit was a sign-in made
  // by hand; the retry from the limit screen carries it to register-device.
  const parkedByHand = useRef(true);
  useEffect(() => {
    if (auth.status !== 'authenticated' || revokedAtRegister.current !== auth.pubkey) return;
    revokedAtRegister.current = null;
    void forceSignOut('device_revoked');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth]);
  // The prior account's wipe an account switch put off at the device limit,
  // with the owner marker the switch found. The retry from the limit runs it
  // once a freed slot or a purchase registers this device.
  const pendingSwitchWipe = useRef<{ pubkey: string; priorOwner: string | null; wipe: () => Promise<void> } | null>(null);
  // Graduation options and session token for a local-only vault parked at the
  // device limit; consumed on retry registration or discarded on cancel.
  const pendingGraduation = useRef<{ pubkey: string; enableSync: boolean; createdToken: string | null } | null>(null);

  // Bumped whenever the user starts a phrase sign-in themselves (typed,
  // QR, lock-screen unlock). hydrateFromOAuthSession snapshots it on
  // entry and aborts its side effects when it changed - or when a phrase
  // handshake is running right now - so a slow OAuth hydration can never
  // stomp a sign-in the user started in the meantime. Concretely: its
  // branch-b signOut({scope:'local'}) used to land mid-handshake and
  // remove the session the handshake had just linked + registered, which
  // surfaced as "Session is missing the account link after registration"
  // on the first try (and worked on retry, because hydration had
  // finished by then).
  const userAuthGen = useRef(0);

  // Whether the vault is actually open right now, kept in a ref because the
  // native callback handler is registered once and would otherwise read a
  // status frozen at registration time.
  //
  // The native OAuth gate refuses a callback while this install is signed in,
  // so an unsolicited link can never switch a working app to another account.
  // That test used to be "a phrase is on disk", which is a proxy rather than
  // the thing: a session the library ends on its own leaves the phrase behind
  // and drops the app to the sign-in screen, and every provider button on that
  // screen was then refused in silence, for ever. Read the status instead, so
  // the refusal covers an app that IS signed in and nothing else.
  const vaultOpenRef = useRef(false);
  vaultOpenRef.current =
    auth.status === 'authenticated' || auth.status === 'device_limit_reached';
  // The account that vault belongs to, for the same reason: the storage
  // listeners below are registered once.
  const openPubkeyRef = useRef<string | null>(null);
  openPubkeyRef.current =
    auth.status === 'authenticated' || auth.status === 'device_limit_reached' ? auth.pubkey : null;

  // Pending backoff for a re-mint refused on quota. One timer at a
  // time; `attempt` drives the delay and resets the moment a re-mint
  // lands. See scheduleRemintRetry.
  const remintRetry = useRef<{ attempt: number; timer: ReturnType<typeof setTimeout> | null }>({
    attempt: 0,
    timer: null,
  });

  /**
   * Disarm the pending re-mint. An unmounted provider is one reason; the
   * other two are that the account this phrase belongs to no longer owns
   * the local data, through a sign-out or through another tab taking the
   * database over, and an armed timer authenticates into it minutes later.
   */
  function cancelRemintRetry(): void {
    const r = remintRetry.current;
    if (r.timer) clearTimeout(r.timer);
    r.timer = null;
    r.attempt = 0;
  }

  // Never leave a retry armed against an unmounted provider.
  useEffect(() => () => {
    if (remintRetry.current.timer) clearTimeout(remintRetry.current.timer);
  }, []);

  /**
   * Re-run background revalidation after a quota refusal, backing off
   * each time. Nothing is surfaced to the user: the session is not
   * expired, it is unminted, so the app keeps working on local data
   * and re-mints itself once the window reopens.
   *
   * The cap is hourly, so second-scale retries would be pointless and
   * would risk holding the limiter saturated - start at a minute and
   * back off to ten. `setRemintBlocked` keeps sync's claim gate quiet
   * across the wait (plus a margin for the attempt itself), so a pass
   * firing mid-backoff cannot escalate to the re-auth prompt.
   */
  function scheduleRemintRetry(phrase: string, method: AuthMethod, startedAt: SignInStamp): void {
    const REMINT_RETRY_BASE_MS = 60_000;
    const REMINT_RETRY_MAX_MS = 600_000;
    const r = remintRetry.current;
    if (r.timer) return;
    // The refusal can arrive after the person signed out, and sign-out has
    // already cancelled any timer: arming one now would sign them back in.
    // The stamp is from the start of the authentication that was refused.
    if (signedOutSince(startedAt)) return;
    const delay = Math.min(REMINT_RETRY_BASE_MS * 2 ** r.attempt, REMINT_RETRY_MAX_MS);
    r.attempt++;
    setRemintBlocked(delay + 15_000);
    console.warn(`[auth] re-mint rate limited, retrying in ${Math.round(delay / 1000)}s`);
    // Which account owns the shared storage right now. The timer fires up
    // to ten minutes from here, and in that window another tab can sign a
    // different account into this browser: authenticating then pushes that
    // account's rows under this phrase's pubkey. So the marker is read
    // again at fire time, and any change stands the retry down, including
    // a marker that appeared or was cleared - either way the local data is
    // no longer what this phrase owns. Deriving the pubkey proves the same
    // thing and costs a key derivation on a path that runs every minute.
    let ownerAtArm: string | null = null;
    try { ownerAtArm = localStorage.getItem(PUBKEY_OWNER_KEY); } catch { /* unreadable: the compare below still holds */ }
    r.timer = setTimeout(() => {
      r.timer = null;
      let ownerNow: string | null = null;
      try { ownerNow = localStorage.getItem(PUBKEY_OWNER_KEY); } catch { /* same fallback */ }
      if (ownerNow !== ownerAtArm || signedOutSince(startedAt)) {
        logAuthEvent('auth:remint-retry-abandoned');
        r.attempt = 0;
        setRemintBlocked(0);
        return;
      }
      void authenticateWithPhrase(phrase, method, undefined, undefined, false, undefined, startedAt, false)
        .then((ran) => {
          // `false` means the concurrency mutex swallowed the call, so
          // nothing was proven - come back round rather than treating
          // it as success.
          if (ran) {
            r.attempt = 0;
            setRemintBlocked(0);
          } else {
            scheduleRemintRetry(phrase, method, startedAt);
          }
        })
        .catch((err) => {
          if (err instanceof RateLimitedError) {
            scheduleRemintRetry(phrase, method, startedAt);
            return;
          }
          if (err instanceof PhraseReplacedError && err.status === 'retired') {
            phraseReplacedBehindVault(phrase, 'sign-in');
            return;
          }
          console.warn('[auth] re-mint retry failed:', err);
        });
    }, delay);
  }

  /**
   * A handshake that ran behind an open vault (the boot revalidation, a
   * registration after `session_unbound`) and failed. None of these demotes
   * the session: the local data is the person's own.
   */
  function backgroundAuthFailed(err: unknown, phrase: string, method: AuthMethod, startedAt: SignInStamp): void {
    // The account replaced this phrase: the vault fast boot opened
    // gives way to the screen that asks for the new one.
    if (err instanceof PhraseReplacedError && err.status === 'retired') {
      phraseReplacedBehindVault(phrase, 'sign-in');
      return;
    }
    // A CAPTCHA rejection is a definitive server "no" - the dead
    // session cannot be re-minted without the widget, and sync's
    // own auth detection never fires (with no session at all,
    // supabase-js falls back to the anon key, whose errors don't
    // look like JWT problems). Surface the re-auth modal. #118
    // Checked before SessionExpiredError purely for reading
    // order - the two classes are unrelated on purpose, so
    // that a quota refusal can never reach the re-auth prompt.
    if (err instanceof RateLimitedError) {
      scheduleRemintRetry(phrase, method, startedAt);
      return;
    }
    if (err instanceof SessionExpiredError) {
      setRevalidationExpired(true);
      return;
    }
    // Any other background failure must NOT demote the session:
    // this is exactly the offline case, and the local data is
    // the user's own. Sync surfaces session problems through its
    // own error paths (SessionExpiredModal, sync error banner).
    console.warn('[auth] background revalidation failed:', err);
  }

  const { authenticateWithPhrase } = buildHandshake({
    authInFlight,
    authenticatingRef,
    ownRefusalHold,
    parkedByHand,
    pendingGraduation,
    pendingSwitchWipe,
    revokedAtRegister,
    sessionRef,
    vaultOpenRef,
    setAuth,
    setRevalidationExpired,
    releaseChangeHold,
    supabase,
    AUTH_STORAGE_KEY,
  });

  const { tryFastBoot, unlockLocally } = buildFastBoot({
    setAuth,
    releaseChangeHold,
  });

  /**
   * Re-run device registration from the `device_limit_reached` state and,
   * on success, complete the interrupted sign-in. Two callers: after a
   * revoke frees a slot (resolveDeviceLimit) and after a Pro purchase
   * lifts the cap entirely (refreshProStatus).
   *
   * Single-flight: the purchase path can fire twice off one OS focus
   * event (billing.ts refreshOnReturn plus the background recheck
   * below), and concurrent registerDevice calls race the server's
   * insert into a unique-constraint 500. Concurrent callers share one
   * attempt. Worst case for a revoke-then-retry joining a pre-revoke
   * attempt is a stale "Limit still reached" result, which the modal
   * already handles by re-surfacing the list.
   */
  const limitRetryInFlight = useRef<
    Promise<{ ok: true } | { ok: false; error: string }> | null
  >(null);

  // On mount:
  //   1. If a valid phrase is in trust-aware storage, auto-auth with it
  //      (method = 'phrase'). Covers anonymous users and returning
  //      OAuth users on the same device.
  //   2. Otherwise, check for an existing Supabase OAuth session -
  //      happens after a Google/Apple redirect lands back in the app.
  //      If found, hand off to hydrateFromOAuthSession which either
  //      (a) generates a fresh phrase client-side for new OAuth users,
  //      or (b) routes existing OAuth users to phrase entry because
  //      their keys live only on their devices, not on the server.
  //   3. Fall through to onboarding.
  //
  // Reads sessionStorage first, then localStorage (trust-aware).
  useEffect(() => {
    // Everything this boot authenticates goes live only if no sign-out
    // began after this line (liveSignIn.ts).
    let bootStamp = signInStamp();
    // Demo mode: skip all auth, storage, and OAuth handling. Derive
    // ephemeral keys from a fixed phrase, seed sample content into the
    // throwaway demo DB, and mark the session authenticated. No network,
    // no account, no persisted secrets. See demo.ts.
    if (isDemoMode()) {
      void (async () => {
        try {
          const demo = await buildDemoAuthState();
          // Live like any sign-in, so the demo's app lock switch-off can put
          // the phrase back in the demo bucket.
          if (demo.status === 'authenticated') adoptLiveSignIn(demo.phrase, signInStamp());
          setAuth(demo);
        } catch (err) {
          console.error('Demo init failed:', err);
          setAuth({ status: 'onboarding' });
        }
      })();
      return;
    }

    if (handleWebOAuthCallback()) return;
    const stored = trustAwareStorage.getItem(PHRASE_STORAGE_KEY);
    // The stored value is a wrapped envelope (phraseAtRest.ts), or
    // legacy plaintext on an install that predates the wrap. Presence
    // plus shape decides the restore path SYNCHRONOUSLY - the envelope
    // itself only opens inside the async block below, and everything
    // that must not wait for it (the demo short-circuit above, the
    // OAuth listener in the else branch) already ran or never runs on
    // this path.
    if (stored && (isWrappedEnvelope(stored) || isValidPhrase(stored))) {
      // We tag the session as 'phrase' here by default. An OAuth-origin
      // session stashes a companion flag when it seeds the phrase, so
      // we can recover the method across reloads.
      const method: AuthMethod =
        trustAwareStorage.getItem(OAUTH_FLAG_KEY) === '1' ? 'oauth' : 'phrase';
      void (async () => {
        // Open the at-rest envelope first. A legacy plaintext value is
        // used as-is and re-persisted as an envelope in the background
        // (the overwrite lands in the same slot, so the persist IS the
        // migration). An envelope that will not open - the wrap key
        // was cleared out from under it - demotes to sign-in, where
        // re-entering the phrase repairs everything; nothing else is
        // wiped (a storage hiccup is not a verdict, session audit
        // section 0).
        let phrase: string;
        // A phrase change this device sent and did not finish (a reload
        // between the server's answer and the new phrase's sign-in): once
        // the server confirms it landed, the new phrase replaces the stored
        // one before anything signs in.
        const changed = hasPendingPhraseChange()
          ? await phraseChangeModule()
            .then((m) => m.finishPendingPhraseChange(supabase, { writeStoredPhrase: true }))
            .catch(() => null)
          : null;
        if (changed) {
          phrase = changed;
          // Older tabs of this browser still hold the replaced phrase: the
          // notice ends them, and this boot goes on under a stamp taken
          // after it, as the changing tab does (6.6).
          announceSignOut();
          bootStamp = signInStamp();
        } else if (isWrappedEnvelope(stored)) {
          const opened = await unwrapStoredEnvelope(stored, { interactive: true });
          if (!opened || !isValidPhrase(opened)) {
            logAuthEvent('auth:boot-demoted', { name: 'PhraseUnwrapFailed' });
            setAuth({ status: 'onboarding' });
            return;
          }
          phrase = opened;
          if (needsDeviceRewrap(stored) && !(await deviceKeyKnownMissing())) {
            // An envelope under the browser key in an app: it moves under
            // the device key where this device has one, only over the value
            // read here. This install's own sign-in, as the plaintext
            // rewrap below.
            adoptLiveSignIn(phrase, bootStamp);
            logAuthEvent('auth:phrase-persisted', { by: 'boot-device-rewrap' });
            void rewrapUnderDeviceKey(phrase, stored);
          }
        } else {
          phrase = stored;
          // This install's own sign-in, read off its disk, so the rewrap
          // into an envelope may write it.
          adoptLiveSignIn(phrase, bootStamp);
          logAuthEvent('auth:phrase-persisted', { by: 'boot-rewrap' });
          void persistStoredPhrase(stored);
        }

        // Local-first: render the authenticated app from IndexedDB
        // immediately when eligible. See tryFastBoot for the criteria.
        const fastBooted = await tryFastBoot(phrase, method, bootStamp);

        // Full auth still runs - as the blocking path when fast boot was
        // not possible, or as background revalidation when it was. It
        // refreshes the session, registers the device and updates Pro
        // flags (or transitions to device_limit_reached) when it lands.
        if (fastBooted) {
          // Unsynced local vaults stay 100% offline on boot: never revalidate
          // against the server while Sync stays off.
          if (isUnsyncedLocalVault()) return;
          authenticateWithPhrase(phrase, method, undefined, undefined, false, undefined, bootStamp, false)
            .catch((err) => backgroundAuthFailed(err, phrase, method, bootStamp));
          return;
        }

        // Race against a 15-second timeout so a hanging network call
        // (VPN, flaky mobile data, Cloudflare block) doesn't trap the
        // user on the loading screen indefinitely.
        const AUTH_TIMEOUT_MS = 15_000;
        withMfaAwareTimeout(
          authenticateWithPhrase(phrase, method, undefined, undefined, false, undefined, bootStamp, false),
          AUTH_TIMEOUT_MS,
          () => { throw new Error('Auth timed out - network may be unreachable.'); },
        ).catch(async (err) => {
          console.error('Auto sign-in failed:', err);
          // The account replaced this phrase. Not the sign-in screen: that
          // would offer a fresh start beside this device's own notes.
          if (err instanceof PhraseReplacedError && err.status === 'retired' && (await enterPhraseReplacedFor(phrase, method, bootStamp))) {
            return;
          }
          // Same taxonomy as the fast-boot branch above (session audit
          // 2026-08-25): a rate limit is "not now", never "sign in
          // again" - arm the backoff so the session re-mints by itself
          // once the cap clears. The onboarding demote still runs, and
          // by this point it is the honest answer: fast boot declined,
          // which now means either no notes on this device or an owner
          // neither the marker nor the db.kv mirror could name. The
          // second is unknowable rather than empty, and rendering it
          // would hand one account another's notes. Its own breadcrumb
          // says which happened.
          if (err instanceof RateLimitedError) {
            scheduleRemintRetry(phrase, method, bootStamp);
          }
          logAuthEvent('auth:boot-demoted', {
            name: (err as Error | null)?.name,
            message: (err as Error | null)?.message,
          });
          setAuth({ status: 'onboarding' });
        });
      })();
      return;
    }

    const unregisterOAuthListener = registerOAuthListener();
    return () => {
      unregisterOAuthListener();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The stamp taken as this tab met the change. A sign-out notice after it
  // means another tab signed out or adopted the new phrase, and this tab no
  // longer acts for the shared storage.
  const replacedStampRef = useRef<SignInStamp | null>(null);

  // The listeners below are registered once, so they read the state here.
  const authStateRef = useRef(auth);
  authStateRef.current = auth;

  const { enterPhraseReplacedFor, phraseReplacedBehindVault, onReplacedReport } = buildReplacedState({
    authStateRef,
    replacedStampRef,
    setAuth,
    setRevalidationExpired,
    cancelRemintRetry,
  });

  const { signInWithPhrase } = buildPhraseSignIn({
    userAuthGen,
    authenticateWithPhrase,
    enterPhraseReplacedFor,
    supabase,
    AUTH_STORAGE_KEY,
  });

  const { createLocalVault, graduateLocalVault, cancelLocalOnlyGraduation } = buildLocalVault({
    authInFlight,
    authStateRef,
    authenticatingRef,
    pendingGraduation,
    sessionRef,
    userAuthGen,
    setAuth,
    setRevalidationExpired,
    authenticateWithPhrase,
    releaseChangeHold,
    supabase,
  });

  useEffect(
    () => onPhraseReplaced(onReplacedReport),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  /**
   * The server refused this session as one with no device binding past its
   * grace (session_unbound, migration 0205). The device registers again in
   * the background, as a start whose 24-hour registration marker lapsed:
   * register-device binds the session after the phrase signature, a removed
   * device hears its removal, and a full account parks at the device limit.
   * One at a time, and at most once a minute, so a refusal that comes back
   * cannot loop the handshake. True once the handshake ran.
   */
  function registerDeviceAgain(): Promise<boolean> {
    const r = registerAgain.current;
    if (r.running) return r.running;
    const cur = authStateRef.current;
    if (isDemoMode() || cur.status !== 'authenticated' || cur.localOnly || isUnsyncedLocalVault()) return Promise.resolve(false);
    if (Date.now() - r.at < REGISTER_AGAIN_GAP_MS) return Promise.resolve(false);
    r.at = Date.now();
    const { phrase, method } = cur;
    const startedAt = signInStamp();
    clearRegistrationMarker();
    r.running = authenticateWithPhrase(phrase, method, undefined, undefined, false, undefined, startedAt, false)
      .catch((err: unknown) => {
        backgroundAuthFailed(err, phrase, method, startedAt);
        return false;
      })
      .finally(() => { r.running = null; });
    return r.running;
  }
  const registerAgain = useRef<{ running: Promise<boolean> | null; at: number }>({ running: null, at: -Infinity });
  useEffect(
    () => answerSessionUnbound(registerDeviceAgain),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // Cross-tab account switch. localStorage is shared between tabs, so
  // another tab authenticating a different account silently takes
  // ownership of the Dexie database and the settings blob this tab is
  // still reading and writing. Left running, this tab writes its notes
  // into their database (LocalNote carries no owner column) where the
  // owning tab re-encrypts and pushes them under ITS pubkey, and its own
  // sync pushes their rows under ours. Drop to the signed-out screen the
  // moment the owner key changes: NotesView unmounts, which stops the
  // sync and heartbeat pollers. The wipe is NOT run - the local data
  // belongs to the new account now. See ownsLocalData.
  useEffect(() => {
    function onOwnerChange(e: StorageEvent) {
      if (e.key !== PUBKEY_OWNER_KEY || !e.newValue) return;
      // A pass from this tab's account can be in flight while the other
      // tab takes over the shared storage. The generation bump strips
      // it of its remaining writes (push boundaries, cursor persist);
      // the next authentication in this tab calls resumeSync.
      suspendSync();
      // A pending re-mint would authenticate into the storage the other
      // tab now owns.
      cancelRemintRetry();
      // Nor may this tab's account write its phrase over theirs, whether its
      // vault is open or its sign-in is still running. A marker put back to
      // this tab's own account takes nothing away.
      const mine = openPubkeyRef.current ?? authenticatingRef.current?.pubkey ?? null;
      if (mine !== null && mine !== e.newValue) endLiveSignIn();
      // The screen of a replaced phrase acts for the shared storage too (its
      // adoption signs older tabs out and its provider path removes the
      // doors), so it lets go the same way.
      setAuth((prev) =>
        (prev.status === 'authenticated' || prev.status === 'device_limit_reached' || prev.status === 'phrase_replaced') && prev.pubkey !== e.newValue
          ? { status: 'onboarding' }
          : prev,
      );
    }
    // Another tab of this browser signed out and wiped the storage this tab
    // reads. Follow it to the signed-out screen: left open, this tab's next
    // sync pass reads the emptied device as one with no door and writes the
    // phrase back. The other tab ran the wipe, so this one only lets go.
    function onSignOutElsewhere() {
      // Notices arrive late, and can arrive twice. A sign-in newer than every
      // notice stays, and so does an authentication that began after the
      // latest one. Older work in this tab is refused by the notice itself,
      // so nothing here has to end it.
      if (hasLiveSignIn()) return;
      const authenticating = authenticatingRef.current;
      if (authenticating && !signedOutSince(authenticating.stamp)) return;
      suspendSync();
      cancelRemintRetry();
      dismissMfaPrompt();
      setRevalidationExpired(false);
      releaseChangeHold();
      sessionRef.current = null;
      const wipeActive = isWipeSignOutActive();
      if (wipeActive) {
        const cur = authStateRef.current;
        if (cur.status === 'authenticated' || cur.status === 'device_limit_reached') {
          try { cur.encryptionKey.fill(0); } catch { /* best effort */ }
          try { cur.signingPrivateKey.fill(0); } catch { /* best effort */ }
          try { cur.fpPepper.fill(0); } catch { /* best effort */ }
        } else if (cur.status === 'phrase_replaced') {
          try { cur.encryptionKey?.fill(0); } catch { /* best effort */ }
        }
      }
      clearLocalDataKey();
      dropMeaningIndex();
      // The other tab removed the shared copies. On a device the person did
      // not trust, each tab keeps its own phrase, session and PIN wrap in
      // its own memory (tabSecrets), which only this tab can reach, and an
      // older version kept them in sessionStorage. On a destructive wipe,
      // sweep all privacynotes.* tab state (openTabs, pinUnlockedAt, etc.) too.
      for (const store of [tabSecrets, sessionStorage]) {
        try {
          store.removeItem(PHRASE_STORAGE_KEY);
          store.removeItem(OAUTH_FLAG_KEY);
          store.removeItem('privacynotes.lastSync');
          for (let i = store.length - 1; i >= 0; i--) {
            const key = store.key(i);
            if (!key) continue;
            if (key.startsWith('sb-') || (wipeActive && key.startsWith('privacynotes.'))) {
              store.removeItem(key);
            }
          }
        } catch {
          /* storage unavailable: there is nothing to remove */
        }
      }
      clearTabPinWrapCopy();
      dropSessionSeal();
      // A tab on an older bundle signs out without knowing every door this
      // bundle writes (the bound biometric record came later), and the next
      // start would open the signed-out account through the one it left. So
      // this tab removes the doors it knows as well, on the same proof the
      // boot asks for: a notice can be late or replayed by a tab that was
      // frozen, and by then a newer sign-in can own the doors on disk.
      dropDoorsLeftBySignOut();
      setAuth((prev) =>
        prev.status === 'authenticated' || prev.status === 'device_limit_reached' || prev.status === 'phrase_replaced'
          ? { status: 'onboarding' }
          : prev,
      );
    }
    window.addEventListener('storage', onOwnerChange);
    const unwatch = watchSignOutsElsewhere(onSignOutElsewhere);
    return () => {
      window.removeEventListener('storage', onOwnerChange);
      unwatch();
    };
  }, []);

  const {
    registerOAuthListener,
    handleWebOAuthCallback,
    signInWithOAuth,
    completeDesktopOAuth,
    retryOAuthHydration,
    abandonOAuthHydration,
  } = useOAuthFlows({
    authenticateWithPhrase,
    askAccountSwitch,
    setAuth,
    supabase,
    authInFlight,
    userAuthGen,
    vaultOpenRef,
    storageKey: AUTH_STORAGE_KEY,
  });

  const { adoptNewPhrase, adoptWithProvider } = buildPhraseAdoption({
    auth,
    replacedStampRef,
    signInWithPhrase,
    signInWithOAuth,
    supabase,
  });

  // The screen of a replaced phrase over a change this device sent and did
  // not finish: the record holds the new phrase (no armed lock), so it is
  // finished and adopted here instead of asked for. Once per entry; a record
  // under an armed lock waits for the PIN at the lock screen.
  const replacedPubkey = auth.status === 'phrase_replaced' ? auth.pubkey : null;
  useEffect(() => {
    if (replacedPubkey === null || !hasPendingPhraseChange()) return;
    void (async () => {
      let phrase: string | null = null;
      try {
        phrase = await (await phraseChangeModule()).finishPendingPhraseChange(supabase, { writeStoredPhrase: true });
      } catch {
        phrase = null;
      }
      if (phrase && authStateRef.current.status === 'phrase_replaced') await adoptNewPhrase(phrase, isTrustedDevice());
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [replacedPubkey]);

  // ── The phrase change on this device (section 5, 6.6) ──────────────

  // While a sent change waits for the sign-in with its new phrase: the hold
  // on this tab's replaced-phrase reports, which the server's answers to the
  // change itself would raise (phraseReplaced.ts). Released by that sign-in,
  // by a refusal, and by a sign-out.
  const changeHoldRef = useRef<(() => void) | null>(null);
  // Where a change that did not finish stopped: its answer was lost, or the
  // sign-in with the new phrase failed.
  const changeStageRef = useRef<'unknown' | 'sign_in' | null>(null);

  function releaseChangeHold(): void {
    changeHoldRef.current?.();
    changeHoldRef.current = null;
    changeStageRef.current = null;
  }

  const {
    phraseChangeActor,
    changePhrase,
    continuePhraseChange,
    leavePhraseChange,
    finishPhraseChangeWithPin,
  } = buildPhraseChange({
    authStateRef,
    changeHoldRef,
    changeStageRef,
    cancelRemintRetry,
    releaseChangeHold,
    signInWithPhrase,
    supabase,
  });

  const { completeCustodyChoice } = buildCustodyChoice({
    auth,
    sessionRef,
    setAuth,
    askAccountSwitch,
    authenticateWithPhrase,
    supabase,
  });

  const { signOut, forceSignOut } = buildSignOut({
    auth,
    authStateRef,
    pendingSwitchWipe,
    sessionRef,
    setAuth,
    setRevalidationExpired,
    cancelLocalOnlyGraduation,
    cancelRemintRetry,
    releaseChangeHold,
    supabase,
    AUTH_STORAGE_KEY,
  });

  const { resolveDeviceLimit, retryRegistrationFromLimit } = buildDeviceLimit({
    auth,
    authStateRef,
    limitRetryInFlight,
    parkedByHand,
    pendingGraduation,
    pendingSwitchWipe,
    sessionRef,
    vaultOpenRef,
    setAuth,
    cancelLocalOnlyGraduation,
    forceSignOut,
    supabase,
  });

  const { releaseCustody, adoptCustody } = useCustody({ supabase, auth, setAuth });

  const { refreshProStatus } = useProStatus({
    supabase,
    auth,
    setAuth,
    retryRegistrationFromLimit,
  });

  const clearAuthMemoryForDuress = useCallback(() => {
    userAuthGen.current++;
    sessionRef.current = null;
    forgetResolveAnswers();
    cancelRemintRetry();
    dismissMfaPrompt();
    setRevalidationExpired(false);
    releaseChangeHold();
    dropMeaningIndex();
    setAuth({ status: 'onboarding' });
  }, []);

  return (
    <AuthContext.Provider
      value={{
        auth,
        supabase,
        signInWithPhrase,
        unlockLocally,
        createLocalVault,
        graduateLocalVault,
        revalidationExpired,
        signInWithOAuth,
        completeDesktopOAuth,
        signOut,
        resolveDeviceLimit,
        cancelLocalOnlyGraduation,
        forceSignOut,
        clearAuthMemoryForDuress,
        refreshProStatus,
        completeCustodyChoice,
        retryOAuthHydration,
        abandonOAuthHydration,
        releaseCustody,
        adoptCustody,
        adoptNewPhrase,
        adoptWithProvider,
        phraseChangeActor,
        loadPhraseChange: phraseChangeModule,
        changePhrase,
        continuePhraseChange,
        leavePhraseChange,
        finishPhraseChangeWithPin,
      }}
    >
      {children}
      <MfaPromptLayer request={mfaPrompt} />
      {switchAsk && (
        <ConfirmModal
          title={i18n.t('auth:signIn.switchTitle')}
          confirmLabel={i18n.t('auth:signIn.switchConfirm')}
          variant="info"
          onConfirm={() => answerAccountSwitch(true)}
          onClose={() => answerAccountSwitch(false)}
        >
          {i18n.t('auth:signIn.switchBody')}
        </ConfirmModal>
      )}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
