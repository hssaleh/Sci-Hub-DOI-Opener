/**
 * Pure DOI detection, cleaning, validation, and URL path encoding utilities.
 * Shared by background.js (importScripts), content.js (classic script),
 * popup.js, and Node unit tests (via globalThis.SciHubDoi / module.exports).
 */
(function initSciHubDoi(root) {
  'use strict';

  // Required core DOI pattern (case-insensitive) plus support for legacy SICI
  // DOIs containing balanced <...> tokens such as <693::AID-ASI4> without
  // matching HTML closing tags like </p> or <br>.
  const DOI_CORE_REGEX = /\b10\.\d{4,9}\/[^\s"'<>]+/i;
  const DOI_TEXT_REGEX = /\b10\.\d{4,9}\/(?:[^\s"'<>]|<(?:\d+[^<>\s"'/]*|[^<>\s"'/]*:[^<>\s"'/]*)>)+/i;
  const DOI_TEXT_GLOBAL_REGEX = /\b10\.\d{4,9}\/(?:[^\s"'<>]|<(?:\d+[^<>\s"'/]*|[^<>\s"'/]*:[^<>\s"'/]*)>)+/gi;
  const DOI_VALID_REGEX = /^10\.\d{4,9}\/\S+$/i;

  const TRAILING_PUNCTUATION = new Set(['.', ',', ';', ':', "'", '"', '\u201d', '\u2019', '?', '!', '\u2026']);
  const BRACKET_PAIRS = new Map([
    [')', '('],
    [']', '['],
    ['}', '{'],
    ['>', '<'],
  ]);

  const PUBLISHER_TAIL_SEGMENT_REGEX =
    /\/(?:abstract|full|epdf|pdf|pdfdirect|references|citations|metrics|suppinfo|suppl_file)(?:\/.*)?$/i;

  /**
   * Safely decode valid %XX sequences without throwing on stray '%' characters.
   */
  function safeDecodeURIComponent(value) {
    if (typeof value !== 'string' || !value.includes('%')) {
      return value;
    }
    return value.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq;
      }
    });
  }

  /**
   * Strip common DOI prefixes (doi:, https://doi.org/, http://dx.doi.org/, urn:doi:).
   */
  function stripDoiPrefix(value) {
    let out = value;
    let prev;
    do {
      prev = out;
      out = out
        .trim()
        .replace(/^https?:\/\/(?:dx\.|www\.)?doi\.org\//i, '')
        .replace(/^urn:doi:\s*/i, '')
        .replace(/^doi:\s*/i, '')
        .trim();
    } while (out !== prev);
    return out;
  }

  /**
   * Check whether the final character is an unbalanced closing bracket.
   */
  function hasUnbalancedTrailingBracket(str, openChar, closeChar) {
    let balance = 0;
    for (let i = 0; i < str.length; i += 1) {
      const ch = str[i];
      if (ch === openChar) {
        balance += 1;
      } else if (ch === closeChar) {
        balance -= 1;
      }
    }
    return balance < 0;
  }

  /**
   * Clean and validate a candidate DOI string. Returns normalized DOI or null.
   */
  function cleanDoi(raw) {
    if (typeof raw !== 'string') {
      return null;
    }

    let text = raw.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
    if (!text) {
      return null;
    }

    text = safeDecodeURIComponent(text).trim();
    text = stripDoiPrefix(text);

    // If still wrapped or preceded by text, extract the DOI token first.
    if (!/^10\.\d{4,9}\//i.test(text)) {
      const match = text.match(DOI_TEXT_REGEX) || text.match(DOI_CORE_REGEX);
      if (!match) {
        return null;
      }
      text = match[0];
    } else {
      // Stop at first whitespace if any crept in after decoding %20.
      const wsIndex = text.search(/\s/);
      if (wsIndex !== -1) {
        text = text.slice(0, wsIndex);
      }
    }

    // Iteratively trim trailing punctuation and unbalanced closing brackets.
    let changed = true;
    while (changed && text.length > 0) {
      changed = false;
      const lastChar = text[text.length - 1];

      if (TRAILING_PUNCTUATION.has(lastChar)) {
        text = text.slice(0, -1);
        changed = true;
        continue;
      }

      if (BRACKET_PAIRS.has(lastChar)) {
        const openChar = BRACKET_PAIRS.get(lastChar);
        if (hasUnbalancedTrailingBracket(text, openChar, lastChar)) {
          text = text.slice(0, -1);
          changed = true;
        }
      }
    }

    if (!DOI_VALID_REGEX.test(text)) {
      return null;
    }

    const slashIdx = text.indexOf('/');
    const suffix = text.slice(slashIdx + 1);
    if (!suffix || /^[.,;:!?)\]}]+$/.test(suffix)) {
      return null;
    }

    return text;
  }

  /**
   * Extract and clean the first valid DOI found inside arbitrary text.
   */
  function extractDoiFromText(text) {
    if (typeof text !== 'string' || !text.trim()) {
      return null;
    }

    const normalized = safeDecodeURIComponent(text);
    const matches = normalized.match(DOI_TEXT_GLOBAL_REGEX) || normalized.match(/\b10\.\d{4,9}\/[^\s"'<>]+/gi);
    if (!matches) {
      return null;
    }

    for (const candidate of matches) {
      const cleaned = cleanDoi(candidate);
      if (cleaned) {
        return cleaned;
      }
    }
    return null;
  }

  /**
   * Extract all unique-or-repeated cleaned DOIs in appearance order from text.
   */
  function extractAllDoisFromText(text) {
    if (typeof text !== 'string' || !text.trim()) {
      return [];
    }

    const normalized = safeDecodeURIComponent(text);
    const matches = normalized.match(DOI_TEXT_GLOBAL_REGEX) || [];
    const results = [];
    for (const raw of matches) {
      const cleaned = cleanDoi(raw);
      if (cleaned) {
        results.push(cleaned);
      }
    }
    return results;
  }

  /**
   * Extract a DOI from a URL (checking query parameters, then path, then hash).
   */
  function extractDoiFromUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
      return null;
    }

    const trimmed = rawUrl.trim();
    if (/^(?:javascript|data|vbscript):/i.test(trimmed)) {
      return null;
    }

    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      return extractDoiFromText(trimmed);
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'file:') {
      return null;
    }

    // 1. Query parameters (e.g. ?id=10.1371/journal.pone.0123456 or ?doi=...)
    for (const [, paramVal] of parsed.searchParams.entries()) {
      const candidate = extractDoiFromText(paramVal);
      if (candidate) {
        return candidate;
      }
    }

    // 2. Pathname (strip common publisher viewer tail segments after a DOI).
    const decodedPath = safeDecodeURIComponent(parsed.pathname || '');
    const strippedPath = decodedPath.replace(PUBLISHER_TAIL_SEGMENT_REGEX, '');
    const fromStrippedPath = extractDoiFromText(strippedPath);
    if (fromStrippedPath) {
      return fromStrippedPath;
    }

    const fromRawPath = extractDoiFromText(decodedPath);
    if (fromRawPath) {
      return fromRawPath;
    }

    // 3. Fallback to fragment if nothing was found in query or path.
    if (parsed.hash) {
      return extractDoiFromText(safeDecodeURIComponent(parsed.hash));
    }

    return null;
  }

  /**
   * Encode a DOI for inclusion in a URL path: https://<mirror>/<DOI>
   * Preserves '/' and '()' as-is, avoids double-encoding existing %XX sequences,
   * and percent-encodes spaces and unsafe path characters.
   */
  function encodeDoiForUrlPath(doi) {
    if (typeof doi !== 'string') {
      return '';
    }
    const cleaned = stripDoiPrefix(doi).trim();
    if (!cleaned) {
      return '';
    }

    // Preserve valid %XX escapes while encoding unsafe characters segment by segment.
    const SAFE_CHAR_REGEX = /^[A-Za-z0-9\-._~!$'*+,;=:@/()]$/;
    let result = '';
    for (let i = 0; i < cleaned.length; i += 1) {
      const ch = cleaned[i];
      if (ch === '%' && /^[0-9A-Fa-f]{2}$/.test(cleaned.slice(i + 1, i + 3))) {
        result += cleaned.slice(i, i + 3);
        i += 2;
        continue;
      }
      if (SAFE_CHAR_REGEX.test(ch)) {
        result += ch;
        continue;
      }
      // Encode code point (handle surrogate pairs safely).
      const cp = cleaned.codePointAt(i);
      const charStr = cp > 0xffff ? cleaned.slice(i, i + 2) : ch;
      if (cp > 0xffff) {
        i += 1;
      }
      result += encodeURIComponent(charStr);
    }
    return result;
  }

  /**
   * Sanitize and truncate a DOI for display in context menu titles or notifications.
   */
  function truncateForMenu(doi, maxLength = 40) {
    if (typeof doi !== 'string') {
      return '';
    }
    const sanitized = doi.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim();
    if (sanitized.length <= maxLength) {
      return sanitized;
    }
    return sanitized.slice(0, Math.max(1, maxLength - 1)) + '\u2026';
  }

  /**
   * Select the best DOI from visible page occurrences.
   * Each entry: { doi: string, inReferences: boolean, nearTop: boolean, index: number }.
   * Excludes reference-section DOIs whenever any non-reference DOI exists, and
   * prefers DOIs near the title/abstract/top and repeated more frequently.
   */
  function pickBestBodyDoi(occurrences) {
    if (!Array.isArray(occurrences) || occurrences.length === 0) {
      return { doi: null, multipleFound: false, candidateCount: 0 };
    }

    const nonReference = occurrences.filter((item) => !item.inReferences);
    const pool = nonReference.length > 0 ? nonReference : occurrences;

    const stats = new Map();
    for (const item of pool) {
      const key = item.doi.toLowerCase();
      const existing = stats.get(key);
      if (!existing) {
        stats.set(key, {
          doi: item.doi,
          totalCount: 1,
          topCount: item.nearTop ? 1 : 0,
          firstIndex: item.index ?? 0,
        });
      } else {
        existing.totalCount += 1;
        if (item.nearTop) {
          existing.topCount += 1;
        }
      }
    }

    const ranked = Array.from(stats.values()).sort((a, b) => {
      if ((b.topCount > 0) !== (a.topCount > 0)) {
        return b.topCount > 0 ? 1 : -1;
      }
      if (b.topCount !== a.topCount) {
        return b.topCount - a.topCount;
      }
      if (b.totalCount !== a.totalCount) {
        return b.totalCount - a.totalCount;
      }
      return a.firstIndex - b.firstIndex;
    });

    return {
      doi: ranked[0]?.doi || null,
      multipleFound: ranked.length > 1,
      candidateCount: ranked.length,
    };
  }

  const api = {
    DOI_CORE_REGEX,
    DOI_TEXT_REGEX,
    safeDecodeURIComponent,
    stripDoiPrefix,
    cleanDoi,
    extractDoiFromText,
    extractAllDoisFromText,
    extractDoiFromUrl,
    encodeDoiForUrlPath,
    truncateForMenu,
    pickBestBodyDoi,
  };

  root.SciHubDoi = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
