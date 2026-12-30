'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const { once } = require('node:events');
const { LawStore, fold } = require('../src/localLaw/store');
const { lawTarget } = require('../src/localLaw/reading');
const { graphSettings } = require('../src/localLaw/runtime');
const { createLawApp, officialPdfUrl } = require('../src/localLaw/app');
const { archiveGazettePdf } = require('../src/localLaw/aiGazetteArchive');
const { catalogueGraph } = require('../src/localLaw/aiCatalogue');
const { sha256 } = require('../src/localLaw/releases');
const { buildGreekLawDocument } = require('../src/legal/document');
const { exportYear } = require('../scripts/publish-law-release');
const graphTest = process.env.NEO4J_TESTS === 'true' ? test : test.skip;

function graph(number = '100', text = 'Άρθρο 1\n1. Σύμφωνα με τον ν. 200/2020.', title = 'Προστασία περιβάλλοντος') {
  return buildGreekLawDocument({ document: { canonical_id: 'law:' + number + ':2020', type: 'law', law_number: number, law_year: '2020', title, source_url: 'https://www.hellenicparliament.gr/example.pdf', source_text: text }, text });
}

async function withStore(fn) {
  const settings = { ...graphSettings(), namespace: 'test-' + crypto.randomUUID() };
  const store = new LawStore(settings);
  try { await store.ready; await fn(store, settings); }
  finally {
    try { await store.write(tx => tx.run('MATCH (n:LegalEntity {namespace:$ns}) DETACH DELETE n')); }
    finally { await store.close(); }
  }
}

graphTest('Gazette metadata is searchable, cannot overwrite text, and upgrades in place', () => withStore(async store => {
  const record = catalogueGraph({ year: '2020', number: '100', fek_number: '3', published_at: '2020-01-03',
    page_count: 4, source_url: 'https://api.et.gr/apiLAW/1/2020/100/pdf', issue_url: 'https://search.et.gr/el/fek/?fekId=123' });
  const save = () => store.saveGraphs([record], 'gazette_metadata', { verifyLinks: true });
  assert.equal((await save()).created, 1);
  assert.equal((await save()).created, 0);
  const id = 'law:100:2020';
  assert.equal((await store.reviewSources()).get(id), 'gazette_metadata');
  assert.equal((await store.list({ q: '100/2020' })).items[0].canonical_id, id);
  const saved = await store.get(id);
  assert.equal(saved.attachments.length, 2);
  assert.equal(saved.units.length, 0);
  assert.equal(saved.sourceText, null);
  const counts = await store.cachedStats();
  assert.equal(counts.laws, 1);
  assert.equal(counts.lawsWithText, 0);
  assert.equal(counts.lawsMetadataOnly, 1);
  assert.equal(counts.metadataDocuments, 1);
  assert.equal((await store.gazetteIndex([])).collection[0].firstTextDay, undefined);
  await store.write(tx => tx.run("MATCH (v:TextVersion {namespace:$ns}) SET v.created_at='2020-01-01T00:00:00Z' REMOVE v.text_kind"));
  await store.saveGraphs([graph()], 'source_text', { requireMissingSource: true });
  await store.write(tx => tx.run("MATCH (v:TextVersion {namespace:$ns,text_kind:'source_text'}) SET v.created_at='2025-12-31T23:00:00Z' REMOVE v.text_kind"));
  const first = (await store.gazetteIndex([])).collection[0];
  assert.equal(first.firstTextDay, '2026-01-01');
  assert.deepEqual(Object.keys(first).sort(), ['firstTextDay', 'id', 'kind', 'title']);
  assert.deepEqual((await store.gazetteIndex([])).collection[0], first);
  assert.equal((await save()).created, 0);
  assert.equal((await store.get(id)).document.text_kind, 'source_text');
  assert.equal((await store.cachedStats()).lawsWithText, 1);
  assert.equal((await store.cachedStats()).lawsMetadataOnly, 0);
  assert.equal((await store.cachedStats()).laws, 1);
}));

graphTest('law counts and review planning agree on coverage limits, including older imports', () => withStore(async store => {
  const laws = ['101', '102', '103', '104'].map(n => graph(n));
  laws[0].document.text_coverage = 'excerpt';
  laws[1].document.coverage_note = 'Annex in PDF';
  laws[2].document.pdf_only_pages = [2];
  await store.saveGraphs(laws, 'source_text');
  await store.saveGraphs([graph('105', '')], 'archival_scan');
  await store.write(tx => tx.run('MATCH (d:LegalDocument {namespace:$ns}) REMOVE d.review_kind'));
  await store.backfillReviewKinds();
  const counts = await store.stats();
  assert.equal(counts.laws, 5);
  assert.equal(counts.lawsWithText, 4);
  assert.equal(counts.lawsWithLimits, 3);
  assert.equal(counts.lawsWithScan, 1);
  const sources = await store.reviewSources();
  assert.equal([...sources.values()].filter(kind => kind === 'source_excerpt').length, 3);
  await store.saveGraphs([graph('101')], 'source_text');
  assert.equal((await store.stats()).lawsWithLimits, 2);
}));

test('Greek search folding handles accents and final sigma', () => {
  assert.equal(fold('Προστασία περιβάλλοντος'), fold('ΠΡΟΣΤΑΣΙΑ ΠΕΡΙΒΑΛΛΟΝΤΟΣ'));
});

test('direct lookup recognizes full Greek citations and leaves free text alone', () => {
  for (const q of ['παρ. 1 του άρθρου 27 του ν. 4727/2020', 'Ν. 4727/2020 άρθρο 27 παρ. 1']) {
    assert.deepEqual(lawTarget(q), { id: 'law:4727:2020', number: '4727', year: '2020', article: '27', paragraph: '1' });
  }
  assert.equal(lawTarget('Άρθρο 27 4727/2020').article, '27');
  assert.equal(lawTarget('4727/2020').id, 'law:4727:2020');
  assert.equal(lawTarget('δαπάνες 4727/2020'), null);
});

