'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');
const { batchFromKey, createAiReviewHandler, reviewState } = require('../src/localLaw/aiReviewUi');
const { automaticFinding, importReviewedBatch, nextLaws } = require('../src/localLaw/aiImport');
const { createAutomation } = require('../src/localLaw/aiAutomation');
const { redirectToLawApp } = require('../scripts/start-law-ai-ui');
const { downloadOfficialGazette } = require('../scripts/download-official-gazette');
const { model } = require('../scripts/review-laws-local');
const { sha256 } = require('../src/localLaw/releases');

test('verified OCR adds source text to a saved scan without requesting a model review', async t => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'lawdb-ai-ocr-'));
  t.after(() => fs.rmSync(output, { recursive: true, force: true }));
  const batch = batchFromKey(output, '1989-1851-1851');
  const directory = path.join(output, 'laws-1989');
  const pdf = Buffer.from('%PDF-1.7 OCR fixture');
  const pdfHash = sha256(pdf);
  const text = 'Η ισχύς αρχίζει από τη δημοσίευση.';
  const source = Buffer.from(JSON.stringify({ number: '1851', year: '1989', title: 'Νόμος 1851/1989',
    published_at: '1989-05-16', fek_number: '122', source_url: 'https://api.et.gr/apiLAW/1/1989/1851/pdf',
    sha256: pdfHash, page_count: 2, extraction_profile: 'scanned_gazette_ocr_v1', coverage: 'excerpt',
    coverage_note: 'Τα υπόλοιπα άρθρα παραμένουν στο πρωτότυπο ΦΕΚ.',
    sections: [{ number: '2', label: 'Άρθρο 2', original_label: 'Άρθρο 2', title: null, text,
      source_pages: [1], page_spans: [{ page: 1, start: 0, end: text.length }] }] }));
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, 'law-1851-1989.pdf'), pdf);
  fs.writeFileSync(path.join(directory, 'law-1851-1989.json'), source);
  const fetchMock = t.mock.method(globalThis, 'fetch', () => { throw new Error('No external call expected.'); });
  let graphSaved;
  const store = {
    dataDirectory: path.join(output, 'data'),
    async sourceKinds() { return new Map([['law:1851:1989', 'archival_scan']]); },
    async knownDocuments() { return []; },
    async stats() { assert.fail('A verified import should not recount the whole library.'); },
    async startJob() {},
    async finishJob(id, result) { assert.equal(result.verified[0].id, 'law:1851:1989'); },
    async saveGraphs([graph], kind, options) {
      assert.equal(kind, 'source_text');
      assert.equal(options.allowScanUpgrade, true);
      assert.equal(options.verifyLinks, true);
      graphSaved = graph;
      return { verified: [{ id: graph.document.canonical_id }] };
    },
  };
  await assert.rejects(importReviewedBatch({ output, batch, store, numbers: ['1851'],
    sourceProof: { hash: sha256(source), ocrPdfHash: pdfHash }, completeOnly: true }), /full law text/);
  assert.equal(graphSaved, undefined);

  const complete = JSON.parse(source);
  delete complete.coverage_note;
  complete.coverage = 'articles';
  complete.sections[0] = { ...complete.sections[0], number: '1', label: 'Άρθρο 1', original_label: 'Άρθρο 1' };
  const completeBytes = Buffer.from(JSON.stringify(complete));
  const staged = path.join(directory, 'law-1851-1989.json');
  fs.writeFileSync(staged, completeBytes);
  await importReviewedBatch({ output, batch, store, numbers: ['1851'],
    sourceProof: { hash: sha256(completeBytes), ocrPdfHash: pdfHash }, completeOnly: true });
  assert.equal(graphSaved.document.text_coverage, 'numbered_articles');
  assert.equal(graphSaved.attachments[0].url, complete.source_url);
  assert.equal(graphSaved.attachments[0].local_file, undefined);
  assert.equal(fs.existsSync(path.join(store.dataDirectory, 'files')), false);

  fs.writeFileSync(staged, source);
  await importReviewedBatch({ output, batch, store, numbers: ['1851'],
    sourceProof: { hash: sha256(source), ocrPdfHash: pdfHash } });
  assert.equal(fetchMock.mock.callCount(), 0);
  assert.equal(graphSaved.document.text_coverage, 'excerpt');
  assert.equal(graphSaved.units[0].text, text);
  assert.equal(graphSaved.attachments[0].local_file, undefined);
  assert.equal(fs.existsSync(path.join(store.dataDirectory, 'files')), false);
});

