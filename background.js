/**
 * Manifest V3 Service Worker for Sci-Hub DOI Opener.
 * Keeps no long-lived state in memory; persists mirror cache and recent
 * failures in chrome.storage.local so service worker restarts are seamless.
 */
importScripts('lib/doi.js', 'lib/mirrors.js');

const Doi = globalThis.SciHubDoi;
const Mirrors = globalThis.SciHubMirrors;

const CONTEXT_MENU_ID = 'open-doi-in-scihub';
const CONTEXT_MENU_DEFAULT_TITLE = 'Open DOI in Sci-Hub';
const REFRESH_ALARM_NAME = 'refresh-scihub-mirrors';
const REFRESH_INTERVAL_MINUTES = 360; // 6 hours
const BADGE_CLEAR_MS = 3000;

let inFlightRefreshPromise = null;

/**
 * Safely create the single top-level context menu item (ignoring duplicate IDs).
 */
function ensureContextMenu() {
  try {
    chrome.contextMenus.create(
      {
        id: CONTEXT_MENU_ID,
        title: CONTEXT_MENU_DEFAULT_TITLE,
        contexts: ['page', 'selection', 'link'],
      },
      () => {
        void chrome.runtime.lastError;
      }
    );
  } catch (err) {
    console.warn('Sci-Hub DOI Opener: failed to register context menu:', err);
  }
}

/**
 * Ensure the 6-hour periodic refresh alarm exists.
 */
async function ensureRefreshAlarm() {
  try {
    const existing = await chrome.alarms.get(REFRESH_ALARM_NAME);
    if (!existing) {
      chrome.alarms.create(REFRESH_ALARM_NAME, {
        periodInMinutes: REFRESH_INTERVAL_MINUTES,
      });
    }
  } catch (err) {
    console.warn('Sci-Hub DOI Opener: failed to ensure alarm:', err);
  }
}

/**
 * Show a browser notification with safe plain-text strings.
 */
function showNotification(title, message) {
  try {
    chrome.notifications.create(
      `scihub-doi-${Date.now()}`,
      {
        type: 'basic',
        iconUrl: 'icons/icon128.png',
        title: String(title || 'Sci-Hub DOI Opener'),
        message: String(message || ''),
      },
      () => {
        void chrome.runtime.lastError;
      }
    );
  } catch (err) {
    console.warn('Sci-Hub DOI Opener: notification failed:', err);
  }
}

/**
 * Flash a short badge message (e.g. "No DOI") on the toolbar icon for 3 seconds.
 */
function flashBadge(text, color = '#b91c1c') {
  try {
    chrome.action.setBadgeBackgroundColor({ color }, () => void chrome.runtime.lastError);
    chrome.action.setBadgeText({ text }, () => void chrome.runtime.lastError);
    setTimeout(() => {
      chrome.action.setBadgeText({ text: '' }, () => void chrome.runtime.lastError);
    }, BADGE_CLEAR_MS);
  } catch {
    // Ignore badge errors.
  }
}

/**
 * Injected into https://sci-hub.shop/ inside a temporary inactive tab.
 * Waits via MutationObserver + polling until rows appear and stop showing "Checking...".
 */