graphTest('exact lookup wins over citations while snapshots, passages and marks stay scoped', async () => withStore(async store => {
  const first = graph('200', 'Άρθρο 1\n1. Αρχική διάταξη.');
  const second = graph('300', 'Άρθρο 1\n1. Σύμφωνα με το άρθρο 1 του ν. 200/2020.');
  assert.ok(second.references.length);
  second.references[0].relation_type = 'amends';
  await store.saveGraphs([first, second, graph('301', 'Άρθρο 1\n1. Αριθμός 200 και ημερομηνία 2020.')], 'source_text');
  const id = first.document.canonical_id;
  const listing = await store.list({ q: 'Άρθρο 1 ν. 200/2020' });
  assert.deepEqual(listing.items.map(x => x.canonical_id), [id, 'law:300:2020']);
  assert.match((await store.passages([id], 'αρχικη'))[0].excerpt, /Αρχική/);
  const unit = first.units[0].id;
  const marks = [{ unit, kind: 'highlight', label: 'Άρθρο 1', quote: 'Αρχική', start: 0, note: 'ιδιωτικοσχολιο' }];
  const note = { summary: '', notes: '', tags: [], revision: 0 };
  await assert.rejects(store.saveAnnotation(id, { ...note, marks: [{ ...marks[0], unit: 'other' }] }), { statusCode: 400 });
  const before = await store.cachedStats();
  await store.saveAnnotation(id, { ...note, marks });
  await store.saveAnnotation(id, { ...note, revision: 1 });
  assert.deepEqual((await store.get(id)).annotation.marks, marks);
  assert.equal((await store.bookmarks())[0].unit, unit);
  assert.equal((await store.list({ q: 'ιδιωτικοσχολιο' })).total, 1);
  assert.equal((await store.list({ q: 'ιδιωτικοσχολιο', sourceOnly: true })).total, 0);
  assert.deepEqual((await store.get(id, { sourceOnly: true })).annotation.marks, []);
  await store.saveGraphs([graph('200','Άρθρο 1\n1. Νέα διάταξη.'), graph('400')], 'source_text');
  assert.equal((await store.cachedStats()).documents, before.documents + 1);
  const { events, versions } = await store.history(id);
  assert.equal(versions.length, 2);
  assert.equal(events[0].status, 'unreviewed');
  assert.equal(events[0].id, 'law:300:2020');
  assert.match((await store.savedText(id, versions[1].id, unit)).text, /Αρχική/);
  await assert.rejects(store.savedText('law:300:2020', versions[1].id), { statusCode: 404 });
}));

graphTest('verified insertion rejects a missing paragraph link and rolls back the law', async () => withStore(async store => {
  const invalid = graph();
  const paragraph = invalid.units.find(unit => unit.parent_id);
  paragraph.parent_id = 'law:100:2020:article:999';
  await assert.rejects(store.saveGraphs([invalid], 'source_text', { verifyLinks: true }), /did not preserve all source or graph links/);
  assert.equal(await store.get(invalid.document.canonical_id), null);
  const valid = graph();
  const result = await store.saveGraphs([valid, graph('200', 'Άρθρο 1\nΚείμενο.')], 'source_text', { verifyLinks: true });
  assert.equal(result.verified[0].paragraphs, 1);
  assert.equal(result.verified[0].resolved, 1);
}));

graphTest('previously imported text exposes newly recognized citations with live local availability', async () => withStore(async store => {
  const source = graph('100', 'Άρθρο 1\n[Άρθρα 4 και 5 της Οδηγίας (ΕΕ) 2024/1233]');
  source.references = [];
  const target = buildGreekLawDocument({ document: { canonical_id: 'eu_directive:1233:2024', type: 'eu_directive',
    title: 'Οδηγία (ΕΕ) 2024/1233', source_url: 'https://eur-lex.europa.eu/eli/dir/2024/1233/oj/ell' },
  text: 'Άρθρο 4\nΕνιαία διαδικασία υποβολής αίτησης.' });
  await store.saveGraphs([source, target], 'source_text');
  const { references } = await store.get(source.document.canonical_id);
  assert.deepEqual(references.map(ref => [ref.raw_text, ref.resolved, ref.target_resolved]), [
    ['4', true, true], ['5', true, false], ['Οδηγίας (ΕΕ) 2024/1233', true, true],
  ]);
}));

graphTest('Neo4j searches Greek accents, legal numbers, and saved notes', async () => withStore(async store => {
  await store.saveGraphs([graph()]);
  assert.equal((await store.list({ q: 'ΠΡΟΣΤΑΣΙΑ ΠΕΡΙΒΑΛΛΟΝΤΟΣ' })).total, 1);
  assert.equal((await store.list({ q: '100/2020' })).total, 1);
  assert.equal((await store.list({ q: '" OR *' })).total, 0);
  assert.equal((await store.list({ q: "'; DROP TABLE documents;--" })).total, 0);
  await store.saveAnnotation('law:100:2020', { summary: 'Δημοτικές συμβάσεις', notes: 'Σημείωση', tags: ['προμήθειες'], revision: 0 });
  assert.equal((await store.list({ q: 'προμηθειες' })).total, 1);
  assert.equal((await store.list({ q: 'προμηθειες', sourceOnly: true })).total, 0);
  assert.equal((await store.list({ q: 'ΠΡΟΣΤΑΣΙΑ ΠΕΡΙΒΑΛΛΟΝΤΟΣ', sourceOnly: true })).total, 1);
}));

graphTest('topic filters combine with Greek search and preserve unfiltered documents', async () => withStore(async store => {
  const privacy = graph('4624', 'Άρθρο 1\n1. Επεξεργασία δεδομένων.', 'Νόμος δεδομένων');
  privacy.document.canonical_id = 'law:4624:2019';
  await store.saveGraphs([privacy, graph()]);
  assert.equal((await store.list({ category: 'Ιδιωτικότητα' })).total, 1);
  assert.equal((await store.list({ category: 'Ιδιωτικότητα', q: 'προσωπικα' })).total, 1);
  assert.equal((await store.list({ category: 'Καταναλωτής' })).total, 0);
  assert.equal((await store.list({ category: 'unknown' })).total, 0);
  assert.equal((await store.list()).total, 2);
}));