test('Local AI lists live findings before the worker writes the final report', t => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'lawdb-ai-'));
  t.after(() => fs.rmSync(output, { recursive: true, force: true }));
  const batch = { ...batchFromKey(output, '2024-5092-5093'), active: true, updated: 1 };
  const law = path.join(batch.directory, '5092');
  const cache = path.join(law, 'pages', 'a'.repeat(64));
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(batch.log, 'law-5092-2024: staged 63 articles across a 64-page original.\nlaw-5092-2024: PDF page 3/64, 1 findings.\n');
  fs.writeFileSync(batch.errors, "Syntax Error: No display font for 'ArialUnicode'\n");
  fs.writeFileSync(path.join(law, 'law-5092-2024.draft.json'), JSON.stringify({ title: 'Παραθαλάσσια δημόσια περιουσία', coverage_note: 'PDF-only pages 7–8.' }));
  fs.writeFileSync(path.join(cache, '3.json'), JSON.stringify([{ kind: 'text', detail: 'Compare the heading.' }]));

  const result = reviewState(output, batch);
  assert.equal(result.status, 'running');
  assert.equal(result.lastError, '');
  assert.equal(result.laws[0].checked, 1);
  assert.equal(result.laws[0].title, 'Παραθαλάσσια δημόσια περιουσία');
  assert.equal(result.laws[0].coverageNote, 'PDF-only pages 7–8.');
  assert.equal(result.laws[0].report, false);
  assert.equal(result.activity[0].page, 3);
  assert.equal(result.activity[0].findings[0].detail, 'Compare the heading.');
});

test('a partial batch reports individual preparation errors and a retry reports its current law', t => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'lawdb-ai-partial-'));
  t.after(() => fs.rmSync(output, { recursive: true, force: true }));
  const batch = { ...batchFromKey(output, '2023-5064-5065'), active: false, updated: 1 };
  fs.mkdirSync(batch.directory, { recursive: true });
  const previous = 'law-5065-2023: reviewing Gazette pages.\n';
  fs.writeFileSync(batch.log, previous);
  fs.writeFileSync(batch.errors, 'law-5064-2023: preparation needs attention. Article boundary is unclear.\nLaw 5065/2023: PDF checksum differs.\n');

  const partial = reviewState(output, batch);
  assert.equal(partial.status, 'needs_attention');
  assert.equal(partial.blocked, 2);
  assert.equal(partial.laws[0].preparationError, 'Article boundary is unclear.');
  assert.equal(partial.laws[1].preparationError, 'PDF checksum differs.');
  assert.equal(partial.lastError, '');

  fs.appendFileSync(batch.log, 'law-5064-2023: preparing official Gazette.\n');
  const retrying = reviewState(output, { ...batch, active: true, logStart: Buffer.byteLength(previous) });
  assert.equal(retrying.status, 'running');
  assert.equal(retrying.activeLaw, '5064');
  assert.equal(retrying.preparing, true);

  fs.appendFileSync(batch.log, 'law-5064-2023: downloaded 26% of the official Gazette.\n');
  const downloading = reviewState(output, { ...batch, active: true, logStart: Buffer.byteLength(previous) });
  assert.equal(downloading.downloadPercent, 26);
});

test('the Gazette progress endpoint reports active review checkpoints without querying Ollama or LawDB', { timeout: 5000 }, async t => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'lawdb-ai-progress-'));
  const currentLawStarted = Promise.withResolvers();
  const continueLaw = Promise.withResolvers();
  const store = { sourceKinds() { currentLawStarted.resolve(); return continueLaw.promise; } };
  const fetchOllama = t.mock.method(globalThis, 'fetch', async () => Response.json({ models: [{ name: model }] }));
  const handler = createAiReviewHandler({ output, store, basePath: '/laws/ai' });
  t.after(async () => {
    const stopped = handler.close();
    continueLaw.resolve(new Map());
    await stopped;
    fs.rmSync(output, { recursive: true, force: true });
  });
  const batch = batchFromKey(output, '2020-4712-4712');
  const cache = path.join(batch.directory, '4712', 'pages', 'a'.repeat(64));
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(batch.log, 'law-4712-2020: reviewing Gazette pages.\r\n');
  fs.writeFileSync(path.join(cache, '3.json'), '[]');

  async function request(url, input) {
    const req = Readable.from(input ? [Buffer.from(JSON.stringify(input))] : []);
    Object.assign(req, { url: '/laws/ai/api/' + url, method: input ? 'POST' : 'GET',
      headers: { host: 'localhost:3001', 'x-local-request': '1', 'content-type': 'application/json' } });
    const response = { writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); } };
    await handler(req, response);
    return response;
  }
  const progress = async () => {
    const response = await request('progress');
    assert.equal(response.status, 200);
    return response.body.progress;
  };
  assert.equal(await progress(), null);
  assert.equal((await request('automation/start', { key: batch.key })).status, 202);
  await currentLawStarted.promise;
  const law = { year: '2020', number: '4712' };
  assert.deepEqual(await progress(), { ...law, checked: 0, total: 0 });

  fs.appendFileSync(batch.log, 'law-4712-2020: downloaded 26% of the official Gazette.\r\n');
  assert.deepEqual(await progress(), { ...law, checked: 0, total: 0, downloadPercent: 26 });
  fs.appendFileSync(batch.log, 'law-4712-2020: identifying scanned Gazette.\r\n');
  assert.deepEqual(await progress(), { ...law, checked: 0, total: 0, readingScan: true });
  fs.appendFileSync(batch.log, 'law-4712-2020: OCR page 2/4.\r\n');
  assert.deepEqual(await progress(), { ...law, checked: 0, total: 0, readingScan: true, scanPage: 2, scanPages: 4 });
  fs.appendFileSync(batch.log, 'law-4712-2020: staged 5 articles across a 4-page original.\r\nlaw-4712-2020: reviewing Gazette pages.\r\n');
  assert.deepEqual(await progress(), { ...law, checked: 1, total: 4 });
  fs.writeFileSync(path.join(cache, '4.json'), '[]');
  assert.deepEqual(await progress(), { ...law, checked: 2, total: 4 });
  assert.equal(fetchOllama.mock.callCount(), 0);

  const stopped = handler.close();
  continueLaw.resolve(new Map());
  await stopped;
  assert.equal(await progress(), null);
});

