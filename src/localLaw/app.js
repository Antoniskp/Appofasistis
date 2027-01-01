'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { LawStore } = require('./store');
const { graphSettings } = require('./runtime');
const { importParliamentLaws } = require('../adapters/hellenicParliamentLaws');
const { buildGreekLawDocument } = require('../legal/document');
const { createReleaseSync } = require('./releaseSync');
const { createAiReviewHandler } = require('./aiReviewUi');
const { createGazetteCatalogue } = require('./gazetteCatalogue');

const assets = path.join(__dirname, '..', '..', 'public', 'laws');
const aiPath = '/laws/ai';
const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};
const badRequest = message => Object.assign(new Error(message), { statusCode: 400 });
const safeUrl = value => {
  try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) ? url.href : null; }
  catch { return null; }
};

function officialPdfUrl(value) {
  const url = new URL(value);
  const parliament = url.hostname === 'hellenicparliament.gr' || url.hostname.endsWith('.hellenicparliament.gr');
  const gazette = url.hostname === 'api.et.gr' && /^\/api(?:FEK|LAW)\/\d{1,2}\/\d{4}\/\d{1,7}\/pdf$/.test(url.pathname);
  if (url.protocol !== 'https:' || !(parliament || gazette) || url.port || url.username || url.password) {
    throw badRequest('Use an HTTPS PDF from the Hellenic Parliament or National Printing House.');
  }
  return url;
}

async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 4 * 1024 * 1024) throw Object.assign(new Error('Request exceeds 4 MB.'), { statusCode: 413 });
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body;
  } catch { throw badRequest('A JSON object is required.'); }
}

