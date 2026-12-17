import { useSyncExternalStore } from 'react';
import { createListeners } from './listeners';

/**
 * Homelab self-hosted mode configuration and pure-privacy network isolation.
 *
 * When enabled (VITE_HOMELAB_MODE=true):
 *   - All official cloud services (privacynotes.app hosts, OAuth, Turnstile,
 *     Paddle billing, HIBP leak checks, remote maps/plugins, update checks,
 *     and favicon/clipper proxies) are disabled.
 *   - Sync targets only the user's configured homelab server URL (defaulting
 *     to same-origin in web browsers, or user-configured URL on Android/desktop),
 *     or operates strictly local-only if no homelab server URL is set.
 *   - Encryption keys and .pnbackup / .pnbackupz export formats stay identical
 *     to the official app so data can be imported back at any time.
 */

const HOMELAB_URL_KEY = 'privacynotes.homelabUrl';
const LOCAL_ONLY_SENTINEL = 'none';

export const HOMELAB_PLACEHOLDER_URL = 'https://homelab.invalid';
export const HOMELAB_ANON_KEY = 'homelab-anon-key';

const { subscribe, notify } = createListeners();

export function isHomelabMode(): boolean {
  return import.meta.env.VITE_HOMELAB_MODE === 'true';
}

export function normalizeHomelabUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.origin + parsed.pathname.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function isTauriOrigin(): boolean {
  if (typeof window === 'undefined') return false;
  const { protocol, hostname } = window.location;
  return (
    protocol === 'tauri:' ||
    hostname === 'tauri.localhost' ||
    hostname.endsWith('.tauri.localhost')
  );
}

export function getHomelabServerUrl(): string {
  if (!isHomelabMode()) return '';
  try {
    const stored = typeof localStorage !== 'undefined' ? localStorage.getItem(HOMELAB_URL_KEY) : null;
    if (stored === LOCAL_ONLY_SENTINEL) return '';
    if (stored) {
      const normalized = normalizeHomelabUrl(stored);
      if (normalized) return normalized;
    }
  } catch {
    /* ignore storage errors */
  }
  const envUrl = normalizeHomelabUrl(String(import.meta.env.VITE_HOMELAB_URL || ''));
  if (envUrl) return envUrl;
  if (typeof window !== 'undefined' && !isTauriOrigin()) {
    const { protocol, origin } = window.location;
    if (protocol === 'http:' || protocol === 'https:') {
      return origin;
    }
  }
  return '';
}

export function hasHomelabSyncServer(): boolean {
  return getHomelabServerUrl().length > 0;
}

export function setHomelabServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    try {
      localStorage.setItem(HOMELAB_URL_KEY, LOCAL_ONLY_SENTINEL);
    } catch {
      /* ignore */
    }
    notify();
    return '';
  }
  const normalized = normalizeHomelabUrl(trimmed);
  if (!normalized) {
    throw new Error('Enter a valid http:// or https:// server URL.');
  }
  try {
    localStorage.setItem(HOMELAB_URL_KEY, normalized);
  } catch {
    /* ignore */
  }
  notify();
  return normalized;
}

export function useHomelabServerUrl(): string {
  return useSyncExternalStore(subscribe, getHomelabServerUrl, () => '');
}

export async function testHomelabConnection(rawUrl: string): Promise<{ ok: boolean; error?: string }> {
  const normalized = normalizeHomelabUrl(rawUrl);
  if (!normalized) return { ok: false, error: 'Invalid http:// or https:// URL.' };
  try {
    const res = await fetch(`${normalized}/health`, {
      method: 'GET',
      cache: 'no-store',
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) return { ok: false, error: `Server responded with HTTP ${res.status}` };
    const data = (await res.json().catch(() => null)) as { ok?: unknown } | null;
    if (data?.ok !== true) return { ok: false, error: 'Unexpected response from /health endpoint.' };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error).message || 'Could not reach server.' };
  }
}