test('local chat sends recent complete turns and uses bounded thinking only on request', async t => {
  const calls = [];
  const replies = [
    { message: { content: 'Απάντηση.' }, done_reason: 'stop' },
    { message: { content: 'Partial answer.', thinking: 'Internal reasoning.' }, done_reason: 'length' },
    { message: { content: '', thinking: 'Internal reasoning.' }, done_reason: 'length' },
    { message: { content: 'Answer in quick mode.' }, done_reason: 'stop' },
  ];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/api/version')) return Response.json({ version: 'test' });
    assert.ok(url.endsWith('/api/chat'));
    calls.push(JSON.parse(options.body));
    return Response.json(replies.shift());
  });
  const handler = createAiReviewHandler({ basePath: '/laws/ai' });
  const user = content => ({ role: 'user', content });
  const assistant = content => ({ role: 'assistant', content });
  const recent = [user('Θυμήσου τον αριθμό 316.'), assistant('Εντάξει.'), user('Ποιος είναι ο αριθμός;')];
  async function send(input) {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(input))]), {
      url: '/laws/ai/api/chat', method: 'POST',
      headers: { host: 'localhost:3001', 'x-local-request': '1', 'content-type': 'application/json' },
    });
    const res = { writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
    await handler(req, res);
    return res;
  }

  const quick = await send({ messages: [user('α'.repeat(2600)), assistant('β'.repeat(2600)), ...recent] });
  assert.equal(quick.status, 200);
  assert.deepEqual(quick.body, { content: 'Απάντηση.' });
  assert.equal(calls[0].think, false);
  assert.equal(calls[0].options.temperature, 0.7);
  assert.equal(calls[0].options.num_predict, 1200);
  assert.equal(calls[0].messages[0].role, 'system');
  assert.deepEqual(calls[0].messages.slice(1), recent);

  const latest = user('γ'.repeat(5000));
  const thinking = await send({ messages: [...recent.slice(0, 2), latest], think: true });
  assert.equal(thinking.status, 200);
  assert.deepEqual(thinking.body, { content: 'Partial answer.', truncated: true });
  assert.equal(calls[1].think, true);
  assert.equal(calls[1].options.num_predict, 2400);
  assert.equal(calls[1].options.num_ctx, calls[0].options.num_ctx);
  assert.deepEqual(calls[1].messages, [calls[0].messages[0], latest]);

  const fallback = await send({ messages: [latest], think: true });
  assert.equal(fallback.status, 200);
  assert.deepEqual(fallback.body, { content: 'Answer in quick mode.', thinkingLimited: true });
  assert.equal(calls[3].think, false);
  assert.deepEqual(calls[3].options, calls[0].options);
  assert.deepEqual(calls[3].messages, calls[2].messages);
  assert.equal((await send({ messages: [latest], think: 'high' })).status, 400);
  assert.equal(calls.length, 4);
});

test('a large Gazette is saved only after all official byte ranges arrive', async t => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'lawdb-ai-download-'));
  t.after(() => fs.rmSync(output, { recursive: true, force: true }));
  const source = Buffer.alloc(8 * 1024 * 1024 + 128, 'a');
  Buffer.from('%PDF-').copy(source);
  Buffer.from('final range').copy(source, source.length - 11);
  const file = path.join(output, 'gazette.pdf');
  const requests = t.mock.method(globalThis, 'fetch', async (_url, { headers }) => {
    const [, first, last] = /^bytes=(\d+)-(\d+)$/.exec(headers.range);
    const end = Math.min(Number(last), source.length - 1);
    return new Response(source.subarray(Number(first), end + 1), { status: 206,
      headers: { 'content-type': 'application/pdf', 'content-range': `bytes ${first}-${end}/${source.length}` } });
  });
  await downloadOfficialGazette('2023', '5048', file, (received, total) => {
    assert.ok(received <= total);
    assert.equal(fs.existsSync(file), false);
  });
  assert.equal(requests.mock.callCount(), 2);
  assert.deepEqual(fs.readFileSync(file), source);
});

test('the in-app Local AI link redirects to the directory URL for relative assets', async () => {
  const handler = createAiReviewHandler({ basePath: '/laws/ai' });
  const response = { writeHead(status, headers) { this.status = status; this.headers = headers; }, end() {} };
  await handler({ url: '/laws/ai?batch=2024-5092-5101', method: 'GET', headers: { host: 'localhost:3001' } }, response);
  assert.equal(response.status, 308);
  assert.equal(response.headers.location, '/laws/ai/?batch=2024-5092-5101');
});