function createLawApp({ storeOptions = {}, getWorkerStatus = () => ({ enabled: false, connected: false }), importer = importParliamentLaws } = {}) {
  const settings = { ...graphSettings(), ...storeOptions };
  const store = new LawStore(settings);
  const releases = createReleaseSync(store);
  const aiReview = createAiReviewHandler({ basePath: aiPath, store });
  const dataDir = store.dataDirectory;
  const gazetteCatalogue = createGazetteCatalogue(dataDir);
  let closed = false;
  let importing = false;

  async function startImport(input) {
    if (importing) throw Object.assign(new Error('An import is already running. Wait for it to finish.'), { statusCode: 409 });
    const query = { pageNo: Math.max(1, parseInt(input.pageNo, 10) || 1), pageSize: Math.min(100, Math.max(1, parseInt(input.pageSize, 10) || 10)) };
    if (typeof input.lawNum === 'string' && input.lawNum.trim()) query.lawNum = input.lawNum.trim().slice(0, 12);
    if (typeof input.title === 'string' && input.title.trim()) query.title = input.title.trim().slice(0, 250);
    const id = crypto.randomUUID();
    importing = true;
    try { await store.startJob(id, query); } catch (error) { importing = false; throw error; }
    Promise.resolve().then(() => importer(query)).then(async result => {
      if (closed) return;
      const saved = await store.saveGraphs(result.documents);
      await store.finishJob(id, { ...saved, page: result.page, source_url: result.source_url });
    }).catch(async error => { if (!closed) await store.finishJob(id, null, error.message); }).catch(error => console.error('Could not record import failure:', error.message)).finally(() => { importing = false; });
    return { id, status: 'running', query };
  }

  function sendFile(res, filename, type, headers = {}) {
    res.writeHead(200, { 'content-type': type, 'x-content-type-options': 'nosniff', ...headers });
    fs.createReadStream(filename).on('error', () => res.destroy()).pipe(res);
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    if (!(pathname === '/' || pathname === '/laws' || pathname.startsWith('/laws/') || pathname.startsWith('/api/laws'))) return false;
    if (pathname === aiPath || pathname.startsWith(aiPath + '/')) {
      await aiReview(req, res);
      return true;
    }
    try {
      const host = new URL('http://' + req.headers.host).hostname;
      if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) throw Object.assign(new Error('This application is available on this PC only.'), { statusCode: 403 });
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        if (req.headers['x-local-request'] !== '1' || !String(req.headers['content-type']).startsWith('application/json')) {
          throw Object.assign(new Error('Use the local application to make changes.'), { statusCode: 403 });
        }
        if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) {
          throw Object.assign(new Error('Cross-origin changes are not allowed.'), { statusCode: 403 });
        }
      }
      if (req.method === 'GET' && ['/', '/laws', '/laws/'].includes(pathname)) {
        sendFile(res, path.join(assets, 'index.html'), 'text/html; charset=utf-8', {
          // Codex Annotate hides the native cursor and needs its overlay CSS to draw the replacement.
          // Allow only the observed stylesheet. Refresh the hash if Codex changes that CSS.
          'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; style-src-elem 'self' 'sha256-ZzewhgBFITQeUHvM5w6+OEK1cxiNvPd1ERZK8Kga1C8='; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
          'cache-control': 'no-cache',
        });
      } else if (req.method === 'GET' && pathname === '/laws/favicon.svg') {
        sendFile(res, path.join(assets, 'favicon.svg'), 'image/svg+xml', { 'cache-control': 'public, max-age=86400' });
      } else if (req.method === 'GET' && pathname === '/laws/app.js') {
        // Keep the reader and its citation renderer in one response, including for older open pages.
        const script = ['citationText.js', 'topicTaxonomy.js', 'app.js'].map(file => fs.readFileSync(path.join(assets, file), 'utf8')).join('\n');
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
        res.end(script);
      } else if (req.method === 'GET' && ['/laws/citationText.js', '/laws/topicGuides.js', '/laws/study.js', '/laws/style.css'].includes(pathname)) {
        sendFile(res, path.join(assets, path.basename(pathname)), pathname.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8');
      } else if (req.method === 'GET' && /^\/laws\/logos\/(parliament\.gif|national-printing\.png|diavgeia\.png|eurlex\.svg|european-union\.svg)$/.test(pathname)) {
        const type = pathname.endsWith('.svg') ? 'image/svg+xml' : pathname.endsWith('.gif') ? 'image/gif' : 'image/png';
        sendFile(res, path.join(assets, 'logos', path.basename(pathname)), type, { 'cache-control': 'public, max-age=86400' });
      } else if (req.method === 'GET' && pathname === '/api/laws/status') {
        const status = { stats: await store.cachedStats(), sourceSearch: true, researchFilters: true, storageEngine: 'Neo4j' };
        if (url.searchParams.get('scope') !== 'source') {
          Object.assign(status, { databasePath: store.filename, dataDirectory: dataDir, worker: getWorkerStatus(), importing, readerTools: true, consolidation: true });
        }
        json(res, 200, status);
      } else if (req.method === 'GET' && pathname === '/api/laws/guides') {
        json(res, 200, require('../../config/law-collection.json'));
      } else if (req.method === 'GET' && pathname === '/api/laws/gazettes') {
        const index = await store.gazetteIndex(gazetteCatalogue.inventories());
        void gazetteCatalogue.refresh(index.years);
        json(res, 200, index);
      } else if (pathname === '/api/laws/releases' && url.searchParams.get('scope') !== 'source' && req.method === 'GET') {
        json(res, 200, await releases.status());
      } else if (pathname === '/api/laws/releases' && url.searchParams.get('scope') !== 'source' && req.method === 'POST') {
        const input = await readBody(req);
        if (input.action === 'auto') throw badRequest('Use the local settings to enable automatic updates.');
        let result;
        try { result = await releases.action(input); }
        catch (error) { throw badRequest(error.message); }
        json(res, 200, { ...result, status: await releases.status() });
      } else if (req.method === 'GET' && pathname === '/api/laws/documents') {
        json(res, 200, await store.list({
          q: url.searchParams.get('q'), page: url.searchParams.get('page'), category: url.searchParams.get('category'),
          sort: url.searchParams.get('sort'), type: url.searchParams.get('type') || '',
          mode: url.searchParams.get('mode'),
          phrase: url.searchParams.get('phrase'), exclude: url.searchParams.get('exclude'),
          yearFrom: url.searchParams.get('yearFrom'), yearTo: url.searchParams.get('yearTo'),
          relation: url.searchParams.get('relation'), cites: url.searchParams.get('cites'),
          sourceOnly: url.searchParams.get('scope') === 'source',
        }));
      } else if (req.method === 'GET' && pathname === '/api/laws/passages') {
        json(res, 200, await store.passages(url.searchParams.getAll('id'), url.searchParams.get('q')));
      } else if (req.method === 'GET' && pathname === '/api/laws/history' && url.searchParams.get('scope') !== 'source') {
        const id = url.searchParams.get('id');
        const version = url.searchParams.get('version');
        json(res, 200, version ? await store.savedText(id, version, url.searchParams.get('unit')) : await store.history(id));
      } else if (pathname === '/api/laws/consolidation' && url.searchParams.get('scope') !== 'source' && req.method === 'GET') {
        json(res, 200, await store.consolidation(url.searchParams.get('id'), url.searchParams.get('date')));
      } else if (pathname === '/api/laws/consolidation' && url.searchParams.get('scope') !== 'source' && req.method === 'POST') {
        json(res, 201, await store.reviewAmendment(await readBody(req)));
      } else if (req.method === 'GET' && pathname === '/api/laws/bookmarks' && url.searchParams.get('scope') !== 'source') {
        json(res, 200, await store.bookmarks());
      } else if (req.method === 'GET' && pathname === '/api/laws/document') {
        const result = await store.get(url.searchParams.get('id'), { sourceOnly: url.searchParams.get('scope') === 'source' });
        json(res, result ? 200 : 404, result || { error: 'Law not found.' });
      } else if (req.method === 'GET' && pathname === '/api/laws/jobs') {
        json(res, 200, { jobs: await store.jobs() });
      } else if (req.method === 'GET' && pathname === '/api/laws/connections') {
        json(res, 200, { connections: await store.connections(url.searchParams.get('id'), url.searchParams.get('depth')) });
      } else if (req.method === 'POST' && pathname === '/api/laws/import') {
        json(res, 202, await startImport(await readBody(req)));
      } else if (req.method === 'PUT' && pathname === '/api/laws/annotation') {
        const body = await readBody(req);
        json(res, 200, await store.saveAnnotation(body.id, body));
      } else if (req.method === 'POST' && pathname === '/api/laws/text') {
        const body = await readBody(req);
        if (typeof body.title !== 'string' || !body.title.trim() || typeof body.text !== 'string' || !body.text.trim()) throw badRequest('Title and source text are required.');
        if (!/^\d{1,6}$/.test(String(body.number)) || !/^\d{4}$/.test(String(body.year))) throw badRequest('Enter a law number and a four-digit year.');
        if (!safeUrl(body.sourceUrl)) throw badRequest('A source URL beginning with http:// or https:// is required.');
        const id = 'law:' + body.number + ':' + body.year;
        const existing = await store.get(id);
        const graph = buildGreekLawDocument({ document: { ...existing?.document, canonical_id: id, type: 'law', document_type: 'law', law_number: String(body.number), law_year: String(body.year), title: body.title.trim(), source_url: body.sourceUrl, source_text: body.text, text_provenance: 'user_supplied_source_text' }, text: body.text });
        json(res, 201, { ...await store.saveGraphs([graph], 'source_text'), id });
      } else if (req.method === 'POST' && pathname === '/api/laws/download') {
        json(res, 410, { error: 'Χρησιμοποίησε τον σύνδεσμο προς την επίσημη πηγή.' });
      } else if (req.method === 'GET' && /^\/api\/laws\/files\/[a-f0-9]{64}$/.test(pathname)) {
        const attachment = await store.attachment(path.basename(pathname));
        const filename = attachment?.local_file && /^[a-f0-9]{64}\.pdf$/.test(attachment.local_file) ? path.join(dataDir, 'files', attachment.local_file) : null;
        if (filename && fs.existsSync(filename)) {
          sendFile(res, filename, 'application/pdf', { 'content-disposition': 'inline', 'content-security-policy': "sandbox; default-src 'none'" });
        } else {
          let source;
          try { source = officialPdfUrl(attachment?.url); } catch {}
          if (!source) json(res, 404, { error: 'Open the source link from the law record.' });
          else {
            res.writeHead(302, { location: source.href, 'cache-control': 'no-store' });
            res.end();
          }
        }
      } else if (req.method === 'POST' && pathname === '/api/laws/backup') {
        const directory = path.join(dataDir, 'backups');
        fs.mkdirSync(directory, { recursive: true });
        const name = 'greek-laws-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + crypto.randomBytes(3).toString('hex') + '.json';
        await store.backup(path.join(directory, name));
        json(res, 201, { url: '/api/laws/backups/' + name, filename: name });
      } else if (req.method === 'GET' && /^\/api\/laws\/backups\/greek-laws-[\w.-]+\.json$/.test(pathname)) {
        const name = path.basename(pathname);
        const filename = path.join(dataDir, 'backups', name);
        if (!fs.existsSync(filename)) json(res, 404, { error: 'Backup not found.' });
        else sendFile(res, filename, 'application/json', { 'content-disposition': 'attachment; filename="' + name + '"' });
      } else {
        json(res, 404, { error: 'Not found.' });
      }
    } catch (error) {
      json(res, error.statusCode || 500, { error: error.statusCode ? error.message : 'The local application could not complete this request.' });
      if (!error.statusCode) console.error('Local law app:', error);
    }
    return true;
  }

  function activity() {
    const review = aiReview.activity();
    return { ...review, busy: importing || review.busy || releases.busy };
  }
  return { handle, store, activity, async close() { closed = true; await aiReview.close(); await releases.close(); await store.close(); } };
}

module.exports = { createLawApp, safeUrl, officialPdfUrl };