graphTest('reimport preserves source text and notes and deduplicates graph identities', async () => withStore(async store => {
  await store.saveGraphs([graph()], 'source_text');
  await store.saveAnnotation('law:100:2020', { summary: 'Περίληψη', notes: 'Κράτησέ με', tags: [], revision: 0 });
  const refreshed = graph('100', 'Μόνο μεταδεδομένα', 'Ενημερωμένος τίτλος');
  refreshed.document.source_url = 'https://www.hellenicparliament.gr/api.ashx';
  assert.deepEqual(await store.saveGraphs([refreshed]), { created: 0, updated: 1, total: 1 });
  const doc = await store.get('law:100:2020');
  assert.equal(doc.document.title, 'Ενημερωμένος τίτλος');
  assert.equal(doc.document.source_url, 'https://www.hellenicparliament.gr/example.pdf');
  assert.equal(doc.document.text_kind, 'source_text');
  assert.match(doc.sourceText, /Σύμφωνα/);
  assert.equal(doc.annotation.notes, 'Κράτησέ με');
  assert.equal(doc.references.length, 1);
  assert.equal((await store.stats()).documents, 1);
}));

graphTest('graph placeholders resolve later and support incoming and multi-hop links', async () => withStore(async store => {
  await store.saveGraphs([graph()]);
  assert.equal((await store.get('law:100:2020')).references[0].resolved, false);
  await store.saveGraphs([graph('200', 'Άρθρο 1\n1. Σύμφωνα με τον ν. 300/2020.')]);
  await store.saveGraphs([graph('300', 'Άρθρο 1\n1. Κείμενο αναφοράς.')]);
  assert.equal((await store.get('law:100:2020')).references[0].resolved, true);
  assert.equal((await store.get('law:200:2020')).incoming[0].id, 'law:100:2020');
  const connected = await store.connections('law:100:2020', 4);
  assert.ok(connected.some(doc => doc.id === 'law:300:2020' && doc.distance === 4));
  assert.equal((await store.stats()).documents, 3);
}));

graphTest('contribution imports fill metadata-only records and reject concurrent source replacements', async () => withStore(async store => {
  const original = graph();
  await store.saveGraphs([original]);
  await store.saveAnnotation(original.document.canonical_id, { summary: 'Keep this note', notes: '', tags: [], revision: 0 });
  const candidates = [graph('100', 'Άρθρο 1\n1. Πρώτο κείμενο.'), graph('100', 'Άρθρο 1\n1. Δεύτερο κείμενο.')];
  const file = 'a'.repeat(64) + '.pdf';
  for (const candidate of candidates) candidate.attachments = [{ url: 'https://api.et.gr/apiFEK/1/2020/1/pdf', local_file: file }];

  const results = await Promise.allSettled(candidates.map(candidate => store.saveGraphs([candidate], 'source_text', { requireMissingSource: true })));
  const winner = results.findIndex(result => result.status === 'fulfilled');
  assert.notEqual(winner, -1);
  assert.equal(results[1 - winner].reason?.statusCode, 409);
  const saved = await store.get(original.document.canonical_id);
  assert.equal(saved.sourceText, candidates[winner].document.source_text);
  assert.equal(saved.annotation.summary, 'Keep this note');
  assert.equal(saved.attachments.find(attachment => attachment.url === candidates[winner].attachments[0].url).local_file, file);
}));

graphTest('public release export and updates preserve local notes and independently edited laws', async () => withStore(async store => {
  const makePublic = (number, text) => {
    const result = graph(number, 'Άρθρο 1\n1. ' + text);
    Object.assign(result.document, { source_url: 'https://api.et.gr/apiFEK/1/2020/1/pdf', text_provenance: 'official_gazette_pdf_extraction' });
    return result;
  };
  const local = makePublic('100', 'Τοπικό κείμενο.');
  const first = makePublic('101', 'Πρώτη έκδοση.');
  const options = { release: { publisher: 'publisher', year: '2020', revision: 1 } };
  await store.saveGraphs([local, graph('102')], 'source_text');
  assert.deepEqual(await store.saveGraphs([makePublic('100', 'Δημοσιευμένο κείμενο.'), first], 'source_text', options),
    { created: 1, updated: 0, skipped: 1, total: 2 });
  await store.saveAnnotation(first.document.canonical_id, { summary: 'Personal note', notes: '', tags: [], revision: 0 });
  const exported = await exportYear(store, '2020');
  assert.deepEqual(exported.map(item => item.document.canonical_id), ['law:100:2020', 'law:101:2020']);
  assert.ok(!JSON.stringify(exported).includes('Personal note'));
  const edited = makePublic('101', 'Τοπική διόρθωση.');
  const second = makePublic('101', 'Δεύτερη έκδοση.');
  const third = makePublic('101', 'Τρίτη έκδοση.');
  await store.saveGraphs([second], 'source_text', { release: { ...options.release, revision: 2 } });
  assert.equal((await store.get(first.document.canonical_id)).sourceText, second.document.source_text);
  await store.saveGraphs([edited], 'source_text');
  await store.saveGraphs([third], 'source_text', { release: { ...options.release, revision: 3 } });
  await store.saveGraphs([first], 'source_text', options);
  const saved = await store.get(first.document.canonical_id);
  assert.equal(saved.sourceText, edited.document.source_text);
  assert.equal(saved.annotation.summary, 'Personal note');
  assert.deepEqual(await store.releaseRevisions('publisher'), { '2020': 3 });
}));

graphTest('failed batches roll back and concurrent stale notes cannot overwrite edits', async () => withStore(async store => {
  await assert.rejects(store.saveGraphs([graph(), { document: {} }]));
  assert.equal((await store.stats()).documents, 0);
  await store.saveGraphs([graph()]);
  const edits = await Promise.allSettled(['First', 'Second'].map(summary => store.saveAnnotation('law:100:2020', { summary, notes: '', tags: [], revision: 0 })));
  assert.equal(edits.filter(edit => edit.status === 'fulfilled').length, 1);
  assert.equal(edits.filter(edit => edit.status === 'rejected' && edit.reason.statusCode === 409).length, 1);
  const saved = await store.get('law:100:2020');
  await store.saveAnnotation('law:100:2020', { summary: 'Next', notes: '', tags: [], revision: saved.annotation.revision });
  assert.equal((await store.get('law:100:2020')).revisions.length, 2);
}));

