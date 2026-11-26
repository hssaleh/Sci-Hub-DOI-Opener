# Sci-Hub DOI Opener (Manifest V3)

Zero-configuration Manifest V3 browser extension for Microsoft Edge and Google Chrome that detects a DOI on any page, link, or text selection and opens it on an active HTTPS Sci-Hub mirror sourced automatically from `https://sci-hub.shop/`.

## Installation (Windows 11 — Microsoft Edge)

1. Download or copy the extension files into a single local folder (for example `C:\Extensions\sci-hub-doi-opener\`), keeping the exact folder structure:
   - `manifest.json`
   - `background.js`
   - `content.js`
   - `popup.html`, `popup.css`, `popup.js`
   - `lib/doi.js`, `lib/mirrors.js`
   - `icons/icon16.png`, `icons/icon32.png`, `icons/icon48.png`, `icons/icon128.png`
2. Open Microsoft Edge and navigate to `edge://extensions`.
3. Turn on **Developer mode** (toggle in the left sidebar or top-right).
4. Click **Load unpacked** and select your extension folder.
5. Done — no API keys, accounts, or settings are required. Right-click anywhere to use **Open DOI in Sci-Hub**.

*(Google Chrome: follow the same steps at `chrome://extensions`.)*

## How It Works

### Mirror Discovery (`https://sci-hub.shop/`)
Live inspection of `https://sci-hub.shop/` confirmed there is **no separate JSON/XHR API endpoint**. Instead, the HTML embeds a `const mirrors = [...]` array in an inline `<script>` and populates `<tbody id="mirror-table-body">` asynchronously in the browser by checking each mirror's `/favicon.ico` via `new Image()`.

To read the live table accurately, the extension uses a 3-tier strategy:
1. **Method B (Primary — Live Rendered Table)**: `background.js` opens `https://sci-hub.shop/` in a temporary inactive background tab (`active: false`), injects a `MutationObserver` + polling reader via `chrome.scripting.executeScript` (waiting up to 15 seconds for rows to finish `"Checking..."`), identifies columns by header text (`Domain`, `SSL Secure`, `WWW Link`, `Status`, `Last Checked`), validates `https://` URLs in the same domain family, and immediately closes the tab.
2. **HTML Script Fallback**: If tab rendering fails, `background.js` fetches `https://sci-hub.shop/` HTML directly and parses the inline `mirrors` list (`parseMirrorsFromHtmlFallback`).
3. **Method C (Last Resort — Hardcoded Fallback)**: If `sci-hub.shop` is unreachable and no cached mirrors exist, the extension uses `FALLBACK_MIRRORS` in `lib/mirrors.js`.

### Mirror Caching, Ranking, and Liveness
- Mirrors are cached in `chrome.storage.local` and refreshed on install, browser startup, every 6 hours via `chrome.alarms`, and on demand if older than 6 hours (capped at an 8-second wait so clicks never hang).
- Ranking order: `active` status -> `sslSecure = true` -> most recent `Last Checked` -> table order.
- By default, the Active mirror is set to **Auto** (zero configuration). You can also pick a specific mirror anytime from the **Active mirror** dropdown or by clicking a mirror in the popup list (and switch back to **Auto** at any time).
- Before opening a tab, up to 4 top candidates receive a 4-second `HEAD` probe (`mode: 'no-cors'`, `redirect: 'manual'`) so dead mirrors are skipped and remembered for 10 minutes. If all probes fail, the top-ranked HTTPS mirror is opened anyway so you always get a tab.

### DOI Detection Priority
Scanning runs lazily only when you right-click or click the menu/popup button (never on page load):
1. **Selected text** (including expanding accidental partial selections mid-DOI).
2. **Right-clicked link** (both `href` URL and visible link text).
3. **Page metadata** (`citation_doi`, `dc.identifier`, `DC.Identifier`, `prism.doi`, `og:doi`, `bepress_citation_doi`, and JSON-LD `identifier`/`doi` fields).
4. **Page URL** (query parameters, path segments, or hash).
5. **Visible body text & open same-origin shadow DOM** (excluding `References` / `Bibliography` sections whenever any non-reference DOI exists, preferring DOIs near the title/abstract/top).

## Permissions Explained

| Permission / Field | Purpose |
| --- | --- |
| `contextMenus` | Adds **Open DOI in Sci-Hub** to the right-click menu on pages, selections, and links, and updates its title when selected text contains a DOI. |
| `storage` | Persists the parsed mirror cache, timestamp, and 10-minute failed-mirror cooldown in `chrome.storage.local`. |
| `alarms` | Refreshes the mirror list every 6 hours in the background even when the MV3 service worker sleeps. |
| `scripting` | Injects the table reader into the temporary `sci-hub.shop` tab and lazily injects `content.js` on already-open tabs if needed. |
| `activeTab` | Grants temporary access to the active tab's URL/title when clicking the popup button or context menu (essential for PDF viewer tabs). |
| `notifications` | Notifies you when no DOI is found, when multiple DOIs exist (showing which one was sent), or when all listed mirrors report inactive. |
| `host_permissions: ["https://sci-hub.shop/*"]` | Allows reading the live mirror status table from `https://sci-hub.shop/`. |
| `content_scripts` (`http://*/*`, `https://*/*`, `all_frames: true`) | **Why `activeTab` alone is not enough**: Chromium/Edge MV3 has no `contextMenus.onShown` event and grants `activeTab` only *after* a menu item is clicked. A lightweight lazy `content_scripts` listener is therefore required to update the menu title with the selected DOI *before* click and to read cross-frame/SPA selections on demand. |

## How to Update the Fallback List

Edit the `FALLBACK_MIRRORS` array at the top of `lib/mirrors.js`:

```js
const FALLBACK_MIRRORS = [
  'sci-hub.al',
  'sci-hub.mk',
  'sci-hub.ee',
  'sci-hub.vg',
  'sci-hub.st',
  'sci-hub.se',
  'sci-hub.ru',
];
```

Reload the extension on `edge://extensions` after saving.

## Known Limits

- **Built-in PDF Viewer Tabs**: Browser PDF viewers do not expose DOM text to content scripts, so detection on PDF tabs uses the PDF URL and tab title only.
- **Mirror Challenges / Captchas**: If an upstream Sci-Hub mirror enforces an interactive Cloudflare challenge or DDoS check, the `HEAD` liveness probe may still pass and the opened tab may ask you to complete the mirror's prompt.
- **Firefox Compatibility**: Written with standard `chrome.*` MV3 APIs; Firefox would require `browser_specific_settings.gecko` and an event page / `menus` namespace adjustment if targeting Firefox specifically.

## Packaging the Folder for Distribution

1. Copy all runtime files (`manifest.json`, `background.js`, `content.js`, `popup.html`, `popup.css`, `popup.js`, `lib/`, `icons/`, `README.md`) into a clean folder named `sci-hub-doi-opener` (exclude `tests/`, `node_modules/`, `src/`, and dev config files if sharing only the extension).
2. On Windows 11, right-click the `sci-hub-doi-opener` folder -> **Compress to** -> **ZIP file** (or run `Compress-Archive -Path sci-hub-doi-opener\* -DestinationPath sci-hub-doi-opener-v1.0.0.zip` in PowerShell).
3. Users can either unzip and **Load unpacked** in `edge://extensions`, or drag-and-drop / pack via **Pack extension** in Developer mode.

## Manual Verification Checklist

- [ ] **Select DOI & right-click**: Highlight `doi:10.1016/j.cell.2020.01.001.` on any page, right-click -> menu title shows `Open DOI in Sci-Hub: 10.1016/j.cell.2020.01.001`; clicking opens `https://<active-mirror>/10.1016/j.cell.2020.01.001` in the next tab.
- [ ] **Right-click a `doi.org` link**: Right-click a hyperlink pointing to `https://doi.org/10.1038/s41586-020-2649-2` without selecting text -> opens the paper on the best active mirror.
- [ ] **Publisher article page with no selection**: Right-click anywhere on an article page containing `<meta name="citation_doi" ...>` or a DOI in the URL -> opens the paper's primary DOI (ignoring bibliography DOIs).
- [ ] **Page with no DOI**: Right-click on `https://example.com` -> opens nothing, shows `"No DOI found"` notification and `"No DOI"` badge for 3 seconds.
- [ ] **Simulate `sci-hub.shop` offline**: Block `sci-hub.shop` in DevTools or disconnect network and click **Refresh mirrors** in the popup -> falls back cleanly to cached mirrors or `FALLBACK_MIRRORS` without crashing the service worker.
- [ ] **Inactive mirror skipped**: When a mirror row shows `Unavailable` / `Inactive` in the table (or fails the 4s probe), it is ranked below active mirrors or skipped for 10 minutes.

## Running Unit Tests

```bash
node tests/doi.test.js
node tests/mirrors.test.js
```
