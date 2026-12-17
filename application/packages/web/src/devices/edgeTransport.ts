import { pinFunctionRegion, type SupabaseClient } from '@notes/shared';
import { isDemoMode } from '../demo';
import { isHomelabMode } from '../homelab';
import { isUnsyncedLocalVault } from '../localOnly';

// ------------------------------------------------------------------
// Edge-function calls
// ------------------------------------------------------------------

export type FnError = Error & { context?: Response };

/**
 * Delays between retries of a network-failed edge-function call. Grows
 * so a gateway that sheds connections gets breathing room, but stays
 * short enough (~4s worst case) that a real outage still surfaces the
 * error screen promptly.
 */
const FN_RETRY_DELAYS_MS = [500, 1200, 2500];

/**
 * `supabase.functions.invoke` with retries on network-level failures.
 *
 * Why: while the Supabase API gateway was degraded (2026-08-24) it
 * closed connections mid-request (ERR_CONNECTION_CLOSED) on the
 * handshake functions, and a manual "Try again" then succeeded. That
 * one blip dead-ended every signup and login. supabase-js reports the
 * condition as a FunctionsFetchError: fetch() itself threw and no
 * response exists, so a re-send is safe even for signed or
 * captcha-carrying bodies (an unsent Turnstile token is not consumed;
 * a consumed one comes back as `captcha_failed`, which callers already
 * handle). HTTP errors pass through on the first response - they
 * reached the function and carry a body the caller reads.
 *
 * Use this ONLY for idempotent calls (link-pubkey, register-device,
 * revoke-device, get-custodial-phrase). Billing and account-deletion
 * calls keep the plain invoke on purpose.
 */
export async function invokeFnWithRetry(
  supabase: SupabaseClient,
  name: string,
  options: Parameters<SupabaseClient['functions']['invoke']>[1],
) {
  let result = await supabase.functions.invoke(name, options);
  for (const delayMs of FN_RETRY_DELAYS_MS) {
    if (!result.error || result.error.name !== 'FunctionsFetchError') break;
    // A browser that knows it is offline fails every attempt the same
    // way - do not make the user wait out the backoff for that.
    if (typeof navigator !== 'undefined' && navigator.onLine === false) break;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    result = await supabase.functions.invoke(name, options);
  }
  return result;
}

// One-shot per app load: the isolates stay warm for minutes once
// booted, so re-warming on StrictMode remounts or back-and-forth
// onboarding navigation would only waste requests.
let edgeWarmupFired = false;

/**
 * Boot the sign-in edge functions' isolates once a visitor starts a
 * sign-in. Cold starts cost 1-3.5s each and sit exactly on the sign-in
 * critical path (link-pubkey, then register-device). A bare OPTIONS
 * request only runs each function's CORS branch: no auth, no body, no
 * database - it exists purely to spin up the isolate so the real calls
 * during sign-in hit warm instances. Fire-and-forget; failures are
 * expected offline and must never affect onboarding.
 *
 * Call it on intent, never on mount. The marketing pages render the
 * onboarding component too, and a visitor who only reads them must send
 * nothing to the sync backend: these URLs name link-pubkey and
 * register-device, so in a network tab they read as a sign-in that never
 * happened.
 */
export function warmAuthEdgeFunctions(): void {
  if (edgeWarmupFired || isDemoMode() || isUnsyncedLocalVault() || isHomelabMode()) return;
  edgeWarmupFired = true;
  const base = import.meta.env.VITE_SUPABASE_URL as string | undefined;
  if (!base) return;
  const fns = ['link-pubkey', 'register-device'];
  for (const fn of fns) {
    void fetch(pinFunctionRegion(`${base}/functions/v1/${fn}`), { method: 'OPTIONS' }).catch(() => {});
  }
}

/**
 * True when a PostgREST/RPC result's `error` is a transport-level fetch
 * failure: the request died before any HTTP response existed. supabase-js
 * returns these as `{ error }` rather than throwing, and the message is
 * the stringified browser TypeError, worded differently per engine
 * (Chrome "Failed to fetch", WebKit "Load failed", Firefox
 * "NetworkError..."). No HTTP status ever accompanies them, which is what
 * separates a dead socket from a real server answer.
 */
export function isTransportError(err: { message?: string } | null | undefined): boolean {
  if (!err) return false;
  return /failed to fetch|load failed|networkerror|fetch failed/i.test(err.message ?? '');
}

/**
 * Re-run an idempotent PostgREST/RPC READ while its error is
 * transport-level, on the same delay ladder as invokeFnWithRetry and for
 * the same reason: a NAT that killed the idle connection pool (Starlink
 * CGNAT is the case that surfaced it)
 * makes the first attempt ride a dead socket; the retry opens a fresh one
 * and succeeds. Reads only - a transport failure cannot prove the request
 * was not applied, so nothing that mutates beyond a self-heal, and never
 * anything that moves money.
 */
export async function readWithRetry<T extends { error: { message?: string } | null }>(
  run: () => PromiseLike<T>,
): Promise<T> {
  let result = await run();
  for (const delayMs of FN_RETRY_DELAYS_MS) {
    if (!isTransportError(result.error)) break;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) break;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    result = await run();
  }
  return result;
}

export async function readFnErrorBody(err: FnError): Promise<unknown> {
  const ctx = err.context;
  if (!ctx || typeof ctx.text !== 'function') return null;
  try {
    const text = await ctx.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return { raw: text };
    }
  } catch {
    return null;
  }
}

