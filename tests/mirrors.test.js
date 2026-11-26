/**
 * Unit tests for lib/mirrors.js (column-header parsing, ranking, sanitization, fallback).
 * Run with: node tests/mirrors.test.js
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const loadedMirrors = require('../lib/mirrors.js');
const Mirrors =
  loadedMirrors && loadedMirrors.parseTableData ? loadedMirrors : globalThis.SciHubMirrors;

const cases = [
  ['parses live-style sci-hub.shop table and uses WWW Link host when different', () => {
    const table = {
      headers: ['', 'Domain', 'SSL Secure', 'WWW Link', 'Status', 'Last Checked', ''],
      rows: [
        [
          { text: '✓', hrefs: [] },
          { text: 'http://sci-hub.al', hrefs: ['http://sci-hub.al'] },
          { text: 'https://sci-hub.al', hrefs: ['https://sci-hub.al'] },
          { text: 'https://www.sci-hub.al', hrefs: ['https://www.sci-hub.al'] },
          { text: 'Available', hrefs: [] },
          { text: '2026-11-26 19:48:29', hrefs: [] },
          { text: 'Enter', hrefs: ['https://sci-hub.al'] },
        ],
      ],
    };
    const parsed = Mirrors.parseTableData(table);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].domain, 'sci-hub.al');
    assert.equal(parsed[0].sslSecure, true);
    assert.equal(parsed[0].wwwLink, 'https://www.sci-hub.al');
    assert.equal(parsed[0].targetHost, 'www.sci-hub.al');
    assert.equal(parsed[0].status, 'active');
    assert.equal(
      Mirrors.buildMirrorDoiUrl(parsed[0], '10.1038/s41586-020-2649-2'),
      'https://www.sci-hub.al/10.1038/s41586-020-2649-2'
    );
  }],
  ['identifies columns by header text even when reordered', () => {
    const table = {
      headers: ['Status', 'Last Checked', 'WWW Link', 'Domain', 'SSL Secure'],
      rows: [
        [
          { text: 'Available', hrefs: [] },
          { text: '2026-11-26 10:00:00', hrefs: [] },
          { text: 'https://www.sci-hub.mk', hrefs: ['https://www.sci-hub.mk'] },
          { text: 'http://sci-hub.mk', hrefs: ['http://sci-hub.mk'] },
          { text: 'https://sci-hub.mk', hrefs: ['https://sci-hub.mk'] },
        ],
      ],
    };
    const parsed = Mirrors.parseTableData(table);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].domain, 'sci-hub.mk');
    assert.equal(parsed[0].status, 'active');
  }],
  ['rejects javascript:, data:, http-only rows, and unrelated WWW Link hosts', () => {
    const table = {
      headers: ['Domain', 'SSL Secure', 'WWW Link', 'Status', 'Last Checked'],
      rows: [
        [
          { text: 'javascript:alert(1)', hrefs: ['javascript:alert(1)'] },
          { text: 'https://evil.com', hrefs: ['https://evil.com'] },
          { text: 'https://evil.com', hrefs: ['https://evil.com'] },
          { text: 'Available', hrefs: [] },
          { text: '2026-11-26 10:00:00', hrefs: [] },
        ],
        [
          { text: 'http://sci-hub.ee', hrefs: ['http://sci-hub.ee'] },
          { text: '-', hrefs: [] },
          { text: 'http://www.sci-hub.ee', hrefs: ['http://www.sci-hub.ee'] },
          { text: 'Available', hrefs: [] },
          { text: '2026-11-26 10:00:00', hrefs: [] },
        ],
        [
          { text: 'http://sci-hub.vg', hrefs: ['http://sci-hub.vg'] },
          { text: 'https://sci-hub.vg', hrefs: ['https://sci-hub.vg'] },
          { text: 'https://phishing.example.com', hrefs: ['https://phishing.example.com'] },
          { text: 'Available', hrefs: [] },
          { text: '2026-11-26 10:00:00', hrefs: [] },
        ],
      ],
    };
    const parsed = Mirrors.parseTableData(table);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].domain, 'sci-hub.vg');
    assert.equal(parsed[0].targetHost, 'sci-hub.vg');
  }],
  ['deduplicates by domain and treats Checking... as unknown', () => {
    const table = {
      headers: ['Domain', 'SSL Secure', 'WWW Link', 'Status', 'Last Checked'],
      rows: [
        [
          { text: 'sci-hub.st', hrefs: [] },
          { text: 'https://sci-hub.st', hrefs: ['https://sci-hub.st'] },
          { text: 'https://www.sci-hub.st', hrefs: ['https://www.sci-hub.st'] },
          { text: 'Checking...', hrefs: [] },
          { text: '-', hrefs: [] },
        ],
        [
          { text: 'http://sci-hub.st', hrefs: ['http://sci-hub.st'] },
          { text: 'https://sci-hub.st', hrefs: ['https://sci-hub.st'] },
          { text: 'https://www.sci-hub.st', hrefs: ['https://www.sci-hub.st'] },
          { text: 'Available', hrefs: [] },
          { text: '2026-11-26 19:48:31', hrefs: [] },
        ],
      ],
    };
    const parsed = Mirrors.parseTableData(table);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].status, 'active');
  }],
  ['ranks active -> sslSecure -> most recent Last Checked -> table order', () => {
    const ranked = Mirrors.rankMirrors([
      { domain: 'inactive.org', status: 'inactive', sslSecure: true, lastCheckedMs: 9999, tableOrder: 0 },
      { domain: 'older-active.org', status: 'active', sslSecure: true, lastCheckedMs: 1000, tableOrder: 1 },
      { domain: 'no-ssl-active.org', status: 'active', sslSecure: false, lastCheckedMs: 5000, tableOrder: 2 },
      { domain: 'newer-active.org', status: 'active', sslSecure: true, lastCheckedMs: 3000, tableOrder: 3 },
    ]);
    assert.deepEqual(
      ranked.map((m) => m.domain),
      ['newer-active.org', 'older-active.org', 'no-ssl-active.org', 'inactive.org']
    );
  }],
  ['HTML fallback extracts inline mirrors array from sci-hub.shop markup', () => {
    const html = `
      <script>
        const mirrors = [
          { domain: 'sci-hub.al', http: 'http://sci-hub.al', https: 'https://sci-hub.al', www: 'https://www.sci-hub.al' },
          { domain: 'sci-hub.mk', http: 'http://sci-hub.mk', https: 'https://sci-hub.mk', www: 'https://www.sci-hub.mk' }
        ];
      </script>
    `;
    const parsed = Mirrors.parseMirrorsFromHtmlFallback(html);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].targetHost, 'www.sci-hub.al');
  }],
  ['applyPreferredMirror puts selected mirror first and preserves auto fallback', () => {
    const sample = [
      { domain: 'sci-hub.al', targetHost: 'www.sci-hub.al', status: 'active', sslSecure: true, lastCheckedMs: 2000, tableOrder: 0 },
      { domain: 'sci-hub.mk', targetHost: 'www.sci-hub.mk', status: 'active', sslSecure: true, lastCheckedMs: 1000, tableOrder: 1 },
    ];
    const pinned = Mirrors.applyPreferredMirror(sample, 'sci-hub.mk');
    assert.equal(pinned.preferredFound, true);
    assert.equal(pinned.activeMirror.domain, 'sci-hub.mk');
    assert.deepEqual(pinned.mirrors.map((m) => m.domain), ['sci-hub.mk', 'sci-hub.al']);

    const autoRes = Mirrors.applyPreferredMirror(sample, 'auto');
    assert.equal(autoRes.preferredDomain, null);
    assert.equal(autoRes.activeMirror.domain, 'sci-hub.al');

    const missing = Mirrors.applyPreferredMirror(sample, 'nonexistent.org');
    assert.equal(missing.preferredFound, false);
    assert.equal(missing.activeMirror.domain, 'sci-hub.al');
  }],
];

let passed = 0;
for (const [name, fn] of cases) {
  try {
    fn();
    passed += 1;
    console.log(`PASS: ${name}`);
  } catch (err) {
    console.error(`FAIL: ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

console.log(`\n${passed}/${cases.length} mirror unit tests passed.`);
