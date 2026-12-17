import { useEffect, useState } from 'react';
import { Check, HardDrives, Lock, WifiSlash } from './icons';
import {
  setHomelabServerUrl,
  testHomelabConnection,
  useHomelabServerUrl,
} from './homelab';
import { Badge, Button, ButtonRow, TextField } from './ui';

export function HomelabServerPanel({
  variant = 'settings',
}: {
  variant?: 'card' | 'settings';
}) {
  const savedUrl = useHomelabServerUrl();
  const [draft, setDraft] = useState(savedUrl);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    setDraft(savedUrl);
  }, [savedUrl]);

  async function handleSaveAndTest() {
    setBusy(true);
    setStatus(null);
    const trimmed = draft.trim();
    if (!trimmed) {
      setHomelabServerUrl('');
      setBusy(false);
      setStatus({ kind: 'ok', text: 'Offline local-only mode enabled. No server will be contacted.' });
      return;
    }
    const probe = await testHomelabConnection(trimmed);
    if (!probe.ok) {
      setBusy(false);
      setStatus({ kind: 'err', text: probe.error || 'Could not reach homelab server.' });
      return;
    }
    try {
      const saved = setHomelabServerUrl(trimmed);
      setDraft(saved);
      setStatus({ kind: 'ok', text: `Connected to ${saved}` });
    } catch (err) {
      setStatus({ kind: 'err', text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  }

  function handleOfflineOnly() {
    setHomelabServerUrl('');
    setDraft('');
    setStatus({ kind: 'ok', text: 'Offline local-only mode enabled. Export .pnbackupz anytime to transfer.' });
  }

  const containerClass =
    variant === 'card'
      ? 'rounded-2xl border border-[var(--wl-line)] bg-[var(--wl-bg)] shadow-sm p-3.5 sm:p-5 flex flex-col gap-3'
      : 'rounded-xl border border-pn-line bg-pn-panel/60 p-4 space-y-3';

  return (
    <div className={containerClass}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 font-semibold text-body">
          <HardDrives size={18} aria-hidden="true" />
          <span>Homelab Sync Server</span>
        </div>
        {savedUrl ? (
          <Badge tone="success">
            <Lock size={12} aria-hidden="true" className="me-1 inline" />
            Homelab Active
          </Badge>
        ) : (
          <Badge tone="info">
            <WifiSlash size={12} aria-hidden="true" className="me-1 inline" />
            Offline Only
          </Badge>
        )}
      </div>

      <p className="text-small text-[var(--wl-sub)] leading-relaxed">
        Sync end-to-end encrypted notes, settings, and attachments only with your own homelab server. Zero cloud servers or external services are contacted. Export <code className="font-mono">.pnbackupz</code> anytime to import into the official app.
      </p>

      <div className="space-y-2">
        <label className="block text-meta font-medium text-[var(--wl-sub)]">
          Server URL (leave empty for offline-only)
        </label>
        <TextField
          type="url"
          spellCheck={false}
          autoCapitalize="none"
          autoCorrect="off"
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            setStatus(null);
          }}
          placeholder="https://notes.home.arpa or http://192.168.1.50:8787"
          className="w-full font-mono text-small"
        />
      </div>

      <ButtonRow>
        <Button
          variant="primary"
          disabled={busy}
          icon={<Check aria-hidden="true" />}
          onClick={() => void handleSaveAndTest()}
        >
          {busy ? 'Testing…' : draft.trim() ? 'Test & Save Server' : 'Save Offline Mode'}
        </Button>
        {savedUrl && (
          <Button
            variant="secondary"
            disabled={busy}
            icon={<WifiSlash aria-hidden="true" />}
            onClick={handleOfflineOnly}
          >
            Use Offline Only
          </Button>
        )}
      </ButtonRow>

      {status && (
        <p className={`text-small ${status.kind === 'ok' ? 'text-success' : 'text-danger'}`}>
          {status.text}
        </p>
      )}
    </div>
  );
}
