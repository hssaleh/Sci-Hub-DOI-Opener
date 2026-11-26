/**
 * On-demand DOI detection content script (runs in all frames, match_about_blank: false).
 * Performs NO heavy DOM scanning on page load; scans lazily on contextmenu or
 * when requested by the background service worker.
 */
(function initSciHubContent() {
  'use strict';

  const Doi = globalThis.SciHubDoi;
  if (!Doi) {
    return;
  }

  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'SVG']);
  const REFERENCE_ATTR_REGEX =
    /\b(?:references|bibliography|ref-list|citation-list|works-cited|literature-cited)\b/i;
  const REFERENCE_HEADING_REGEX =
    /^(?:references|bibliography|works\s+cited|literature\s+cited|cited\s+literature|notes\s+and\s+references)\b/i;
  const TOP_CONTEXT_ATTR_REGEX =
    /\b(?:abstract|title|article-header|paper-header|citation|article-meta|pub-meta|header)\b/i;

  const CONTEXT_LINK_TTL_MS = 15000;
  let lastContextLink = null;
  let selectionTimer = null;
  let lastReportedSelectionDoi = null;

  /**
   * Record right-clicked link metadata and update the context menu title
   * if the user has selected text containing a DOI.
   */
  function handleContextMenu(event) {
    const target = event.target instanceof Element ? event.target : event.target?.parentElement;
    const anchor = target ? target.closest('a[href]') : null;

    if (anchor) {
      lastContextLink = {
        href: anchor.getAttribute('href') || anchor.href || '',
        resolvedHref: anchor.href || '',
        text: (anchor.textContent || '').trim(),
        timestamp: Date.now(),
      };
    } else {
      lastContextLink = null;
    }

    reportSelectionDoiToBackground();
  }

  /**
   * Expand a partial DOM text selection to surrounding non-whitespace token
   * boundaries when the selection cuts through the middle of a DOI.
   */
  function expandSelectionToken(selection) {
    if (!selection || selection.rangeCount === 0) {
      return '';
    }
    const rawText = selection.toString();
    if (!rawText || !rawText.trim()) {
      return '';
    }

    // If exact selection already contains a complete DOI and isn't truncated mid-token,
    // check whether surrounding text extends the token.
    const range = selection.getRangeAt(0);
    if (
      range.startContainer === range.endContainer &&
      range.startContainer.nodeType === Node.TEXT_NODE
    ) {
      const nodeText = range.startContainer.nodeValue || '';
      let start = range.startOffset;
      let end = range.endOffset;

      while (start > 0 && !/\s/.test(nodeText[start - 1])) {
        start -= 1;
      }
      while (end < nodeText.length && !/\s/.test(nodeText[end])) {
        end += 1;
      }

      const expanded = nodeText.slice(start, end).trim();
      if (expanded.length > rawText.trim().length) {
        const expandedDoi = Doi.extractDoiFromText(expanded);
        if (expandedDoi) {
          return expanded;
        }
      }
    }

    return rawText;
  }

  /**
   * Step 1: Detect a DOI from the current selection (with partial-selection recovery).
   */
  function detectFromSelection(fallbackSelectionText) {
    const selection = window.getSelection();
    if (selection && selection.toString().trim()) {
      const exactText = selection.toString();
      const expandedText = expandSelectionToken(selection);

      // Prefer expanded token if the user accidentally highlighted only part of a DOI.
      if (expandedText && expandedText !== exactText) {
        const expandedDoi = Doi.extractDoiFromText(expandedText);
        if (expandedDoi) {
          return expandedDoi;
        }
      }

      const exactDoi = Doi.extractDoiFromText(exactText);
      if (exactDoi) {
        return exactDoi;
      }
    }

    if (typeof fallbackSelectionText === 'string' && fallbackSelectionText.trim()) {
      return Doi.extractDoiFromText(fallbackSelectionText);
    }

    return null;
  }

  /**
   * Step 2: Detect a DOI from the right-clicked link URL or visible link text.
   */
  function detectFromLink(fallbackLinkUrl) {
    if (lastContextLink && Date.now() - lastContextLink.timestamp < CONTEXT_LINK_TTL_MS) {
      const fromResolved = Doi.extractDoiFromUrl(lastContextLink.resolvedHref);
      if (fromResolved) {
        return fromResolved;
      }
      const fromHrefAttr = Doi.extractDoiFromText(lastContextLink.href);
      if (fromHrefAttr) {
        return fromHrefAttr;
      }
      const fromLinkText = Doi.extractDoiFromText(lastContextLink.text);
      if (fromLinkText) {
        return fromLinkText;
      }
    }

    if (typeof fallbackLinkUrl === 'string' && fallbackLinkUrl.trim()) {
      const fromUrl = Doi.extractDoiFromUrl(fallbackLinkUrl);
      if (fromUrl) {
        return fromUrl;
      }
      return Doi.extractDoiFromText(fallbackLinkUrl);
    }

    return null;
  }

  /**
   * Recursively inspect JSON-LD objects for identifier / doi / @id / sameAs fields.
   */
  function findDoiInJsonLdValue(value, depth = 0) {
    if (depth > 8 || value == null) {
      return null;
    }

    if (typeof value === 'string') {
      return Doi.extractDoiFromText(value);
    }

    if (Array.isArray(value)) {
      for (const item of value) {
        const found = findDoiInJsonLdValue(item, depth + 1);
        if (found) {
          return found;
        }
      }
      return null;
    }

    if (typeof value === 'object') {
      const priorityKeys = ['doi', 'identifier', '@id', 'sameAs', 'url', 'mainEntityOfPage'];
      for (const key of priorityKeys) {
        if (Object.prototype.hasOwnProperty.call(value, key)) {
          // Handle Schema.org PropertyValue { "@type": "PropertyValue", "propertyID": "doi", "value": "..." }
          if (key === 'identifier' && value.identifier && typeof value.identifier === 'object') {
            const propVal = findDoiInJsonLdValue(value.identifier, depth + 1);
            if (propVal) {
              return propVal;
            }
          }
          const found = findDoiInJsonLdValue(value[key], depth + 1);
          if (found) {
            return found;
          }
        }
      }

      for (const [key, val] of Object.entries(value)) {
        if (!priorityKeys.includes(key)) {
          const found = findDoiInJsonLdValue(val, depth + 1);
          if (found) {
            return found;
          }
        }
      }
    }

    return null;
  }

  /**
   * Step 3: Detect a DOI from page metadata tags and JSON-LD scripts in priority order.
   */
  function detectFromMetadata() {
    const metaTags = Array.from(document.querySelectorAll('meta[content]'));
    const findMetaByNames = (names, caseSensitive = false) => {
      const matches = [];
      for (const meta of metaTags) {
        const nameAttr = meta.getAttribute('name') || '';
        const propAttr = meta.getAttribute('property') || '';
        for (const targetName of names) {
          const matched = caseSensitive
            ? nameAttr === targetName || propAttr === targetName
            : nameAttr.toLowerCase() === targetName.toLowerCase() ||
              propAttr.toLowerCase() === targetName.toLowerCase();
          if (matched) {
            matches.push(meta);
          }
        }
      }
      // Prefer tags explicitly declaring scheme="doi" if multiple exist.
      matches.sort((a, b) => {
        const aDoiScheme = /doi/i.test(a.getAttribute('scheme') || '') ? 1 : 0;
        const bDoiScheme = /doi/i.test(b.getAttribute('scheme') || '') ? 1 : 0;
        return bDoiScheme - aDoiScheme;
      });
      for (const meta of matches) {
        const content = meta.getAttribute('content') || '';
        const doi = Doi.extractDoiFromText(content);
        if (doi) {
          return doi;
        }
      }
      return null;
    };

    const metaPriority = [
      () => findMetaByNames(['citation_doi']),
      () => findMetaByNames(['dc.identifier'], true),
      () => findMetaByNames(['DC.Identifier'], true),
      () => findMetaByNames(['dc.identifier', 'dc.identifier.doi']),
      () => findMetaByNames(['prism.doi']),
      () => findMetaByNames(['og:doi']),
      () => findMetaByNames(['bepress_citation_doi']),
    ];

    for (const getter of metaPriority) {
      const doi = getter();
      if (doi) {
        return doi;
      }
    }

    const ldScripts = document.querySelectorAll('script[type="application/ld+json"]');
    for (const script of ldScripts) {
      const rawJson = (script.textContent || '').trim();
      if (!rawJson) {
        continue;
      }
      try {
        const parsed = JSON.parse(rawJson);
        const found = findDoiInJsonLdValue(parsed);
        if (found) {
          return found;
        }
      } catch {
        // Ignore malformed JSON-LD blocks.
      }
    }

    return null;
  }

  /**
   * Determine whether an element is inside a References / Bibliography section
   * or a prominent top-of-article section.
   */
  function getElementContextFlags(el) {
    let inReferences = false;
    let nearTopContainer = false;
    let current = el;
    let depth = 0;

    while (current && current.nodeType === Node.ELEMENT_NODE && depth < 16) {
      const descriptor = `${current.id || ''} ${typeof current.className === 'string' ? current.className : ''} ${current.getAttribute('aria-label') || ''} ${current.getAttribute('data-section') || ''}`;
      if (REFERENCE_ATTR_REGEX.test(descriptor)) {
        inReferences = true;
      }
      if (TOP_CONTEXT_ATTR_REGEX.test(descriptor) || current.tagName === 'HEADER') {
        nearTopContainer = true;
      }
      current = current.parentElement || (current.getRootNode() instanceof ShadowRoot ? current.getRootNode().host : null);
      depth += 1;
    }

    return { inReferences, nearTopContainer };
  }

  /**
   * Collect visible text nodes across document.body and any open same-origin shadow DOMs.
   */
  function collectTextNodes(rootNode, state, outNodes) {
    if (!rootNode) {
      return;
    }

    const children = rootNode.childNodes;
    for (let i = 0; i < children.length; i += 1) {
      const node = children[i];

      if (node.nodeType === Node.TEXT_NODE) {
        const value = node.nodeValue || '';
        if (value.trim()) {
          outNodes.push({
            node,
            text: value,
            afterRefHeading: state.inRefHeadingSection,
          });
        }
        continue;
      }

      if (node.nodeType !== Node.ELEMENT_NODE) {
        continue;
      }

      if (SKIP_TAGS.has(node.tagName)) {
        continue;
      }

      // Track headings like "References" or "Bibliography" to avoid citing reference-list DOIs.
      if (/^H[1-6]$/.test(node.tagName) || node.getAttribute('role') === 'heading') {
        const headingText = (node.textContent || '').trim();
        if (REFERENCE_HEADING_REGEX.test(headingText)) {
          state.inRefHeadingSection = true;
        } else if (state.inRefHeadingSection && /^(?:appendix|acknowledg|supplementary|funding)/i.test(headingText)) {
          state.inRefHeadingSection = false;
        }
      }

      collectTextNodes(node, { inRefHeadingSection: state.inRefHeadingSection }, outNodes);

      if (node.shadowRoot) {
        collectTextNodes(node.shadowRoot, { inRefHeadingSection: state.inRefHeadingSection }, outNodes);
      }
    }
  }

  /**
   * Step 5: Scan visible body text (and open shadow DOMs) for DOIs,
   * preferring top/abstract DOIs and avoiding References sections.
   */
  function detectFromVisibleBody() {
    if (!document.body) {
      return { doi: null, multipleFound: false, candidateCount: 0 };
    }

    const textEntries = [];
    collectTextNodes(document.body, { inRefHeadingSection: false }, textEntries);

    let totalChars = 0;
    for (const entry of textEntries) {
      totalChars += entry.text.length;
    }
    const topThreshold = Math.max(2500, totalChars * 0.35);

    const occurrences = [];
    let runningChars = 0;
    let index = 0;

    for (const entry of textEntries) {
      const dois = Doi.extractAllDoisFromText(entry.text);
      if (dois.length > 0) {
        const parentEl = entry.node.parentElement;
        const flags = parentEl ? getElementContextFlags(parentEl) : { inReferences: false, nearTopContainer: false };
        const nearTop = flags.nearTopContainer || runningChars <= topThreshold;
        const inReferences = entry.afterRefHeading || flags.inReferences;

        for (const doi of dois) {
          occurrences.push({
            doi,
            inReferences,
            nearTop,
            index,
          });
          index += 1;
        }
      }
      runningChars += entry.text.length;
    }

    return Doi.pickBestBodyDoi(occurrences);
  }

  /**
   * Run the full 5-step DOI priority detection pipeline on demand.
   */
  function detectDoiOnPage(options = {}) {
    // 1. Selected text
    const fromSelection = detectFromSelection(options.selectionText);
    if (fromSelection) {
      return { doi: fromSelection, source: 'selection', multipleFound: false, candidateCount: 1 };
    }

    // 2. Link under cursor
    const fromLink = detectFromLink(options.linkUrl);
    if (fromLink) {
      return { doi: fromLink, source: 'link', multipleFound: false, candidateCount: 1 };
    }

    // 3. Page metadata
    const fromMeta = detectFromMetadata();
    if (fromMeta) {
      return { doi: fromMeta, source: 'metadata', multipleFound: false, candidateCount: 1 };
    }

    // 4. Page URL
    const fromUrl = Doi.extractDoiFromUrl(window.location.href);
    if (fromUrl) {
      return { doi: fromUrl, source: 'url', multipleFound: false, candidateCount: 1 };
    }

    // 5. Visible body text + open shadow DOM
    const fromBody = detectFromVisibleBody();
    if (fromBody.doi) {
      return {
        doi: fromBody.doi,
        source: 'body',
        multipleFound: fromBody.multipleFound,
        candidateCount: fromBody.candidateCount,
      };
    }

    return { doi: null, source: null, multipleFound: false, candidateCount: 0 };
  }

  /**
   * Keep the context menu title synchronized when selected text has a DOI.
   */
  function reportSelectionDoiToBackground() {
    let selectedDoi = null;
    try {
      const sel = window.getSelection();
      if (sel && sel.toString().trim()) {
        const expanded = expandSelectionToken(sel);
        selectedDoi = Doi.extractDoiFromText(expanded) || Doi.extractDoiFromText(sel.toString());
      }
    } catch {
      selectedDoi = null;
    }

    if (selectedDoi === lastReportedSelectionDoi) {
      return;
    }
    lastReportedSelectionDoi = selectedDoi;

    try {
      chrome.runtime.sendMessage({ type: 'UPDATE_CONTEXT_MENU_DOI', doi: selectedDoi }, () => {
        void chrome.runtime.lastError;
      });
    } catch {
      // Ignore if extension context was invalidated during reload.
    }
  }

  document.addEventListener('contextmenu', handleContextMenu, true);

  document.addEventListener(
    'selectionchange',
    () => {
      if (selectionTimer) {
        clearTimeout(selectionTimer);
      }
      selectionTimer = setTimeout(reportSelectionDoiToBackground, 150);
    },
    { passive: true }
  );

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== 'object') {
      return false;
    }

    if (message.type === 'DETECT_DOI') {
      const result = detectDoiOnPage({
        selectionText: message.selectionText,
        linkUrl: message.linkUrl,
      });
      sendResponse(result);
      return false;
    }

    return false;
  });
})();