test('old Local AI links forward to the integrated dashboard and keep their query', () => {
  const handler = redirectToLawApp(4123);
  const response = { writeHead(status, headers) { this.status = status; this.headers = headers; }, end() {} };
  handler({ url: '/?batch=2024-5092-5101', method: 'GET' }, response);
  assert.equal(response.status, 302);
  assert.equal(response.headers.location, 'http://127.0.0.1:4123/laws/ai/?batch=2024-5092-5101');
  handler({ url: '/api/file?year=2024&law=5093&kind=pdf', method: 'GET' }, response);
  assert.equal(response.headers.location, 'http://127.0.0.1:4123/laws/ai/api/file?year=2024&law=5093&kind=pdf');
  handler({ url: '/api/continue', method: 'POST' }, response);
  assert.equal(response.status, 405);
});

test('Local AI only accepts consecutive batches of up to ten laws', () => {
  assert.equal(batchFromKey('output', '2024-5092-5101').numbers.length, 10);
  for (const key of ['../2024-5092-5101', '2024-5092-5102', '2024-5101-5092']) {
    assert.throws(() => batchFromKey('output', key), { status: 400 });
  }
});

test('continuing from an existing batch skips imported and queued laws', async () => {
  const store = { sourceKinds: async () => new Map([['law:5090:2024', 'source_text'], ['law:5089:2024', 'archival_scan'], ['law:5091:2024', 'parliament_metadata']]) };
  const { year, numbers } = await nextLaws(store, '2024', '5092', { queued: [{ year: '2024', numbers: ['5088'] }], exists: async () => true });
  assert.equal(year, '2024');
  assert.deepEqual(numbers, ['5079', '5080', '5081', '5082', '5083', '5084', '5085', '5086', '5087', '5091']);
  assert.deepEqual(batchFromKey('output', '2024-5079-5091', numbers).numbers, numbers);
});

test('continuing across January uses the verified publication year', async () => {
  const store = { sourceKinds: async () => new Map([['law:5079:2023', 'source_text']]) };
  const queued = [{ year: '2024', numbers: ['5073'] }, { year: '2023', numbers: ['5078'] }];
  const exists = async (year, number) => year === '2023' && Number(number) < 5080;
  const result = await nextLaws(store, '2024', '5080', { queued, exists });
  assert.deepEqual(result, { year: '2023', numbers: ['5068', '5069', '5070', '5071', '5072', '5073', '5074', '5075', '5076', '5077'] });
});

test('continuing keeps January and December publications in separate batches', async () => {
  const store = { sourceKinds: async () => new Map() };
  const exists = async (year, number) => year === (Number(number) >= 5080 ? '2024' : '2023');
  assert.deepEqual(await nextLaws(store, '2024', '5082', { exists }), { year: '2024', numbers: ['5080', '5081'] });
});

test('continuing scans past a long stretch of saved laws without spending Gazette lookups on them', async () => {
  const queried = [];
  const store = { sourceKinds: async ids => new Map(ids.filter(id => {
    const [, number, year] = id.split(':');
    return Number(number) >= 4950 && year === (Number(number) >= 5050 ? '2024' : '2023');
  }).map(id => [id, 'source_text'])) };
  const exists = async (year, number) => {
    queried.push([year, number]);
    return year === '2023';
  };
  assert.deepEqual(await nextLaws(store, '2024', '5100', { exists }), {
    year: '2023', numbers: ['4940', '4941', '4942', '4943', '4944', '4945', '4946', '4947', '4948', '4949'],
  });
  assert.equal(queried.length, 10);
  assert.ok(queried.every(([year, number]) => year === '2023' && Number(number) < 4950));
});

test('continuing follows cached Gazettes across years and skips previously flagged laws without a network request', async () => {
  const store = { sourceKinds: async () => new Map([['law:4860:2021', 'source_text']]) };
  const queued = [{ year: '2020', numbers: ['4859'] }, { year: '2019', numbers: ['4858'] }];
  const cached = new Set(['law:4859:2020', 'law:4858:2019', 'law:4857:2019', 'law:4856:2019', 'law:4855:2019',
    'law:4854:2019', 'law:4853:2019', 'law:4852:2019', 'law:4851:2019', 'law:4850:2019', 'law:4849:2019', 'law:4848:2019']);
  const result = await nextLaws(store, '2022', '4861', { queued, hasLocalPdf: (year, number) => cached.has(`law:${number}:${year}`),
    exists: async () => assert.fail('Cached Gazettes should not require remote lookups'),
  });
  assert.deepEqual(result, { year: '2019', numbers: ['4848', '4849', '4850', '4851', '4852', '4853', '4854', '4855', '4856', '4857'] });
});

test('exhausting the Gazette lookup limit reports an incomplete search', async () => {
  const store = { sourceKinds: async () => new Map() };
  let lookups = 0;
  const exists = async () => { lookups++; return false; };
  await assert.rejects(nextLaws(store, '2024', '5100', { exists }), { message: /lookup limit/, status: 422 });
  assert.equal(lookups, 40);
  assert.deepEqual(await nextLaws(store, '2024', '1', { exists }), { year: undefined, numbers: [] });
});

test('automatic verification flags a finding and accepts only clean or PDF-only pages', () => {
  const checks = [[], [{ kind: 'coverage', detail: 'The annex remains in the PDF.' }], []];
  assert.equal(automaticFinding(['Article 1', '', 'Article 2'], [2], page => checks[page - 1]), undefined);
  assert.match(automaticFinding(['Article 1', '', 'Article 2'], [], page => checks[page - 1]), /Page 2/);
  checks[2].push({ kind: 'numbering', detail: 'A paragraph is missing.' });
  assert.match(automaticFinding(['Article 1', '', 'Article 2'], [2], page => checks[page - 1]), /Page 3/);
});