function readSciHubShopTableInPage(timeoutMs) {
  return new Promise((resolve) => {
    const start = Date.now();
    const partialFallbackDelay = Math.min(12000, Math.floor(timeoutMs * 0.8));

    function clean(str) {
      return (str || '').replace(/\s+/g, ' ').trim();
    }

    function findMirrorTable() {
      const tables = Array.from(document.querySelectorAll('table'));
      for (const table of tables) {
        const headerCells = Array.from(table.querySelectorAll('thead th, thead td, tr:first-child th'));
        const headers = headerCells.map((el) => clean(el.textContent));
        const joined = headers.join(' ').toLowerCase();
        if (joined.includes('domain') && joined.includes('status')) {
          return { table, headers };
        }
      }
      return null;
    }

    function extractSnapshot() {
      const found = findMirrorTable();
      if (!found) {
        return { ready: false, hasPartial: false, data: null };
      }

      const { table, headers } = found;
      const bodyRows = Array.from(table.querySelectorAll('tbody tr'));
      if (bodyRows.length === 0) {
        return { ready: false, hasPartial: false, data: null };
      }

      const statusColIdx = headers.findIndex((h) => h.toLowerCase().includes('status'));
      let hasChecking = false;
      let settledCount = 0;

      const rows = bodyRows.map((tr) => {
        const cells = Array.from(tr.querySelectorAll('td, th')).map((cell) => {
          const hrefs = Array.from(cell.querySelectorAll('a[href]'))
            .map((a) => a.getAttribute('href') || a.href || '')
            .filter(Boolean);
          return {
            text: clean(cell.textContent),
            hrefs,
          };
        });

        const statusText = (statusColIdx !== -1 ? cells[statusColIdx]?.text : '') || '';
        if (/checking/i.test(statusText) || statusText === '') {
          hasChecking = true;
        } else {
          settledCount += 1;
        }
        return cells;
      });

      return {
        ready: rows.length > 0 && !hasChecking,
        hasPartial: rows.length > 0 && settledCount > 0,
        data: { headers, rows },
      };
    }

    let finished = false;
    let observer = null;
    let intervalId = null;
    let timeoutId = null;

    function finish(result) {
      if (finished) return;
      finished = true;
      if (observer) observer.disconnect();
      if (intervalId) clearInterval(intervalId);
      if (timeoutId) clearTimeout(timeoutId);
      resolve(result);
    }

    function checkNow() {
      const snap = extractSnapshot();
      if (snap.ready) {
        finish(snap.data);
        return;
      }
      if (snap.hasPartial && Date.now() - start >= partialFallbackDelay) {
        finish(snap.data);
      }
    }

    observer = new MutationObserver(checkNow);
    observer.observe(document.documentElement || document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });

    intervalId = setInterval(checkNow, 250);
    timeoutId = setTimeout(() => {
      const snap = extractSnapshot();
      finish(snap.data || { headers: [], rows: [] });
    }, timeoutMs);

    checkNow();
  });
}

/**
 * Wait for a tab to finish loading (status === 'complete') up to timeoutMs.
 */
function waitForTabComplete(tabId, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for sci-hub.shop tab to load'));
    }, timeoutMs);

    function cleanup() {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
    }

    function onUpdated(updatedTabId, changeInfo) {
      if (updatedTabId === tabId && changeInfo.status === 'complete') {
        cleanup();
        resolve();
      }
    }

    function onRemoved(removedTabId) {
      if (removedTabId === tabId) {
        cleanup();
        reject(new Error('Temporary mirror-source tab was closed early'));
      }
    }

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);

    chrome.tabs.get(tabId, (tab) => {
      if (chrome.runtime.lastError) {
        cleanup();
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      if (tab && tab.status === 'complete') {
        cleanup();
        resolve();
      }
    });
  });
}

/**
 * Method B: Render https://sci-hub.shop/ in a temporary inactive background tab
 * and read the populated DOM table via chrome.scripting.executeScript.
 */
async function fetchMirrorsViaBackgroundTab() {
  let tab = null;
  try {
    tab = await chrome.tabs.create({ url: Mirrors.MIRROR_SOURCE_URL, active: false });
    if (!tab || typeof tab.id !== 'number') {
      throw new Error('Could not create temporary background tab');
    }

    await waitForTabComplete(tab.id, Mirrors.TAB_LOAD_TIMEOUT_MS);

    const execResults = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: readSciHubShopTableInPage,
      args: [Mirrors.TAB_LOAD_TIMEOUT_MS],
    });

    const tableData = execResults?.[0]?.result;
    const parsed = Mirrors.parseTableData(tableData);
    if (parsed.length === 0) {
      throw new Error('Rendered sci-hub.shop table produced zero valid mirror rows');
    }
    return parsed;
  } finally {
    if (tab && typeof tab.id === 'number') {
      await chrome.tabs.remove(tab.id).catch(() => {});
    }
  }
}

/**
 * Secondary HTML fallback: fetch sci-hub.shop HTML directly and parse inline
 * mirror configuration if background tab rendering fails.
 */
