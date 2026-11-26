/**
 * Sci-Hub mirror table parsing, validation, ranking, URL building, and
 * hardcoded fallback list.
 *
 * Mirror source inspection note:
 * Live inspection of https://sci-hub.shop/ showed there is NO separate
 * JSON/XHR data endpoint; the page embeds `const mirrors = [...]` in an inline
 * <script> and populates <tbody id="mirror-table-body"> client-side after
 * checking each mirror via Image('/favicon.ico'). Therefore the extension uses
 * Method B (inactive background tab + chrome.scripting.executeScript) as its
 * primary live reader, with an HTML <script>/<table> parser fallback and the
 * hardcoded FALLBACK_MIRRORS constant (Method C) as last resort.
 */
(function initSciHubMirrors(root) {
  'use strict';

  const MIRROR_SOURCE_URL = 'https://sci-hub.shop/';
  const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
  const FAILED_MIRROR_TTL_MS = 10 * 60 * 1000; // 10 minutes
  const REFRESH_BLOCK_TIMEOUT_MS = 8000; // Max wait on user click
  const TAB_LOAD_TIMEOUT_MS = 15000; // Max wait for JS table rows
  const LIVENESS_TIMEOUT_MS = 4000; // Per-mirror HEAD check timeout
  const MAX_LIVENESS_TRIES = 4;

  const STORAGE_KEYS = {
    CACHE: 'scihub_mirrors_cache',
    FAILED: 'scihub_failed_mirrors',
    PREFERRED_MIRROR: 'scihub_preferred_mirror',
  };

  // Last-resort hardcoded fallback domains (used only when live fetch & cache fail).
  const FALLBACK_MIRRORS = [
    'sci-hub.al',
    'sci-hub.mk',
    'sci-hub.ee',
    'sci-hub.vg',
    'sci-hub.st',
    'sci-hub.se',
    'sci-hub.ru',
  ];

  const VALID_DOMAIN_REGEX =
    /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

  /**
   * Strip icons, emojis, checkmarks, and extra whitespace from table cells.
   */
  function cleanCellText(raw) {
    if (typeof raw !== 'string') {
      return '';
    }
    return raw
      .replace(/[\u2700-\u27BF\uE000-\uF8FF]|\uD83C[\uDC00-\uDFFF]|\uD83D[\uDC00-\uDFFF]|\uD83E[\uDD00-\uDDFF]/g, ' ')
      .replace(/[\u2600-\u26FF\u2713\u2714\u2715\u2716\u2717\u2718]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * Validate a bare domain string (no scheme, path, port, or credentials).
   */
  function isValidDomain(host) {
    if (typeof host !== 'string') {
      return false;
    }
    const normalized = host.trim().toLowerCase().replace(/\.+$/, '');
    if (!normalized || normalized === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(normalized)) {
      return false;
    }
    return VALID_DOMAIN_REGEX.test(normalized);
  }

  /**
   * Parse and validate a URL strictly for https:// (rejecting javascript:, data:, etc.).
   * Returns { url: string, host: string } or null.
   */
  function sanitizeHttpsUrl(rawUrl) {
    if (typeof rawUrl !== 'string') {
      return null;
    }
    const trimmed = rawUrl.trim();
    if (!trimmed || /^(?:javascript|data|vbscript|file|blob):/i.test(trimmed)) {
      return null;
    }

    let candidate = trimmed;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
      if (!isValidDomain(candidate.split('/')[0])) {
        return null;
      }
      candidate = 'https://' + candidate;
    }

    let parsed;
    try {
      parsed = new URL(candidate);
    } catch {
      return null;
    }

    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      return null;
    }

    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (!isValidDomain(host)) {
      return null;
    }

    return {
      url: `https://${host}`,
      host,
    };
  }

  /**
   * Extract a valid hostname from an http:// or https:// URL or bare domain cell.
   * Rejects non-http(s) schemes.
   */
  function extractSafeHost(rawValue) {
    if (typeof rawValue !== 'string') {
      return null;
    }
    const trimmed = cleanCellText(rawValue);
    if (!trimmed || /^(?:javascript|data|vbscript|file|blob):/i.test(trimmed)) {
      return null;
    }

    let candidate = trimmed.split(/\s+/)[0];
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
      candidate = 'https://' + candidate;
    }

    let parsed;
    try {
      parsed = new URL(candidate);
    } catch {
      return null;
    }

    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
      return null;
    }

    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    return isValidDomain(host) ? host : null;
  }

  /**
   * Ensure a secondary URL host (e.g. WWW Link or SSL Secure) belongs to the
   * same domain family as the Domain column, preventing injection of unrelated hosts.
   */
  function isHostInDomainFamily(host, baseDomain) {
    if (!host || !baseDomain) {
      return false;
    }
    const cleanHost = host.toLowerCase().replace(/^www\./, '');
    const cleanBase = baseDomain.toLowerCase().replace(/^www\./, '');
    return cleanHost === cleanBase || cleanHost.endsWith('.' + cleanBase);
  }

  /**
   * Normalize status text from the table into "active", "inactive", or "unknown".
   */
  function normalizeStatus(rawStatus) {
    const cleaned = cleanCellText(rawStatus).toLowerCase();
    if (!cleaned || cleaned === '-' || cleaned.includes('checking')) {
      return 'unknown';
    }
    if (
      cleaned.includes('unavailable') ||
      cleaned.includes('inactive') ||
      cleaned.includes('offline') ||
      cleaned.includes('timeout') ||
      cleaned.includes('failed') ||
      cleaned.includes('error') ||
      cleaned.includes('down') ||
      cleaned.includes('dead')
    ) {
      return 'inactive';
    }
    if (
      cleaned.includes('available') ||
      cleaned.includes('active') ||
      cleaned.includes('online') ||
      cleaned.includes('working') ||
      cleaned === 'up' ||
      cleaned === 'ok'
    ) {
      return 'active';
    }
    return 'unknown';
  }

  /**
   * Parse "YYYY-MM-DD HH:mm:ss" or standard date text into epoch ms (or null).
   */
  function parseLastChecked(rawText) {
    const cleaned = cleanCellText(rawText);
    if (!cleaned || cleaned === '-') {
      return null;
    }
    const isoCandidate = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?$/.test(cleaned)
      ? cleaned.replace(/\s+/, 'T')
      : cleaned;
    const ms = Date.parse(isoCandidate);
    return Number.isFinite(ms) ? ms : null;
  }

  /**
   * Map column headers by label (case-insensitive) instead of fixed index.
   */
  function mapHeaderIndices(headers) {
    const indices = {
      domain: -1,
      sslSecure: -1,
      wwwLink: -1,
      status: -1,
      lastChecked: -1,
    };

    headers.forEach((rawHeader, idx) => {
      const h = cleanCellText(rawHeader).toLowerCase();
      if (!h) {
        return;
      }
      if (indices.domain === -1 && (h === 'domain' || h.includes('domain'))) {
        indices.domain = idx;
      } else if (indices.sslSecure === -1 && (h === 'ssl secure' || h.includes('ssl'))) {
        indices.sslSecure = idx;
      } else if (indices.wwwLink === -1 && (h === 'www link' || h.includes('www'))) {
        indices.wwwLink = idx;
      } else if (indices.status === -1 && (h === 'status' || h.includes('status'))) {
        indices.status = idx;
      } else if (indices.lastChecked === -1 && (h === 'last checked' || h.includes('checked'))) {
        indices.lastChecked = idx;
      }
    });

    return indices;
  }

  /**
   * Pick the first valid https:// URL from a cell's hrefs or text.
   */
  function pickHttpsFromCell(cell, expectedDomain) {
    if (!cell) {
      return null;
    }
    const candidates = [];
    if (Array.isArray(cell.hrefs)) {
      candidates.push(...cell.hrefs);
    }
    if (typeof cell.text === 'string') {
      const tokens = cell.text.split(/\s+/);
      candidates.push(...tokens);
    }

    for (const candidate of candidates) {
      const sanitized = sanitizeHttpsUrl(candidate);
      if (sanitized && (!expectedDomain || isHostInDomainFamily(sanitized.host, expectedDomain))) {
        return sanitized;
      }
    }
    return null;
  }

  /**
   * Parse extracted DOM table { headers: string[], rows: Array<Array<{ text, hrefs }>> }
   * into normalized, deduplicated, validated mirror objects.
   */
  function parseTableData(tableData) {
    if (!tableData || !Array.isArray(tableData.headers) || !Array.isArray(tableData.rows)) {
      return [];
    }

    const col = mapHeaderIndices(tableData.headers);
    if (col.domain === -1) {
      return [];
    }

    const byDomain = new Map();

    tableData.rows.forEach((rowCells, rowIdx) => {
      if (!Array.isArray(rowCells) || rowCells.length === 0) {
        return;
      }

      const domainCell = rowCells[col.domain];
      const domainCandidate =
        (Array.isArray(domainCell?.hrefs) && domainCell.hrefs[0]) || domainCell?.text || '';
      const rawDomainHost = extractSafeHost(domainCandidate);
      if (!rawDomainHost) {
        return;
      }

      const domain = rawDomainHost.replace(/^www\./, '');
      const sslCell = col.sslSecure !== -1 ? rowCells[col.sslSecure] : null;
      const wwwCell = col.wwwLink !== -1 ? rowCells[col.wwwLink] : null;
      const statusCell = col.status !== -1 ? rowCells[col.status] : null;
      const checkedCell = col.lastChecked !== -1 ? rowCells[col.lastChecked] : null;

      const sslHttps = pickHttpsFromCell(sslCell, domain);
      const wwwHttps = pickHttpsFromCell(wwwCell, domain);
      const domainHttps = pickHttpsFromCell(domainCell, domain);

      // Require at least one valid HTTPS target for the mirror domain family.
      if (!sslHttps && !wwwHttps && !domainHttps) {
        return;
      }

      const sslSecure = Boolean(sslHttps || domainHttps);
      const wwwLink = (wwwHttps || sslHttps || domainHttps).url;
      const wwwHost = (wwwHttps || sslHttps || domainHttps).host;

      // Use WWW Link host when it differs from the domain column (e.g. www.sci-hub.al),
      // otherwise prefer the validated https host.
      const targetHost =
        wwwHttps && wwwHost !== domain ? wwwHost : (sslHttps || domainHttps || wwwHttps).host;

      const rawStatus = cleanCellText(statusCell?.text || '');
      const status = normalizeStatus(rawStatus);
      const lastChecked = cleanCellText(checkedCell?.text || '');
      const lastCheckedMs = parseLastChecked(lastChecked);

      const entry = {
        domain,
        sslSecure,
        wwwLink,
        targetHost,
        status,
        rawStatus: rawStatus || 'Unknown',
        lastChecked,
        lastCheckedMs,
        tableOrder: rowIdx,
      };

      const existing = byDomain.get(domain);
      if (!existing) {
        byDomain.set(domain, entry);
      } else {
        // Keep the better-ranked duplicate if one appeared twice.
        const [better] = rankMirrors([existing, entry]);
        byDomain.set(domain, better);
      }
    });

    return Array.from(byDomain.values());
  }

  /**
   * Secondary HTML fallback parser: extracts inline `const mirrors = [...]` config
   * from sci-hub.shop HTML if a background tab could not be rendered.
   */
  function parseMirrorsFromHtmlFallback(html) {
    if (typeof html !== 'string' || !html) {
      return [];
    }

    const scriptMatch = html.match(/const\s+mirrors\s*=\s*\[([\s\S]*?)\];/i);
    if (!scriptMatch) {
      return [];
    }

    const block = scriptMatch[1];
    const results = [];
    const seen = new Set();
    const objRegex = /\{([^}]+)\}/g;
    let m;
    let idx = 0;

    while ((m = objRegex.exec(block)) !== null) {
      const entryText = m[1];
      const domainMatch = entryText.match(/domain\s*:\s*['"]([^'"]+)['"]/i);
      const httpsMatch = entryText.match(/https\s*:\s*['"]([^'"]+)['"]/i);
      const wwwMatch = entryText.match(/www\s*:\s*['"]([^'"]+)['"]/i);

      const domainHost = extractSafeHost(domainMatch ? domainMatch[1] : '');
      if (!domainHost) {
        continue;
      }
      const domain = domainHost.replace(/^www\./, '');
      if (seen.has(domain)) {
        continue;
      }

      const httpsObj = sanitizeHttpsUrl(httpsMatch ? httpsMatch[1] : `https://${domain}`);
      const wwwObj = sanitizeHttpsUrl(wwwMatch ? wwwMatch[1] : '');

      if (!httpsObj && !wwwObj) {
        continue;
      }

      const validWww = wwwObj && isHostInDomainFamily(wwwObj.host, domain) ? wwwObj : null;
      const validHttps = httpsObj && isHostInDomainFamily(httpsObj.host, domain) ? httpsObj : null;
      if (!validWww && !validHttps) {
        continue;
      }

      seen.add(domain);
      results.push({
        domain,
        sslSecure: Boolean(validHttps),
        wwwLink: (validWww || validHttps).url,
        targetHost: validWww && validWww.host !== domain ? validWww.host : (validHttps || validWww).host,
        status: 'unknown',
        rawStatus: 'Unverified (HTML fallback)',
        lastChecked: '',
        lastCheckedMs: null,
        tableOrder: idx,
      });
      idx += 1;
    }

    return results;
  }

  /**
   * Build mirror entries from the hardcoded FALLBACK_MIRRORS constant.
   */
  function getFallbackMirrors() {
    const out = [];
    const seen = new Set();
    FALLBACK_MIRRORS.forEach((rawDomain, idx) => {
      const host = extractSafeHost(rawDomain);
      if (!host) {
        return;
      }
      const domain = host.replace(/^www\./, '');
      if (seen.has(domain)) {
        return;
      }
      seen.add(domain);
      out.push({
        domain,
        sslSecure: true,
        wwwLink: `https://${domain}`,
        targetHost: domain,
        status: 'unknown',
        rawStatus: 'Fallback',
        lastChecked: '',
        lastCheckedMs: null,
        tableOrder: idx,
      });
    });
    return out;
  }

  /**
   * Rank mirrors:
   * 1. status === "active" -> "unknown" -> "inactive"
   * 2. sslSecure === true first
   * 3. Most recent lastCheckedMs
   * 4. Original table order
   */
  function rankMirrors(mirrors) {
    if (!Array.isArray(mirrors)) {
      return [];
    }

    const statusWeight = (status) => {
      if (status === 'active') return 0;
      if (status === 'unknown') return 1;
      return 2;
    };

    return [...mirrors].sort((a, b) => {
      const swDiff = statusWeight(a.status) - statusWeight(b.status);
      if (swDiff !== 0) {
        return swDiff;
      }
      if (Boolean(b.sslSecure) !== Boolean(a.sslSecure)) {
        return b.sslSecure ? 1 : -1;
      }
      const aTime = typeof a.lastCheckedMs === 'number' ? a.lastCheckedMs : 0;
      const bTime = typeof b.lastCheckedMs === 'number' ? b.lastCheckedMs : 0;
      if (bTime !== aTime) {
        return bTime - aTime;
      }
      return (a.tableOrder ?? 0) - (b.tableOrder ?? 0);
    });
  }

  /**
   * Build the final Sci-Hub URL: https://<mirror-host>/<encoded-DOI>
   * Uses WWW Link host when it differs from the domain column.
   */
  function buildMirrorDoiUrl(mirror, encodedDoi) {
    if (!mirror || !encodedDoi) {
      return null;
    }
    const wwwSanitized = sanitizeHttpsUrl(mirror.wwwLink || '');
    const domainHost = extractSafeHost(mirror.domain || '');
    let host = mirror.targetHost;

    if (wwwSanitized && domainHost && isHostInDomainFamily(wwwSanitized.host, domainHost)) {
      if (wwwSanitized.host !== domainHost) {
        host = wwwSanitized.host;
      }
    }

    if (!host || !isValidDomain(host)) {
      return null;
    }

    const cleanPath = String(encodedDoi).replace(/^\/+/, '');
    return `https://${host}/${cleanPath}`;
  }

  /**
   * Move the user's preferred mirror domain (when valid and not 'auto') to the
   * front of the ranked candidate list.
   */
  function applyPreferredMirror(mirrors, preferredDomain) {
    const ranked = rankMirrors(mirrors);
    const cleanPref =
      typeof preferredDomain === 'string' && preferredDomain !== 'auto'
        ? extractSafeHost(preferredDomain)?.replace(/^www\./, '') || null
        : null;

    if (!cleanPref) {
      return {
        mirrors: ranked,
        preferredDomain: null,
        activeMirror: ranked[0] || null,
        preferredFound: false,
      };
    }

    const idx = ranked.findIndex((m) => m.domain === cleanPref);
    if (idx === -1) {
      return {
        mirrors: ranked,
        preferredDomain: cleanPref,
        activeMirror: ranked[0] || null,
        preferredFound: false,
      };
    }

    const selected = ranked[idx];
    const reordered = [selected, ...ranked.slice(0, idx), ...ranked.slice(idx + 1)];
    return {
      mirrors: reordered,
      preferredDomain: cleanPref,
      activeMirror: selected,
      preferredFound: true,
    };
  }

  const api = {
    MIRROR_SOURCE_URL,
    CACHE_TTL_MS,
    FAILED_MIRROR_TTL_MS,
    REFRESH_BLOCK_TIMEOUT_MS,
    TAB_LOAD_TIMEOUT_MS,
    LIVENESS_TIMEOUT_MS,
    MAX_LIVENESS_TRIES,
    STORAGE_KEYS,
    FALLBACK_MIRRORS,
    cleanCellText,
    isValidDomain,
    sanitizeHttpsUrl,
    extractSafeHost,
    isHostInDomainFamily,
    normalizeStatus,
    parseLastChecked,
    mapHeaderIndices,
    parseTableData,
    parseMirrorsFromHtmlFallback,
    getFallbackMirrors,
    rankMirrors,
    applyPreferredMirror,
    buildMirrorDoiUrl,
  };

  root.SciHubMirrors = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
