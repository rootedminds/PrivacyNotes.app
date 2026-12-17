import { isHomelabMode } from './homelab';

/**
 * Host detection for the marketing/app domain split, switched on the runtime
 * hostname like demo.ts. Imports NO app modules, so early boot code can read it.
 * worker.ts mirrors these hostnames by hand (separate bundle): keep them in sync.
 */

/** The dedicated app host. */
const APP_HOSTNAME = 'use.privacynotes.app';
export const APP_ORIGIN = 'https://use.privacynotes.app';

/**
 * The marketing origin, canonical form (no www). Compare a www-stripped
 * `location.origin` against this to catch the apex AND www in one test,
 * which `isApexHost()` cannot do (it reads the raw hostname).
 */
export const APEX_ORIGIN = 'https://privacynotes.app';

/**
 * The card checkout's own host: only the /checkout page that loads Paddle's
 * script. The app never ran on it, so it stores no phrase. worker.ts keeps a
 * copy (PAY_ORIGIN); A test holds the two equal.
 */
export const PAY_ORIGIN = 'https://pay.privacynotes.app';

/** The release files: update manifests and floors for every platform. */
export const RELEASES_ORIGIN = 'https://releases.privacynotes.app';

/** The world map and the town lists for a note's place: the privacynotes-maps R2 bucket.
 *  Read only after that click. */
export const MAP_ORIGIN = 'https://maps.privacynotes.app';

/** The plugin files, such as the Smart connections model in `models/`: the
 *  privacynotes-plugins R2 bucket, with its own upload token, so a leaked map
 *  token cannot change them. Read only after a person turns a plugin on. */
export const PLUGINS_ORIGIN = 'https://plugins.privacynotes.app';

/** The files Worker: every encrypted picture and file of an official build
 *  goes through it (blobStore.ts, workerBackend), with the person's own token. */
export const FILES_ORIGIN = 'https://files.privacynotes.app';

/**
 * The sync host of the official builds. The CSP of every official build
 * (worker.ts, tauri.conf.json) allows only this sync host, so a build whose
 * VITE_SUPABASE_URL names another host was built by somebody else, for
 * another server.
 */
const OFFICIAL_SYNC_HOSTNAME = 'sync.privacynotes.app';

/**
 * True when this build syncs with the official server. A build that syncs
 * elsewhere must not call our other hosts on its own (the icon proxy, the
 * update checks): the person running it chose not to send us anything.
 */
export function usesOfficialServer(): boolean {
  if (isHomelabMode()) return false;
  return isOfficialSyncUrl(import.meta.env.VITE_SUPABASE_URL);
}

/** True when this address is on the official sync host. The extension asks
 *  it of its own server address (WXT_FUNCTIONS_URL), which is not
 *  VITE_SUPABASE_URL. */
export function isOfficialSyncUrl(url: string | undefined): boolean {
  try {
    return new URL(url ?? '').hostname === OFFICIAL_SYNC_HOSTNAME;
  } catch {
    return false;
  }
}

/**
 * The App Store listing, country-less so Apple forwards to the reader's
 * storefront. worker.ts keeps a copy for /dl/appstore (this module reads
 * `window`); A test holds the two equal.
 */
export const APP_STORE_ID = '6785958812';
export const APP_STORE_URL = `https://apps.apple.com/app/id${APP_STORE_ID}`;

/**
 * The Google Play listing of the Android app. Same two readers as
 * APP_STORE_URL, and worker.ts keeps the same copy for /dl/play.
 */
export const PLAY_STORE_URL = 'https://play.google.com/store/apps/details?id=app.privacynotes';

let cachedApp: boolean | null = null;
let cachedApex: boolean | null = null;
let cachedBeta: boolean | null = null;

/** The contributor beta site. Its demo lives at `/demo` on the same origin
 *  (demo.ts; legacy `/?demo=1` redirects there): try.privacynotes.app runs the
 *  regular app, not the beta. */
export const BETA_ORIGIN = 'https://beta.privacynotes.app';
export const BETA_DEMO_URL = `${BETA_ORIGIN}/demo`;

/** The beta site's changelog page. The beta GitHub repository is private, so
 *  the BETA stamp and About link point here instead of GitHub commits. */
export const BETA_CHANGELOG_URL = `${BETA_ORIGIN}/changelog`;

/**
 * True on the contributor beta site (beta.privacynotes.app, its Pages address
 * and the per-deploy previews under it). Swaps the header version stamp for
 * the BETA stamp. `?betahost=1` forces it on localhost only, like `?apphost=1`.
 */
export function isBetaHost(): boolean {
  if (cachedBeta !== null) return cachedBeta;
  try {
    const host = typeof window !== 'undefined' ? window.location.hostname : '';
    cachedBeta =
      host === 'beta.privacynotes.app' ||
      host === 'privacynotes-beta.pages.dev' ||
      host.endsWith('.privacynotes-beta.pages.dev') ||
      (host === 'localhost' && new URLSearchParams(window.location.search).get('betahost') === '1');
  } catch {
    cachedBeta = false;
  }
  return cachedBeta;
}

/**
 * True on the dedicated app host (use.privacynotes.app). `?apphost=1` forces
 * it on localhost only: the branches it gates are unreachable in dev
 * otherwise, and it decides where links point, so production must ignore it.
 */
export function isAppHost(): boolean {
  if (cachedApp !== null) return cachedApp;
  try {
    cachedApp =
      typeof window !== 'undefined' &&
      (window.location.hostname === APP_HOSTNAME ||
        (window.location.hostname === 'localhost' &&
          new URLSearchParams(window.location.search).get('apphost') === '1'));
  } catch {
    cachedApp = false;
  }
  return cachedApp;
}

/**
 * True on the apex, the marketing host. Gates the retirement routing in
 * App.tsx (the MoveScreen), the landing CTA redirect, the OAuth redirect pin
 * and the phrase-fragment drop in qrSignIn.ts. `?apexhost=1` forces it on
 * localhost only, like `?apphost=1`.
 */
export function isApexHost(): boolean {
  if (cachedApex !== null) return cachedApex;
  try {
    cachedApex =
      typeof window !== 'undefined' &&
      (window.location.hostname === 'privacynotes.app' ||
        (window.location.hostname === 'localhost' &&
          new URLSearchParams(window.location.search).get('apexhost') === '1'));
  } catch {
    cachedApex = false;
  }
  return cachedApex;
}