async function fetchMirrorsViaHtmlFallback() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Mirrors.REFRESH_BLOCK_TIMEOUT_MS);
  try {
    const response = await fetch(Mirrors.MIRROR_SOURCE_URL, {
      method: 'GET',
      cache: 'no-store',
      redirect: 'follow',
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} fetching ${Mirrors.MIRROR_SOURCE_URL}`);
    }
    const html = await response.text();
    const parsed = Mirrors.parseMirrorsFromHtmlFallback(html);
    if (parsed.length === 0) {
      throw new Error('HTML fallback found no mirror entries');
    }
    return parsed;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Read mirror cache from chrome.storage.local.
 */
async function readMirrorCache() {
  const stored = await chrome.storage.local.get(Mirrors.STORAGE_KEYS.CACHE);
  return stored?.[Mirrors.STORAGE_KEYS.CACHE] || null;
}

/**
 * Read user's preferred mirror domain ('auto' / null means automatic ranking).
 */
async function readPreferredMirror() {
  const stored = await chrome.storage.local.get(Mirrors.STORAGE_KEYS.PREFERRED_MIRROR);
  const raw = stored?.[Mirrors.STORAGE_KEYS.PREFERRED_MIRROR];
  return typeof raw === 'string' && raw !== 'auto' ? raw : null;
}

/**
 * Build the status payload returned to popup.js.
 */
async function buildPopupStatusPayload(cacheOverride = null) {
  const cache = cacheOverride || (await readMirrorCache());
  const preferred = await readPreferredMirror();
  const baseMirrors = cache?.mirrors?.length ? cache.mirrors : Mirrors.getFallbackMirrors();
  const applied = Mirrors.applyPreferredMirror(baseMirrors, preferred);
  return {
    mirrors: applied.mirrors,
    updatedAt: cache?.updatedAt || null,
    source: cache?.source || 'fallback',
    bestMirror: applied.activeMirror,
    autoMirror: Mirrors.rankMirrors(baseMirrors)[0] || null,
    preferredDomain: applied.preferredFound ? applied.preferredDomain : null,
  };
}

/**
 * Refresh mirror list (live DOM table -> HTML fallback -> existing cache -> hardcoded fallback)
 * and persist to chrome.storage.local.
 */
async function refreshMirrors(reason = 'manual') {
  if (inFlightRefreshPromise) {
    return inFlightRefreshPromise;
  }

  inFlightRefreshPromise = (async () => {
    let mirrors = [];
    let source = 'live';

    try {
      mirrors = await fetchMirrorsViaBackgroundTab();
      source = 'live';
    } catch (tabErr) {
      console.warn(`Sci-Hub DOI Opener (${reason}): live DOM table fetch failed:`, tabErr?.message || tabErr);
      try {
        mirrors = await fetchMirrorsViaHtmlFallback();
        source = 'html-fallback';
      } catch (htmlErr) {
        console.warn(`Sci-Hub DOI Opener (${reason}): HTML fallback failed:`, htmlErr?.message || htmlErr);
      }
    }

    if (mirrors.length === 0) {
      const existing = await readMirrorCache();
      if (existing && Array.isArray(existing.mirrors) && existing.mirrors.length > 0) {
        return {
          ...existing,
          stale: true,
        };
      }
      mirrors = Mirrors.getFallbackMirrors();
      source = 'fallback';
    }

    const ranked = Mirrors.rankMirrors(mirrors);
    const cacheRecord = {
      mirrors: ranked,
      updatedAt: Date.now(),
      source,
    };

    await chrome.storage.local.set({ [Mirrors.STORAGE_KEYS.CACHE]: cacheRecord });
    return cacheRecord;
  })();

  try {
    return await inFlightRefreshPromise;
  } finally {
    inFlightRefreshPromise = null;
  }
}

/**
 * Return mirrors from cache if fresh (< 6 hours), otherwise refresh with an 8-second
 * maximum wait so a user click is never blocked indefinitely.
 */
async function getBestMirrorsForClick() {
  const cache = await readMirrorCache();
  const isFresh =
    cache &&
    Array.isArray(cache.mirrors) &&
    cache.mirrors.length > 0 &&
    typeof cache.updatedAt === 'number' &&
    Date.now() - cache.updatedAt < Mirrors.CACHE_TTL_MS;

  if (isFresh) {
    return {
      mirrors: Mirrors.rankMirrors(cache.mirrors),
      source: cache.source || 'cache',
      updatedAt: cache.updatedAt,
    };
  }

  const timeoutPromise = new Promise((resolve) => {
    setTimeout(() => resolve(null), Mirrors.REFRESH_BLOCK_TIMEOUT_MS);
  });

  const refreshed = await Promise.race([refreshMirrors('on-demand'), timeoutPromise]);
  if (refreshed && Array.isArray(refreshed.mirrors) && refreshed.mirrors.length > 0) {
    return {
      mirrors: Mirrors.rankMirrors(refreshed.mirrors),
      source: refreshed.source || 'live',
      updatedAt: refreshed.updatedAt,
    };
  }

  if (cache && Array.isArray(cache.mirrors) && cache.mirrors.length > 0) {
    return {
      mirrors: Mirrors.rankMirrors(cache.mirrors),
      source: 'stale-cache',
      updatedAt: cache.updatedAt,
    };
  }

  return {
    mirrors: Mirrors.getFallbackMirrors(),
    source: 'fallback',
    updatedAt: null,
  };
}

/**
 * Quick liveness check with mode: 'no-cors' and redirect: 'manual' (so we never
 * follow redirects to unrelated hosts), timing out after 4 seconds.
 */
async function probeMirrorRoot(host) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Mirrors.LIVENESS_TIMEOUT_MS);
  try {
    await fetch(`https://${host}/`, {
      method: 'HEAD',
      mode: 'no-cors',
      redirect: 'manual',
      cache: 'no-store',
      signal: controller.signal,
    });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Choose a working HTTPS mirror, skipping mirrors that failed within the last 10 minutes
 * and testing up to 4 candidates before falling back to the top-ranked candidate.
 */
