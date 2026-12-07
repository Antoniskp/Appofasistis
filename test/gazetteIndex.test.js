'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildGazetteIndex, gazetteIdentity } = require('../src/localLaw/gazetteIndex');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createGazetteCatalogue } = require('../src/localLaw/gazetteCatalogue');
const { inventories } = require('../config/gazette-catalogue.json');
const inventory = [{ year: 1833, series: 'Α', seriesCode: 1, issues: [1, 2, 4], sourceUrl: 'https://example.org/catalogue', verifiedAt: '2026-11-17' }];
const record = (id, issue = '1', { available = false, kind = 'source_text', units = 1 } = {}) => ({
  document: { canonical_id: id, title: id, type: id.startsWith('fek:') ? 'fek' : 'royal_decree',
    source: 'national_printing_office', source_url: 'https://example.org/gazette.pdf',
    fek_issue: 'Α', fek_number: issue, fek_year: '1833', text_kind: kind, category: 'Διοίκηση' },
  units, sources: [{ url: 'https://example.org/gazette.pdf', available }],
});

test('gazette identity normalizes series and requires a complete identity', () => {
  assert.equal(gazetteIdentity({ fek_issue: 'A΄', fek_number: '01', fek_year: '1833' }).id, 'fek:Α:1:1833');
  assert.equal(gazetteIdentity({ canonical_id: 'fek:Β:45:2020' }).series, 'Β');
  assert.equal(gazetteIdentity({ fek_issue: 'Α', fek_number: '2' }), null);
});

test('multiple acts and scan sharing one issue count once; metadata and excerpts do not imply saved PDFs', () => {
  const a = record('royal_decree:a:1833'); a.document.text_coverage = 'excerpt';
  const b = record('royal_decree:b:1833', '1', { available: true });
  const scan = record('fek:Α:1:1833', '1', { available: true, kind: 'archival_scan', units: 0 });
  const metadata = record('royal_decree:c:1833', '2', { kind: 'parliament_metadata' });
  const result = buildGazetteIndex([a, b, scan, metadata], inventory);
  assert.equal(result.summary.saved, 1);
  assert.equal(result.summary.registered, 2);
  assert.equal(result.summary.withText, 1);
  assert.equal(result.issues[0].documents.length, 2);
  assert.equal(result.issues[0].documentId, 'fek:Α:1:1833');
  assert.equal(result.issues[0].documents[0].excerpt, true);
  assert.deepEqual(result.years[0].missing, [2, 4]);
  assert.equal(result.years[0].complete, false);
});

test('completion uses the exact inventory, including gaps, and never infers an annual total from the largest issue', () => {
  let result = buildGazetteIndex([record('fek:Α:1:1833', '1', { available: true }), record('fek:Α:2:1833', '2', { available: true }), record('fek:Α:4:1833', '4', { available: true })], inventory);
  assert.equal(result.years[0].total, 3);
  assert.equal(result.years[0].complete, true);
  assert.equal(result.years[0].percent, 100);
  result = buildGazetteIndex([record('fek:Α:999:1833', '999', { available: true })], []);
  assert.equal(result.years[0].total, null);
  assert.equal(result.years[0].percent, null);
  assert.equal(result.years[0].complete, false);
});

test('non-gazette attachments and metadata units cannot inflate saved or text counts', () => {
  const a = record('royal_decree:a:1833', '1', { available: true, kind: 'parliament_metadata' });
  a.sources[0].url = 'https://example.org/committee-report.pdf';
  const result = buildGazetteIndex([a], inventory);
  assert.equal(result.summary.saved, 0);
  assert.equal(result.summary.withText, 0);
});

test('unexpected saved issues prevent a verified inventory from claiming completion', () => {
  const result = buildGazetteIndex([1,2,3,4].map(n => record('fek:Α:' + n + ':1833', String(n), { available: true })), inventory);
  assert.equal(result.years[0].complete, false);
  assert.deepEqual(result.years[0].unexpected, [3]);
});

test('a current-year snapshot is never called a completed year', () => {
  const result = buildGazetteIndex([1,2,4].map(n => record('fek:Α:' + n + ':1833', String(n), { available: true })), [{ ...inventory[0], openYear: true }]);
  assert.equal(result.years[0].percent, 100);
  assert.equal(result.years[0].complete, false);
  assert.equal(result.summary.catalogued, 3);
});

function officialInventory(year, issues, seriesCode = '1') {
  return new Response(JSON.stringify({ status: 'ok', data: JSON.stringify(issues.map(issue => ({
    search_DocumentNumber: String(issue), search_IssueGroupID: seriesCode, search_PrimaryLabel: `Α ${issue}/${year}`,
  }))) }));
}