graphTest('graph export restores all relationships and revisions; interrupted jobs persist', async () => withStore(async (store, settings) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'appofasistis-graph-'));
  const filename = path.join(directory, 'backup.json');
  try {
    await store.saveGraphs([graph()], 'source_text');
    await store.saveAnnotation('law:100:2020', { summary: 'Saved', notes: '', tags: [], revision: 0 });
    await store.startJob('job-1', { pageNo: 1 });
    await store.backup(filename);
    const legacyDump = JSON.parse(fs.readFileSync(filename, 'utf8'));
    for (const node of legacyDump.nodes) delete node.properties.catalogue_metadata;
    fs.writeFileSync(filename, JSON.stringify(legacyDump));
    const reopened = new LawStore(settings);
    try {
      await reopened.ready;
      assert.equal((await reopened.jobs())[0].status, 'interrupted');
      assert.equal((await reopened.get('law:100:2020')).annotation.summary, 'Saved');
    } finally { await reopened.close(); }
    await withStore(async restored => {
      await restored.restore(filename);
      assert.equal((await restored.list()).items[0].law_number, '100');
      assert.equal((await restored.get('law:100:2020')).sourceText, graph().document.source_text);
      assert.equal((await restored.get('law:100:2020')).references.length, 1);
      assert.equal((await restored.get('law:100:2020')).annotation.summary, 'Saved');
      assert.equal((await restored.get('law:100:2020')).revisions.length, 1);
      await assert.rejects(restored.restore(filename), /empty/);
    });
  } finally { if (fs.existsSync(filename)) fs.unlinkSync(filename); fs.rmdirSync(directory); }
}));