async function pickWorkingMirror(mirrors) {
  const preferredDomain = await readPreferredMirror();
  const applied = Mirrors.applyPreferredMirror(mirrors, preferredDomain);
  const ordered = applied.mirrors;

  if (ordered.length === 0) {
    return { mirror: null, allInactive: true, preferredFallbackFrom: null };
  }

  const allInactive = ordered.every((m) => m.status !== 'active');

  const stored = await chrome.storage.local.get(Mirrors.STORAGE_KEYS.FAILED);
  const rawFailed = stored?.[Mirrors.STORAGE_KEYS.FAILED] || {};
  const now = Date.now();
  const failedMap = {};

  for (const [domain, ts] of Object.entries(rawFailed)) {
    if (typeof ts === 'number' && now - ts < Mirrors.FAILED_MIRROR_TTL_MS) {
      failedMap[domain] = ts;
    }
  }

  // Always try the user's explicitly selected mirror first, even if it was previously on cooldown.
  const pinnedDomain = applied.preferredFound ? applied.preferredDomain : null;
  const candidates = ordered.filter((m) => m.domain === pinnedDomain || !failedMap[m.domain]);
  const pool = candidates.length > 0 ? candidates : ordered;
  const maxTries = Math.min(Mirrors.MAX_LIVENESS_TRIES, pool.length);

  let updatedFailures = false;
  for (let i = 0; i < maxTries; i += 1) {
    const candidate = pool[i];
    const ok = await probeMirrorRoot(candidate.targetHost);
    if (ok) {
      if (updatedFailures) {
        await chrome.storage.local.set({ [Mirrors.STORAGE_KEYS.FAILED]: failedMap });
      }
      return {
        mirror: candidate,
        allInactive,
        preferredFallbackFrom:
          pinnedDomain && candidate.domain !== pinnedDomain ? pinnedDomain : null,
      };
    }
    failedMap[candidate.domain] = Date.now();
    updatedFailures = true;
  }

  if (updatedFailures) {
    await chrome.storage.local.set({ [Mirrors.STORAGE_KEYS.FAILED]: failedMap });
  }

  return {
    mirror: pool[0],
    allInactive,
    preferredFallbackFrom:
      pinnedDomain && pool[0]?.domain !== pinnedDomain ? pinnedDomain : null,
  };
}

/**
 * Send DETECT_DOI to a specific frame of a tab.
 */
function sendDetectMessage(tabId, frameId, payload) {
  return new Promise((resolve) => {
    const options = typeof frameId === 'number' ? { frameId } : undefined;
    chrome.tabs.sendMessage(tabId, payload, options, (response) => {
      if (chrome.runtime.lastError || !response) {
        resolve(null);
        return;
      }
      resolve(response);
    });
  });
}

/**
 * Detect a DOI from the active tab (clicked frame -> top frame -> on-demand script injection -> PDF/URL/title fallback).
 */
