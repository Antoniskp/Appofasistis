'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { coveragePlan, discoverBuildLaw } = require('../src/localLaw/aiCoverage');
const { officialGazetteExists } = require('../src/localLaw/aiImport');
const { createAutomation } = require('../src/localLaw/aiAutomation');
const { batchFromKey } = require('../src/localLaw/aiReviewUi');

test('coverage deduplicates all batches and separates partial, archived and untracked numbers', () => {
  const sources = new Map([['law:11:2024', 'source_text'], ['law:12:2024', 'source_excerpt'],
    ['law:13:2024', 'archival_scan'], ['law:1:1890', 'source_text'], ['law:17:2025', 'parliament_metadata']]);
  const batch = batchFromKey('output', '2024-11-15');
  const flags = { 'law:11:2024': {}, 'law:14:2024': {}, 'law:15:2024': {} };
  const plan = coveragePlan(sources, [batch, batch], flags, new Set(['law:14:2024']), [], '2025');
  assert.deepEqual(plan.coverage.years, [
    { year: '2025', tracked: 1, missing: 1, limited: 0, text: 0, scans: 0 },
    { year: '2024', tracked: 5, missing: 2, limited: 1, text: 1, scans: 1 },
  ]);
  assert.equal(plan.coverage.unconfirmed, 1);
  assert.deepEqual(plan.resolved, ['law:11:2024']);
  assert.deepEqual(plan.build.queue.map(law => law.number), ['17', '14', '13']);
  assert.equal(plan.build.queue[1].key, batch.key);
});

test('discovery checks the next publication, rolls across years and leaves unconfirmed gaps out', async () => {
  const build = { latest: { number: '21', year: '2024' }, gaps: [{ number: 20, after: 18, year: '2025', minYear: '2024' }] };
  const exists = (y, n) => (y === '2025' && n === '22') || (y === '2024' && n === '19');
  const step = async () => Object.assign(build, await discoverBuildLaw(build, undefined, exists, '2025'));
  await step();
  assert.deepEqual(build.found, { year: '2025', number: '22' });
  delete build.found;
  await step();
  assert.equal(build.latest, null);
  await step();
  assert.equal(build.found, undefined);
  assert.equal(build.unconfirmed, 1);
  await step();
  assert.deepEqual(build.found, { year: '2024', number: '19' });
  assert.deepEqual(build.gaps, []);
});

test('official discovery requires matching identity and PDF, including on an HTTP 200 response', async t => {
  const page = n => new Response(`<h1>Νόμος ${n}/2026</h1><a href="https://api.et.gr/apiLAW/1/2026/5366/pdf">PDF</a>`,
    { headers: { 'content-type': 'text/html' } });
  const mock = t.mock.method(globalThis, 'fetch', async () => page('5365'));
  await assert.rejects(officialGazetteExists('2026', '5366'), { status: 502 });
  mock.mock.mockImplementation(async () => page('5366'));
  assert.equal(await officialGazetteExists('2026', '5366'), true);
});

test('a library pass resumes on the unfinished law after an outage and preserves an interrupted retry list', async t => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'lawdb-build-'));
  t.after(() => fs.rmSync(output, { recursive: true, force: true }));
  const batch = batchFromKey(output, '2024-1-3');
  const id = 'law:1:2024';
  fs.mkdirSync(batch.directory, { recursive: true });
  fs.writeFileSync(path.join(output, 'law-ai', 'automation.json'), JSON.stringify({
    status: 'stopped', batchKey: batch.key, remaining: ['2'], added: 0, retryOnly: true, retries: [id],
    flags: { [id]: { year: batch.year, number: '1', batchKey: batch.key, reason: 'Unclear article' } },
  }));
  const calls = [];
  const options = { output, batchForLaw: () => batch, openBatch() {}, getBatch: () => batch,
    nextBatch: async () => assert.fail('Reached law 1'), discover: async () => ({ latest: null }),
    async process({ number }) {
      calls.push(number);
      if (calls.length === 2) throw new Error('fetch failed');
      if (number === '2') throw new Error('Missing annex');
      return true;
    } };
  async function finish(auto) {
    for (let i = 0; i < 50 && auto.active; i++) await new Promise(setImmediate);
    assert.equal(auto.active, false);
  }
  const auto = createAutomation(options);
  const plan = coveragePlan(new Map(), [batch], { [id]: {} }, new Set(), [], '2024');
  assert.ok(auto.build(plan));
  assert.equal(auto.build(plan), false);
  await finish(auto);
  assert.equal(auto.snapshot().status, 'paused');
  assert.equal(auto.snapshot().build.pending, 1);
  assert.equal(auto.snapshot().flagged, 1);
  const restarted = createAutomation(options);
  assert.ok(restarted.resume());
  await finish(restarted);
  assert.deepEqual(calls, ['3', '2', '2']);
  assert.equal(restarted.snapshot().flagged, 2);
  assert.equal(restarted.snapshot().added, 1);
  assert.equal(restarted.snapshot().retriesRemaining, 1);
  assert.ok(restarted.resume());
  await finish(restarted);
  assert.equal(calls.at(-1), '1');
});
