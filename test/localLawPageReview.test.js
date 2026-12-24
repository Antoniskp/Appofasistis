'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { batchFromKey } = require('../src/localLaw/aiReviewUi');
const { createPageReview } = require('../src/localLaw/aiPageReview');
const { applyEdits, pageParts, reviewParagraphs } = require('../src/localLaw/reviewEdits');
const { createAutomation, needsRecheck } = require('../src/localLaw/aiAutomation');
const { assertCompleteSource, prepareReviewedLaw, automaticFinding } = require('../src/localLaw/aiImport');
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
  let imported;
  const store = {
    async sourceKinds() { return new Map(); }, async knownDocuments() { return []; },
    async stats() { return {}; }, async finishJob() {},
    async startJob(id, job) { assert.equal(job.collection, 'local_human_page_review'); },
    async saveGraphs([graph], kind, options) {
      imported = graph;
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
  return { viewer, batch, pages, source, store, pdf, imported: () => imported, scratch: () => scratch,
    auto: () => prepareReviewedLaw(scratch, batch, '4654', 'model-id', [], { hash }, { completeOnly: true }) };
}

test('paragraph checks survive unrelated edits, never approve a page and cannot hide a marked passage', async t => {
  const { viewer, batch, auto, pages } = fixture(t);
  for (const page of [1, 2]) fs.writeFileSync(path.join(pages, page + '.json'), '[]');
  const { token, paragraphs, parts } = await viewer.open(batch, '4654');
  const page = 1;
  const paragraph = paragraphs[0][0].id;
  assert.throws(() => viewer.decide({ token, page, paragraph, decision: 'matches' }), /Open the original/);
  await viewer.image(token, page);
  viewer.decide({ token, page, paragraph, decision: 'matches' });
  assert.throws(auto, /Resume the saved human review/);
  await assert.rejects(viewer.finish({ token, reviewed: true }), /every remaining page/);
  const edited = structuredClone(parts[0]);
  edited[0].text += '\n2. Κείμενο 😀\nσυνέχεια\n\nΤέλος.';
  const update = viewer.edit({ token, page, parts: edited });
  assert.equal(update.paragraphs.length, 3);
  assert.equal(update.checks[page][paragraph], 'matches');
  const second = update.paragraphs[1];
  assert.equal(edited[0].text.slice(second.start, second.end), '2. Κείμενο 😀\nσυνέχεια');
  viewer.decide({ token, page, paragraph: second.id, decision: 'correction' });
  assert.throws(() => viewer.decide({ token, page, decision: 'matches' }), /marked paragraphs/);
  const reopened = await viewer.open(batch, '4654');
  assert.deepEqual(reopened.checks[page], { [paragraph]: 'matches', [second.id]: 'correction' });
  await viewer.image(reopened.token, page);
  edited[0].text = edited[0].text.replace('Κείμενο', 'Διόρθωση');
  const result = viewer.edit({ token: reopened.token, page, parts: edited });
  assert.deepEqual(result.checks[page], { [paragraph]: 'matches' });
  assert.throws(() => viewer.decide({ token: reopened.token, page, paragraph: second.id, decision: 'matches' }), /Invalid paragraph/);
  viewer.decide({ token: reopened.token, page, decision: 'matches' });
  await assert.rejects(viewer.finish({ token: reopened.token, reviewed: true }), /every remaining page/);
});

test('duplicate passages and article continuations have independent page checks', () => {
  const part = { number: '1', label: '', title: '', text: '4. Α.\r\n5. Β.\r\n\r\nΓ.\n\nΓ.', join: '' };
  const items = reviewParagraphs([part, { ...part, number: 'annex' }]);
  assert.equal(new Set(items.map(item => item.id)).size, 8);
  assert.deepEqual(items.slice(0, 4).map(({ start, end }) => part.text.slice(start, end)), ['4. Α.', '5. Β.', 'Γ.', 'Γ.']);
});

test('diagram marks defer import until the page is checked and keep the original page linked', async t => {
  const { viewer, batch, pages, auto, imported } = fixture(t);
  for (const page of [1, 2]) fs.writeFileSync(path.join(pages, page + '.json'), '[]');
  const draft = await viewer.open(batch, '4654');
  await viewer.image(draft.token, 1);
  viewer.decide({ token: draft.token, page: 1, decision: 'matches' });
  viewer.decide({ token: draft.token, page: 2, decision: 'diagram' });
  assert.throws(auto, /Resume the saved human review/);
  const { token, decisions } = await viewer.open(batch, '4654');
  assert.equal(decisions[2], 'diagram');
  await assert.rejects(viewer.finish({ token, reviewed: true }), /every remaining page/);
  assert.throws(() => viewer.decide({ token, page: 2, decision: 'diagramChecked' }), /Open the original/);
  await viewer.image(token, 2);
  assert.throws(() => viewer.decide({ token, page: 2, decision: 'matches' }), /Invalid/);
  viewer.decide({ token, page: 2, decision: 'diagramChecked' });
  await viewer.finish({ token, reviewed: true });
  assert.deepEqual(imported().document.reviewed_diagram_pages, [2]);
  assert.equal(imported().units[1].text, draft.parts[1][0].text);
});

test('new findings reopen diagram and paragraph approvals while keeping review flags', async t => {
  const { viewer, batch, pages } = fixture(t);
  const { token, paragraphs } = await viewer.open(batch, '4654');
  await viewer.image(token, 1);
  viewer.decide({ token, page: 1, decision: 'diagram' });
  viewer.decide({ token, page: 1, decision: 'diagramChecked' });
  const paragraph = paragraphs[1][0].id;
  viewer.decide({ token, page: 2, paragraph, decision: 'correction' });
  fs.writeFileSync(path.join(pages, '1.json'), '[]');
  const reopened = await viewer.open(batch, '4654');
  assert.deepEqual(reopened.decisions, { 1: 'diagram' });
  assert.deepEqual(reopened.checks, { 2: { [paragraph]: 'correction' } });
  await viewer.image(reopened.token, 2);
  viewer.decide({ token: reopened.token, page: 2, paragraph, decision: 'pending' });
  const result = viewer.decide({ token: reopened.token, page: 2, decision: 'matches' });
  assert.equal(result.checks[2][paragraph], 'matches');
});

test('a checked diagram-only page can interrupt a manual article or annex without adding invented text', async t => {
  const { batch, store, pdf, imported } = fixture(t);
  const viewer = createPageReview({ store, render: async () => Buffer.from('image'),
    async readGazette(directory) {
      fs.mkdirSync(directory);
      fs.writeFileSync(path.join(directory, 'law-4654-2020.pdf'), pdf);
      return { title: 'Δοκιμή', page_count: 5, pdf_sha256: sha256(pdf), published_at: '2020-01-29', fek_number: '15' };
    } });
  t.after(() => viewer.close());
  const { token } = await viewer.open(batch, '4654', { manual: true });
  const article = { number: '1', label: 'Άρθρο 1', title: '', text: 'Α.', join: '' };
  const annex = { ...article, number: 'annex', label: 'Σχέδιο', text: 'Γ.' };
  const changes = { 1: [article], 3: [{ ...article, label: '', join: '\n', text: 'Β.' }, annex],
    5: [{ ...annex, label: '', join: '\n', text: 'Δ.' }] };
  for (let page = 1; page <= 5; page++) {
    await viewer.image(token, page);
    if (changes[page]) {
      viewer.edit({ token, page, parts: changes[page] });
      viewer.decide({ token, page, decision: 'matches' });
    } else {
      viewer.decide({ token, page, decision: 'diagram' });
      viewer.decide({ token, page, decision: 'diagramChecked' });
    }
  }
  assert.throws(() => applyEdits({ page_count: 5, sections: [] }, changes), /continuation/);
  await viewer.finish({ token, reviewed: true });
  assert.deepEqual(imported().document.reviewed_diagram_pages, [2, 4]);
  assert.equal(imported().units[0].text, 'Α.\nΒ.');
  assert.deepEqual(imported().units[0].source_pages, [1, 3]);
  assert.equal(imported().units.at(-1).text, 'Γ.\nΔ.');
  assert.deepEqual(imported().units.at(-1).source_pages, [3, 5]);
});

test('a human addition on a clean page survives reopening, blocks a retry and imports only after checking the change', async t => {
  const { viewer, batch, auto, pages, imported, source } = fixture(t);
  fs.writeFileSync(path.join(pages, '1.json'), '[]');
  const initial = await viewer.open(batch, '4654');
  const parts = structuredClone(initial.parts[0]);
  parts[0].text += '\n2. Κείμενο που έλειπε.';
  assert.throws(() => viewer.edit({ token: initial.token, page: 1, parts }), /Open the original/);
  for (const page of [1, 2]) {
    await viewer.image(initial.token, page);
    viewer.decide({ token: initial.token, page, decision: 'matches' });
  }
  assert.throws(() => viewer.edit({ token: initial.token, page: 1, parts: [] }), /cannot be removed/);
  viewer.edit({ token: initial.token, page: 1, parts });
  assert.throws(auto, /Marked for correction/);
  const { token, decisions, changes, parts: original } = await viewer.open(batch, '4654');
  assert.equal(decisions[1], 'pending');
  assert.equal(original[0][0].text, source.sections[0].text);
  assert.deepEqual(changes[1], parts);
  await assert.rejects(viewer.finish({ token, reviewed: true }), /each flagged page/);
  await viewer.image(token, 1);
  viewer.decide({ token, page: 1, decision: 'matches' });
  assert.throws(auto, /Marked for correction/);
  await viewer.finish({ token, reviewed: true });
  assert.equal(imported().units[0].text, parts[0].text);
  assert.equal(imported().document.text_provenance, 'official_gazette_transcription');
  assert.match(imported().document.source_text, /έλειπε/);
});

test('partial OCR stays a page-specific reference and flagged scans resume without approval', async t => {
  const { batch, store, pdf } = fixture(t);
  const viewer = createPageReview({ store, readGazette: async () => ({ page_count: 2, pdf_sha256: sha256(pdf) }) });
  t.after(() => viewer.close());
  fs.writeFileSync(path.join(batch.directory, '4654', 'ocr.txt'),
    'Unverified\n--- PDF page 1 ---\nΑρχή\n--- PDF page 2 ---\nΤέλος\n');
  const { token } = await viewer.open(batch, '4654', { manual: true });
  assert.deepEqual(await viewer.reference(token, 2), { text: 'Τέλος' });
  assert.deepEqual(await viewer.reference(token, 1), { text: 'Αρχή' });
  viewer.decide({ token, page: 1, decision: 'correction' });
  const reopened = await viewer.open(batch, '4654');
  assert.deepEqual(reopened.changes, {});
  assert.deepEqual(reopened.decisions, { 1: 'correction' });
  assert.throws(() => viewer.decide({ token: reopened.token, page: 1, decision: 'outside' }), /Open the original/);
});

test('manual transcription requires a verified identity, complete page decisions and an unchanged PDF', async t => {
  const { batch, store, pdf, imported } = fixture(t);
  let title;
  let file;
  const viewer = createPageReview({ store, render: async () => Buffer.from('image'),
    async readGazette(directory) {
      fs.mkdirSync(directory);
      file = path.join(directory, 'law-4654-2020.pdf');
      fs.writeFileSync(file, pdf);
      return { title, page_count: 2, pdf_sha256: sha256(pdf), published_at: '2020-01-29', fek_number: '15' };
    } });
  t.after(() => viewer.close());
  const draft = await viewer.open(batch, '4654', { manual: true });
  assert.equal(draft.canImport, false);
  await assert.rejects(viewer.finish({ token: draft.token, reviewed: true }), /unverified/);
  title = 'Δοκιμή';
  const { token } = await viewer.open(batch, '4654', { manual: true });
  await viewer.image(token, 1);
  assert.throws(() => viewer.decide({ token, page: 1, decision: 'matches' }), /Invalid/);
  const part = { number: '1', label: 'Άρθρο πρώτο', title: '', text: 'Περιεχόμενο.', join: '' };
  viewer.edit({ token, page: 1, parts: [part] });
  viewer.decide({ token, page: 1, decision: 'matches' });
  await assert.rejects(viewer.finish({ token, reviewed: true }), /each flagged page/);
  await viewer.image(token, 2);
  viewer.decide({ token, page: 2, decision: 'outside' });
  fs.appendFileSync(file, 'changed');
  await assert.rejects(viewer.finish({ token, reviewed: true }), /Gazette changed/);
  assert.equal(imported(), undefined);
  fs.writeFileSync(file, pdf);
  await viewer.finish({ token, reviewed: true });
  assert.equal(imported().units[0].text, part.text);
});

test('a correction keeps Greek titles, continuation whitespace and Unicode page offsets intact', () => {
  const source = { page_count: 3, sections: [{ number: '1', label: 'Άρθρο 1', title: 'Τίτλος',
    text: 'Τίτλος\nΑ.\n\nΒ.', source_pages: [1, 2], page_spans: [{ page: 1, start: 0, end: 9 }, { page: 2, start: 11, end: 13 }] }],
    annex: { label: 'Πίνακας', text: 'Γ.', source_page: 3, source_pages: [3] } };
  const parts = pageParts(source);
  parts[0][0].text += '😀';
  parts[1].push({ number: '2', label: 'Άρθρο 2', title: '', text: 'Δ.', join: '' });
  parts[2][0].text += 'Ε.';
  const edited = applyEdits(source, { 1: parts[0], 2: parts[1], 3: parts[2] });
  assert.equal(edited.sections[0].text, 'Τίτλος\nΑ.😀\n\nΒ.');
  assert.equal(edited.sections[0].page_spans[1].start, 12);
  assert.deepEqual(draftByPage(edited.sections, 3, edited.annex), ['Άρθρο 1\nΤίτλος\nΑ.😀', '[Continuation of article 1]\nΒ.\n\nΆρθρο 2\nΔ.', 'Γ.Ε.']);
  parts[1][1].number = '3';
  assert.throws(() => applyEdits(source, { 2: parts[1] }), /Expected article 2/);
});

test('an unexplained empty page needs review even when the model reported no findings', () => {
  assert.match(automaticFinding(['Α.', '', 'Β.'], [], () => []), /Page 2 needs source review/);
  assert.equal(automaticFinding(['Α.', ''], [], () => [], { closingPages: [2] }), undefined);
  assert.match(automaticFinding(['Πίνακας'], [], () => [], { imagePages: [1] }), /Page 1 needs source review. A large image/);
});

test('a footer can be removed without deleting the first page of its article', () => {
  const source = { page_count: 2, sections: [{ number: '1', label: 'Άρθρο 1', title: 'Έσοδα',
    text: 'Έσοδα\n\nΔιεύθυνση', source_pages: [1, 2], page_spans: [{ page: 1, start: 0, end: 5 }, { page: 2, start: 7, end: 16 }] }] };
  const parts = pageParts(source);
  assert.equal(parts[0][0].text, 'Έσοδα');
  parts[0][0].text += '\nΠίνακας';
  const edited = applyEdits(source, { 1: parts[0], 2: [] });
  assert.equal(edited.sections[0].text, 'Έσοδα\nΠίνακας');
  assert.deepEqual(edited.sections[0].source_pages, [1]);
});

test('updated findings invalidate approval without discarding corrections to the same draft', async t => {
  const { viewer, batch, pages } = fixture(t);
  const { token, parts } = await viewer.open(batch, '4654');
  await viewer.image(token, 1);
  const updated = [{ ...parts[0][0], text: 'Διόρθωση.' }];
  viewer.edit({ token, page: 1, parts: updated });
  viewer.decide({ token, page: 1, decision: 'matches' });
  fs.writeFileSync(path.join(pages, '1.json'), '[]');
  const reopened = await viewer.open(batch, '4654');
  assert.deepEqual(reopened.decisions, {});
  assert.deepEqual(reopened.changes[1], updated);
  await viewer.image(reopened.token, 1);
  assert.equal(viewer.edit({ token: reopened.token, page: 1, parts: parts[0] }).parts, null);
});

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

test('annex text is compared on its original pages and a disputed OCR page cannot pass silently', () => {
  const sections = [{ number: '1', label: 'Άρθρο 1', text: 'Α.', source_pages: [1] },
    { number: '2', label: 'Άρθρο 2', text: 'Β.', source_pages: [4] }];
  const annex = { label: 'ΠΑΡΑΡΤΗΜΑ', text: 'Α😀\n\nΒ.', source_page: 2, source_pages: [2, 3],
    page_spans: [{ page: 2, start: 0, end: 2 }, { page: 3, start: 4, end: 6 }] };
  const source = { page_count: 4, sections, annex, ocr_pages: [3], ocr_review_pages: [3] };
  const proof = { annexPages: [2, 3], ocrReviewPages: [3] };
  assertCompleteSource(source, proof);
  const pages = draftByPage(sections, 4, annex);
  assert.deepEqual(pages, ['Άρθρο 1\nΑ.', 'Α😀', 'Β.', 'Άρθρο 2\nΒ.']);
  assert.match(automaticFinding(pages, [], () => [], proof), /^Page 3 needs source review. OCR/);
  assert.throws(() => assertCompleteSource(source, {}), /full law text/);
  assert.throws(() => assertCompleteSource(source, { ...proof, ocrReviewPages: [] }), /evidence/);
  assert.throws(() => draftByPage(sections, 4, { ...annex, text: 'Α😀xxΒ.' }), /page_spans/);
});

test('verified annex reaches its own graph unit while the article numbers stay intact', t => {
  const { batch, source } = fixture(t);
  const directory = path.join(batch.directory, '4654');
  const output = path.join(directory, 'verified');
  const base = path.join(output, 'laws-2020', 'law-4654-2020');
  fs.mkdirSync(path.dirname(base), { recursive: true });
  source.page_count = 3;
  source.sections[1].source_pages = [3];
  source.sections[1].page_spans[0].page = 3;
  source.annex = { label: 'Κυρούμενο κείμενο', text: 'Συμφωνία.', source_pages: [2], source_page: 2,
    page_spans: [{ page: 2, start: 0, end: 9 }] };
  fs.writeFileSync(base + '.pdf', '%PDF-1.7 fixture');
  fs.writeFileSync(base + '.json', JSON.stringify(source));
  fs.writeFileSync(path.join(directory, 'law-4654-2020.draft.json'), JSON.stringify(makeDraft(source)));
  const proof = { hash: sha256(JSON.stringify(source)), annexPages: [2] };
  const pages = draftByPage(source.sections, 3, source.annex);
  const checks = path.join(directory, 'pages', reviewKey(proof.hash, source.sha256, pages, 'model-id', true));
  fs.mkdirSync(checks);
  for (const n of [1, 2, 3]) fs.writeFileSync(path.join(checks, n + '.json'), '[]');
  const graph = prepareReviewedLaw(output, batch, '4654', 'model-id', [], proof, { completeOnly: true });
  assert.equal(graph.units.filter(item => item.unit_type === 'article').length, 2);
  const annex = graph.units.find(item => item.id.endsWith(':body:annex'));
  assert.equal(annex.text, 'Συμφωνία.');
  assert.deepEqual(annex.source_pages, [2]);
});

test('large scans yield to the library queue and resume without double counting', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lawdb-ocr-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const batch = batchFromKey(root, '2020-1-2');
  fs.mkdirSync(batch.directory, { recursive: true });
  const old = { number: '1', year: batch.year, batchKey: batch.key, reason: 'The Gazette is a scan without a readable law text layer.', reviewVersion: 3 };
  for (const reason of [old.reason, 'The ratified text boundary needs manual source review.', 'The printed article sequence is ambiguous.']) {
    assert.ok(needsRecheck('law:1:2020', { ...old, reason }));
    assert.equal(needsRecheck('law:1:2020', { ...old, reason, reviewVersion: 4 }), /^The printed article sequence/.test(reason));
    assert.equal(needsRecheck('law:1:2020', { ...old, reason, reviewVersion: 5 }), false);
  }
  fs.writeFileSync(path.join(root, 'law-ai', 'automation.json'), JSON.stringify({ status: 'running', added: 0,
    flags: { 'law:1:2020': old }, remaining: [], build: { queue: [{ year: batch.year, number: '2' }], checked: 5, oldest: old, gaps: [] } }));
  const calls = [];
  const auto = createAutomation({ output: root, batchForLaw: () => batch, openBatch() {},
    async process({ number, pageBudget }) {
      assert.equal(pageBudget, 6);
      calls.push(number);
      if (calls.length === 1) throw new Error('OCR checkpoint saved. Continue from PDF page 7.');
      return true;
    } });
  assert.ok(auto.resume());
  for (let i = 0; i < 50 && auto.active; i++) await new Promise(setImmediate);
  assert.deepEqual(calls, ['1', '2', '1']);
  assert.equal(auto.snapshot().added, 2);
  assert.match(auto.snapshot().message, /7 checked/);
});