test('open Gazette inventories refresh in the background and retain the last good results', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'gazette-catalogue-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const seed = inventories.find(inventory => inventory.openYear);
  const nextIssue = Math.max(...seed.issues) + 2;
  const updated = [...seed.issues, nextIssue];
  let time = Date.parse(`${seed.year}-12-08T10:00:00Z`);
  let queries = 0;
  let issues = updated;
  const options = { now: () => time, fetchImpl: async (url, request) => {
    queries++;
    assert.equal(url, 'https://searchetv99.azurewebsites.net/api/simplesearch');
    assert.equal(request.method, 'POST');
    const { selectYear, selectIssue } = JSON.parse(request.body);
    assert.deepEqual(selectIssue, ['1']);
    return officialInventory(Number(selectYear[0]), issues);
  } };
  const catalogue = createGazetteCatalogue(directory, options);
  const getYear = service => service.inventories().find(inventory => inventory.year === seed.year);
  const refresh = catalogue.refresh();
  assert.deepEqual(getYear(catalogue).issues, seed.issues);
  await Promise.all([refresh, catalogue.refresh()]);
  assert.equal(queries, 1);
  assert.deepEqual(getYear(catalogue).issues, updated);
  assert.equal(getYear(catalogue).verifiedAt, `${seed.year}-12-08`);
  assert.deepEqual(getYear(createGazetteCatalogue(directory, options)).issues, updated);
  await catalogue.refresh();
  assert.equal(queries, 1);

  time += 60 * 60 * 1000;
  issues = [nextIssue, nextIssue + 1];
  await catalogue.refresh();
  assert.deepEqual(getYear(catalogue).issues, updated);
  await catalogue.refresh();
  assert.equal(queries, 2);
  time += 5 * 60 * 1000;
  issues = [...updated, nextIssue + 1];
  await catalogue.refresh();
  assert.deepEqual(getYear(catalogue).issues, issues);
  assert.equal(queries, 3);
});

test('the first check in the new Athens calendar year follows the new year and verifies the previous one', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'gazette-catalogue-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const seed = inventories.find(inventory => inventory.openYear);
  const catalogue = createGazetteCatalogue(directory, {
    now: () => Date.parse(`${seed.year}-12-31T22:30:00Z`),
    fetchImpl: async (_url, request) => {
      const year = Number(JSON.parse(request.body).selectYear[0]);
      return officialInventory(year, year === seed.year ? seed.issues : [1]);
    },
  });
  await catalogue.refresh();
  const previous = catalogue.inventories().find(inventory => inventory.year === seed.year);
  const current = catalogue.inventories().find(inventory => inventory.year === seed.year + 1);
  assert.equal(previous.openYear, false);
  assert.equal(previous.verifiedAt, `${seed.year + 1}-01-01`);
  assert.equal(current.openYear, true);
  assert.deepEqual(current.issues, [1]);
});

test('newly represented historical years get a verified total in the tracked series', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'gazette-catalogue-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const seed = inventories.find(inventory => inventory.openYear);
  const pastYear = 1978;
  const queries = [];
  const options = {
    now: () => Date.parse(`${seed.year}-12-08T10:00:00Z`),
    fetchImpl: async (_url, request) => {
      const { selectYear, selectIssue } = JSON.parse(request.body);
      const year = Number(selectYear[0]);
      queries.push([year, selectIssue[0]]);
      return officialInventory(year, year === pastYear ? [1, 2, 4] : seed.issues);
    },
  };
  const catalogue = createGazetteCatalogue(directory, options);
  const records = [record(`fek:Α:2:${pastYear}`, '2', { available: true })];
  records[0].document.fek_year = pastYear;
  const groups = buildGazetteIndex(records, catalogue.inventories()).years;
  assert.equal(groups.find(group => group.year === pastYear).total, null);
  await catalogue.refresh([...groups, { year: pastYear, series: 'Β', total: null }]);
  assert.deepEqual(queries.sort((a, b) => a[0] - b[0]), [[pastYear, '1'], [seed.year, '1']]);

  const restored = createGazetteCatalogue(directory, options);
  const group = buildGazetteIndex(records, restored.inventories()).years.find(group => group.year === pastYear);
  assert.equal(group.total, 3);
  assert.equal(group.saved, 1);
  assert.deepEqual(group.missing, [1, 4]);
  assert.equal(group.openYear, false);
});
