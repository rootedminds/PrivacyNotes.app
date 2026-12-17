/**
 * Have I Been Pwned's range lookup, only on Check for leaks, never in the demo.
 * Only the first five hex characters of the SHA-1 are sent; the answer is
 * every hash starting with them, padded with decoys, matched here.
 * The host is in the three content security policies.
 */
import { bytesToHex } from '@notes/shared';
import { isHomelabMode } from './homelab';
import { createListeners } from './listeners';
import { vaultRatingsChanged, type LoginToRate } from './passwordStrength';
import type { LeakResults } from './userSettingsShape';

const RANGE_URL = 'https://api.pwnedpasswords.com/range/';

/** How many times the password was seen in known data breaches (0: never). */
export async function pwnedCount(password: string, fetchRange: typeof fetch = fetch): Promise<number> {
  if (isHomelabMode()) {
    throw new Error('Password leak checks are disabled in homelab mode.');
  }
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', new TextEncoder().encode(password)));
  const hash = bytesToHex(digest).toUpperCase();
  const res = await fetchRange(RANGE_URL + hash.slice(0, 5), {
    headers: { 'Add-Padding': 'true' },
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`range lookup failed: ${res.status}`);
  const suffix = hash.slice(5);
  for (const line of (await res.text()).split('\n')) {
    const [rest, count] = line.trim().split(':');
    if (rest === suffix) return Number(count) || 0;
  }
  return 0;
}

/* "Check all logins for leaks" (Pro). One range lookup per distinct password,
 * four at a time. The results are keyed by note id and stamped with
 * `updatedAt`, so an edited login drops out of the Leaked passwords filter
 * until it is checked again. The leaked ones and the run's totals are kept in
 * the synced settings (`leakResults`, end-to-end encrypted like every
 * setting) and loaded back with `adoptLeakResults`. */

const leaks = new Map<string, { at: string; count: number; on?: string }>();
const runListeners = createListeners();
let run: { done: number; total: number; failed: number } | null = null;
let lastRun: { at: string; checked: number; failed: number } | null = null;
// The last run reached no answer at all (offline, or the service down).
let lastFailedAll = false;

/** The same moment, however it is written: a synced row's `updatedAt`
 *  comes back as `+00:00` where the device wrote `Z`. */
function sameInstant(a: string, b: string | undefined): boolean {
  return a === b || (!!b && Date.parse(a) === Date.parse(b));
}

/** Times the login's current password was seen in breaches; null when unchecked. */
export function leakCountOf(note: { id?: string; updatedAt?: string }): number | null {
  const r = note.id ? leaks.get(note.id) : undefined;
  return r && sameInstant(r.at, note.updatedAt) ? r.count : null;
}

/** The login's last check at its current `updatedAt`: times seen and when
 *  it was checked; null when it has none. */
export function leakResultOf(note: { id?: string; updatedAt?: string }): { count: number; on: string | null } | null {
  const r = note.id ? leaks.get(note.id) : undefined;
  return r && sameInstant(r.at, note.updatedAt) ? { count: r.count, on: r.on ?? adopted?.at ?? null } : null;
}

/** A login's own check: kept like a run's result; resolves to the results
 *  to save, or null when nothing saved changes (a clean login that was not
 *  listed leaked). */
export function recordLeakCheck(note: { id: string; updatedAt: string }, count: number): LeakResults | null {
  const before = leakCountOf(note) ?? 0;
  leaks.set(note.id, { at: note.updatedAt, count, on: new Date().toISOString() });
  vaultRatingsChanged();
  return count > 0 || before > 0 ? resultsToSave() : null;
}

export function isLeakedLogin(note: { id?: string; updatedAt?: string }): boolean {
  return (leakCountOf(note) ?? 0) > 0;
}

/** The check in progress, the last one's totals, and whether the last run
 *  got no answer at all, for `useSyncExternalStore`. */
export function leakRunState(): { running: { done: number; total: number } | null; last: { at: string; checked: number; failed: number } | null; failedAll: boolean } {
  return runSnapshot;
}
let runSnapshot: ReturnType<typeof leakRunState> = { running: null, last: null, failedAll: false };
export const subscribeLeakRun = runListeners.subscribe;

function publish(): void {
  runSnapshot = { running: run && { done: run.done, total: run.total }, last: lastRun, failedAll: lastFailedAll };
  runListeners.notify();
}

let adopted: LeakResults | null | undefined;

/** Load the saved results (the `leakResults` setting) unless a run is going.
 *  Only leaked logins are saved, so the clean results this device found stay
 *  (each holds for its login's version alone) unless the saved ones say leaked. */
export function adoptLeakResults(saved: LeakResults | null): void {
  if (run || saved === adopted) return;
  adopted = saved;
  for (const [id, e] of leaks) if (e.count > 0) leaks.delete(id);
  for (const [id, e] of Object.entries(saved?.leaked ?? {})) leaks.set(id, e);
  lastRun = saved && { at: saved.at, checked: saved.checked, failed: saved.failed };
  publish();
  vaultRatingsChanged();
}

/** The results to save after a run: the leaked logins and the totals. */
function resultsToSave(): LeakResults {
  const leaked: LeakResults['leaked'] = {};
  for (const [id, e] of leaks) if (e.count > 0) leaked[id] = e;
  return { at: lastRun?.at ?? new Date().toISOString(), checked: lastRun?.checked ?? 0, failed: lastRun?.failed ?? 0, leaked };
}

/** Check every login given, at most one run at a time; resolves to the
 *  results to save, or null when nothing ran or no lookup got an answer
 *  (then the last run's totals stay, and `failedAll` says so). */
export async function checkVaultLeaks(logins: readonly LoginToRate[], fetchRange: typeof fetch = fetch): Promise<LeakResults | null> {
  if (run || !logins.length) return null;
  const byPassword = new Map<string, LoginToRate[]>();
  for (const l of logins) byPassword.set(l.password, [...(byPassword.get(l.password) ?? []), l]);
  const work = [...byPassword.entries()];
  run = { done: 0, total: logins.length, failed: 0 };
  lastFailedAll = false;
  const on = new Date().toISOString();
  publish();
  let next = 0;
  const worker = async () => {
    while (next < work.length) {
      const [password, group] = work[next++]!;
      try {
        const count = await pwnedCount(password, fetchRange);
        for (const l of group) leaks.set(l.id, { at: l.updatedAt, count, on });
      } catch {
        run!.failed += group.length;
      }
      run!.done += group.length;
      publish();
    }
  };
  // The range API has no rate limit and each device asks from its own address
  // (haveibeenpwned.com/API/v3); four at a time is courtesy, not a quota.
  await Promise.all([worker(), worker(), worker(), worker()]);
  lastFailedAll = run.failed === run.total;
  if (!lastFailedAll) lastRun = { at: new Date().toISOString(), checked: run.done - run.failed, failed: run.failed };
  run = null;
  publish();
  if (lastFailedAll) return null;
  vaultRatingsChanged();
  return resultsToSave();
}