test('automatic verification clears exact missing-text false positives and documented printer pages', () => {
  const findings = [
    [{ kind: 'text', detail: "The draft is missing the phrase 'και έχει την ισχύ' found in the image." }],
    [{ kind: 'text', detail: 'The page contains information about the National Printing Office.' }],
  ];
  const page = 'Κυρώνεται και έχει\nτην ισχύ νόμου.';
  assert.equal(automaticFinding([page, ''], [], i => findings[i - 1], { publisherPages: [2] }), undefined);
  assert.match(automaticFinding([page, ''], [], i => findings[i - 1]), /Page 2/);
  assert.match(automaticFinding(['Κυρώνεται και αποκτά την ισχύ νόμου.', ''], [], i => findings[i - 1], { publisherPages: [2] }), /Page 1/);
});

test('automatic verification skips confirmed contents pages and preserves unresolved findings', () => {
  const findings = [
    [{ kind: 'text', detail: 'The image lists Article 1 but the page has no draft.' }],
    [{ kind: 'text', detail: 'The draft text for Article 1 is complete and matches the image content exactly.' }],
    [{ kind: 'text', detail: "The draft text for Article 2 is missing the introductory heading 'Τίτλος' which appears in the image." }],
  ];
  const options = { contentsPages: [1, 3] };
  const pages = ['', 'Άρθρο 1\nΣκοπός', 'Άρθρο 2\nΤίτλος\nΚείμενο'];
  const readPage = page => findings[page - 1];
  assert.equal(automaticFinding(pages, [], readPage, options), undefined);
  assert.match(automaticFinding(pages, [], readPage), /Page 1 needs source review/);
  findings[2].push({ kind: 'numbering', detail: 'Paragraph 3 is missing.' });
  assert.equal(automaticFinding(pages, [], readPage, options), 'Page 3 needs source review. Paragraph 3 is missing.');
});

test('a reported missing final colon still blocks import when the draft lacks it', () => {
  const readPage = () => [{ kind: 'text', detail: 'The draft text is missing the final colon (:) that appears at the end of the image text.' }];
  assert.equal(automaticFinding(['Άρθρο πρώτο\nΤο κείμενο έχει ως εξής:'], [], readPage), undefined);
  assert.match(automaticFinding(['Άρθρο πρώτο\nΤο κείμενο έχει ως εξής'], [], readPage), /Page 1 needs source review/);
});

test('a missing-phrase finding is checked against the named article on the same page', () => {
  const phrase = 'και τη χορήγηση των παροχών';
  const sections = [
    { number: '1', label: 'Άρθρο 1', text: phrase, source_pages: [1] },
    { number: '2', label: 'Άρθρο 2', text: `Κείμενο για ${phrase}`, source_pages: [2] },
  ];
  const finding = { kind: 'text', detail: `The draft text for Article 2 is missing the final phrase "${phrase}".` };
  assert.match(automaticFinding([phrase, phrase], [], page => page === 1 ? [finding] : [], { sections }), /Page 1/);
  assert.equal(automaticFinding([phrase, phrase], [], page => page === 2 ? [finding] : [], { sections }), undefined);
  finding.detail += ' Paragraph 3 is missing.';
  assert.match(automaticFinding([phrase, phrase], [], page => page === 2 ? [finding] : [], { sections }), /Page 2/);
});

test('a quoted missing clause in a lettered item clears only when the draft contains it', () => {
  const phrase = 'και την ασφάλεια της επικοινωνίας';
  const finding = { kind: 'text', detail: `The draft text for Article 2, item (γ) «ηλεκτρονικά μέσα» is missing the final clause «...${phrase}», which appears in the image.` };
  const readPage = () => [finding];
  assert.equal(automaticFinding([phrase], [], readPage), undefined);
  assert.match(automaticFinding(['και την προστασία της επικοινωνίας'], [], readPage), /Page 1/);
  finding.detail += ' Article 2 also omits a date.';
  assert.match(automaticFinding([phrase], [], readPage), /Page 1/);
});

test('text findings that report agreement or a contradicted typo do not block import', () => {
  const expected = 'Υπουργείο Οικονομίας και Ανάπτυξης';
  const wrong = 'Υπουργείο Οικονομικών και Ανάπτυξης';
  const agreement = { kind: 'text', detail: 'The draft text for Article 2, Paragraph 1, is identical to the image.' };
  const typo = { kind: 'text', detail: `The draft text contains a typo in the ministry line: '${expected}' is written as '${wrong}'. The image shows 'Οικονομίας', not 'Οικονομικών'.` };
  const readPage = () => [agreement, typo];
  assert.equal(automaticFinding([expected], [], readPage), undefined);
  assert.match(automaticFinding([wrong], [], readPage), /typo/);
  assert.match(automaticFinding([`${expected}\n${wrong}`], [], readPage), /typo/);
  const qualified = { ...agreement, detail: 'The draft text matches the image exactly, including paragraph 1 but missing paragraph 2.' };
  assert.match(automaticFinding([expected], [], () => [qualified]), /missing paragraph 2/);
});

