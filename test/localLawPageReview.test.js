'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { batchFromKey } = require('../src/localLaw/aiReviewUi');
const { createPageReview } = require('../src/localLaw/aiPageReview');
const { createAutomation } = require('../src/localLaw/aiAutomation');
const { prepareReviewedLaw } = require('../src/localLaw/aiImport');
const { sha256 } = require('../src/localLaw/releases');
const { model, reviewKey, makeDraft, draftByPage } = require('../scripts/review-laws-local');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lawdb-review-test-'));
  const batch = batchFromKey(root, '2020-4654-4654');
  const directory = path.join(batch.directory, '4654');
  const pdf = Buffer.from('%PDF-1.7 fixture');
  const text = 'Η ισχύς αρχίζει από τη δημοσίευση.';
  const source = { number: '4654', year: '2020', title: 'Δοκιμή', published_at: '2020-01-29', fek_number: '15',
    sha256: sha256(pdf), page_count: 2, source_url: 'https://api.et.gr/apiLAW/1/2020/4654/pdf',
    sections: ['1', '2'].map(n => ({ number: n, label: 'Άρθρο ' + n, original_label: 'Άρθρο ' + n, title: null,
      source_pages: [Number(n)], text, page_spans: [{ page: Number(n), start: 0, end: text.length }] })) };
  const hash = sha256(JSON.stringify(source));
  const key = reviewKey(hash, source.sha256, draftByPage(source.sections, 2), 'model-id', true);
  const pages = path.join(directory, 'pages', key);
  fs.mkdirSync(pages, { recursive: true });
  fs.writeFileSync(path.join(directory, 'review.md'), 'Review');
  fs.writeFileSync(path.join(directory, 'law-4654-2020.draft.json'), JSON.stringify(makeDraft(source)));
  for (const page of [1, 2]) fs.writeFileSync(path.join(pages, page + '.json'), JSON.stringify([{ kind: 'text', detail: 'Check the number.' }]));
  t.mock.method(globalThis, 'fetch', async () => Response.json({ models: [{ name: model, digest: 'model-id' }] }));
  const store = {
    async sourceKinds() { return new Map(); }, async knownDocuments() { return []; },
    async stats() { return {}; }, async finishJob() {},
    async startJob(id, job) { assert.equal(job.collection, 'local_human_page_review'); },
    async saveGraphs([graph], kind, options) {
      assert.equal(kind, 'source_text');
      assert.ok(options.requireMissingSource && options.verifyLinks);
      return { verified: [{ id: graph.document.canonical_id }] };
    },
  };
  let scratch;
  const viewer = createPageReview({ store, render: async () => Buffer.from('page'),
    async prepare({ output }) {
      scratch = output;
      const base = path.join(output, 'laws-2020', 'law-4654-2020');
      fs.mkdirSync(path.dirname(base));
      fs.writeFileSync(base + '.pdf', pdf);
      fs.writeFileSync(base + '.json', JSON.stringify(source));
      return { hash: sha256(JSON.stringify(source)) };
    } });
  t.after(async () => { await viewer.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { viewer, batch, pages, source, scratch: () => scratch,
    auto: () => prepareReviewedLaw(scratch, batch, '4654', 'model-id', [], { hash }, { completeOnly: true }) };
}

test('reviewing pages persists decisions, blocks corrections, and requires explicit confirmation before import', async t => {
  const { viewer, batch, auto, scratch } = fixture(t);
  const initial = await viewer.open(batch, '4654');
  assert.deepEqual(initial.issues.map(i => i.page), [1, 2]);
  assert.throws(() => viewer.decide({ token: initial.token, page: 1, decision: 'matches' }), /Open the original/);
  await viewer.image(initial.token, 1);
  viewer.decide({ token: initial.token, page: 1, decision: 'matches' });
  await assert.rejects(viewer.finish({ token: initial.token, reviewed: true }), /each flagged page/);
  const { token, decisions } = await viewer.open(batch, '4654');
  assert.equal(decisions[1], 'matches');
  await assert.rejects(viewer.image(initial.token, 1), /expired/);
  await assert.rejects(viewer.image(token, 3), /Invalid page/);
  await viewer.image(token, 2);
  viewer.decide({ token, page: 2, decision: 'correction' });
  assert.throws(auto, /Marked for correction/);
  await assert.rejects(viewer.finish({ token, reviewed: true }), /each flagged page/);
  viewer.decide({ token, page: 2, decision: 'matches' });
  assert.throws(auto, /Page 1 needs source review/);
  await assert.rejects(viewer.finish({ token, reviewed: false }), /each flagged page/);
  assert.deepEqual(await viewer.finish({ token, reviewed: true }), [{ id: 'law:4654:2020' }]);
  assert.equal(fs.existsSync(scratch()), false);
});

test('new findings invalidate approvals and incomplete material cannot enter page review', async t => {
  const { viewer, batch, pages, source } = fixture(t);
  const { token } = await viewer.open(batch, '4654');
  for (const page of [1, 2]) {
    await viewer.image(token, page);
    viewer.decide({ token, page, decision: 'matches' });
  }
  fs.writeFileSync(path.join(pages, '1.json'), '[{"kind":"text","detail":"New issue."}]');
  await assert.rejects(viewer.finish({ token, reviewed: true }), /pages changed/);
  assert.deepEqual((await viewer.open(batch, '4654')).decisions, {});
  source.coverage_note = 'Missing pages';
  await assert.rejects(viewer.open(batch, '4654'), /full law text/);
});

test('upgrading a live build rechecks stale page flags once and preserves concurrent manual imports', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lawdb-upgrade-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const batch = batchFromKey(root, '2020-1-3');
  fs.mkdirSync(batch.directory, { recursive: true });
  const flag = number => ({ number, year: batch.year, batchKey: batch.key, reason: 'Page 1 needs source review.', reviewVersion: 2 });
  const flags = { 'law:1:2020': flag('1'), 'law:2:2020': flag('2'), 'law:3:2020': { ...flag('3'), reviewVersion: 3 } };
  fs.writeFileSync(path.join(root, 'law-ai', 'automation.json'), JSON.stringify({ status: 'running', added: 0, flags,
    remaining: [], build: { queue: [flag('2')], checked: 5, oldest: flag('1'), gaps: [] } }));
  const calls = [];
  const auto = createAutomation({ output: root, batchForLaw: () => batch, openBatch() {},
    async process({ number }) { calls.push(number); auto.clearFlags(['law:3:2020']); return true; } });
  assert.ok(auto.resume());
  for (let i = 0; i < 50 && auto.active; i++) await new Promise(setImmediate);
  assert.deepEqual(calls, ['1', '2']);
  assert.equal(auto.snapshot().flagged, 0);
});