graphTest('local HTTP app uses Neo4j and rejects cross-origin writes', async () => {
  const storeOptions = { ...graphSettings(), namespace: 'test-' + crypto.randomUUID() };
  const app = createLawApp({ storeOptions, importer: async () => ({ documents: [graph()], page: { total_records: 1 }, source_url: 'https://www.hellenicparliament.gr/api.ashx' }) });
  await app.store.ready;
  const server = http.createServer((req, res) => { app.handle(req, res).then(handled => { if (!handled) { res.writeHead(404); res.end(); } }); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const headers = { 'content-type': 'application/json', 'x-local-request': '1' };
  try {
    for (const route of ['/', '/laws/']) {
      const page = await fetch(base + route);
      assert.equal(page.status, 200);
      const policy = page.headers.get('content-security-policy');
      assert.ok(policy.includes("style-src-elem 'self' 'sha256-ZzewhgBFITQeUHvM5w6+OEK1cxiNvPd1ERZK8Kga1C8=';"));
      assert.ok(policy.includes("script-src 'self'; style-src 'self';"));
      assert.ok(!policy.includes("'unsafe-inline'"));
    }
    const readerScript = await fetch(base + '/laws/app.js');
    assert.equal(readerScript.headers.get('cache-control'), 'no-store');
    const readerSource = await readerScript.text();
    const citationSource = fs.readFileSync(path.join(__dirname, '../public/laws/citationText.js'), 'utf8');
    const appSource = fs.readFileSync(path.join(__dirname, '../public/laws/app.js'), 'utf8');
    assert.equal(readerSource, citationSource + '\n' + appSource);
    const guides = await (await fetch(base + '/api/laws/guides')).json();
    assert.equal(guides['law:5089:2024'].category, 'Οικογένεια');
    const rejected = await fetch(base + '/api/laws/import', { method: 'POST', headers: { ...headers, origin: 'https://evil.example' }, body: '{}' });
    assert.equal(rejected.status, 403);
    const noHeader = await fetch(base + '/api/laws/import', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(noHeader.status, 403);
    assert.equal((await fetch(base + '/api/laws/import', { method: 'POST', headers, body: '{}' })).status, 202);
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await app.store.jobs())[0]?.status === 'completed') break;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    assert.equal((await app.store.list({ q: '100' })).total, 1);
    assert.equal((await app.store.jobs())[0].status, 'completed');
    const status = await (await fetch(base + '/api/laws/status')).json();
    assert.equal(status.worker.enabled, false);
    assert.equal(status.storageEngine, 'Neo4j');
    assert.equal(status.readerTools, true);
    assert.equal((await fetch(base + '/laws/study.js')).status, 200);
    for (const resource of ['bookmarks', 'history']) {
      assert.equal((await fetch(base + '/api/laws/' + resource + '?scope=source')).status, 404);
    }
    const releases = await (await fetch(base + '/api/laws/releases')).json();
    assert.equal(releases.peerSharing, false);
    assert.deepEqual(releases.collections, []);
    assert.equal((await fetch(base + '/api/laws/releases?scope=source')).status, 404);
    const gazettes = await (await fetch(base + '/api/laws/gazettes')).json();
    assert.equal(gazettes.summary.saved, 0);
    assert.equal(gazettes.years.find(group => group.year === 1833).total, 42);
    assert.equal(gazettes.years.find(group => group.year === 1833).complete, false);
    const lawsOnly = await (await fetch(base + '/api/laws/documents?type=law')).json();
    assert.equal(lawsOnly.total, 1);
    assert.equal((await fetch(base + '/api/laws/documents?type=invalid')).status, 400);
    const textResponse = await fetch(base + '/api/laws/text', { method: 'POST', headers, body: JSON.stringify({ number: '200', year: '2020', title: 'Νόμος προορισμού', sourceUrl: 'https://www.hellenicparliament.gr/example.pdf', text: 'Προοίμιο\nΆρθρο 1\n1. Διάταξη.' }) });
    assert.equal(textResponse.status, 201);
    assert.equal((await app.store.get('law:100:2020')).references[0].resolved, true);
    assert.match((await app.store.get('law:200:2020')).sourceText, /Προοίμιο/);
    const unsafe = await fetch(base + '/api/laws/text', { method: 'POST', headers, body: JSON.stringify({ number: '1', year: '2020', title: 'Invalid', sourceUrl: 'javascript:alert(1)', text: 'text' }) });
    assert.equal(unsafe.status, 400);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await app.store.write(tx => tx.run('MATCH (n:LegalEntity {namespace:$ns}) DETACH DELETE n'));
    await app.close();
  }
});

test('PDF downloads restrict redirects to official HTTPS sources', () => {
  assert.equal(officialPdfUrl('https://www.hellenicparliament.gr/UserFiles/law.pdf').protocol, 'https:');
  assert.equal(officialPdfUrl('https://api.et.gr/apiFEK/1/2026/1/pdf').hostname, 'api.et.gr');
  assert.throws(() => officialPdfUrl('https://api.et.gr/elsewhere.pdf'));
  for (const url of ['http://www.hellenicparliament.gr/law.pdf', 'https://127.0.0.1/law.pdf', 'https://hellenicparliament.gr.evil.example/law.pdf', 'https://www.hellenicparliament.gr:444/law.pdf']) assert.throws(() => officialPdfUrl(url));
});

graphTest('verified Gazette PDFs count before law review and preserve existing text', async () => withStore(async store => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lawdb-ai-archive-'));
  store.dataDirectory = directory;
  try {
    const pdf = Buffer.from('%PDF-1.7\nFixture for the verified archive write.');
    const file = path.join(directory, 'law-4683-2020.pdf');
    fs.writeFileSync(file, pdf);
    const proof = { year: '2020', fek_number: '83', published_at: '2020-04-10', page_count: 28, pdf_sha256: sha256(pdf) };
    const inventory = [{ year: 2020, series: 'Α', seriesCode: 1, issues: [83, 84] }];
    await assert.rejects(archiveGazettePdf(store, file, { ...proof, pdf_sha256: '0'.repeat(64) }), /changed after verification/);
    const id = await archiveGazettePdf(store, file, proof);
    const archived = await store.get(id);
    assert.equal(archived.document.text_kind, 'archival_scan');
    assert.deepEqual(archived.units, []);
    assert.equal(archived.attachments[0].local_file, proof.pdf_sha256 + '.pdf');
    const index = await store.gazetteIndex(inventory);
    assert.deepEqual(index.summary, { saved: 1, registered: 1, catalogued: 2, withText: 0, complete: 0 });
    assert.equal(index.years[0].percent, 50);

    await store.saveGraphs([{ document: { ...archived.document, title: 'Reviewed issue', source_text: 'Reviewed text' },
      units: [{ id: id + ':article:1', position: 1, text: 'Reviewed text' }] }], 'source_text');
    await archiveGazettePdf(store, file, proof);
    const reviewed = await store.get(id);
    assert.equal(reviewed.document.title, 'Reviewed issue');
    assert.equal(reviewed.sourceText, 'Reviewed text');
    assert.equal(reviewed.units.length, 1);
    assert.equal((await store.gazetteIndex(inventory)).summary.saved, 1);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}));


graphTest('article and paragraph placeholders resolve after later imports and refreshes without changing the source', async () => withStore(async store => {
  const source=graph('901', 'Άρθρο 1\n1. Η παρ. 2 του άρθρου 5 του ν. 902/2020.');
  await store.saveGraphs([source], 'source_text');
  let ref=(await store.get('law:901:2020')).references[0];
  assert.equal(ref.resolved,false);
  assert.equal(ref.target_resolved,false);
  await store.saveGraphs([graph('902','Άρθρο 1\n1. Άλλο άρθρο.')], 'source_text');
  ref=(await store.get('law:901:2020')).references[0];
  assert.equal(ref.resolved,true);
  assert.equal(ref.target_resolved,false);
  assert.equal(ref.article_resolved,false);
  await store.saveGraphs([graph('902','Άρθρο 5\n1. Πρώτη.\n2. Δεύτερη.')], 'source_text');
  ref=(await store.get('law:901:2020')).references[0];
  assert.equal(ref.target_resolved,true);
  assert.equal(ref.article_resolved,true);
  assert.equal(ref.target_canonical_id,'law:902:2020:article:5:paragraph:2');
  assert.equal((await store.get('law:902:2020')).incoming[0].id,'law:901:2020');
  await store.saveGraphs([graph('902','Άρθρο 5\n1. Μόνο μία παράγραφος.')], 'source_text');
  ref=(await store.get('law:901:2020')).references[0];
  assert.equal(ref.resolved,true);
  assert.equal(ref.article_resolved,true);
  assert.equal(ref.target_resolved,false);
}));

graphTest('mixed historical types sort by source chronology and archival scans survive metadata refreshes', async () => withStore(async store => {
  const {buildHistoricalGraph}=require('../src/legal/historical');
  const entries=require('../config/historical-collection.json').entries;
  const constitution={...entries.find(e=>e.id==='constitution:epidaurus:1822'),sections:[],coverage:'scan_only',text_kind:'archival_scan',expected_indexed_numbers:undefined,verified_references:[]};
  const royal=entries.find(e=>e.id==='royal_decree:2:1833');
  const circular=entries.find(e=>e.id==='ministerial_circular:interior:62:1833');
  await store.saveGraphs([{...buildHistoricalGraph(circular),text_kind:'source_text'}]);
  assert.equal((await store.get(circular.id)).references[0].resolved,false);
  await store.saveGraphs([{...buildHistoricalGraph(royal),text_kind:'source_text'}]);
  assert.equal((await store.get(circular.id)).references[0].target_resolved,true);
  await store.saveGraphs([{...buildHistoricalGraph(constitution),text_kind:'archival_scan'}]);
  await store.saveGraphs([graph()], 'source_text');
  const sorted=await store.list({sort:'oldest'});
  assert.deepEqual(sorted.items.map(d=>d.canonical_id),[constitution.id,royal.id,circular.id,'law:100:2020']);
  const filtered=await store.list({sort:'oldest',category:'Ιστορικές αφετηρίες'});
  assert.deepEqual(filtered.items.map(d=>d.canonical_id),[constitution.id,royal.id,circular.id]);
  assert.equal((await store.list({sort:'oldest',q:'1833'})).total,2);
  await store.saveGraphs([{document:{canonical_id:constitution.id,title:'Updated catalogue entry'},units:[],references:[]}]);
  const retained=await store.get(constitution.id);
  assert.equal(retained.document.text_kind,'archival_scan');
  assert.equal(retained.document.source_url,constitution.source_url);
  assert.equal(retained.units.length,0);
  assert.equal(retained.sourceText,null);
}));
graphTest('collection statistics exclude placeholders and superseded provisions and split coverage', async () => withStore(async store => {
  const empty = await store.stats();
  for (const key of ['documents','laws','units','articles','paragraphs','textDocuments','metadataDocuments','archivalDocuments','references','attachments','downloadedPdfs']) assert.equal(empty[key], 0, key);
  assert.equal(empty.lastUpdated, null);
  await store.saveGraphs([graph('981', 'Άρθρο 1\n1. Πρώτη.\n2. Δεύτερη.\nΆρθρο 2\n1. Η παρ. 3 του άρθρου 5 του ν. 999/2020.')], 'source_text');
  let counts = await store.stats();
  assert.equal(counts.documents, 1);
  assert.equal(counts.laws, 1);
  assert.equal(counts.articles, 2);
  assert.equal(counts.paragraphs, 3);
  assert.equal(counts.units, 5);
  assert.equal(counts.textDocuments, 1);
  assert.equal(counts.references, 1);
  assert.ok(counts.lastUpdated);
  await store.saveGraphs([graph('981', 'Άρθρο 1\n1. Νέο κείμενο.')], 'source_text');
  await store.saveGraphs([graph('982', 'Στοιχεία Βουλής χωρίς νομοθετικό κείμενο.')]);
  const scan = graph('983', '');
  scan.document.canonical_id = 'constitution:983:2020';
  scan.units = [];
  scan.references = [];
  scan.attachments = [{ id: 'stats-test-pdf', url: 'https://www.hellenicparliament.gr/stats-test.pdf', file_type: 'PDF' }];
  await store.saveGraphs([scan], 'archival_scan');
  const sourceId = crypto.createHash('sha256').update(scan.document.canonical_id + '\0' + scan.attachments[0].url).digest('hex');
  await store.markDownloaded(sourceId, 'stats-test.pdf');
  counts = await store.stats();
  assert.equal(counts.documents, 3);
  assert.equal(counts.laws, 2);
  assert.equal(counts.articles, 1);
  assert.equal(counts.paragraphs, 1);
  assert.equal(counts.units, 3); // Metadata body is separate from articles and paragraphs.
  assert.equal(counts.textDocuments, 1);
  assert.equal(counts.metadataDocuments, 1);
  assert.equal(counts.archivalDocuments, 1);
  assert.equal(counts.references, 0);
  assert.equal(counts.downloadedPdfs, 1);
  assert.ok(counts.attachments >= counts.downloadedPdfs);
}));

graphTest('a historical paragraph link activates when an archival scan gains a reviewed transcription',async()=>withStore(async store=>{
 const {buildHistoricalGraph}=require('../src/legal/historical');const entry=require('../config/historical-collection.json').entries.find(e=>e.id==='constitution:epidaurus:1822');
 const source=graph('991','Άρθρο 1\n1. Παραπομπή στην παράγραφο γ΄ του Πολιτεύματος του 1822.');
 source.references=[{raw_text:'παράγραφος γ΄ του Πολιτεύματος του 1822',document_type:'constitution',document_canonical_id:entry.id,target_canonical_id:entry.id+':paragraph:γ',article:null,paragraph:'γ',relation_type:'mentions',from_unit_id:source.units[1].id}];
 await store.saveGraphs([source],'source_text');assert.equal((await store.get(source.document.canonical_id)).references[0].resolved,false);
 const scan={...entry,coverage:'scan_only',text_kind:'archival_scan',sections:[],expected_indexed_numbers:undefined,verified_references:[]};
 await store.saveGraphs([{...buildHistoricalGraph(scan),text_kind:'archival_scan'}]);
 let ref=(await store.get(source.document.canonical_id)).references[0];assert.equal(ref.resolved,true);assert.equal(ref.target_resolved,false);
 await store.saveGraphs([{...buildHistoricalGraph(entry),text_kind:'source_text'}]);
 ref=(await store.get(source.document.canonical_id)).references[0];assert.equal(ref.target_resolved,true);assert.equal(ref.article_resolved,false);
 assert.equal(ref.target_canonical_id,entry.id+':paragraph:γ');assert.equal((await store.get(entry.id)).units.length,entry.sections.length);
}));
graphTest('pending treaty citations do not inflate the collection and resolve exact articles on later import',async()=>withStore(async store=>{
 const {buildHistoricalGraph}=require('../src/legal/historical');
 const entry=require('../config/historical-collection.json').entries.find(e=>e.id==='royal_proclamation:territorial_possession:1833');
 await store.saveGraphs([{...buildHistoricalGraph(entry),text_kind:'source_text'}]);
 let declaration=await store.get(entry.id);assert.equal(declaration.references.length,4);assert.ok(declaration.references.every(ref=>!ref.resolved));
 let counts=await store.stats();assert.equal(counts.documents,1);assert.equal(counts.articles,0);assert.equal(counts.units,1);
 const treatyId='international_treaty:london:7_may:1832';
 const fixture={...entry,id:treatyId,type:'international_treaty',year:1832,title:'Test treaty fixture',chronology_key:'1832-05-07',verified_references:[],sections:[{number:'4',label:'Article 4',title:null,text:'Test provision four.',source_page:1}]};
 await store.saveGraphs([{...buildHistoricalGraph(fixture),text_kind:'source_text'}]);
 declaration=await store.get(entry.id);
 assert.equal(declaration.references.find(ref=>ref.article==='4').target_resolved,true);
 assert.equal(declaration.references.find(ref=>ref.article==='5').resolved,true);
 assert.equal(declaration.references.find(ref=>ref.article==='5').target_resolved,false);
 fixture.sections.push({number:'5',label:'Article 5',title:null,text:'Test provision five.',source_page:1});
 await store.saveGraphs([{...buildHistoricalGraph(fixture),text_kind:'source_text'}]);
 declaration=await store.get(entry.id);assert.equal(declaration.references.find(ref=>ref.article==='5').target_resolved,true);
 counts=await store.stats();assert.equal(counts.documents,2);assert.equal(counts.articles,2);assert.equal(counts.references,4);
}));

graphTest('law lists filter before pagination and combine with search and topic filters', async () => withStore(async store => {
  const laws = Array.from({ length: 31 }, (_, i) => graph(String(7000 + i), 'Άρθρο 1\n1. Κοινό κείμενο.', 'Δοκιμαστικός νόμος ' + i));
  laws[0] = buildGreekLawDocument({ document: { canonical_id: 'law:4624:2019', type: 'law', title: 'Νόμος ιδιωτικότητας' }, text: 'Άρθρο 1\n1. Δεδομένα.' });
  const decree = buildGreekLawDocument({ document: { canonical_id: 'presidential_decree:1:2020', type: 'presidential_decree', title: 'Προεδρικό διάταγμα με αναφορά σε νόμους' }, text: 'Άρθρο 1\n1. Δεδομένα.' });
  await store.saveGraphs([...laws, decree], 'source_text');
  assert.equal((await store.list()).total, 32);
  const first = await store.list({ type: 'law' });
  assert.equal(first.total, 31);
  assert.equal(first.items.length, 30);
  assert.ok(first.items.every(doc => doc.canonical_id.startsWith('law:')));
  const second = await store.list({ type: 'law', page: 2 });
  assert.equal(second.items.length, 1);
  assert.equal(new Set([...first.items, ...second.items].map(doc => doc.canonical_id)).size, 31);
  assert.equal((await store.list({ type: 'law', q: 'Προεδρικό' })).total, 0);
  assert.equal((await store.list({ type: 'law', q: 'ιδιωτικοτητα', category: 'Ιδιωτικότητα' })).total, 1);
  assert.equal((await store.list({ type: 'law', category: 'Ιστορικές αφετηρίες' })).total, 0);
  await assert.rejects(store.list({ type: 'invalid' }), error => error.statusCode === 400);
}));

graphTest('catalogue summaries backfill old collections and stay current without exposing full source/search text', async () => withStore(async (store, settings) => {
 const source=graph('998','Άρθρο 1\n1. Κείμενο με πλήρη πηγή.');
 Object.assign(source.document,{fek_issue:'Α',fek_number:'2',fek_year:'2020',category:'Δοκιμή',chronology_key:'2020-01-02'});
 await store.saveGraphs([source],'source_text');
 const before=await store.stats();
 await store.write(tx=>tx.run('MATCH (d:LegalDocument {namespace:$ns,id:$id}) REMOVE d.catalogue_metadata',{id:source.document.canonical_id}));
 const reopened=new LawStore(settings);
 try {
  await reopened.ready;
  const row=(await reopened.read(tx=>tx.run('MATCH (d:LegalDocument {namespace:$ns,id:$id}) RETURN d.catalogue_metadata AS summary,d.metadata AS full,d.search_text AS search',{id:source.document.canonical_id}))).records[0];
  assert.equal(JSON.parse(row.get('summary')).source_text,undefined);
  assert.equal(JSON.parse(row.get('full')).source_text,source.document.source_text);
  assert.ok(row.get('search').includes('κειμενο'));
  assert.equal((await reopened.get(source.document.canonical_id)).sourceText,source.document.source_text);
  assert.equal((await reopened.knownDocuments())[0].source_text,undefined);
  assert.equal((await reopened.knownDocuments())[0].canonical_id,source.document.canonical_id);
  const listing=await reopened.list({q:'πλήρη'});assert.equal(listing.total,1);assert.equal(listing.items[0].source_text,undefined);
  const catalogue=await reopened.gazetteIndex();const issue=catalogue.issues.find(i=>i.id==='fek:Α:2:2020');assert.equal(issue.documents[0].id,source.document.canonical_id);assert.equal(issue.documents[0].hasText,true);
  assert.deepEqual(await reopened.stats(),before);
  source.document.title='Ενημερωμένος τίτλος';await reopened.saveGraphs([source],'source_text');
  assert.equal((await reopened.list()).items[0].title,'Ενημερωμένος τίτλος');
  assert.equal((await reopened.gazetteIndex()).issues.find(i=>i.id==='fek:Α:2:2020').documents[0].title,'Ενημερωμένος τίτλος');
 } finally {await reopened.close();}
}));

graphTest('graph backups retain every node and edge across keyset page boundaries', async () => withStore(async store => {
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'law-paged-backup-')),filename=path.join(directory,'backup.json');
 try {
  const ids=Array.from({length:405},(_,i)=>'unit:'+String(i).padStart(4,'0'));
  await store.write(async tx=>{
   await tx.run('UNWIND $ids AS id CREATE (:LegalEntity:LegalUnit {namespace:$ns,id:id,payload:$payload})',{ids,payload:JSON.stringify({text:'Preserved source fixture'})});
   await tx.run('UNWIND $edges AS edge MATCH (a:LegalEntity {namespace:$ns,id:edge.a}),(b:LegalEntity {namespace:$ns,id:edge.b}) CREATE (a)-[:CONTAINS]->(b)',{edges:ids.slice(1).map((id,i)=>({a:ids[i],b:id}))});
  });
  await store.backup(filename);const dump=JSON.parse(fs.readFileSync(filename,'utf8'));
  assert.equal(dump.nodes.length,405);assert.equal(dump.relationships.length,404);assert.deepEqual(dump.nodes.map(n=>n.properties.id),ids);assert.ok(dump.nodes.every(n=>JSON.parse(n.properties.payload).text==='Preserved source fixture'));
  await withStore(async restored=>{assert.deepEqual(await restored.restore(filename),{nodes:405,relationships:404});const saved=await restored.read(tx=>tx.run('MATCH (a:LegalEntity {namespace:$ns})-[:CONTAINS]->(b:LegalEntity {namespace:$ns}) RETURN count(*) AS count'));assert.equal(saved.records[0].get('count'),404);});
 } finally {if(fs.existsSync(filename))fs.unlinkSync(filename);fs.rmdirSync(directory);}
}));

