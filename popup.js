/**
 * Popup status & active mirror selection controller for Sci-Hub DOI Opener.
 * Uses textContent exclusively (never innerHTML) and falls back cleanly
 * when opened outside an extension runtime (e.g., static preview).
 */
(function initPopup() {
  'use strict';

  const sourceBadgeEl = document.getElementById('source-badge');
  const mirrorSelectEl = document.getElementById('mirror-select');
  const mirrorCountEl = document.getElementById('mirror-count');
  const lastUpdatedEl = document.getElementById('last-updated');
  const mirrorListEl = document.getElementById('mirror-list');
  const refreshBtn = document.getElementById('refresh-btn');
  const openDoiBtn = document.getElementById('open-doi-btn');
  const feedbackEl = document.getElementById('feedback-msg');

  const PREVIEW_PREF_KEY = 'scihub_preview_preferred_mirror';
  let currentPreferredDomain = null;

  const SOURCE_LABELS = {
    live: 'Live table',
    'html-fallback': 'HTML fallback',
    fallback: 'Built-in list',
    cache: 'Cached',
  };

  function formatTimestamp(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms)) {
      return 'Not synced yet';
    }
    const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    const dateStr = new Date(ms).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    });
    if (diffSec < 60) return `${dateStr} (just now)`;
    if (diffSec < 3600) return `${dateStr} (${Math.floor(diffSec / 60)}m ago)`;
    return `${dateStr} (${Math.floor(diffSec / 3600)}h ago)`;
  }

  function showFeedback(text, tone = 'ok') {
    feedbackEl.textContent = text;
    feedbackEl.dataset.tone = tone;
    feedbackEl.hidden = false;
  }

  function clearFeedback() {
    feedbackEl.hidden = true;
    feedbackEl.textContent = '';
  }

  function formatStatusLabel(status) {
    if (status === 'active') return 'Active';
    if (status === 'inactive') return 'Inactive';
    return 'Unchecked';
  }

  function renderSelectOptions(mirrors, autoMirror, preferredDomain) {
    mirrorSelectEl.textContent = '';

    const autoOpt = document.createElement('option');
    autoOpt.value = 'auto';
    const autoHost = autoMirror ? autoMirror.targetHost || autoMirror.domain : 'none';
    autoOpt.textContent = `Auto (${autoHost})`;
    mirrorSelectEl.appendChild(autoOpt);

    mirrors.forEach((mirror) => {
      const opt = document.createElement('option');
      opt.value = mirror.domain;
      const host = mirror.targetHost || mirror.domain;
      opt.textContent = `${host} · ${formatStatusLabel(mirror.status)}`;
      mirrorSelectEl.appendChild(opt);
    });

    mirrorSelectEl.value = preferredDomain || 'auto';
  }

  function renderStatus(data) {
    const mirrors = Array.isArray(data?.mirrors) ? data.mirrors : [];
    const source = data?.source || 'fallback';
    const best = data?.bestMirror || mirrors[0] || null;
    const autoMirror = data?.autoMirror || mirrors[0] || null;
    currentPreferredDomain = data?.preferredDomain || null;

    sourceBadgeEl.textContent = SOURCE_LABELS[source] || 'Cached';
    sourceBadgeEl.dataset.source =
      source === 'live' ? 'live' : source === 'fallback' ? 'fallback' : 'cache';

    renderSelectOptions(mirrors, autoMirror, currentPreferredDomain);
    mirrorCountEl.textContent = String(mirrors.length);
    lastUpdatedEl.textContent = formatTimestamp(data?.updatedAt);

    mirrorListEl.textContent = '';
    if (mirrors.length === 0) {
      const emptyItem = document.createElement('li');
      emptyItem.className = 'mirror-item';
      emptyItem.textContent = 'No mirrors loaded';
      mirrorListEl.appendChild(emptyItem);
      return;
    }

    mirrors.slice(0, 8).forEach((mirror) => {
      const li = document.createElement('li');
      li.className = 'mirror-item';

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mirror-item-btn';
      const isActive = Boolean(best && mirror.domain === best.domain);
      const isPinned = Boolean(currentPreferredDomain && mirror.domain === currentPreferredDomain);
      btn.dataset.active = String(isActive);
      btn.setAttribute('aria-pressed', String(isPinned));

      const left = document.createElement('div');
      left.className = 'mirror-host';

      const dot = document.createElement('span');
      dot.className = 'status-dot';
      dot.dataset.status = mirror.status || 'unknown';
      dot.setAttribute('aria-hidden', 'true');

      const name = document.createElement('span');
      name.className = 'mirror-name mono';
      name.textContent = mirror.targetHost || mirror.domain;

      left.appendChild(dot);
      left.appendChild(name);

      const right = document.createElement('span');
      right.className = 'mirror-meta';
      const statusLabel = formatStatusLabel(mirror.status);
      const suffix = isPinned ? 'Selected' : mirror.sslSecure ? `${statusLabel} · HTTPS` : statusLabel;
      right.textContent = suffix;

      btn.appendChild(left);
      btn.appendChild(right);
      btn.addEventListener('click', () => {
        const nextDomain = isPinned ? 'auto' : mirror.domain;
        void selectPreferredMirror(nextDomain);
      });

      li.appendChild(btn);
      mirrorListEl.appendChild(li);
    });
  }

  function sendRuntimeMessage(message) {
    return new Promise((resolve, reject) => {
      if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
        reject(new Error('Extension runtime unavailable'));
        return;
      }
      chrome.runtime.sendMessage(message, (response) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve(response);
      });
    });
  }

  function buildPreviewFallbackStatus(preferredDomain) {
    const base = globalThis.SciHubMirrors ? globalThis.SciHubMirrors.getFallbackMirrors() : [];
    const applied = globalThis.SciHubMirrors
      ? globalThis.SciHubMirrors.applyPreferredMirror(base, preferredDomain)
      : { mirrors: base, activeMirror: base[0] || null, preferredDomain: null, preferredFound: false };
    return {
      mirrors: applied.mirrors,
      updatedAt: null,
      source: 'fallback',
      bestMirror: applied.activeMirror,
      autoMirror: base[0] || null,
      preferredDomain: applied.preferredFound ? applied.preferredDomain : null,
    };
  }

  async function selectPreferredMirror(domain) {
    clearFeedback();
    mirrorSelectEl.disabled = true;
    try {
      const updated = await sendRuntimeMessage({ type: 'SET_PREFERRED_MIRROR', domain });
      renderStatus(updated);
      const label = updated?.preferredDomain
        ? `Active mirror set to ${updated.bestMirror?.targetHost || updated.preferredDomain}.`
        : `Active mirror set to Auto (${updated?.bestMirror?.targetHost || 'best available'}).`;
      showFeedback(label, 'ok');
    } catch {
      try {
        if (domain === 'auto') {
          localStorage.removeItem(PREVIEW_PREF_KEY);
        } else {
          localStorage.setItem(PREVIEW_PREF_KEY, domain);
        }
      } catch {
        // Ignore storage errors in restricted contexts.
      }
      const status = buildPreviewFallbackStatus(domain === 'auto' ? null : domain);
      renderStatus(status);
      const label = status.preferredDomain
        ? `Active mirror set to ${status.bestMirror?.targetHost || status.preferredDomain}.`
        : `Active mirror set to Auto (${status.bestMirror?.targetHost || 'best available'}).`;
      showFeedback(label, 'ok');
    } finally {
      mirrorSelectEl.disabled = false;
    }
  }

  async function loadInitialStatus() {
    try {
      const status = await sendRuntimeMessage({ type: 'GET_POPUP_STATUS' });
      renderStatus(status);
    } catch {
      let savedPref = null;
      try {
        savedPref = localStorage.getItem(PREVIEW_PREF_KEY);
      } catch {
        savedPref = null;
      }
      renderStatus(buildPreviewFallbackStatus(savedPref));
    }
  }

  mirrorSelectEl.addEventListener('change', () => {
    void selectPreferredMirror(mirrorSelectEl.value);
  });

  refreshBtn.addEventListener('click', async () => {
    clearFeedback();
    refreshBtn.disabled = true;
    refreshBtn.textContent = 'Refreshing...';
    try {
      const updated = await sendRuntimeMessage({ type: 'REFRESH_MIRRORS' });
      renderStatus(updated);
      showFeedback(
        updated?.source === 'live'
          ? 'Updated mirror list from sci-hub.shop.'
          : 'Used fallback mirrors (sci-hub.shop unreachable).',
        updated?.source === 'live' ? 'ok' : 'error'
      );
    } catch (err) {
      showFeedback(err.message || 'Could not refresh mirrors.', 'error');
    } finally {
      refreshBtn.disabled = false;
      refreshBtn.textContent = 'Refresh mirrors';
    }
  });

  openDoiBtn.addEventListener('click', async () => {
    clearFeedback();
    openDoiBtn.disabled = true;
    try {
      const result = await sendRuntimeMessage({ type: 'OPEN_DOI_ACTIVE_TAB' });
      if (result?.ok) {
        window.close();
        return;
      }
      showFeedback('No DOI found on the current page.', 'error');
    } catch (err) {
      showFeedback(err.message || 'Could not inspect this tab.', 'error');
    } finally {
      openDoiBtn.disabled = false;
    }
  });

  void loadInitialStatus();
})();