test('native page extraction upgrade retries version 4 sequence failures once, not unrelated flags', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lawdb-native-page-upgrade-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const batch = batchFromKey(root, '2020-1-5');
  fs.mkdirSync(batch.directory, { recursive: true });
  const sequence = 'The printed article sequence is ambiguous and needs manual source review.';
  const flag = (number, reason) => ({ number, year: batch.year, batchKey: batch.key, reason, reviewVersion: 4 });
  const checkpoint = 'OCR checkpoint saved. Continue from PDF page 7.';
  const flags = {
    'law:1:2020': flag('1', sequence),
    'law:2:2020': flag('2', 'The Gazette is a scan without a readable law text layer.'),
    'law:3:2020': flag('3', 'Page 1 needs source review.'),
    'law:4:2020': flag('4', 'The ratified text boundary needs manual source review.'),
    'law:5:2020': flag('5', 'The Gazette is a scan.'),
  };
  const work = number => ({ year: batch.year, number, key: batch.key });
  const filename = path.join(root, 'law-ai', 'automation.json');
  fs.writeFileSync(filename, JSON.stringify({ status: 'stopped', added: 0, flags, remaining: [],
    retries: ['law:1:2020', 'law:2:2020'],
    build: { queue: [work('2'), { ...work('5'), checkpoint }], checked: 5,
      oldest: work('1'), gaps: [], reviewVersion: 4 } }));
  const calls = [];
  const options = { output: root, batchForLaw: () => batch, openBatch() {},
    async process({ number, pageBudget }) {
      assert.equal(pageBudget, 6);
      calls.push(number);
      if (number === '1') throw new Error(sequence);
      return true;
    } };
  const auto = createAutomation(options);
  assert.ok(auto.resume());
  for (let i = 0; i < 50 && auto.active; i++) await new Promise(setImmediate);
  assert.equal(auto.active, false);
  assert.deepEqual(calls, ['1', '5']);
  const saved = JSON.parse(fs.readFileSync(filename, 'utf8'));
  assert.equal(saved.flags['law:1:2020'].reviewVersion, 5);
  assert.equal(needsRecheck('law:1:2020', saved.flags['law:1:2020']), false);
  for (const n of ['2', '3', '4']) {
    assert.deepEqual(saved.flags['law:' + n + ':2020'], flags['law:' + n + ':2020']);
    assert.equal(needsRecheck('law:' + n + ':2020', saved.flags['law:' + n + ':2020']), false);
  }
  assert.equal(saved.flags['law:5:2020'], undefined);
  assert.deepEqual(saved.retries, ['law:2:2020']);
  assert.equal(saved.added, 1);
  assert.match(saved.message, /7 checked/);
});