graphTest('research filters combine citation target, relationship, phrase, exclusion and dates', async () => withStore(async store => {
  await store.saveGraphs([
    graph('101', 'Άρθρο 1\n1. Το άρθρο 5 του ν. 200/2020 καταργείται. Σπουδαίος λόγος.'),
    graph('102', 'Άρθρο 1\n1. Το άρθρο 6 του ν. 200/2020 καταργείται. Σπουδαίος άλλος λόγος.'),
    graph('200', 'Άρθρο 5\n1. Δοκιμή.')
  ], 'source_text');
  const filters = { cites: 'άρθρο 5 ν. 200/2020', relation: 'repeals', yearFrom: '2020', yearTo: '2020' };
  assert.equal((await store.list(filters)).total, 1);
  assert.equal((await store.list({ ...filters, relation: 'amends' })).total, 0);
  assert.equal((await store.list({ ...filters, yearFrom: '2010', yearTo: '2019' })).total, 0);
  assert.equal((await store.list({ phrase: 'σπουδαιος λογος' })).total, 1);
  assert.equal((await store.list({ q: '"σπουδαιος λογος"' })).total, 1);
  await assert.rejects(store.list({ cites: 'άρθρο 5' }), { statusCode: 400 });
  await assert.rejects(store.list({ yearFrom: '2021', yearTo: '2019' }), { statusCode: 400 });
  await assert.rejects(store.list({ relation: 'invalid' }), { statusCode: 400 });
  await store.write(tx => tx.run('MATCH (r:LegalReference {namespace:$ns}) REMOVE r.relation_type'));
  assert.equal((await store.list(filters)).total, 1);
  assert.equal((await store.list({ q: 'σπουδαιος AND λόγος', exclude: 'άλλος' })).total, 1);
  assert.equal((await store.list({ exclude: 'λόγος' })).total, 1);
  const links = (await store.get('law:200:2020')).incoming[0].links;
  assert.equal(links[0].from_unit_id, 'law:101:2020:article:1:paragraph:1');
  assert.equal(links[0].target_canonical_id, 'law:200:2020:article:5');
  assert.equal(links[0].relation_type, 'repeals');
}));

