/**
 * Favicon utilities for vault items, proxied through our own Worker at
 * /favicon?domain=X so the browser never contacts a third party; the Worker
 * caches at the edge for 90 days. faviconQueue.ts throttles the client side.
 */

import { detectPlatform } from './devices';
import { isDemoMode } from './demo';
import { isHomelabMode } from './homelab';
import { APEX_ORIGIN, usesOfficialServer } from './hosts';

/**
 * Web: the same Worker answers /favicon. Native (Tauri, tauri://localhost) has
 * no Worker, so it calls the hosted proxy by absolute URL, and on another
 * server gets no icons: the lookup would send us every link's domain.
 */
const PROXY_ORIGIN = APEX_ORIGIN;

/**
 * True for hosts that can never have a public favicon: loopback, private
 * LAN ranges, link-local, and the private-use DNS suffixes. Both upstream
 * sources answer these with a 404, so a link to a dev server or a router
 * page only ever produces a failed request in the console.
 */
function isPrivateHost(host: string): boolean {
  // `URL.hostname` drops the port, but domainFromUrlString's catch path
  // does not - so `localhost:5173` and `[::1]:5173` can both land here.
  const d = host.replace(/^\[(.+)\](?::\d+)?$/, '$1').replace(/^([^:]+):\d+$/, '$1');

  if (d === 'localhost' || /\.(localhost|local|internal|home\.arpa)$/.test(d)) return true;

  // IPv6: loopback, unique-local (fc00::/7), link-local (fe80::/10).
  if (d.includes(':')) return d === '::1' || /^f[cde]/.test(d);

  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(d);
  if (!v4) return false;
  const a = Number(v4[1]);
  const b = Number(v4[2]);
  return a === 0 || a === 10 || a === 127
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168);
}

/**
 * A favicon URL for the domain (proxied through our Worker), or '' when there
 * is no point asking; callers treat '' as "no icon". The demo always gets '':
 * it promises that nothing leaves the browser, and a lookup would send every
 * link and login domain to our Worker and on to the icon source.
 */
export function faviconUrl(domain: string): string {
  if (isDemoMode() || isHomelabMode()) return '';
  const d = domain.replace(/^www\./, '').toLowerCase().trim();
  if (!d || isPrivateHost(d)) return '';
  const native = detectPlatform() !== 'web';
  if (native && !usesOfficialServer()) return '';
  const base = native ? PROXY_ORIGIN : '';
  return `${base}/favicon?domain=${encodeURIComponent(d)}`;
}

/** The host of a URL string, without `www.`; a bare domain reads as https. */
export function domainFromUrlString(raw: string): string {
  let s = raw.trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  try {
    return new URL(s).hostname.replace(/^www\./, '');
  } catch {
    return raw.replace(/^https?:\/\//i, '').replace(/\/.*$/, '').replace(/^www\./, '');
  }
}
