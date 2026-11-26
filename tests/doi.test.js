/**
 * Unit tests for lib/doi.js (30+ cases, plain Node, no external test framework).
 * Run with: node tests/doi.test.js
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const loadedDoi = require('../lib/doi.js');
const Doi = loadedDoi && loadedDoi.cleanDoi ? loadedDoi : globalThis.SciHubDoi;

const cases = [
  ['basic standard DOI', () => {
    assert.equal(Doi.cleanDoi('10.1038/s41586-020-2649-2'), '10.1038/s41586-020-2649-2');
  }],
  ['mixed-case DOI preserved', () => {
    assert.equal(Doi.cleanDoi('10.1002/ANIE.202012345'), '10.1002/ANIE.202012345');
  }],
  ['4-digit and 9-digit registrants accepted', () => {
    assert.equal(Doi.cleanDoi('10.1000/182'), '10.1000/182');
    assert.equal(Doi.cleanDoi('10.123456789/abc.1'), '10.123456789/abc.1');
  }],
  ['rejects 3-digit or 10-digit registrants', () => {
    assert.equal(Doi.cleanDoi('10.123/abc'), null);
    assert.equal(Doi.cleanDoi('10.1234567890/abc'), null);
  }],
  ['strips trailing period in citation', () => {
    assert.equal(Doi.cleanDoi('doi:10.1016/j.cell.2020.01.001.'), '10.1016/j.cell.2020.01.001');
  }],
  ['strips uppercase DOI: prefix with whitespace', () => {
    assert.equal(Doi.cleanDoi('  DOI: 10.1126/science.abb4557  '), '10.1126/science.abb4557');
  }],
  ['strips https://doi.org/ prefix', () => {
    assert.equal(Doi.cleanDoi('https://doi.org/10.1038/s41586-020-2649-2'), '10.1038/s41586-020-2649-2');
  }],
  ['strips http://dx.doi.org/ prefix', () => {
    assert.equal(Doi.cleanDoi('http://dx.doi.org/10.1016/j.neuron.2019.05.001'), '10.1016/j.neuron.2019.05.001');
  }],
  ['strips trailing comma, semicolon, colon, exclamation, question mark', () => {
    assert.equal(Doi.cleanDoi('10.1000/xyz,'), '10.1000/xyz');
    assert.equal(Doi.cleanDoi('10.1000/xyz;'), '10.1000/xyz');
    assert.equal(Doi.cleanDoi('10.1000/xyz:'), '10.1000/xyz');
    assert.equal(Doi.cleanDoi('10.1000/xyz!'), '10.1000/xyz');
    assert.equal(Doi.cleanDoi('10.1000/xyz?'), '10.1000/xyz');
  }],
  ['strips trailing quotes and curly quotes', () => {
    assert.equal(Doi.cleanDoi('"10.1000/xyz."'), '10.1000/xyz');
    assert.equal(Doi.cleanDoi('\u201c10.1000/xyz\u201d'), '10.1000/xyz');
  }],
  ['strips unbalanced closing parentheses/brackets/braces', () => {
    assert.equal(Doi.cleanDoi('(10.1016/j.cell.2020.01.001).'), '10.1016/j.cell.2020.01.001');
    assert.equal(Doi.cleanDoi('[10.1016/j.cell.2020.01.001];'), '10.1016/j.cell.2020.01.001');
    assert.equal(Doi.cleanDoi('{10.1016/j.cell.2020.01.001}'), '10.1016/j.cell.2020.01.001');
  }],
  ['keeps balanced parentheses inside DOI', () => {
    assert.equal(Doi.cleanDoi('10.1000/foo(bar)'), '10.1000/foo(bar)');
    assert.equal(Doi.cleanDoi('10.1000/foo(bar))'), '10.1000/foo(bar)');
  }],
  ['handles Wiley SICI DOI with parentheses, angle brackets, colons, and semicolon', () => {
    const sici = '10.1002/(SICI)1097-4571(199806)49:8<693::AID-ASI4>3.0.CO;2-O';
    assert.equal(Doi.cleanDoi(sici), sici);
    assert.equal(Doi.extractDoiFromText(`See ${sici}.`), sici);
  }],
  ['handles DOI with internal semicolon', () => {
    assert.equal(Doi.extractDoiFromText('ID: 10.1000/abc;2.'), '10.1000/abc;2');
  }],
  ['decodes URL-encoded DOI characters (%2F, %28, %29, %3C, %3E)', () => {
    assert.equal(
      Doi.cleanDoi('10.1038%2Fs41586-020-2649-2'),
      '10.1038/s41586-020-2649-2'
    );
    assert.equal(
      Doi.cleanDoi('10.1002%2F%28SICI%291097-4571%28199806%2949%3A8%3C693%3A%3AAID-ASI4%3E3.0.CO%3B2-O'),
      '10.1002/(SICI)1097-4571(199806)49:8<693::AID-ASI4>3.0.CO;2-O'
    );
  }],
  ['handles malformed percent sequences without throwing', () => {
    assert.equal(Doi.cleanDoi('10.1000/100%ZZ'), '10.1000/100%ZZ');
  }],
  ['extracts DOI embedded in prose sentence', () => {
    assert.equal(
      Doi.extractDoiFromText('Published online (see doi:10.1038/nature12373, Fig. 2).'),
      '10.1038/nature12373'
    );
  }],
  ['does not swallow HTML tags after DOI in text', () => {
    assert.equal(
      Doi.extractDoiFromText('<span>10.1016/j.cell.2020.01.001</span>'),
      '10.1016/j.cell.2020.01.001'
    );
    assert.equal(
      Doi.extractDoiFromText('10.1000/abc<br>next'),
      '10.1000/abc'
    );
  }],
  ['extracts DOI from doi.org URL', () => {
    assert.equal(
      Doi.extractDoiFromUrl('https://doi.org/10.1038/s41586-020-2649-2'),
      '10.1038/s41586-020-2649-2'
    );
  }],
  ['extracts DOI from publisher path URL ignoring query string and fragment', () => {
    assert.equal(
      Doi.extractDoiFromUrl('https://www.science.org/doi/10.1126/science.abd1234?utm_source=rss#abstract'),
      '10.1126/science.abd1234'
    );
  }],
  ['extracts DOI from publisher URL with viewer tail segment (/abstract, /epdf)', () => {
    assert.equal(
      Doi.extractDoiFromUrl('https://onlinelibrary.wiley.com/doi/10.1002/asi.24567/abstract'),
      '10.1002/asi.24567'
    );
    assert.equal(
      Doi.extractDoiFromUrl('https://onlinelibrary.wiley.com/doi/epdf/10.1002/asi.24567'),
      '10.1002/asi.24567'
    );
  }],
  ['extracts DOI from query parameter (?id=10.1371/...)', () => {
    assert.equal(
      Doi.extractDoiFromUrl('https://journals.plos.org/plosone/article?id=10.1371/journal.pone.0123456'),
      '10.1371/journal.pone.0123456'
    );
  }],
  ['extracts DOI from PDF URL', () => {
    assert.equal(
      Doi.extractDoiFromUrl('https://journals.sagepub.com/doi/pdf/10.1177/0956797611417632'),
      '10.1177/0956797611417632'
    );
  }],
  ['rejects javascript: and data: URLs', () => {
    assert.equal(Doi.extractDoiFromUrl('javascript:alert("10.1000/abc")'), null);
    assert.equal(Doi.extractDoiFromUrl('data:text/plain,10.1000/abc'), null);
  }],
  ['rejects non-DOI strings (arXiv, empty, bare prefix)', () => {
    assert.equal(Doi.cleanDoi('arXiv:2301.00001'), null);
    assert.equal(Doi.cleanDoi('10.1000/'), null);
    assert.equal(Doi.cleanDoi('10.1000/...'), null);
    assert.equal(Doi.cleanDoi(''), null);
    assert.equal(Doi.cleanDoi(null), null);
  }],
  ['encodeDoiForUrlPath keeps slashes and parentheses and encodes unsafe chars', () => {
    assert.equal(
      Doi.encodeDoiForUrlPath('10.1002/(SICI)1097-4571(199806)49:8<693::AID-ASI4>3.0.CO;2-O'),
      '10.1002/(SICI)1097-4571(199806)49:8%3C693::AID-ASI4%3E3.0.CO;2-O'
    );
  }],
  ['encodeDoiForUrlPath encodes spaces, ?, # and avoids double-encoding %20', () => {
    assert.equal(Doi.encodeDoiForUrlPath('10.1000/foo bar?a#b'), '10.1000/foo%20bar%3Fa%23b');
    assert.equal(Doi.encodeDoiForUrlPath('10.1000/foo%20bar'), '10.1000/foo%20bar');
  }],
  ['truncateForMenu sanitizes newlines and truncates at 40 chars with ellipsis', () => {
    const longDoi = '10.1002/(SICI)1097-4571(199806)49:8<693::AID-ASI4>3.0.CO;2-O';
    const truncated = Doi.truncateForMenu(longDoi, 40);
    assert.equal(truncated.length, 40);
    assert.equal(truncated.endsWith('\u2026'), true);
    assert.equal(Doi.truncateForMenu('10.1000/abc\n\tdef', 40), '10.1000/abc def');
  }],
  ['pickBestBodyDoi prefers non-reference top DOIs over reference list DOIs', () => {
    const result = Doi.pickBestBodyDoi([
      { doi: '10.1000/ref1', inReferences: true, nearTop: false, index: 0 },
      { doi: '10.1000/ref2', inReferences: true, nearTop: false, index: 1 },
      { doi: '10.1038/main-paper', inReferences: false, nearTop: true, index: 2 },
      { doi: '10.1038/other-mention', inReferences: false, nearTop: false, index: 3 },
    ]);
    assert.equal(result.doi, '10.1038/main-paper');
    assert.equal(result.multipleFound, true);
    assert.equal(result.candidateCount, 2);
  }],
  ['pickBestBodyDoi falls back to references only if no non-reference DOI exists', () => {
    const result = Doi.pickBestBodyDoi([
      { doi: '10.1000/only-ref', inReferences: true, nearTop: false, index: 0 },
    ]);
    assert.equal(result.doi, '10.1000/only-ref');
    assert.equal(result.multipleFound, false);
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

console.log(`\n${passed}/${cases.length} DOI unit tests passed.`);