graphTest('article consolidation respects review boundaries, source changes, audit and stale writers', async () => withStore(async store => {
  const id = 'law:200:2020';
  const date = '2021-06-01';
  const original = 'Άρθρο 5\n1. Παλαιό.\n2. Άθικτο.';
  const source = 'Άρθρο 1\n1. Η παρ. 1 του άρθρου 5 του ν. 200/2020 αντικαθίσταται ως εξής: «1. Νέο.»';
  await store.saveGraphs([graph('200',original),graph('100',source)],'source_text');
  const read = async (day = date) => (await store.consolidation(id,day)).articles[0];
  const submit = async fields => store.reviewAmendment({ id,date,article:id+':article:5',
    reviewer:'Δοκιμή',reason:'Έλεγχος πρωτοτύπου και ημερομηνιών',url:'https://example.org/fek',
    confirmed:true, revision:(await store.consolidation(id,date)).revision, ...fields });
  const first = await read();
  assert.equal(first.status,'unknown');
  assert.equal(first.pending,1);
  const c = first.candidates[0];
  assert.equal(c.proposal,'1. Νέο.\n2. Άθικτο.');
  const baseline = {action:'original',from:'2020-01-01',through:'2023-12-31'};
  const revision = (await store.consolidation(id,date)).revision;
  await assert.rejects(submit({...baseline,confirmed:false}),{statusCode:400});
  await assert.rejects(submit({...baseline,through:'2021-02-29'}),{statusCode:400});
  await submit(baseline);
  assert.equal((await read()).status,'pending');
  await assert.rejects(submit({...baseline,revision}),{statusCode:409});
  const update = {action:'consolidate',candidate:c.key,text:c.proposal,from:date,through:'2022-01-31'};
  await assert.rejects(submit({...update,action:'repeal'}),{statusCode:400});
  const change = await submit(update);
  assert.equal((await read('2019-12-31')).status,'unknown');
  assert.equal((await read('2021-05-31')).status,'reviewed');
  assert.equal((await read()).selected,change.id);
  assert.equal((await read('2022-01-31')).status,'reviewed');
  assert.equal((await read('2022-02-01')).status,'unknown');
  assert.equal((await store.get(id)).units[0].text,'1. Παλαιό.\n2. Άθικτο.');
  const repeal = await submit({action:'repeal',from:'2022-02-01',through:'2022-05-31'});
  assert.equal((await read('2022-02-01')).status,'repealed');
  await submit({action:'withdraw',withdraw:repeal.id});
  assert.equal((await read('2022-02-01')).status,'unknown');
  await store.saveGraphs([graph('100',source)],'source_text');
  assert.equal((await read()).status,'reviewed');
  await store.saveGraphs([graph('100',source+'\nΆρθρο 2\nΑλλαγή έναρξης ισχύος.')],'source_text');
  assert.equal((await read()).status,'stale');
  await submit({action:'withdraw',withdraw:change.id});
  await submit({action:'reject',candidate:(await read()).candidates[0].key});
  assert.equal((await read()).pending,0);
  assert.equal((await read()).log.length,6);
  await store.saveGraphs([graph('200',original.replace('Παλαιό','Αρχικό'))],'source_text');
  assert.equal((await read('2020-01-01')).status,'stale');
}));

