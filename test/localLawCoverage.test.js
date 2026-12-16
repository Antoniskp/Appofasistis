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

test('a saved library pass shares turns, preserves OCR and retires overlapping retries exactly once', async t => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'lawdb-rotate-'));
  t.after(() => fs.rmSync(output, { recursive: true, force: true }));
  const batch = batchFromKey(output, '2024-3-10');
  const older = batchFromKey(output, '2024-1-2');
  const work = number => ({ year: batch.year, key: batch.key, number });
  const flags = {};
  for (const number of ['5', '6', '7', '8', '9', '10']) {
    flags[`law:${number}:2024`] = { batchKey: batch.key, number, year: batch.year, reason: 'The Gazette is a scan.' };
  }
  flags['law:8:2024'].reviewVersion = 4;
  const checkpoint = 'OCR checkpoint saved. Continue from PDF page 7.';
  const queue = ['6', '7', '8', '9', '10', '5', '3', '4', '3'].map(work);
  queue.push({ ...work('5'), checkpoint });
  fs.mkdirSync(batch.directory, { recursive: true });
  const filename = path.join(output, 'law-ai', 'automation.json');
  fs.writeFileSync(filename, JSON.stringify({
    status: 'running', batchKey: batch.key, remaining: ['3'], flags, added: 0,
    retries: ['law:6:2024', 'law:8:2024', 'law:9:2024'], retryOnly: true,
    build: { queue, gaps: [], oldest: work('3'), checked: 10, reviewVersion: 4 },
  }));
  const calls = [];
  let discovered = 0;
  const options = { output, openBatch() {}, batchForLaw: law => law.earlier ? older : batch,
    reviewSources: async () => new Map([['law:9:2024', 'source_text'], ['law:10:2024', 'source_excerpt']]),
    nextBatch: async current => {
      assert.equal(current.first, '3');
      discovered++;
      return older;
    },
    async process({ number, pageBudget }) {
      assert.equal(pageBudget, 6);
      calls.push(number);
      if (number === '6') throw new Error('Article needs review.');
      if (number === '5') throw new Error(checkpoint);
      if (number === '2' && calls.length === 5) throw new Error('fetch failed');
      return true;
    } };
  const resume = async () => {
    const auto = createAutomation(options);
    assert.ok(auto.resume());
    for (let i = 0; i < 50 && auto.active; i++) await new Promise(setImmediate);
    assert.equal(auto.active, false);
    return auto.snapshot();
  };
  const paused = await resume();
  assert.equal(paused.status, 'paused');
  assert.deepEqual(calls, ['1', '3', '6', '5', '2']);
  assert.equal(paused.build.checked, 14);
  assert.equal(paused.build.newLaws, 2);
  assert.equal(paused.build.rechecks, 1);
  assert.equal(paused.build.ocrPaused, 0);
  assert.equal(paused.flags.find(flag => flag.number === '5').reason, checkpoint);
  const done = await resume();
  assert.equal(discovered, 1);
  assert.deepEqual(calls, ['1', '3', '6', '5', '2', '2', '4', '7']);
  assert.equal(done.added, 5);
  assert.equal(done.remaining, 0);
  assert.equal(done.retriesRemaining, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(filename)).retries, ['law:8:2024']);
});

test('OCR checkpoints advance without counting a law twice or blocking new discoveries', async t => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'lawdb-checkpoints-'));
  t.after(() => fs.rmSync(output, { recursive: true, force: true }));
  const batch = batchFromKey(output, '2024-1-3');
  const calls = [];
  let page = 1;
  const auto = createAutomation({ output, openBatch() {}, batchForLaw: () => batch,
    nextBatch: async () => assert.fail('Already reached 1'),
    async process({ number }) {
      calls.push(number);
      if (number === '3' && page < 13) {
        page += 6;
        throw new Error(`OCR checkpoint saved. Continue from PDF page ${page}.`);
      }
      return true;
    } });
  assert.ok(auto.build(coveragePlan(new Map(), [batch], {}, new Set(), [], '2024')));
  for (let i = 0; i < 50 && auto.active; i++) await new Promise(setImmediate);
  assert.deepEqual(calls, ['3', '2', '3', '1', '3']);
  assert.equal(auto.snapshot().added, 3);
  assert.match(auto.snapshot().message, /3 checked/);
});

test('a filtered retry survives an outage and leaves the rest of a library pass resumable', async t => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'lawdb-selected-'));
  t.after(() => fs.rmSync(output, { recursive: true, force: true }));
  const batch = batchFromKey(output, '2024-1-3');
  const work = number => ({ year: batch.year, key: batch.key, number });
  const id = 'law:2:2024';
  fs.mkdirSync(batch.directory, { recursive: true });
  const filename = path.join(output, 'law-ai', 'automation.json');
  fs.writeFileSync(filename, JSON.stringify({
    status: 'stopped', remaining: [], added: 0,
    flags: { [id]: { year: batch.year, number: '2', batchKey: batch.key, reason: 'Unreadable', reviewVersion: 4 } },
    build: { queue: [work('3'), work('2'), work('1')], gaps: [], oldest: work('1'), checked: 5, reviewVersion: 4 },
  }));
  const calls = [];
  const options = { output, getBatch: () => batch, batchForLaw: () => batch, openBatch() {},
    async process({ number }) {
      calls.push(number);
      if (calls.length === 1) throw new Error('fetch failed');
      return true;
    } };
  async function finish(auto) {
    for (let i = 0; i < 50 && auto.active; i++) await new Promise(setImmediate);
    assert.equal(auto.active, false);
  }
  const auto = createAutomation(options);
  assert.ok(auto.retry([id, id]));
  await finish(auto);
  assert.equal(auto.snapshot().status, 'paused');
  const restarted = createAutomation(options);
  assert.equal(restarted.snapshot().retriesRemaining, 1);
  assert.ok(restarted.resume());
  await finish(restarted);
  assert.deepEqual(calls, ['2', '2']);
  assert.equal(restarted.snapshot().build.pending, 2);
  assert.equal(restarted.snapshot().build.checked, 6);
  assert.ok(restarted.resume());
  await finish(restarted);
  assert.deepEqual(calls, ['2', '2', '3', '1']);
});

test('coverage deduplicates all batches and separates partial, archived and untracked numbers', () => {
  const sources = new Map([['law:11:2024', 'source_text'], ['law:12:2024', 'source_excerpt'],
    ['law:13:2024', 'archival_scan'], ['law:1:1890', 'source_text'], ['law:17:2025', 'parliament_metadata']]);
  const batch = batchFromKey('output', '2024-11-15');
  const flags = { 'law:11:2024': {}, 'law:14:2024': {}, 'law:15:2024': {} };
  const plan = coveragePlan(sources, [batch, batch], flags, new Set(['law:14:2024']), [], '2025');
  assert.deepEqual(plan.coverage.years, [
    { year: '2025', tracked: 1, missing: 0, metadata: 1, limited: 0, text: 0, scans: 0 },
    { year: '2024', tracked: 5, missing: 2, metadata: 0, limited: 1, text: 1, scans: 1 },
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
