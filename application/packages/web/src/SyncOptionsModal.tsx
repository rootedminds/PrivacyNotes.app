import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuth } from './auth';
import {
  listDevices,
  registerDevice,
  revokeDevice,
  fetchQuotaUsage,
  recalculateQuota,
  fetchMyStorageSubs,
  manageStorageSub,
  previewStorageUpgrade,
  isStorageQuoteRefusal,
  type DeviceRow,
  type QuotaUsage,
  type StorageSubRow,
  type StorageUpgradeQuote,
} from './devices';
import { groupDeviceSlots } from './deviceSlots';
import { readPanelCache, writePanelCache } from './accountPanelCache';
import { ArrowsClockwise, CreditCard, Database, Devices, Hourglass, SignIn, Trash, User, Vault, HardDrives } from './icons';
import type { DeviceLabels } from './deviceLabels';
import { startStorageUpgrade, openNativeSubscriptionManagement, restoreNativePurchases, type RestoreOutcome } from './billing';
import { useStorePrices } from './storePrices';
import { SETTINGS_HELP, SettingsTabStrip, settingsTabClass } from './settingsUI';
import { Button, ButtonRow, Callout, FeedbackButton, Modal } from './ui';
import { filesInOwnStorage, notesInStorageNow, onOwnStorageChoice, ownStorageSize, storageArmingNow } from './ownStorageUse';
import { formatFileSize } from './attachmentValidation';
import { SyncPanel } from './SyncPanel';
import { DmsPanel } from './DmsPanel';
import { HelpChip } from './HelpChip';
import { AccountLoginsPanel } from './AccountLoginsPanel';
import { KeyCustodyTab } from './security/KeyCustodyTab';
import type { UserSettings } from './userSettings';
import { isDemoMode } from './demo';
import { useUnsyncedLocalVault } from './localOnly';
import { DemoAccountTeaser } from './DemoAccountTeaser';
import { LocalOnlyNotice } from './LocalOnlyNotice';
import { isHomelabMode } from './homelab';
import { HomelabServerPanel } from './HomelabServerPanel';
import { usePaneTab } from './settingsPaneTab';
import { PlanSummary } from './syncOptions/PlanSummary';
import { StoragePanel } from './syncOptions/StoragePanel';
import { DevicesSection } from './syncOptions/DevicesSection';
import { RevokeConfirm, type RevokeTarget } from './syncOptions/DeviceRows';
export { DeviceRowLabel } from './syncOptions/DeviceRows';

type Props = {
  onClose: () => void;
  /**
   * Optional hook the parent uses to open the full Upgrade modal when
   * the user clicks the Pro CTA from here. The button is a stub when
   * undefined (keeps the modal renderable outside the main app shell).
   */
  onOpenUpgrade?: () => void;
  /** Sign-out handler - closes modal then triggers the phrase-reminder flow. */
  onSignOut?: () => void;
  /** Manual "Sync now" - the orchestrator's runSync. */
  onSyncNow?: () => void | Promise<void>;
  /** Render inline as a settings pane (no overlay, no own header/tabs/footer/escape). */
  embedded?: boolean;
  /**
   * Run the sync verification immediately on open. Set when the user
   * got here by clicking the sync status, which is already the
   * question this panel answers.
   */
  autoVerify?: boolean;
  /** Opens a note from ID & Sync's not-backed-up list. */
  onOpenNote?: (id: string) => void;
  /** Opens the Images settings pane. The Storage tab is where somebody
   * stares at a full quota bar, so the lever that shrinks new images is
   * linked from here. Absent when no caller can navigate.
   */
  onOpenImageSettings?: () => void;
  /** Opens the Storage > Usage breakdown tab from the Storage tab. */
  onOpenUsage?: () => void;
  /** Local vault byte total shown in the UI ring (instant drops on delete).
   *  Falls back to server quota until hydrated. */
  vaultUsedBytes?: number;
  /** Local vault byte total passed independently to the Support report so
   *  offline reports still include `local=...` even if server quota failed. */
  localStorageBytes?: number;
  /** Server + local storage totals for ID & Sync's Support report. */
  storageReport?: { serverNotesBytes: number; serverFilesBytes: number; localBytes?: number };
  /** Settings > Storage > Your own storage, for the row under the usage (own-storage.md, O7); absent while that tab is hidden. */
  onOpenOwnStorage?: () => void;
  /** Controlled active tab. When set, the internal tab strip is the shell rail. */
  tab?: 'plan' | 'storage' | 'sync' | 'me';
  /** Called when the controlled tab should change (unused while embedded). */
  onTabChange?: (tab: 'plan' | 'storage' | 'sync' | 'me') => void;
  /** The names given to devices (userSettings.deviceLabels). */
  deviceLabels?: DeviceLabels;
  /** Renames a device; an empty name resets it. Absent: no rename control. */
  onRenameDevice?: (deviceId: string, name: string, serverName: string) => void;
  /** Opens About > Rating. Absent where no caller can navigate. */
  onOpenRating?: () => void;
  onOpenPhrase?: () => void;
  custodySettings?: { hasPin: boolean; pinCredential: string; pinTimeoutMinutes: number;
    userSettings?: UserSettings; onSettingsChange?: (next: UserSettings, base: UserSettings) => void };
  initialSection?: 'overview' | 'connectedAccounts' | 'keyCustody';
  /** The ID & Sync tab a settings search hit opens. */
  initialMeSection?: 'overview' | 'dms';
  /** Opens Settings > ID & Sync from a local-only notice. */
  onOpenSync?: () => void;
  /** Opens Settings > Backup > Automatic from the local-only sync panel. */
  onOpenAutoBackup?: () => void;
};