async function detectDoiForTab(tab, info = {}) {
  const payload = {
    type: 'DETECT_DOI',
    selectionText: info.selectionText || '',
    linkUrl: info.linkUrl || '',
  };

  if (tab && typeof tab.id === 'number') {
    // 1. Try clicked frame first (supports right-clicks inside iframes).
    if (typeof info.frameId === 'number' && info.frameId !== 0) {
      const frameResult = await sendDetectMessage(tab.id, info.frameId, payload);
      if (frameResult?.doi) {
        return frameResult;
      }
    }

    // 2. Try top frame content script.
    let topResult = await sendDetectMessage(tab.id, 0, payload);
    if (topResult?.doi) {
      return topResult;
    }

    // 3. If content script wasn't injected yet (e.g. tab open before install), inject lazily on http(s) tabs.
    if (!topResult && typeof tab.url === 'string' && /^https?:/i.test(tab.url)) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id, allFrames: true },
          files: ['lib/doi.js', 'content.js'],
        });
        if (typeof info.frameId === 'number' && info.frameId !== 0) {
          const injectedFrameRes = await sendDetectMessage(tab.id, info.frameId, payload);
          if (injectedFrameRes?.doi) {
            return injectedFrameRes;
          }
        }
        topResult = await sendDetectMessage(tab.id, 0, payload);
        if (topResult?.doi) {
          return topResult;
        }
      } catch {
        // Restricted tab or PDF viewer; fall through to URL/title inspection.
      }
    }
  }

  // 4. Fallback for PDF tabs or restricted pages (selection -> linkUrl -> tab URL -> tab title).
  if (info.selectionText) {
    const selDoi = Doi.extractDoiFromText(info.selectionText);
    if (selDoi) {
      return { doi: selDoi, source: 'selection', multipleFound: false, candidateCount: 1 };
    }
  }

  if (info.linkUrl) {
    const linkDoi = Doi.extractDoiFromUrl(info.linkUrl) || Doi.extractDoiFromText(info.linkUrl);
    if (linkDoi) {
      return { doi: linkDoi, source: 'link', multipleFound: false, candidateCount: 1 };
    }
  }

  if (tab?.url) {
    const urlDoi = Doi.extractDoiFromUrl(tab.url);
    if (urlDoi) {
      return { doi: urlDoi, source: 'url', multipleFound: false, candidateCount: 1 };
    }
  }

  if (tab?.title) {
    const titleDoi = Doi.extractDoiFromText(tab.title);
    if (titleDoi) {
      return { doi: titleDoi, source: 'title', multipleFound: false, candidateCount: 1 };
    }
  }

  return { doi: null, source: null, multipleFound: false, candidateCount: 0 };
}

/**
 * Full action flow: detect DOI on tab, pick best working mirror, open next tab.
 */
async function openDoiFromTab(tab, info = {}) {
  const detection = await detectDoiForTab(tab, info);

  if (!detection?.doi) {
    flashBadge('No DOI');
    showNotification(
      'No DOI found',
      'Could not find a valid DOI in the selection, link, metadata, URL, or page text.'
    );
    return { ok: false, reason: 'no-doi' };
  }

  const mirrorResult = await getBestMirrorsForClick();
  const { mirror, allInactive, preferredFallbackFrom } = await pickWorkingMirror(mirrorResult.mirrors);

  if (!mirror) {
    showNotification(
      'Sci-Hub mirrors unavailable',
      'Could not load any mirror. Opening sci-hub.shop so you can choose manually.'
    );
    await chrome.tabs.create({ url: Mirrors.MIRROR_SOURCE_URL, active: true });
    return { ok: false, reason: 'no-mirrors' };
  }

  const encodedDoi = Doi.encodeDoiForUrlPath(detection.doi);
  const targetUrl = Mirrors.buildMirrorDoiUrl(mirror, encodedDoi);

  if (!targetUrl || !targetUrl.startsWith('https://')) {
    showNotification(
      'Sci-Hub mirrors unavailable',
      'No valid HTTPS mirror URL could be built. Opening sci-hub.shop instead.'
    );
    await chrome.tabs.create({ url: Mirrors.MIRROR_SOURCE_URL, active: true });
    return { ok: false, reason: 'invalid-mirror-url' };
  }

  const createOptions = {
    url: targetUrl,
    active: true,
  };
  if (tab && typeof tab.id === 'number') {
    createOptions.openerTabId = tab.id;
    if (typeof tab.index === 'number') {
      createOptions.index = tab.index + 1;
    }
  }

  await chrome.tabs.create(createOptions);

  // Notify the user when disambiguating multiple DOIs, falling back from a pinned mirror,
  // or when all listed mirrors reported inactive.
  const displayDoi = Doi.truncateForMenu(detection.doi, 60);
  if (detection.multipleFound) {
    showNotification(
      'Multiple DOIs found — opened primary DOI',
      `Sent ${displayDoi} to ${mirror.targetHost} (${detection.candidateCount} candidates found).`
    );
  } else if (preferredFallbackFrom) {
    showNotification(
      'Selected mirror did not respond',
      `Fell back from ${preferredFallbackFrom} to ${mirror.targetHost} for DOI ${displayDoi}.`
    );
  } else if (allInactive && mirrorResult.source === 'live') {
    showNotification(
      'All listed mirrors reported inactive',
      `Tried ${mirror.targetHost} anyway with DOI ${displayDoi}.`
    );
  }

  return { ok: true, doi: detection.doi, targetUrl, mirror: mirror.targetHost };
}