graphTest('legacy amendment hints can share a reviewed effective date and survive backup', async () => withStore(async store => {
  const id = 'law:200:2020';
  const date = '2024-01-01';
  const legacy = graph('101','Άρθρο 1\n1. Στο άρθρο 5 του ν. 200/2020 προστίθενται δύο εδάφια.');
  assert.equal(legacy.references[0].relation_type,'amends');
  legacy.references[0].relation_type = 'mentions';
  await store.saveGraphs([graph('200','Άρθρο 5\nΠρώτο.'),legacy,
    graph('102','Άρθρο 1\n1. Το άρθρο 5 του ν. 200/2020 τροποποιείται.')],'source_text');
  const data = await store.consolidation(id,date);
  const a = data.articles[0];
  assert.equal(a.pending,2);
  const input = { id, date, revision:data.revision, article:a.id, candidate:a.candidates[0].key,
    additional:[a.candidates[1].key], action:'consolidate', from:date, through:'2025-01-01',
    reviewer:'Editor',reason:'Two sources',url:'https://example.org/fek',confirmed:true,text:'Ενιαίο.' };
  await assert.rejects(store.reviewAmendment({...input,additional:['missing']}),{statusCode:400});
  await store.reviewAmendment(input);
  const filename = path.join(os.tmpdir(),crypto.randomUUID()+'.json');
  try {
    await store.backup(filename);
    await withStore(async restored => {
      await restored.restore(filename);
      const article = (await restored.consolidation(id,date)).articles[0];
      assert.equal(article.status,'reviewed');
      assert.equal(article.log[0].evidence.length,2);
      assert.equal(article.pending,0);
    });
  } finally { fs.rmSync(filename,{force:true}); }
}));
