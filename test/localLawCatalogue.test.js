'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const test = require('node:test');
const { officialLawRecord } = require('../scripts/prepare-law-gazette');
const { catalogueMissing } = require('../src/localLaw/aiCatalogue');
const { createAutomation } = require('../src/localLaw/aiAutomation');
const { coveragePlan } = require('../src/localLaw/aiCoverage');
const { batchFromKey } = require('../src/localLaw/aiReviewUi');

test('a law catalogue record requires exact official links, a unique issue and a real date', async t => {
  const rows = ['1', '2', '3', '3'].map(id => ({
    search_ID: id, search_IssueGroupID: '1', search_PrimaryLabel: 'Α 4/1987',
    search_DocumentNumber: '4', search_Pages: '8', search_IssueDate: id === '2' ? '02/30/1987 00:00:00' : '01/30/1987 00:00:00',
  }));
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.includes('simplesearch')) return Response.json({ status: 'ok', data: JSON.stringify(rows) });
    const n = url.split('/').at(-2);
    return new Response(`<h1>Νόμος ${n}/1987</h1><a href="https://search.et.gr/el/fek/?fekId=${n}">ΦΕΚ</a>
      <a href="https://api.et.gr/apiLAW/1/1987/${n === '4' ? '5' : n}/pdf">PDF</a>`, { headers: { 'content-type': 'text/html' } });
  });
  const record = await officialLawRecord('1987', '1');
  assert.equal(record.published_at, '1987-01-30');
  assert.equal(record.fek_number, '4');
  assert.equal(record.page_count, 8);
  await assert.rejects(officialLawRecord('1987', '2'), /publication date/);
  await assert.rejects(officialLawRecord('1987', '3'), /catalogue issue/);
  await assert.rejects(officialLawRecord('1987', '4'), /could not be matched/);
});

test('catalogue skips existing laws, duplicates and failed matches and keeps missing text queued', async () => {
  const controller = new AbortController();
  const sources = new Map([['law:1:1987', 'source_text'], ['law:2:1987', 'archival_scan']]);
  const calls = [];
  const written = [];
  let last;
  await catalogueMissing({
    store: { reviewSources: async () => sources, async saveGraphs([graph], kind, options) {
      assert.equal(kind, 'gazette_metadata');
      assert.ok(options.verifyLinks);
      assert.equal(graph.document.source_text, undefined);
      written.push(graph.document.canonical_id);
      sources.set(graph.document.canonical_id, kind);
      return { created: 1 };
    } },
    candidates: () => ['1', '2', '3', '3', '4'].map(number => ({ year: '1987', number })),
    signal: controller.signal, report: update => { last = update; },
    wait: async ms => { if (ms === 30000) controller.abort(); },
    lookup: async (year, number) => {
      calls.push(number);
      if (number === '4') throw new Error('Unconfirmed issue');
      return { year, number, published_at: '1987-02-01', fek_number: '5' };
    },
  });
  assert.deepEqual(calls, ['3', '4']);
  assert.deepEqual(written, ['law:3:1987']);
  assert.deepEqual(last, { added: 1, unresolved: 1, pending: 0 });
  const plan = coveragePlan(sources, [], {}, new Set(), [], '1987');
  assert.equal(plan.coverage.metadata, 1);
  assert.equal(plan.coverage.missing, 0);
  assert.deepEqual(plan.build.queue.map(law => law.number), ['3', '2']);
});

test('a temporary outage retries the same unfinished law without duplicating checks or catalogue workers', async t => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'lawdb-outage-'));
  t.after(() => fs.rmSync(output, { recursive: true, force: true }));
  const batch = batchFromKey(output, '1987-1-1');
  const waits = [];
  let started = 0;
  let stopped = 0;
  let attempts = 0;
  const auto = createAutomation({ output, batchForLaw: () => batch, openBatch() {},
    async catalogue({ signal }) {
      started++;
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      stopped++;
    },
    waitForNetwork: async ms => { waits.push(ms); },
    async process({ number }) {
      assert.equal(number, '1');
      if (++attempts < 3) throw new Error('fetch failed');
      return true;
    } });
  auto.build(coveragePlan(new Map(), [batch], {}, new Set(), [], '1987'));
  for (let i = 0; i < 50 && auto.active; i++) await new Promise(setImmediate);
  assert.equal(auto.active, false);
  assert.deepEqual(waits, [60000, 120000]);
  assert.equal(started, 1);
  assert.equal(stopped, 1);
  assert.equal(auto.snapshot().added, 1);
  assert.match(auto.snapshot().message, /1 checked/);
});