test('a claimed missing publication order clears only when the Gazette confirms the exact sentence on that page', () => {
  const order = 'Παραγγέλλομε τη δημοσίευση του παρόντος στην Εφημερίδα της Κυβερνήσεως και την εκτέλεσή του ως νόμου του Κράτους.';
  const missing = quote => () => [{ kind: 'text', detail: `The draft text is missing the second paragraph of Article 2, which states: '${quote}'` }];
  const options = { publicationOrders: { 1: order.replace('Εφημερίδα της', 'Εφημερίδα\nτης') } };
  assert.equal(automaticFinding(['Άρθρο 2'], [], missing(order), options), undefined);
  assert.equal(automaticFinding(['Άρθρο 2'], [], missing(order.replace('Παραγγέλλομε τη δημοσίευση', 'Παραγγέλλουμε τη δημοσίευσή')), options), undefined);
  const shortened = order.replace('τη δημοσίευση του παρόντος', 'τη δημοσίευσή του');
  assert.equal(automaticFinding(['Άρθρο 2'], [], missing(shortened), options), undefined);
  assert.match(automaticFinding(['Άρθρο 2'], [], missing(shortened.replace('Κράτους', 'Δήμου')), options), /Page 1/);
  assert.match(automaticFinding(['Άρθρο 2'], [], missing(order)), /Page 1/);
  assert.match(automaticFinding(['Άρθρο 2'], [], missing(order.replace('Κράτους', 'Δήμου')), options), /Page 1/);
});

test('automatic review flags an individual law, then stops and resumes the same unfinished law', async t => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'lawdb-ai-auto-'));
  t.after(() => fs.rmSync(output, { recursive: true, force: true }));
  const first = batchFromKey(output, '2023-5064-5066');
  const second = batchFromKey(output, '2023-5062-5063');
  const calls = [];
  let stopping = true;
  let reached;
  const entered = new Promise(resolve => { reached = resolve; });
  const options = { output, openBatch() {}, getBatch: key => key === first.key ? first : second,
    nextBatch: async batch => batch.key === first.key ? second : null,
    async process({ number, signal }) {
      calls.push(number);
      if (number === '5064') throw new Error('Article boundary unclear.');
      if (number === '5066' && stopping) {
        reached();
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      }
      return true;
    },
  };
  const initial = createAutomation(options);
  initial.start(first);
  await entered;
  await initial.stop();
  assert.deepEqual(calls, ['5064', '5065', '5066']);
  assert.equal(initial.snapshot().status, 'stopped');
  assert.equal(initial.snapshot().added, 1);
  assert.equal(initial.flagsFor(first.key)[0].reason, 'Article boundary unclear.');

  stopping = false;
  const resumed = createAutomation(options);
  assert.equal(resumed.snapshot().remaining, 1);
  assert.equal(resumed.snapshot().resumable, true);
  assert.equal(resumed.resume(), true);
  for (let attempt = 0; resumed.active && attempt < 30; attempt++) await new Promise(setImmediate);
  assert.equal(resumed.snapshot().status, 'complete');
  assert.equal(resumed.snapshot().added, 4);
  assert.deepEqual(calls, ['5064', '5065', '5066', '5066', '5062', '5063']);
  options.process = async ({ number }) => { calls.push(number); return true; };
  const retrying = createAutomation(options);
  assert.equal(retrying.retry(['law:5064:2023'], false), true);
  for (let attempt = 0; retrying.active && attempt < 30; attempt++) await new Promise(setImmediate);
  assert.equal(retrying.snapshot().status, 'stopped');
  assert.equal(retrying.snapshot().flagged, 0);
  assert.equal(calls.at(-1), '5064');
});

test('a selected batch retries its flagged laws even after the last run exhausted the batch', async t => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'lawdb-ai-recheck-'));
  t.after(() => fs.rmSync(output, { recursive: true, force: true }));
  const batch = batchFromKey(output, '2020-4654-4654');
  const calls = [];
  const auto = createAutomation({ output, getBatch: () => batch, openBatch() {},
    nextBatch: async () => assert.fail('Unexpected discovery'),
    async process({ number }) {
      calls.push(number);
      if (calls.length === 1) throw new Error('Page 1 needs source review.');
      return true;
    },
  });
  for (let i = 0; i < 2; i++) {
    auto.start(batch, { singleBatch: true });
    for (let attempt = 0; auto.active && attempt < 30; attempt++) await new Promise(setImmediate);
    assert.equal(auto.snapshot().status, 'complete');
    assert.equal(auto.snapshot().flagged, 1 - i);
  }
  assert.deepEqual(calls, ['4654', '4654']);
  assert.equal(auto.snapshot().added, 1);
});