// --- Lifecycle & Event Listeners ---

chrome.runtime.onInstalled.addListener(() => {
  ensureContextMenu();
  void ensureRefreshAlarm();
  void refreshMirrors('install');
});

chrome.runtime.onStartup.addListener(() => {
  ensureContextMenu();
  void ensureRefreshAlarm();
  void refreshMirrors('startup');
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm?.name === REFRESH_ALARM_NAME) {
    void refreshMirrors('alarm');
  }
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === CONTEXT_MENU_ID) {
    void openDoiFromTab(tab, info);
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== 'object') {
    return false;
  }

  if (message.type === 'UPDATE_CONTEXT_MENU_DOI') {
    const clean = message.doi ? Doi.cleanDoi(message.doi) : null;
    const title = clean
      ? `Open DOI in Sci-Hub: ${Doi.truncateForMenu(clean, 40)}`
      : CONTEXT_MENU_DEFAULT_TITLE;
    chrome.contextMenus.update(CONTEXT_MENU_ID, { title }, () => {
      if (chrome.runtime.lastError) {
        ensureContextMenu();
      }
    });
    return false;
  }

  if (message.type === 'GET_POPUP_STATUS') {
    (async () => {
      sendResponse(await buildPopupStatusPayload());
    })();
    return true;
  }

  if (message.type === 'SET_PREFERRED_MIRROR') {
    (async () => {
      const requested = typeof message.domain === 'string' ? message.domain.trim() : 'auto';
      if (!requested || requested === 'auto') {
        await chrome.storage.local.remove(Mirrors.STORAGE_KEYS.PREFERRED_MIRROR);
      } else {
        const cleanHost = Mirrors.extractSafeHost(requested)?.replace(/^www\./, '');
        if (cleanHost) {
          await chrome.storage.local.set({ [Mirrors.STORAGE_KEYS.PREFERRED_MIRROR]: cleanHost });
          const storedFailed = await chrome.storage.local.get(Mirrors.STORAGE_KEYS.FAILED);
          const failedMap = storedFailed?.[Mirrors.STORAGE_KEYS.FAILED] || {};
          if (failedMap[cleanHost]) {
            delete failedMap[cleanHost];
            await chrome.storage.local.set({ [Mirrors.STORAGE_KEYS.FAILED]: failedMap });
          }
        }
      }
      sendResponse(await buildPopupStatusPayload());
    })();
    return true;
  }

  if (message.type === 'REFRESH_MIRRORS') {
    (async () => {
      const cache = await refreshMirrors('popup');
      sendResponse(await buildPopupStatusPayload(cache));
    })();
    return true;
  }

  if (message.type === 'OPEN_DOI_ACTIVE_TAB') {
    (async () => {
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!activeTab) {
        sendResponse({ ok: false, reason: 'no-active-tab' });
        return;
      }
      const result = await openDoiFromTab(activeTab, {});
      sendResponse(result);
    })();
    return true;
  }

  return false;
});

// Ensure menu and alarm exist whenever the MV3 service worker wakes up.
ensureContextMenu();
void ensureRefreshAlarm();