/**
 * True when link-pubkey refused because the caller's access token is dead
 * SERVER-SIDE while still unexpired locally: its session was revoked by a
 * rotation-reuse, a sign-out in another tab, or an admin. `getSession`
 * hands such a token over happily (it only reads `expires_at`), so the
 * only thing that catches it is a server round trip - and when the app's
 * own `getUser` probe was unreachable, the handshake adopts the dead token
 * and carries it into the link. The function's 401 body is the single
 * opaque code for that verdict, so it is matched exactly rather than by
 * substring: a 401 with any other body is a different refusal.
 *
 * This IS a definitive verdict on the token (never on the user's data), so
 * the caller answers it by re-minting a session, not by wiping anything.
 */
export function isStaleTokenLinkError(
  err: FnError | null | undefined,
  body: unknown,
): boolean {
  if (!err || err.context?.status !== 401) return false;
  const code = (body as { error?: string } | null)?.error;
  // Accept both the opaque `invalid_session` code and the legacy prose string
  // so clients handle 401 stale-token verdicts across the server rollout.
  return code === 'invalid_session' || code === 'invalid or expired JWT';
}

/**
 * True when link-pubkey answered 503 `auth_unreachable`: the function
 * could not reach GoTrue to verify the caller's JWT, so it refused to
 * pass a verdict at all (the server-side mirror of "a transient error is
 * not a verdict"). The right response is to retry the SAME token - it was
 * never judged. Exact-match like its sibling above; any other 503 is not
 * this signal.
 */
/**
 * True when link-pubkey answers that the auth backend rate limited the
 * token check. Distinct from `isAuthUnreachableLinkError` on purpose: that
 * one means retry the same token shortly, and this one means stop, because
 * retrying is what the limit is asking you not to do.
 */
export function isAuthRateLimitedLinkError(
  err: FnError | null | undefined,
  body: unknown,
): boolean {
  if (!err || err.context?.status !== 429) return false;
  return (body as { error?: string } | null)?.error === 'auth_rate_limited';
}

export function isAuthUnreachableLinkError(
  err: FnError | null | undefined,
  body: unknown,
): boolean {
  if (!err || err.context?.status !== 503) return false;
  return (body as { error?: string } | null)?.error === 'auth_unreachable';
}

/**
 * True when link-pubkey received no Authorization header at all. The app
 * sets that header explicitly on every link call, from a token it has
 * already proven non-empty, so this client cannot produce the refusal on
 * its own: something between the app and the server removed the header.
 * A content filter with HTTPS filtering is the known cause - a native
 * wrapper serves its page from tauri.localhost, so every call to the sync
 * host counts as third-party, and filters offer a switch that strips the
 * header on exactly those. Retrying is useless and re-minting is worse, so
 * the caller answers with words instead of another attempt.
 *
 * Exact-match like its siblings: a 401 with any other body is a different
 * refusal.
 */
export function isMissingBearerLinkError(
  err: FnError | null | undefined,
  body: unknown,
): boolean {
  if (!err || err.context?.status !== 401) return false;
  return (body as { error?: string } | null)?.error === 'missing_bearer';
}

/**
 * What each function answered a stamp request before it knew the stamp: the
 * request reaches its first check of the signed call's body. A function that
 * knows the stamp answers that request before the check, so it never gives
 * this answer to it.
 */
const NO_STAMP_ANSWER = {
  'link-pubkey': 'invalid_op',
  'register-device': 'invalid_device_id',
  'manage-storage-sub': 'invalid_subscription_id',
} as const;

/**
 * The stamp a challenge without a nonce signs: the server's time for
 * this session, which the function takes for two minutes. Asked right before
 * the signature, with the token the signed call goes with. `retry` asks again
 * on a network failure, as invokeFnWithRetry does: the call changes nothing.
 * Null when the function predates the stamp (its 400 of NO_STAMP_ANSWER): the
 * caller then signs the old text, which such a function takes, so a deploy
 * that comes after the app breaks no sign-in. The server alone decides what
 * it accepts; a function that knows the stamp refuses the old text once
 * LEGACY_UNSTAMPED_SIGNATURE_ACCEPTED is off. Any other failure throws
 * `<fn> failed: <code>`, as the callers' own errors do, with the code the
 * function answered (a dead token answers the stamp call as it answers the
 * signed call).
 */
export async function fetchChallengeStamp(
  supabase: SupabaseClient,
  fn: 'link-pubkey' | 'register-device' | 'manage-storage-sub',
  accessToken: string,
  retry: boolean,
): Promise<string | null> {
  const options = {
    headers: { Authorization: `Bearer ${accessToken}` },
    body: fn === 'link-pubkey' ? { op: 'link-stamp' } : { action: 'stamp' },
  };
  const { data, error } = retry ? await invokeFnWithRetry(supabase, fn, options) : await supabase.functions.invoke(fn, options);
  if (error) {
    const body = (await readFnErrorBody(error as FnError)) as { error?: string } | null;
    if ((error as FnError).context?.status === 400 && body?.error === NO_STAMP_ANSWER[fn]) return null;
    // The function's error and its body ride along, read once: the
    // handshake of auth.tsx judges a refused stamp call as it judges a
    // refused link.
    throw Object.assign(new Error(`${fn} failed: ${body?.error ?? (error as Error).message}`), {
      code: body?.error,
      status: (error as FnError).context?.status,
      fnError: error as FnError,
      fnBody: body,
    });
  }
  const stamp = (data as { stamp?: unknown } | null)?.stamp;
  if (typeof stamp !== 'string' || !/^\d{1,12}\.[0-9a-f]{64}$/.test(stamp)) throw new Error(`${fn} failed: stamp_unavailable`);
  return stamp;
}