test('continuous review revisits legacy parser and page failures once before discovering earlier laws', async t => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'lawdb-ai-backlog-'));
  t.after(() => fs.rmSync(output, { recursive: true, force: true }));
  const batch = batchFromKey(output, '2016-4406-4408');
  const current = batchFromKey(output, '1988-1754-1754');
  fs.mkdirSync(batch.directory, { recursive: true });
  const flag = (number, reason) => ({ number, year: batch.year, batchKey: batch.key, reason });
  const flags = {
    'law:4406:2016': flag('4406', 'Page 1 has findings that need source review.'),
    'law:4407:2016': flag('4407', 'The printed law number, date, title, or Gazette issue could not be verified.'),
    'law:4408:2016': flag('4408', 'Article boundary unclear.'),
  };
  fs.writeFileSync(path.join(output, 'law-ai', 'automation.json'), JSON.stringify({
    status: 'stopped', batchKey: current.key, remaining: current.numbers, flags, added: 0,
  }));
  const calls = [];
  const auto = createAutomation({ output, getBatch: key => key === current.key ? current : batch, openBatch() {},
    nextBatch: async () => { calls.push('discover'); return null; },
    async process({ number }) {
      calls.push(number);
      if (number === '4407') throw new Error(flags['law:4407:2016'].reason);
      return number === '4406';
    },
  });
  assert.ok(auto.resume());
  for (let attempt = 0; auto.active && attempt < 30; attempt++) await new Promise(setImmediate);
  assert.equal(auto.snapshot().added, 1);
  assert.equal(auto.snapshot().flagged, 2);
  auto.start(current);
  for (let attempt = 0; auto.active && attempt < 30; attempt++) await new Promise(setImmediate);
  assert.deepEqual(calls, ['4406', '4407', '1754', 'discover', '1754', 'discover']);
});

test('resuming an interrupted flag retry keeps the original retry scope', async t => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'lawdb-ai-resume-'));
  t.after(() => fs.rmSync(output, { recursive: true, force: true }));
  const batch = batchFromKey(output, '2023-5064-5065');
  const id = 'law:5064:2023';
  fs.mkdirSync(batch.directory, { recursive: true });
  fs.writeFileSync(batch.log, '');
  fs.writeFileSync(path.join(output, 'law-ai', 'automation.json'), JSON.stringify({
    status: 'running', batchKey: batch.key, remaining: ['5065'], added: 0,
    current: { batchKey: batch.key, number: '5064', year: batch.year },
    flags: { [id]: { batchKey: batch.key, number: '5064', year: batch.year, reason: 'Check the heading.' } },
    retries: [id], retryOnly: true,
  }));
  const calls = [];
  const automation = createAutomation({ output, getBatch: () => batch, openBatch() {}, nextBatch: async () => null,
    async process({ number }) { calls.push(number); return true; },
  });
  const saved = automation.snapshot();
  assert.equal(saved.status, 'stopped');
  assert.equal(saved.current, null);
  assert.equal(saved.resumable, true);
  assert.equal(saved.retriesRemaining, 1);
  assert.equal(automation.resume(), true);
  for (let attempt = 0; automation.active && attempt < 30; attempt++) await new Promise(setImmediate);
  assert.deepEqual(calls, ['5064']);
  assert.equal(automation.snapshot().remaining, 1);
  assert.equal(automation.snapshot().flagged, 0);
});

test('automatic review waits for a live batch but skips a stale PID record', { timeout: 5000 }, async t => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'lawdb-ai-http-'));
  const reviewStarted = Promise.withResolvers();
  const continueReview = Promise.withResolvers();
  const store = { sourceKinds() { reviewStarted.resolve(); return continueReview.promise; } };
  const ollama = t.mock.method(globalThis, 'fetch', async () => Response.json({ models: [{ name: model }] }));
  const batch = batchFromKey(output, '2023-5064-5065');
  fs.mkdirSync(batch.directory, { recursive: true });
  fs.writeFileSync(batch.log, '');
  fs.writeFileSync(batch.run, JSON.stringify({ pid: process.pid, numbers: batch.numbers }));
  const handler = createAiReviewHandler({ output, store });
  t.after(async () => {
    const stopped = handler.close();
    continueReview.resolve(new Map());
    await stopped;
    fs.rmSync(output, { recursive: true, force: true });
  });
  const post = async (url, data) => {
    const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(data))]), {
      url, method: 'POST', headers: { host: '127.0.0.1:3001', 'content-type': 'application/json', 'x-local-request': '1' },
    });
    const response = { writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
    await handler(request, response);
    return response;
  };
  try {
    const started = await post('/api/automation/start', { key: batch.key });
    assert.equal(started.status, 202);
    assert.equal(started.body.status, 'running');
    assert.equal((await post('/api/automation/start', { key: batch.key })).status, 409);
    const stopped = await post('/api/automation/stop', {});
    assert.equal(stopped.status, 202);
    assert.equal(stopped.body.status, 'stopping');
  } finally { await handler.close(); }
  assert.equal(ollama.mock.callCount(), 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(output, 'law-ai', 'automation.json'))).status, 'stopped');
  assert.equal(JSON.parse(fs.readFileSync(batch.run)).pid, process.pid);

  const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
  fs.utimesSync(batch.run, old, old);
  assert.equal((await post('/api/automation/resume', {})).status, 202);
  await reviewStarted.promise;
  assert.equal(JSON.parse(fs.readFileSync(batch.run)).pid, undefined);
});

