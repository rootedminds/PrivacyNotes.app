# PrivacyNotes Homelab Edition

Self-hosted, zero-cloud setup for running the web app and Android app against your own homelab server (or offline-only), while preserving 100% `.pnbackupz` / `.pnbackup` compatibility with the official PrivacyNotes app.

## What Changes in Homelab Mode (`VITE_HOMELAB_MODE=true`)

* **Zero external cloud traffic:** All official hosts (`sync.privacynotes.app`, `files.privacynotes.app`, `releases.privacynotes.app`, `maps.privacynotes.app`, `plugins.privacynotes.app`, `pay.privacynotes.app`), OAuth login, Turnstile CAPTCHA, Paddle billing, HIBP password leak checks, `/favicon` domain lookups, and `/clip-fetch` proxies are disabled.
* **End-to-end encrypted homelab sync:** `homelab-server/` runs a lightweight Node.js (`>=22.5`) + SQLite server storing only client-encrypted ciphertexts and encrypted attachments (`XChaCha20-Poly1305`), authenticated via Ed25519 signature challenge-response from your recovery phrase.
* **100% Official App Portability:** Key derivation (`crypto/crypto.ts`, `crypto/blob.ts`) and `.pnbackupz` / `.pnbackup` export formats are unchanged. You can export a `.pnbackupz` (full notes + images + attachments + folders + settings) anytime and import it into the official PrivacyNotes app without data loss.

---

## 1. Run the Homelab Server + Web App

### Option A: Docker (Recommended)

```bash
cd homelab-server
docker compose up -d --build
```

* Web UI + Sync API will be available on `http://<your-server-ip>:8787`.
* **Important for WebCrypto on LAN:** Browsers only expose `crypto.subtle` on `https://` origins or `http://localhost`. On LAN/Tailscale, either put it behind your existing HTTPS reverse proxy (Nginx Proxy Manager, Traefik, Tailscale Serve, etc.) or run the included Caddy profile:
  ```bash
  # Edit homelab-server/Caddyfile with your LAN/Tailscale hostname first
  docker compose --profile tls up -d --build
  ```

### Option B: Run Directly with Node.js (>= 22.5)

```bash
cd application
pnpm install
pnpm build:homelab

cd ../homelab-server
WEB_DIST_DIR=../application/packages/web/dist DATA_DIR=./data PORT=8787 node server.mjs
```

---

## 2. Build the Android APK (on a machine with Android SDK/NDK)

`application/packages/desktop/src-tauri/gen/android/` is already pre-configured in this repository (do **not** run `android:init`, as it overwrites customized Android files like `AndroidManifest.xml`).

Install the Android SDK, Android NDK, Java 17+, and **rustup** (note: Homebrew's `rust` formula does not include `rustup` or Android cross-compile targets), then add the Android Rust targets and build:

```bash
rustup default stable
rustup target add aarch64-linux-android armv7-linux-androideabi

cd application
pnpm install
pnpm --filter desktop android:icons
pnpm --filter desktop android:build:homelab
```

### GitHub Actions Release Builds (Web, Android Signed APK, Desktop)

[.github/workflows/homelab-build.yml](.github/workflows/homelab-build.yml) builds release artifacts for all supported platforms:
* **Web + Server:** `privacynotes-homelab-web-and-server`
* **Desktop (Linux, macOS, Windows):** `privacynotes-homelab-desktop-{linux,macos,windows}`
* **Android Signed Release APK:** `privacynotes-homelab-android-release-apk`
  * To keep a persistent signing key so future APK updates upgrade in place without uninstalling, generate a keystore once (`keytool -genkeypair -v -keystore homelab-release.jks -storetype PKCS12 -keyalg RSA -keysize 2048 -validity 10000 -alias homelab`) and add three GitHub Actions Secrets: `ANDROID_KEYSTORE_BASE64` (`base64 -i homelab-release.jks`), `ANDROID_KEY_ALIAS`, and `ANDROID_KEY_PASSWORD`.
  * If those secrets are not set, the workflow generates an ephemeral release keystore automatically.
  * Note: Release Android APKs enforce HTTPS (`usesCleartextTraffic=false`), so point the app to an `https://` homelab URL (via Caddy/Tailscale/Nginx).

When you open the Android app:
1. On the onboarding screen (or later in **Settings → ID & Sync**), enter your Homelab Server URL (for example `https://notes.home.arpa` or `http://192.168.1.50:8787`) and tap **Test & Save Server**.
2. Create a new recovery phrase or enter the same phrase you used in your browser to sync encrypted notes across devices.
3. Leave the URL blank (or tap **Use Offline Only**) for a strictly local-only device vault.

---

## 3. Moving Data to the Official App in the Future

1. In your homelab app, open **Settings → Transfer / Backup** and export a **Full Encrypted Backup (`.pnbackupz`)** (includes notes, tasks, journal entries, folders, settings, images, and attachments).
2. In the official PrivacyNotes app, sign in (with the same recovery phrase or a new one) and import the `.pnbackupz` file.