/**
 * Device management + sync status panel. Removing the current device makes
 * handleRevoke re-register it at once, so the session stays; any other removed
 * device signs itself out on its next heartbeat. Removed rows stay 72h and
 * take no slot; the limit counts active devices only (migration 0043).
 */
export function SyncOptionsModal({ onClose, onOpenUpgrade, onSignOut, onSyncNow, embedded = false, autoVerify = false, onOpenNote, onOpenImageSettings, onOpenUsage, vaultUsedBytes, localStorageBytes, storageReport, onOpenOwnStorage, tab: controlledTab, onTabChange, deviceLabels = {}, onRenameDevice, onOpenRating, onOpenPhrase, custodySettings, initialSection, initialMeSection, onOpenSync, onOpenAutoBackup }: Props) {
  const { t } = useTranslation('settings');
  const { auth, supabase, refreshProStatus, graduateLocalVault } = useAuth();
  const authed = auth.status === 'authenticated' ? auth : null;
  const unregisteredLocalOnly = authed?.localOnly === true;
  const unsyncedLocalStore = useUnsyncedLocalVault();
  const localOnly = unregisteredLocalOnly || unsyncedLocalStore;
  // One row under the usage, never inside "Need more space?": a choice, not
  // the way out of a full plan (own-storage.md, O7). Only while the tab shows.
  // An account whose files are already in its own storage gets fig 8's card
  // instead: where they went, how many and how large, and that they do not
  // count against the plan here (own-storage.md, section 5).
  const ownFiles = authed ? filesInOwnStorage(authed.pubkey) : false;
  // Step 3 (fig 16): the notes are there too.
  const ownNotes = authed ? notesInStorageNow(authed.pubkey) : false;
  const [ownSize, setOwnSize] = useState<{ files: number; bytes: number } | null>(null);
  // The choice settles or changes while the dialog is open (the setting saved): read again then.
  const [ownSeen, setOwnSeen] = useState(0);
  useEffect(() => (onOwnStorageChoice(() => setOwnSeen((n) => n + 1))), []);
  useEffect(() => {
    if (!ownFiles || !authed) { setOwnSize(null); return; }
    let alive = true;
    void ownStorageSize(authed.pubkey).then((size) => { if (alive) setOwnSize(size); });
    return () => { alive = false; };
    // Counted again when the choice changes while the files stay in the storage (closed, then open once the secret is typed).
  }, [ownFiles, authed?.pubkey, ownSeen]);
  const ownRow = onOpenOwnStorage ? (
    ownFiles ? (
      <Callout
        title={t(ownNotes ? 'ownStorage:app.allHere' : 'ownStorage:app.filesHere')}
        action={<FeedbackButton action="open" onClick={onOpenOwnStorage}>{t('ownStorage.title')}</FeedbackButton>}
      >
        {ownSize
          ? t('ownStorage:app.filesCount', { count: ownSize.files, size: formatFileSize(ownSize.bytes) })
          : t('ownStorage:app.filesNotCounted')}
      </Callout>
    ) : (
      <div className="space-y-1">
        <Button icon={<HardDrives aria-hidden="true" />} onClick={onOpenOwnStorage}>{t('ownStorage.title')}</Button>
        <p className={SETTINGS_HELP}>{t('ownStorage.rowBody')}</p>
      </div>
    )
  ) : null;
  // With the files in their own storage the ring counts the notes alone (displayStorageUsedBytes in NotesView.tsx).
  const quotaLabel = ownFiles ? t(ownNotes ? 'ownStorage:app.nothingHere' : 'ownStorage:app.quotaLabelNotes') : t('storage.quotaLabel');
  // Real App Store / Play prices, already in the user's storefront currency.
  // Null everywhere else, and every use below falls back to the Paddle USD
  // figures.
  const storePrices = useStorePrices({ disabled: localOnly });
  // Seeded from the last-known figures for this account so the panel paints
  // at once instead of waiting a round-trip; the reads below overwrite them.
  // Null on a first open, in demo, or after a sign-out. See accountPanelCache.ts.
  const cachePubkey = authed && !localOnly ? authed.pubkey : null;
  const cachedPanel = useMemo(
    () => (cachePubkey ? readPanelCache(cachePubkey) : null),
    [cachePubkey],
  );
  const [devices, setDevices] = useState<DeviceRow[] | null>(cachedPanel?.devices ?? null);
  const [showAllDevices, setShowAllDevices] = useState(false);
  const [expandedSlots, setExpandedSlots] = useState<Set<string>>(() => new Set());
  const [quota, setQuota] = useState<QuotaUsage | null>(cachedPanel?.quota ?? null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<RevokeTarget | null>(null);


  // Pro status comes from auth state (set at sign-in by registerDevice).
  // Reading it from there instead of a fresh RPC avoids flipping the UI
  // to "Free" when the is_pro RPC fails due to a network blip.
  const isPro = authed?.isPro ?? null;
  const isEarlySupporter = authed?.isEarlySupporter ?? false;
  const [storageBusy, setStorageBusy] = useState(false);
  const [storagePurchaseError, setStoragePurchaseError] = useState<string | null>(null);
  const [restoreBusy, setRestoreBusy] = useState(false);
  const [restoreOutcome, setRestoreOutcome] = useState<RestoreOutcome | null>(null);
  const [storageSubs, setStorageSubs] = useState<StorageSubRow[] | null>(cachedPanel?.storageSubs ?? null);
  const [storageActionBusy, setStorageActionBusy] = useState(false);
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [cancelDone, setCancelDone] = useState(false);
  // Pending upgrade awaiting explicit confirmation (prevents one-click charges).
  // priceLabel is the already-formatted renewal price (store string on native,
  // "$4.80" on web), so the confirm step quotes the same figure as the tile.
  const [confirmingUpgrade, setConfirmingUpgrade] = useState<{ gb: number; priceId: string; pricePerYear: number; priceLabel: string } | null>(null);
  const [upgradeDue, setUpgradeDue] = useState<StorageUpgradeQuote | null>(null);
  const [upgradePreviewFailed, setUpgradePreviewFailed] = useState(false);
  // Bumped by the dialog's retry, which re-runs the preview.
  const [upgradePreviewRun, setUpgradePreviewRun] = useState(0);
  // One active storage sub per user under the package model. A gated row
  // (bought without Pro) is never the active one.
  const activeStorageSub = storageSubs?.find((s) => !s.gated) ?? null;
  // Without Pro an add-on adds no space, gated or not (a refunded Pro keeps
  // its add-on billed), so the free view lists it with a Cancel.
  const waitingStorageSub = isPro === false ? (storageSubs?.[0] ?? null) : null;
  // Play and Apple upgrades complete in the store's own sheet, which shows the
  // charge. Every other upgrade goes through manage-storage-sub, which charges
  // the card on file the moment the confirm is pressed, so that confirm waits
  // for the exact figure.
  const storeSheetUpgrade = activeStorageSub?.source === 'play' || activeStorageSub?.source === 'apple';
  // Tab is controllable: when the shell drives it (rail items), `controlledTab`
  // wins and the internal tab strip is hidden. Otherwise local state runs it.
  const [internalTab, setInternalTab] = usePaneTab<'plan' | 'storage' | 'sync' | 'me'>('account', 'plan');
  const tab = controlledTab ?? internalTab;
  const setTab = onTabChange ?? setInternalTab;
  const [selectedAccountSection, setAccountSection] = useState<'overview' | 'connectedAccounts' | 'keyCustody'>(initialSection ?? 'overview');
  const accountPagesAvailable = Boolean(authed && !isDemoMode() && custodySettings && onOpenPhrase);
  const demoAccountPages = isDemoMode();
  const accountSection = accountPagesAvailable || demoAccountPages ? selectedAccountSection : 'overview';
  useEffect(() => { setAccountSection(initialSection ?? 'overview'); }, [initialSection]);
  // ID & Sync: the sync readout, and the dead man's switch beside it.
  const [meSection, setMeSection] = usePaneTab<'overview' | 'dms'>('account.me', initialMeSection ?? 'overview');
  useEffect(() => { if (initialMeSection) setMeSection(initialMeSection); }, [initialMeSection, setMeSection]);
  const [billingRefresh, setBillingRefresh] = useState(0);

  useEffect(() => {
    if (!authed || localOnly) return;
    // Only two of the four panels draw any of this. The effect depends on
    // `tab`, so without this gate every entry to the Sync and Me panels would
    // pay for a device list, a quota read, a subscription read, a server
    // recount and a second quota read. The recount is narrower still: it
    // exists to heal a drifted image_bytes behind the storage bar.
    const needsAccountData = tab === 'plan' || tab === 'storage';
    const needsRecount = tab === 'storage';
    if (!needsAccountData) return;
    let stale = false;
    let busy = false;
    const refresh = async (recount = false) => {
      if (busy || stale) return;
      busy = true;
      try {
        // Paint first, heal second: awaiting recalculateQuota before the reads
        // holds the panel empty for four serial round-trips, seconds on a bad
        // connection. A failed read leaves the figure on screen alone; a stale
        // figure beside a sync status that says what is wrong beats a blank.
        const [ds, q, subs] = await Promise.all([
          listDevices(supabase, authed.pubkey).catch(() => null),
          fetchQuotaUsage(supabase, isPro ?? false).catch(() => null),
          fetchMyStorageSubs(supabase).catch(() => null),
        ]);
        if (stale) return;
        if (ds) setDevices(ds);
        if (q) setQuota(q);
        if (subs) setStorageSubs(subs);
        if (ds && q && subs) writePanelCache(authed.pubkey, { devices: ds, quota: q, storageSubs: subs });
        if (!recount) return;
        // Recompute blob bytes from Storage ground truth so a drifted
        // image_bytes self-heals when the storage settings open. Best-effort;
        // the refetch swaps the healed figure in under the already-painted UI.
        await recalculateQuota(supabase).catch(() => {});
        if (stale) return;
        const healed = await fetchQuotaUsage(supabase, isPro ?? false).catch(() => null);
        if (stale || !healed) return;
        setQuota(healed);
        if (ds && subs) writePanelCache(authed.pubkey, { devices: ds, quota: healed, storageSubs: subs });
      } finally { busy = false; }
    };
    void refresh(needsRecount);
    const onReturn = () => { if (!document.hidden) void refresh(); };
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    const timer = window.setInterval(onReturn, 60_000);
    // `tab` is a dependency on purpose: the settings shell keeps this
    // component mounted across panels, so a mount-only fetch would freeze the
    // figure and hide another device's deletes until a reload. `stale` stops
    // a re-run for another panel from overwriting fresher state.
    return () => {
      stale = true;
      window.clearInterval(timer);
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [authed, localOnly, supabase, isPro, tab, billingRefresh]);

  // Fetch the real prorated amount when the upgrade dialog opens, and again
  // on each retry.
  useEffect(() => {
    setUpgradeDue(null);
    setUpgradePreviewFailed(false);
    if (!confirmingUpgrade || !authed) return;
    // Native-store subs (Play/Apple) have no server-side proration preview -
    // the store's own sheet shows the exact charge. Skip the Paddle preview
    // (it would 404 on a store purchase token) and let the dialog render its
    // generic "prorated amount" copy.
    if (storeSheetUpgrade) return;
    let cancelled = false;
    void (async () => {
      const sub = activeStorageSub;
      const { data: sessData } = await supabase.auth.getSession();
      const token = sessData.session?.access_token;
      const due = token && sub
        ? await previewStorageUpgrade({
          supabase,
          accessToken: token,
          subscriptionId: sub.subscription_id,
          priceId: confirmingUpgrade.priceId,
        })
        : null;
      if (cancelled) return;
      setUpgradeDue(due);
      setUpgradePreviewFailed(due === null);
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [confirmingUpgrade, authed, supabase, upgradePreviewRun]);

  // Manual restore (native store builds only). The automatic recheck in
  // authProStatus.ts already self-heals the common cases; this button exists
  // for Apple 3.1.1 and for support ("tap Restore purchases"). On success,
  // refresh Pro once - not per purchase - then re-read quota and subs so
  // restored storage capacity shows immediately.
  async function handleRestore() {
    if (!authed || restoreBusy) return;
    setRestoreBusy(true);
    setRestoreOutcome(null);
    const outcome = await restoreNativePurchases(authed.pubkey);
    if (!unregisteredLocalOnly && (outcome === 'restored' || outcome === 'none')) {
      await refreshProStatus({ silent: true, attempts: 1 });
      if (!localOnly) {
        const [q, subs] = await Promise.all([
          fetchQuotaUsage(supabase, true).catch(() => null),
          fetchMyStorageSubs(supabase).catch(() => null),
        ]);
        if (q) setQuota(q);
        if (subs) setStorageSubs(subs);
      }
    }
    setRestoreOutcome(outcome);
    setRestoreBusy(false);
  }

  async function handleStorageAction(
    action: 'cancel' | 'switch',
    target?: { priceId: string; gb: number; quote?: string },
    sub: StorageSubRow | null = activeStorageSub,
  ) {
    if (!authed || !sub || storageActionBusy) return;
    const source = sub.source ?? 'paddle';

    // Native-store subs (Play/Apple): the store owns the billing relationship,
    // so neither action can go through manage-storage-sub (Paddle answers a
    // store purchase token with a 404).
    if (source === 'play' || source === 'apple') {
      if (action === 'cancel') {
        // Cancellation happens in the store's subscription center; the
        // lifecycle notification (play-rtdn / appstore-notifications) writes
        // the result back to paddle_storage_subs.
        setError(null);
        try {
          await openNativeSubscriptionManagement(source, sub.price_id);
        } catch (err) {
          console.error('Storage action error:', err);
          // Append the raw failure so an on-device report names the failing
          // layer: release builds expose no console. The detail is data, not
          // copy, so it stays untranslated.
          const detail = err instanceof Error ? err.message : String(err);
          setError(`${t('errors.storageUpdateFailed')} (${detail})`);
        }
        return;
      }
      if (!target) return;
      setStorageActionBusy(true);
      setError(null);
      try {
        // The store sheet is the confirmation + payment UI; validation and the
        // DB write complete before startStorageUpgrade resolves, so refetch
        // immediately. A user-cancel fires neither callback and changes nothing.
        let succeeded = false;
        await startStorageUpgrade(
          authed.pubkey,
          target.gb,
          { subscription_id: sub.subscription_id, source },
          () => { succeeded = true; },
          (reason) => setError(t(`billing:purchaseError.${reason}`)),
        );
        if (succeeded) {
          void fetchMyStorageSubs(supabase).then(setStorageSubs);
          void fetchQuotaUsage(supabase, true).then(setQuota, () => { /* keep the figure on screen */ });
        }
      } catch (err) {
        console.error('Storage action error:', err);
        setError(t('errors.storageUpdateFailed'));
      } finally {
        setStorageActionBusy(false);
      }
      return;
    }

    setStorageActionBusy(true);
    setError(null);
    try {
      const { data: sessData } = await supabase.auth.getSession();
      const session = sessData.session;
      if (!session?.access_token || !session.user?.id) {
        setError(t('errors.noSession'));
        return;
      }
      await manageStorageSub({
        supabase,
        accessToken: session.access_token,
        authUid: session.user.id,
        signingPrivateKey: authed.signingPrivateKey,
        subscriptionId: sub.subscription_id,
        action,
        priceId: target?.priceId,
        quote: target?.quote,
      });
      if (action === 'cancel') setCancelDone(true);
      // The Paddle webhook updates the row; refetch shortly after.
      setTimeout(() => {
        void fetchMyStorageSubs(supabase).then(setStorageSubs);
        void fetchQuotaUsage(supabase, true).then(setQuota, () => { /* keep the figure on screen */ });
      }, 1500);
    } catch (err) {
      console.error('Storage action error:', err);
      setError(t(isStorageQuoteRefusal(err) ? 'storage.upgradeAmountChanged' : 'errors.storageUpdateFailed'));
    } finally {
      setStorageActionBusy(false);
    }
  }

  // Cancel with a confirm step, for the live add-on and for one that waits
  // for Pro, which differ only in the confirm line.
  function storageCancelControls(sub: StorageSubRow, confirmLine: string) {
    return (
      cancelDone ? (
        <div className="mt-3 text-small text-success">
          {t('storage.cancelScheduled')}
        </div>
      ) : confirmingCancel ? (
        <div className="mt-3 rounded-md border border-danger/40 bg-danger/5 px-3 py-2.5">
          <div className="text-meta text-pn-soft mb-2 leading-relaxed">
            {confirmLine}
          </div>
          <ButtonRow>
            <Button
              variant="danger"
              icon={<Trash aria-hidden="true" />}
              disabled={storageActionBusy}
              onClick={() => {
                setConfirmingCancel(false);
                void handleStorageAction('cancel', undefined, sub);
              }}
            >
              {storageActionBusy ? t('storage.cancelling') : t('storage.yesCancel')}
            </Button>
            <Button
              action="cancel"
              disabled={storageActionBusy}
              onClick={() => setConfirmingCancel(false)}
            >
              {t('storage.keepStorage')}
            </Button>
          </ButtonRow>
        </div>
      ) : (
        <button
          type="button"
          disabled={storageActionBusy}
          onClick={() => setConfirmingCancel(true)}
          className="mt-3 text-small text-danger hover:underline disabled:opacity-50"
        >
          {t('storage.cancelStorage')}
        </button>
      )
    );
  }

  async function handleRevoke(target: RevokeTarget) {
    if (!authed) return;
    setBusy(target.slot.key);
    setError(null);
    const { data: sessData } = await supabase.auth.getSession();
    const session = sessData.session;
    if (!session?.access_token || !session.user?.id) {
      setError(t('errors.noSession'));
      setBusy(null);
      return;
    }
    try {
      for (const row of target.rows) {
        await revokeDevice({
          supabase,
          accessToken: session.access_token,
          authUid: session.user.id,
          account: authed.pubkey,
          signingPrivateKey: authed.signingPrivateKey,
          targetDeviceId: row.device_id,
        });
      }

      // Revoking our own device clears ghost rows, then re-registers it at
      // once. Without the retry a network blip leaves this device revoked,
      // and its next automatic start is refused and signs it out.
      // registerDevice un-revokes a matching device_id, so retrying is safe.
      if (target.rows.some((row) => row.device_id === authed.deviceId)) {
        const registerArgs = {
          supabase,
          accessToken: session.access_token,
          authUid: session.user.id,
          pubkey: authed.pubkey,
          signingPrivateKey: authed.signingPrivateKey,
          fpPepper: authed.fpPepper,
          // The person removed this device here by hand to clear ghost rows.
          reactivate: true,
        };
        try {
          await registerDevice(registerArgs);
        } catch (registerErr) {
          console.warn('[devices] re-register failed, retrying:', registerErr);
          await new Promise((r) => setTimeout(r, 1000));
          try {
            await registerDevice(registerArgs);
          } catch (retryErr) {
            throw new Error(
              t('errors.reRegisterFailed', { message: (retryErr as Error).message }),
            );
          }
        }
      }

      const fresh = await listDevices(supabase, authed.pubkey);
      setDevices(fresh);
      setConfirm(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  }

  const freeLimit = 2;
  const cooldownDevices = devices?.filter((d) => d.revoked_at) ?? [];
  // One card per server slot, so this list and the free-tier cap agree.
  const slots = groupDeviceSlots(devices ?? [], authed?.deviceId ?? null);

  return (
    <>
    <Modal
      embedded={embedded}
      embeddedClassName="flex-1 min-h-0 flex flex-col text-pn"
      onClose={onClose}
      escape={!confirm}
      title={t('notes:settings.planLabel')}
      className="max-w-md p-6 space-y-5 max-h-[90vh] overflow-y-auto"
    >
        {/* Tab bar - hidden when embedded; the shell rail drives the tab. */}
        {!embedded && (
        <SettingsTabStrip className="-mx-6 px-4 sm:px-6">
          {([
            { tabId: 'plan', Icon: CreditCard },
            { tabId: 'storage', Icon: Database },
            { tabId: 'sync', Icon: ArrowsClockwise },
            { tabId: 'me', Icon: User },
          ] as const).map(({ tabId, Icon }) => (
            <button
              key={tabId}
              type="button"
              onClick={() => setTab(tabId)}
              aria-pressed={tab === tabId}
              className={settingsTabClass(tab === tabId)}
            >
              <Icon aria-hidden="true" />
              <span className="capitalize">{t(`tabs.${tabId}`)}</span>
            </button>
          ))}
        </SettingsTabStrip>
        )}

        {tab === 'plan' && (accountPagesAvailable || demoAccountPages) && <SettingsTabStrip className={embedded ? 'shrink-0 px-4 sm:px-6' : '-mx-6 px-4 sm:px-6'}>
          {([
            { section: 'overview', label: 'overview', Icon: Devices },
            { section: 'connectedAccounts', label: 'accounts', Icon: SignIn },
            { section: 'keyCustody', label: 'keyCustody', Icon: Vault },
          ] as const).map(({ section, label, Icon }) => <button key={section}
            type="button" aria-pressed={accountSection === section} onClick={() => setAccountSection(section)}
            className={settingsTabClass(accountSection === section)}>
            <Icon className="shrink-0 text-accent" aria-hidden="true" />
            <span className="min-w-0">{t(`security:accountTabs.${label}`)}</span>
          </button>)}
        </SettingsTabStrip>}

        {tab === 'me' && authed && <SettingsTabStrip className={embedded ? 'shrink-0 px-4 sm:px-6' : '-mx-6 px-4 sm:px-6'}>
          {([
            { section: 'overview', label: t('security:accountTabs.overview'), Icon: ArrowsClockwise },
            { section: 'dms', label: t('dms.tab'), Icon: Hourglass },
          ] as const).map(({ section, label, Icon }) => <button key={section}
            type="button" aria-pressed={meSection === section} onClick={() => setMeSection(section)}
            className={settingsTabClass(meSection === section)}>
            <Icon className="shrink-0 text-accent" aria-hidden="true" />
            <span className="min-w-0">{label}</span>
          </button>)}
        </SettingsTabStrip>}

        {/* Embedded, the pane scrolls under its tab strip, as every pane does. */}
        <PaneBody embedded={embedded}>
        {/* ── Account overview ── */}
        {tab === 'plan' && accountSection === 'overview' && (
          <PlanSummary
            authed={authed}
            devices={devices}
            freeLimit={freeLimit}
            handleRestore={handleRestore}
            isEarlySupporter={isEarlySupporter}
            isPro={isPro}
            localOnly={localOnly}
            onOpenRating={onOpenRating}
            restoreBusy={restoreBusy}
            restoreOutcome={restoreOutcome}
            slots={slots}
            t={t}
          />
        )}

        {tab === 'plan' && demoAccountPages && accountSection !== 'overview' && (
          <DemoAccountTeaser kind={accountSection === 'keyCustody' ? 'keyCustody' : 'accounts'} />
        )}
        {tab === 'plan' && accountPagesAvailable && accountSection === 'connectedAccounts' && (
          localOnly
            ? <LocalOnlyNotice feature="connectedAccounts" onOpenSync={onOpenSync} />
            : <AccountLoginsPanel onOpenCustody={() => setAccountSection('keyCustody')} onOpenPhrase={onOpenPhrase} />
        )}
        {tab === 'plan' && accountPagesAvailable && accountSection === 'keyCustody' && authed && custodySettings && onOpenPhrase && (
          localOnly
            ? <LocalOnlyNotice feature="keyCustody" onOpenSync={onOpenSync} />
            : <KeyCustodyTab phrase={authed.phrase} pubkey={authed.pubkey} {...custodySettings}
                onCancel={() => setAccountSection('overview')} onOpenPhrase={onOpenPhrase}
                onOpenConnectedAccounts={() => setAccountSection('connectedAccounts')} />
        )}

        {/* ── Storage tab ── */}
        {tab === 'storage' && (
          <StoragePanel
            activeStorageSub={activeStorageSub}
            authed={authed}
            confirmingUpgrade={confirmingUpgrade}
            error={error}
            handleStorageAction={handleStorageAction}
            isPro={isPro}
            localOnly={localOnly}
            onOpenImageSettings={onOpenImageSettings}
            onOpenSync={onOpenSync}
            onOpenUpgrade={onOpenUpgrade}
            onOpenUsage={onOpenUsage}
            ownFiles={ownFiles}
            ownRow={ownRow}
            quota={quota}
            quotaLabel={quotaLabel}
            setBillingRefresh={setBillingRefresh}
            setConfirmingUpgrade={setConfirmingUpgrade}
            setStorageBusy={setStorageBusy}
            setStoragePurchaseError={setStoragePurchaseError}
            setUpgradePreviewRun={setUpgradePreviewRun}
            storageActionBusy={storageActionBusy}
            storageBusy={storageBusy}
            storageCancelControls={storageCancelControls}
            storagePurchaseError={storagePurchaseError}
            storePrices={storePrices}
            storeSheetUpgrade={storeSheetUpgrade}
            t={t}
            upgradeDue={upgradeDue}
            upgradePreviewFailed={upgradePreviewFailed}
            vaultUsedBytes={vaultUsedBytes}
            waitingStorageSub={waitingStorageSub}
          />
        )}

        {/* ── Plan tab: devices ── */}
        {tab === 'plan' && accountSection === 'overview' && (
          <DevicesSection
            authed={authed}
            busy={busy}
            cooldownDevices={cooldownDevices}
            deviceLabels={deviceLabels}
            devices={devices}
            error={error}
            expandedSlots={expandedSlots}
            isPro={isPro}
            localOnly={localOnly}
            onClose={onClose}
            onOpenSync={onOpenSync}
            onOpenUpgrade={onOpenUpgrade}
            onRenameDevice={onRenameDevice}
            onSignOut={onSignOut}
            ownFiles={ownFiles}
            setConfirm={setConfirm}
            setExpandedSlots={setExpandedSlots}
            setShowAllDevices={setShowAllDevices}
            showAllDevices={showAllDevices}
            slots={slots}
            t={t}
          />
        )}

        {/* ── Sync tab ── */}
        {tab === 'sync' && (
          <div className="space-y-4">
            {isHomelabMode() && <HomelabServerPanel variant="settings" />}
            <SyncPanel onSyncNow={onSyncNow} supabase={supabase} onOpenNote={onOpenNote} onOpenAutoBackup={onOpenAutoBackup} onTurnOnLocalSync={() => graduateLocalVault({ enableSync: true })} />
          </div>
        )}

        {/* ── Me tab (ID & Sync - the full sync readout) ── */}
        {tab === 'me' && (meSection === 'overview' || !authed) && (
          <>
            {isHomelabMode() && <HomelabServerPanel variant="settings" />}
            <SyncPanel pubkey={authed?.pubkey} onSyncNow={onSyncNow} supabase={supabase} autoVerify={autoVerify} onOpenNote={onOpenNote} onOpenAutoBackup={onOpenAutoBackup} localStorageBytes={localStorageBytes ?? vaultUsedBytes} storageReport={storageReport ?? (quota ? { serverNotesBytes: quota.totalBytes, serverFilesBytes: quota.imageBytes, localBytes: localStorageBytes ?? vaultUsedBytes } : undefined)} onTurnOnLocalSync={() => graduateLocalVault({ enableSync: true })} />
            <HelpChip surface="me" />
          </>
        )}
        {tab === 'me' && meSection === 'dms' && authed && (
          localOnly ? <LocalOnlyNotice feature="dms" onOpenSync={() => setMeSection('overview')} /> : (
            <DmsPanel
              ownFiles={ownFiles}
              ownNotes={ownNotes}
              armStorage={(on: boolean) => (authed ? storageArmingNow(authed.pubkey, on) : null)}
            />
          )
        )}

        </PaneBody>
    </Modal>

      {confirm && authed && (
        <RevokeConfirm
          target={confirm}
          labels={deviceLabels}
          isPro={isPro}
          busy={busy}
          selfDeviceId={authed.deviceId}
          onCancel={() => setConfirm(null)}
          onConfirm={() => void handleRevoke(confirm)}
        />
      )}
    </>
  );
}

/** The scroll area under the pane title and tabs when the pane sits in the
 *  settings window; the standalone dialog scrolls as a whole. */
function PaneBody({ embedded, children }: { embedded: boolean; children: ReactNode }) {
  if (!embedded) return <>{children}</>;
  return <div className="flex-1 min-h-0 overflow-y-auto px-6 pb-6 pt-4 space-y-5">{children}</div>;
}