test('finding earlier laws sends previously reviewed drafts through automatic import', async t => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'lawdb-ai-continue-'));
  const alive = t.mock.method(globalThis, 'fetch', async url => {
    assert.match(url, /^http:\/\/127\.0\.0\.1:11434\/api\/(version|tags)$/);
    return Response.json({ version: 'test', models: [{ name: model }] });
  });
  const current = batchFromKey(output, '2023-5065-5065');
  const earlier = batchFromKey(output, '2023-5055-5064');
  fs.mkdirSync(current.directory, { recursive: true });
  fs.mkdirSync(path.join(output, 'laws-2023'));
  fs.writeFileSync(current.log, '');
  fs.writeFileSync(earlier.log, '');
  for (const number of earlier.numbers) fs.writeFileSync(path.join(output, 'laws-2023', `law-${number}-2023.pdf`), '');

  const attempts = [];
  const store = { async sourceKinds(ids) {
    if (ids.length !== 1) return new Map();
    attempts.push(ids[0]);
    return new Map([[ids[0], 'source_text']]);
  } };
  const handler = createAiReviewHandler({ output, store });
  t.after(async () => {
    await handler.close();
    fs.rmSync(output, { recursive: true, force: true });
  });
  const request = Object.assign(Readable.from([Buffer.from(JSON.stringify({ key: current.key }))]), {
    url: '/api/continue', method: 'POST', headers: { host: '127.0.0.1:3001', 'content-type': 'application/json', 'x-local-request': '1' },
  });
  const response = { writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
  await handler(request, response);
  assert.equal(response.status, 202);
  assert.equal(response.body.key, earlier.key);
  const filename = path.join(output, 'law-ai', 'automation.json');
  for (let attempt = 0; attempt < 30 && JSON.parse(fs.readFileSync(filename)).status === 'running'; attempt++) await new Promise(setImmediate);
  assert.equal(JSON.parse(fs.readFileSync(filename)).status, 'complete');
  assert.deepEqual(attempts, earlier.numbers.map(number => `law:${number}:2023`));
  assert.equal(alive.mock.callCount(), 0);
});

test('repeat polls omit unchanged lists but still show new checkpoints and refresh changed flags', async t => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'lawdb-ai-lists-'));
  const batch = batchFromKey(output, '2023-5064-5064');
  const directory = path.join(batch.directory, '5064');
  const pages = path.join(directory, 'pages', 'a'.repeat(64));
  fs.mkdirSync(pages, { recursive: true });
  fs.writeFileSync(batch.log, 'law-5064-2023: staged 2 articles across a 2-page original.\n');
  fs.writeFileSync(path.join(output, 'law-ai', 'automation.json'), JSON.stringify({
    status: 'stopped', remaining: [], flags: {
      'law:5064:2023': { number: '5064', year: '2023', batchKey: batch.key, reason: 'Page 1 needs source review.' },
    },
  }));
  t.mock.method(globalThis, 'fetch', async () => Response.json({ models: [] }));
  const handler = createAiReviewHandler({ output, store: { async sourceKinds() { return new Map(); } } });
  t.after(async () => { await handler.close(); fs.rmSync(output, { recursive: true, force: true }); });
  async function poll(lists) {
    const res = { writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
    await handler({ url: '/api/state' + (lists ? '?lists=' + lists : ''), method: 'GET', headers: { host: 'localhost' } }, res);
    assert.equal(res.status, 200);
    return res.body;
  }
  const initial = await poll();
  assert.equal(initial.catalog.length, 1);
  assert.equal(initial.automation.flags.length, 1);
  fs.writeFileSync(path.join(pages, '1.json'), '[]');
  const next = await poll(initial.lists);
  assert.equal(next.catalog, undefined);
  assert.equal(next.automation.flags, undefined);
  assert.equal(next.batch.laws[0].checked, 1);
  fs.writeFileSync(path.join(directory, 'law-5064-2023.draft.json'), '{"page_count":2}');
  const changed = await poll(initial.lists);
  assert.notEqual(changed.lists, initial.lists);
  assert.equal(changed.automation.flags[0].pageCount, 2);
});

test('the dashboard shows recent confirmed imports from outside the selected batch', async t => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'lawdb-ai-recent-'));
  t.after(() => fs.rmSync(output, { recursive: true, force: true }));
  t.mock.method(globalThis, 'fetch', async () => Response.json({ models: [{ name: model }] }));
  const selected = batchFromKey(output, '2023-5064-5065');
  const saved = batchFromKey(output, '2023-5062-5063');
  const savedId = 'law:5062:2023';
  fs.mkdirSync(selected.directory, { recursive: true });
  fs.writeFileSync(selected.log, '');
  fs.writeFileSync(saved.log, '');
  fs.writeFileSync(saved.receipt, JSON.stringify([{ id: savedId }, { id: 'law:5063:2023' }]));
  const handler = createAiReviewHandler({ output, store: { async sourceKinds(ids) {
    assert.deepEqual(new Set(ids), new Set([savedId, 'law:5063:2023', 'law:5064:2023', 'law:5065:2023']));
    return new Map([[savedId, 'source_text']]);
  } } });
  const response = { writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
  await handler({ url: `/api/state?batch=${selected.key}`, method: 'GET', headers: { host: 'localhost:3001' } }, response);
  assert.equal(response.status, 200);
  assert.equal(response.body.batch.key, selected.key);
  assert.deepEqual(response.body.recentlyAdded, [{ id: savedId, year: '2023', number: '5062' }]);
});
