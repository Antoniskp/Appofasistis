'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { atomicWrite, sha256 } = require('./releases');
const { model, ollama, startOllama } = require('../../scripts/review-laws-local');
const { importReviewedBatch, lawId, nextLaws } = require('./aiImport');
const { createAutomation, processLaw, needsRecheck } = require('./aiAutomation');
const { coveragePlan } = require('./aiCoverage');
const { catalogueMissing } = require('./aiCatalogue');
const { createPageReview } = require('./aiPageReview');

const root = path.join(__dirname, '..', '..');
const assets = path.join(root, 'public', 'law-ai');
const yearPattern = /^\d{4}$/;
const numberPattern = /^[1-9]\d{0,5}$/;
const batchPattern = /^(\d{4})-([1-9]\d{0,5})-([1-9]\d{0,5})$/;
const localHeaders = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
const types = { '/': ['index.html', 'text/html'], '/style.css': ['style.css', 'text/css'], '/app.js': ['app.js', 'text/javascript'] };
const draftDetails = new Map();
const launchedWorkers = new Map();
const workerProbes = new Map();
const chatPrompt = 'Reply in the user’s language unless asked otherwise. Keep reasoning brief and move promptly to the final answer. State important uncertainty.';
const chatPromptByteBudget = 10_000;
const chatOptions = { num_ctx: 8192, top_k: 20, min_p: 0, repeat_penalty: 1 };
const quickChatOptions = { ...chatOptions, temperature: 0.7, top_p: 0.8, presence_penalty: 1.5, num_predict: 1200 };
const thinkingChatOptions = { ...chatOptions, temperature: 0.6, top_p: 0.95, presence_penalty: 0, num_predict: 2400 };

function error(status, message) { return Object.assign(new Error(message), { status }); }

function read(filename, fallback = '') {
  try { return fs.readFileSync(filename, 'utf8'); } catch (issue) {
    if (issue.code !== 'ENOENT') throw issue;
    return fallback;
  }
}

function files(directory) {
  try { return fs.readdirSync(directory, { withFileTypes: true }); } catch (issue) {
    if (issue.code !== 'ENOENT') throw issue;
    return [];
  }
}

function readDraftDetails(filename) {
  const stat = fs.statSync(filename, { throwIfNoEntry: false });
  if (!stat?.isFile()) return null;
  const cached = draftDetails.get(filename);
  if (cached?.modified === stat.mtimeMs) return cached.details;
  const details = { title: '' };
  try {
    const data = JSON.parse(read(filename, '{}'));
    if (typeof data?.title === 'string') details.title = data.title;
    if (Number.isSafeInteger(data?.page_count)) details.pageCount = data.page_count;
    if (typeof data?.coverage_note === 'string') details.coverageNote = data.coverage_note;
  } catch (issue) {
    if (!(issue instanceof SyntaxError)) throw issue;
  }
  draftDetails.set(filename, { modified: stat.mtimeMs, details });
  return details;
}

function workerStartTime(pid) {
  const options = { encoding: 'utf8', windowsHide: true, timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] };
  if (process.platform === 'win32') {
    const result = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `([DateTimeOffset](Get-Process -Id ${pid} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds()`], options);
    return Number(result.trim());
  }
  return Date.parse(execFileSync('ps', ['-p', String(pid), '-o', 'lstart='],
    { ...options, env: { ...process.env, LC_ALL: 'C' } }).trim());
}

function workerAlive(pid, runFile) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  const launched = launchedWorkers.get(pid);
  if (launched) return launched.runFile === runFile && launched.child.exitCode === null && launched.child.signalCode === null;
  try { process.kill(pid, 0); } catch {
    workerProbes.delete(pid);
    return false;
  }
  const recorded = fs.statSync(runFile, { throwIfNoEntry: false })?.mtimeMs;
  if (!recorded) return false;

  const now = Date.now();
  let probe = workerProbes.get(pid);
  // A detached worker can outlive the app. A PID reused since this record was written cannot own the batch.
  if (!probe || (probe.started <= recorded && now - probe.checked >= 5000)) {
    let started;
    try { started = workerStartTime(pid); } catch { started = NaN; }
    if (!Number.isFinite(started) || started <= 0) return false;
    probe = { started, checked: now };
    workerProbes.set(pid, probe);
  }
  return probe.started <= recorded;
}

function checkpoints(directory) {
  const cacheRoot = path.join(directory, 'pages');
  const newest = files(cacheRoot).filter(item => item.isDirectory() && /^[a-f0-9]{64}$/.test(item.name))
    .map(item => ({ directory: path.join(cacheRoot, item.name) }))
    .sort((a, b) => fs.statSync(b.directory).mtimeMs - fs.statSync(a.directory).mtimeMs)[0];
  const results = new Map();
  if (!newest) return results;
  for (const item of files(newest.directory)) {
    if (!item.isFile() || !/^[1-9]\d{0,4}\.json$/.test(item.name)) continue;
    results.set(Number.parseInt(item.name, 10), path.join(newest.directory, item.name));
  }
  return results;
}

function findings(filename) {
  const data = JSON.parse(read(filename, '[]'));
  if (!Array.isArray(data)) return [];
  return data.filter(item => typeof item?.detail === 'string').map(({ kind, detail }) => ({ kind, detail }))
    .filter((item, index, list) => list.findIndex(other => item.kind === other.kind && item.detail === other.detail) === index);
}

function batchFromKey(output, key, selection) {
  const match = batchPattern.exec(key);
  if (!match) throw error(400, 'Enter a four-digit year and valid law numbers.');
  const [, year, first, last] = match;
  const size = Number(last) - Number(first) + 1;
  if (!selection && (size < 1 || size > 10)) throw error(400, 'Choose a consecutive range of one to ten laws.');
  if (selection && (!Array.isArray(selection) || !selection.length || selection.length > 10 || selection[0] !== first ||
    selection.at(-1) !== last || selection.some((number, index) => typeof number !== 'string' || !numberPattern.test(number) || index && Number(number) <= Number(selection[index - 1])))) {
    throw error(400, 'This batch has invalid law numbers.');
  }
  const directory = path.join(output, 'law-ai', year);
  const stem = path.join(directory, `batch-${first}-${last}`);
  return { key, year, first, last, directory, log: stem + '.log', errors: stem + '-errors.log', run: stem + '.run.json',
    receipt: stem + '.imports.json', numbers: selection || Array.from({ length: size }, (_, i) => String(Number(first) + i)) };
}

function savedBatch(output, key) {
  const match = batchPattern.exec(key);
  if (!match) return;
  const [, year, first, last] = match;
  const stem = path.join(output, 'law-ai', year, `batch-${first}-${last}`);
  const log = fs.statSync(stem + '.log', { throwIfNoEntry: false });
  if (!log?.isFile()) return;
  const run = JSON.parse(read(stem + '.run.json', '{}'));
  const batch = batchFromKey(output, key, run.numbers);
  return { ...batch, automatic: run.automatic === true, active: workerAlive(run.pid, batch.run),
    logStart: run.logStart, updated: log.mtimeMs };
}

function batches(output) {
  const catalog = [];
  const reviewRoot = path.join(output, 'law-ai');
  for (const { name: year } of files(reviewRoot).filter(item => item.isDirectory() && yearPattern.test(item.name))) {
    for (const { name } of files(path.join(reviewRoot, year)).filter(item => item.isFile())) {
      const match = /^batch-([1-9]\d{0,5})-([1-9]\d{0,5})\.log$/.exec(name);
      if (!match) continue;
      const batch = savedBatch(output, `${year}-${match[1]}-${match[2]}`);
      if (batch) catalog.push(batch);
    }
  }
  return catalog.sort((a, b) => Number(b.active) - Number(a.active) || b.updated - a.updated);
}

function recentImports(catalog) {
  const receipts = catalog.flatMap(({ receipt, year }) => {
    const updated = fs.statSync(receipt, { throwIfNoEntry: false })?.mtimeMs;
    return updated === undefined ? [] : [{ receipt, year, updated }];
  }).sort((a, b) => b.updated - a.updated);
  const recent = new Map();
  for (const { receipt, year } of receipts) {
    for (const { id } of JSON.parse(read(receipt, '[]')).reverse()) {
      const number = id?.split(':')[1];
      if (!numberPattern.test(number) || id !== lawId(number, year) || recent.has(id)) continue;
      recent.set(id, { id, number, year });
      if (recent.size === 10) return [...recent.values()];
    }
  }
  return [...recent.values()];
}

function reviewState(output, batch) {
  const log = read(batch.log);
  const issues = read(batch.errors);
  const failures = new Map();
  for (const [, number, detail] of issues.matchAll(/^law-(\d+)-\d{4}: preparation needs attention\. (.+)$/gm)) {
    failures.set(number, detail);
  }
  for (const [, number, year, detail] of issues.matchAll(/^Law (\d+)\/(\d{4}): (.+)$/gm)) {
    if (year === batch.year) failures.set(number, detail);
  }
  const laws = batch.numbers.map(number => {
    const directory = path.join(batch.directory, number);
    const draft = path.join(directory, `law-${number}-${batch.year}.draft.json`);
    const staged = [...log.matchAll(new RegExp(`^law-${number}-${batch.year}: staged (\\d+) articles across a (\\d+)-page original\\.`, 'gm'))].at(-1);
    const pages = checkpoints(directory);
    const details = readDraftDetails(draft);
    const preparationError = failures.get(number);
    return { number, year: batch.year, articles: Number(staged?.[1] || 0), total: Number(staged?.[2] || 0),
      checked: pages.size, title: details?.title ?? null, coverageNote: details?.coverageNote,
      preparationError, draft: details !== null, ocrDraft: fs.existsSync(path.join(directory, 'ocr.txt')),
      humanReview: fs.existsSync(path.join(directory, 'human-review.json')),
      report: fs.existsSync(path.join(directory, 'review.md')),
      pdf: fs.existsSync(path.join(output, `laws-${batch.year}`, `law-${number}-${batch.year}.pdf`)) };
  });
  const events = new Map();
  for (const [, number, year, page, total, count] of log.matchAll(/^law-(\d+)-(\d{4}): PDF page (\d+)\/(\d+), (\d+) findings\./gm)) {
    const eventKey = `${number}-${page}`;
    if (year !== batch.year || !batch.numbers.includes(number)) continue;
    events.delete(eventKey);
    events.set(eventKey, { number, year, page: Number(page), total: Number(total), count: Number(count) });
  }
  const activity = [...events.values()].slice(-6).reverse();
  const latest = activity[0];
  let updated = batch.updated;
  if (latest) {
    const result = checkpoints(path.join(batch.directory, latest.number)).get(latest.page);
    latest.findings = result ? findings(result) : [];
    if (result) updated = Math.max(updated, fs.statSync(result).mtimeMs);
  }
  const done = laws.filter(law => law.total && law.checked === law.total && law.report).length;
  const blocked = laws.filter(law => law.preparationError).length;
  const status = batch.active ? 'running' : done === laws.length ? 'complete' : blocked ? 'needs_attention' : 'paused';
  const lastError = status === 'paused' ? issues.split(/\r?\n/)
    .findLast(line => line.trim() && !/^Syntax (Error|Warning):/.test(line))?.slice(0, 500) || '' : '';
  const runLog = Number.isSafeInteger(batch.logStart) ? Buffer.from(log).subarray(batch.logStart).toString('utf8') : log;
  const step = batch.active && [...runLog.matchAll(/^law-(\d+)-\d{4}: (preparing official Gazette|identifying scanned Gazette|transcribing scanned Gazette|reviewing Gazette pages|downloaded (\d+)% of the official Gazette|OCR page (\d+)\/(\d+))\.$/gm)].at(-1);
  return { key: batch.key, year: batch.year, first: batch.first, last: batch.last, updated,
    status, done, blocked, laws, activity, lastError, ...(step && {
      activeLaw: step[1], preparing: step[2] !== 'reviewing Gazette pages',
      ...((step[2].endsWith('scanned Gazette') || step[4]) && { readingScan: true }),
      ...(step[3] && Number(step[3]) < 100 && { downloadPercent: Number(step[3]) }),
      ...(step[4] && { scanPage: Number(step[4]), scanPages: Number(step[5]) }),
    }) };
}

function launchBatch({ output, batch, numbers = batch.numbers }) {
  if (batches(output).some(item => item.active)) throw error(409, 'A batch is already running.');
  for (const number of numbers) {
    const base = path.join(output, `laws-${batch.year}`, `law-${number}-${batch.year}`);
    if (!['.json', '.pdf'].every(extension => fs.existsSync(base + extension))) throw error(400, `The PDF and extraction for law ${number}/${batch.year} must be prepared first.`);
  }
  fs.mkdirSync(batch.directory, { recursive: true });
  const stdout = fs.openSync(batch.log, 'a');
  const stderr = fs.openSync(batch.errors, 'w');
  const logStart = fs.fstatSync(stdout).size;
  const args = [path.join(root, 'scripts', 'review-laws-local.js'), `--year=${batch.year}`,
    `--only=${numbers.join(',')}`, `--output=${output}`];
  try {
    const child = spawn(process.execPath, args,
      { cwd: root, windowsHide: true, detached: true, stdio: ['ignore', stdout, stderr] });
    if (child.pid !== undefined) {
      const worker = { runFile: batch.run, child };
      launchedWorkers.set(child.pid, worker);
      child.once('close', () => {
        if (launchedWorkers.get(child.pid) === worker) launchedWorkers.delete(child.pid);
      });
    }
    child.on('error', issue => fs.appendFileSync(batch.errors, issue.message + '\n'));
    atomicWrite(batch.run, JSON.stringify({ pid: child.pid, numbers: batch.numbers, logStart }));
    child.unref();
  } finally {
    fs.closeSync(stdout);
    fs.closeSync(stderr);
  }
}

function openAutomaticBatch(batch) {
  fs.mkdirSync(batch.directory, { recursive: true });
  fs.appendFileSync(batch.log, '');
  atomicWrite(batch.run, JSON.stringify({ numbers: batch.numbers, automatic: true, logStart: fs.statSync(batch.log).size }));
}

async function body(req) {
  if (req.headers['x-local-request'] !== '1' || !String(req.headers['content-type']).startsWith('application/json') ||
    (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`)) throw error(403, 'Use the Local AI page to make changes.');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 80_000) throw error(413, 'This request is too large.');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw error(400, 'Expected valid JSON.'); }
}

function json(res, status, value) {
  res.writeHead(status, { ...localHeaders, 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

function sendFile(res, filename, contentType, disposition) {
  if (!fs.existsSync(filename)) throw error(404, 'This file is not available yet.');
  res.writeHead(200, { ...localHeaders, 'content-type': contentType, 'content-length': fs.statSync(filename).size,
    'content-security-policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    ...(disposition ? { 'content-disposition': disposition } : {}) });
  fs.createReadStream(filename).on('error', () => res.destroy()).pipe(res);
}

function recentChatMessages(messages) {
  let start = messages.length - 1;
  let bytes = Buffer.byteLength(messages[start].content);
  // Use UTF-8 bytes as a cheap context estimate that accounts for Greek and other non-ASCII text.
  // Keep the entire latest question and a contiguous suffix of complete earlier turns.
  while (start >= 2) {
    const user = messages[start - 2];
    const assistant = messages[start - 1];
    if (user.role !== 'user' || assistant.role !== 'assistant') break;
    bytes += Buffer.byteLength(user.content) + Buffer.byteLength(assistant.content);
    if (bytes > chatPromptByteBudget) break;
    start -= 2;
  }
  return [{ role: 'system', content: chatPrompt }, ...messages.slice(start).map(({ role, content }) => ({ role, content }))];
}

async function chat(input) {
  const { messages, think = false } = input ?? {};
  if (!Array.isArray(messages) || !messages.length || messages.length > 12 || messages.at(-1)?.role !== 'user' ||
    messages.some(item => !['user', 'assistant'].includes(item?.role) || typeof item.content !== 'string' ||
      !item.content.trim() || item.content.length > 5000)) throw error(400, 'Enter a message of up to 5,000 characters.');
  if (typeof think !== 'boolean') throw error(400, 'Choose whether Qwen should think longer.');
  await startOllama();
  const request = { model, think, stream: false, keep_alive: '5m', options: think ? thinkingChatOptions : quickChatOptions,
    messages: recentChatMessages(messages) };
  let result = await ollama('/api/chat', request, 120_000);
  const thinkingLimited = think && result.done_reason === 'length' && !result.message?.content?.trim();
  if (thinkingLimited) {
    result = await ollama('/api/chat', { ...request, think: false, options: quickChatOptions }, 120_000);
  }
  const truncated = result.done_reason === 'length';
  if (!result.message?.content?.trim()) {
    throw error(502, truncated ? 'Qwen reached its reply limit before answering. Try a more focused question.'
      : 'Qwen did not return a message.');
  }
  return { content: result.message.content, ...(truncated ? { truncated } : {}), ...(thinkingLimited ? { thinkingLimited } : {}) };
}

function createAiReviewHandler({ output = path.join(root, 'output'), basePath = '', store } = {}) {
  let importing = false;
  let chats = 0;
  let continuing = false;
  // Only dashboard polls may reuse directory listings. Worker actions always
  // check the filesystem, and the selected batch's log is read on every poll.
  let listing;
  function dashboardListing(reuse, added) {
    if (!reuse || !listing || listing.added !== added || Date.now() >= listing.expires) {
      const catalog = batches(output);
      listing = { catalog, recent: store ? recentImports(catalog) : [], added, expires: Date.now() + 15000 };
    }
    return listing;
  }
  // Avoid probing thousands of flag directories on every dashboard poll.
  const savedReviews = new Map();
  function cacheReview(directory, saved) {
    const marked = Object.entries(saved.decisions || {}).some(([page, decision]) =>
      ['diagram', 'correction'].includes(decision) || Object.values(saved.checks?.[page] || {}).includes('correction'));
    savedReviews.set(directory, { humanReview: true, marked });
  }
  const human = createPageReview({ store, onSave: cacheReview });
  const getBatch = key => savedBatch(output, key);
  const flaggedLaws = () => auto.snapshot().flags.map(({ year, number }) => ({ year, numbers: [number] }));
  const hasLocalPdf = (year, number) => Boolean(fs.statSync(path.join(output, `laws-${year}`, `law-${number}-${year}.pdf`),
    { throwIfNoEntry: false })?.isFile());
  const auto = store && createAutomation({ output, getBatch,
    openBatch(batch) {
      openAutomaticBatch(batch);
      listing = undefined;
    },
    reviewSources: store.reviewSources?.bind(store),
    catalogue: input => catalogueMissing({ store, ...input }),
    waitForNetwork: delay,
    process: input => processLaw({ ...input, store }),
    batchForLaw({ year, number, key }) {
      const batch = key && getBatch(key);
      return batch?.year === year && batch.numbers.includes(number) ? batch : batchFromKey(output, `${year}-${number}-${number}`);
    },
    async initialize(signal) {
      while (batches(output).some(batch => batch.active)) await delay(1500, undefined, { signal });
      signal.throwIfAborted();
    },
    async nextBatch(current, signal) {
      const { year, numbers } = await nextLaws(store, current.year, current.first,
        { queued: flaggedLaws(), hasLocalPdf, includeArchived: true, signal });
      if (!numbers.length) return null;
      const key = `${year}-${numbers[0]}-${numbers.at(-1)}`;
      return batchFromKey(output, key, numbers);
    },
  });

  let cached;
  async function planFor(catalog, automation, fresh = false) {
    const key = [automation.added, automation.flagged, automation.build?.checked, automation.catalogue?.added, catalog.length].join(':');
    if (!fresh && cached?.key === key && Date.now() < cached.expires) return cached.plan;
    const flags = Object.fromEntries(automation.flags.map(flag => [lawId(flag.number, flag.year), flag]));
    const sources = await store.reviewSources();
    const plan = coveragePlan(sources, catalog, flags, new Set(Object.keys(flags).filter(id => needsRecheck(id, flags[id]))));
    cached = { key, plan, expires: Date.now() + 30000 };
    return plan;
  }

  function liveProgress() {
    const current = auto?.current;
    const batch = current ? getBatch(current.batchKey) : batches(output).find(item => item.active);
    if (!batch) return auto?.active ? {} : null;
    const review = reviewState(output, { ...batch, active: true });
    const law = review.laws.find(item => item.number === (current?.number || review.activeLaw));
    if (!law) return {};
    const preparing = review.activeLaw !== law.number || review.preparing;
    return { year: law.year, number: law.number, checked: preparing ? 0 : law.checked,
      total: preparing ? 0 : law.total, downloadPercent: preparing && review.activeLaw === law.number ? review.downloadPercent : undefined,
      ...(review.readingScan && review.activeLaw === law.number && { readingScan: true }),
      ...(review.scanPage && review.activeLaw === law.number && { scanPage: review.scanPage, scanPages: review.scanPages }) };
  }

  const handle = async (req, res) => {
    try {
      const host = new URL(`http://${req.headers.host}`).hostname;
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) throw error(403, 'Local AI is available on this PC.');
      const url = new URL(req.url, 'http://localhost');
      const { searchParams } = url;
      if (basePath && url.pathname === basePath && req.method === 'GET') {
        res.writeHead(308, { ...localHeaders, location: basePath + '/' + url.search });
        res.end();
        return;
      }
      const pathname = url.pathname.slice(basePath.length);
      if (req.method === 'POST') listing = undefined;
      if (req.method === 'GET' && Object.hasOwn(types, pathname)) {
        const [file, type] = types[pathname];
        sendFile(res, path.join(assets, file), `${type}; charset=utf-8`);
      } else if (req.method === 'GET' && pathname === '/api/progress') {
        json(res, 200, { progress: liveProgress() });
      } else if (req.method === 'GET' && pathname === '/api/state') {
        const automation = auto?.snapshot();
        const { catalog, recent } = dashboardListing(searchParams.has('lists'), automation?.added);
        const legacyBusy = catalog.some(batch => batch.active);
        if (automation) automation.legacyBusy = legacyBusy;
        if (automation) automation.flags = automation.flags.map(flag => {
          const directory = path.join(output, 'law-ai', flag.year, flag.number);
          if (!savedReviews.has(directory)) {
            const filename = path.join(directory, 'human-review.json');
            if (!fs.existsSync(filename)) savedReviews.set(directory, { humanReview: false });
            else {
              try { cacheReview(directory, JSON.parse(read(filename))); }
              catch { savedReviews.set(directory, { humanReview: true }); }
            }
          }
          const draft = path.join(directory, `law-${flag.number}-${flag.year}.draft.json`);
          return { ...flag, ...savedReviews.get(directory),
            pageCount: !flag.queued && /^Page \d+ /.test(flag.reason) ? readDraftDetails(draft)?.pageCount : undefined };
        });
        const automaticKey = automation?.current?.batchKey || automation?.batchKey;
        const automaticBatch = catalog.find(batch => batch.key === automaticKey);
        const selected = catalog.find(batch => batch.key === searchParams.get('batch')) ||
          (auto?.active && automaticBatch) || catalog.find(batch => batch.active) || (automation?.resumable && automaticBatch) || catalog[0];
        const modelStatus = ollama('/api/tags').catch(() => null);
        const batch = selected ? reviewState(output, { ...selected,
          active: selected.active || Boolean(auto?.active && (automation.current?.batchKey || automation.batchKey) === selected.key) }) : null;
        let recentlyAdded = [];
        if (store) {
          const selectedIds = selected?.numbers.map(number => lawId(number, selected.year)) || [];
          const ids = [...new Set([...selectedIds, ...recent.map(item => item.id)])];
          const kinds = ids.length ? await store.sourceKinds(ids, { completeOnly: true }) : new Map();
          recentlyAdded = recent.filter(item => kinds.get(item.id) === 'source_text');
          if (batch) {
            const verified = JSON.parse(read(selected.receipt, '[]'));
            const flags = new Map(automation.flags.map(flag => [lawId(flag.number, flag.year), flag.reason]));
            for (const law of batch.laws) {
              const id = lawId(law.number, law.year);
              const kind = kinds.get(id);
              law.added = kind === 'source_text';
              law.archivalScan = kind === 'archival_scan';
              law.catalogued = kind === 'gazette_metadata' || kind === 'parliament_metadata';
              law.incompleteText = kind === 'source_excerpt';
              if (law.added) {
                law.verified = verified.findLast(item => item.id === id);
                law.articles = law.verified?.articles ?? law.articles;
                delete law.preparationError;
                delete law.coverageNote;
                law.ocrDraft = false;
              } else law.automationFlag = flags.get(id);
            }
            batch.done = batch.laws.filter(law => law.added || (law.total && law.checked === law.total && law.report)).length;
            batch.blocked = batch.laws.filter(law => law.automationFlag || law.preparationError).length;
            if (batch.status !== 'running' && batch.blocked) batch.status = 'needs_attention';
            if (batch.laws.every(law => law.added)) {
              batch.status = 'complete';
              batch.lastError = '';
            }
          }
        }
        const [tags, plan] = await Promise.all([modelStatus, store?.reviewSources && planFor(catalog, automation)]);
        const summary = catalog.map(({ key, year, first, last }) => ({ key, year, first, last }));
        const lists = sha256(JSON.stringify([summary, automation?.flags]));
        const unchanged = searchParams.get('lists') === lists;
        if (unchanged && automation) delete automation.flags;
        const coverage = plan?.coverage;
        json(res, 200, { model, online: Boolean(tags?.models?.some(item => item.name === model)), coverage, reviewEditor: true,
          canWrite: Boolean(store), automation, importing, continuing, busy: importing || continuing || Boolean(auto?.active) || legacyBusy,
          lists, catalog: unchanged ? undefined : summary, batch, recentlyAdded });
      } else if (req.method === 'GET' && ['/api/findings', '/api/file'].includes(pathname)) {
        const year = searchParams.get('year');
        const number = searchParams.get('law');
        if (!yearPattern.test(year) || !numberPattern.test(number)) throw error(400, 'Invalid law identifier.');
        const directory = path.join(output, 'law-ai', year, number);
        if (pathname === '/api/findings') {
          const pages = [...checkpoints(directory)].sort(([a], [b]) => a - b).map(([page, filename]) => ({ page, findings: findings(filename) }));
          json(res, 200, { pages: pages.filter(page => page.findings.length), checked: pages.length });
        } else {
          const name = `law-${number}-${year}`;
          const kind = searchParams.get('kind');
          if (kind === 'pdf') {
            res.writeHead(302, { ...localHeaders, location: `https://api.et.gr/apiLAW/1/${year}/${number}/pdf` });
            res.end();
          }
          else if (kind === 'draft') sendFile(res, path.join(directory, `${name}.draft.json`), 'application/json', `attachment; filename="${name}.draft.json"`);
          else if (kind === 'ocr') sendFile(res, path.join(directory, 'ocr.txt'), 'text/plain; charset=utf-8', `attachment; filename="${name}-ocr-review.txt"`);
          else if (kind === 'report') sendFile(res, path.join(directory, 'review.md'), 'text/plain; charset=utf-8', `attachment; filename="${name}-review.md"`);
          else throw error(400, 'Choose a law PDF, draft, or report.');
        }
      } else if (req.method === 'GET' && pathname === '/api/review/image') {
        const bytes = await human.image(searchParams.get('token'), Number(searchParams.get('page')));
        res.writeHead(200, { ...localHeaders, 'content-type': 'image/png', 'content-length': bytes.length });
        res.end(bytes);
      } else if (req.method === 'POST' && pathname === '/api/review/open') {
        const input = await body(req);
        const batch = getBatch(input?.key);
        if (!auto || !batch?.numbers.includes(input?.number)) throw error(400, 'Choose a law from the review queue.');
        if (batch.active || (auto.current?.year === batch.year && auto.current.number === input.number)) {
          throw error(409, 'Wait for automatic checks on this law to finish.');
        }
        const id = lawId(input.number, batch.year);
        const kind = (await store.sourceKinds([id], { completeOnly: true })).get(id);
        if (kind === 'source_text' || kind === 'source_excerpt') throw error(409, 'This law already has saved text. Use the library correction workflow.');
        const flag = auto.snapshot().flags.find(item => item.year === batch.year && item.number === input.number);
        const law = reviewState(output, batch).laws.find(item => item.number === input.number);
        const manual = flag ? !/^Page \d+ (?:has findings|needs source review)/.test(flag.reason) :
          !law.report || !law.draft || Boolean(law.preparationError);
        json(res, 200, await human.open(batch, input.number, { manual }));
      } else if (req.method === 'POST' && pathname === '/api/review/reference') {
        const input = await body(req);
        json(res, 200, await human.reference(input?.token, input?.page));
      } else if (req.method === 'POST' && pathname === '/api/review/edit') {
        json(res, 200, human.edit(await body(req) || {}));
      } else if (req.method === 'POST' && pathname === '/api/review/decide') {
        const input = await body(req);
        json(res, 200, human.decide(input || {}));
      } else if (req.method === 'POST' && pathname === '/api/review/finish') {
        const input = await body(req);
        if (!auto || importing || continuing) throw error(409, 'Wait for the current import or search to finish.');
        importing = true;
        try {
          const verified = await human.finish(input || {});
          auto.clearFlags(verified.map(item => item.id));
          cached = listing = undefined;
          json(res, 200, { verified });
        } finally { importing = false; }
      } else if (req.method === 'POST' && pathname === '/api/automation/build') {
        await body(req);
        if (!store?.reviewSources) throw error(403, 'Use Local AI inside Appofasistis to build LawDB.');
        if (importing || continuing || auto.active || auto.snapshot().build) throw error(409, 'Wait for the current review or resume the library pass.');
        continuing = true;
        try {
          const plan = await planFor(batches(output), auto.snapshot(), true);
          if (!auto.build(plan)) throw error(409, 'A review is already running.');
          json(res, 202, auto.snapshot());
        } finally { continuing = false; }
      } else if (req.method === 'POST' && pathname === '/api/automation/start') {
        const input = await body(req);
        if (!auto) throw error(403, 'Use Local AI inside Appofasistis to run automatic review.');
        if (auto.active) throw error(409, 'Automatic review is already running.');
        if (importing || continuing) throw error(409, 'Wait for the current import or Gazette search to finish.');
        const batch = getBatch(input?.key);
        if (!batch) throw error(400, 'Choose a batch to start from.');
        auto.start(batch);
        json(res, 202, auto.snapshot());
      } else if (req.method === 'POST' && pathname === '/api/automation/resume') {
        await body(req);
        if (!auto) throw error(403, 'Use Local AI inside Appofasistis to resume automatic review.');
        if (importing || continuing || auto.active) throw error(409, 'Wait for the current automatic review, import, or Gazette search to finish.');
        if (!auto.resume()) throw error(409, 'There is no saved automatic review to resume.');
        json(res, 202, auto.snapshot());
      } else if (req.method === 'POST' && pathname === '/api/automation/stop') {
        await body(req);
        if (!auto) throw error(403, 'Use Local AI inside Appofasistis to stop automatic review.');
        auto.stop();
        json(res, 202, auto.snapshot());
      } else if (req.method === 'POST' && pathname === '/api/automation/retry') {
        const input = await body(req);
        if (!auto) throw error(403, 'Use Local AI inside Appofasistis to retry flagged laws.');
        if (input?.ids !== undefined && (!Array.isArray(input.ids) || input.ids.some(id => typeof id !== 'string'))) throw error(400, 'Invalid law selection.');
        if (importing || continuing || auto.active) throw error(409, 'Wait for the current automatic review or import to finish.');
        if (!auto.retry(input?.ids, input?.resume === true)) throw error(404, 'No selected laws are flagged.');
        json(res, 202, auto.snapshot());
      } else if (req.method === 'POST' && pathname === '/api/batch') {
        const input = await body(req);
        const existing = batches(output).find(batch => batch.key === input?.key);
        const batch = existing || batchFromKey(output, String(input?.key));
        if (importing || continuing || auto?.active) throw error(409, 'Wait for the current import or automatic review to finish.');
        if (auto && input?.automatic === true) {
          auto.start(batch, { singleBatch: true });
        } else {
          const remaining = existing ? reviewState(output, existing).laws.filter(law =>
            !law.total || law.checked !== law.total || !law.report).map(law => law.number) : batch.numbers;
          if (!remaining.length) throw error(409, 'This batch has completed its page checks.');
          launchBatch({ output, batch, numbers: remaining });
        }
        json(res, 202, { key: batch.key });
      } else if (req.method === 'POST' && pathname === '/api/continue') {
        const input = await body(req);
        if (!store) throw error(403, 'Use Local AI inside Appofasistis to choose the next laws.');
        const catalog = batches(output);
        const current = catalog.find(batch => batch.key === input?.key);
        if (!current) throw error(400, 'Choose a batch to continue from.');
        if (importing || continuing || auto?.active || catalog.some(batch => batch.active)) throw error(409, 'Wait for the current batch or import to finish.');
        continuing = true;
        try {
          const { year, numbers } = await nextLaws(store, current.year, current.first,
            { queued: flaggedLaws(), hasLocalPdf, includeArchived: true });
          if (!numbers.length) throw error(404, 'No earlier missing laws could be confirmed in the official Gazette search.');
          const batch = batchFromKey(output, `${year}-${numbers[0]}-${numbers.at(-1)}`, numbers);
          auto.start(batch, { singleBatch: true });
          json(res, 202, { key: batch.key, numbers });
        } finally { continuing = false; }
      } else if (req.method === 'POST' && pathname === '/api/import') {
        const input = await body(req);
        if (!store) throw error(403, 'Use Local AI inside Appofasistis to add reviewed laws.');
        const catalog = batches(output);
        const batch = catalog.find(item => item.key === input?.key);
        if (!batch || input?.reviewed !== true || !Array.isArray(input.numbers) || !input.numbers.length ||
          new Set(input.numbers).size !== input.numbers.length || input.numbers.some(number => !batch.numbers.includes(number))) {
          throw error(400, 'Select laws from this batch and confirm source review.');
        }
        if (importing || continuing || auto?.active) throw error(409, 'Wait for the current import or automatic review to finish.');
        importing = true;
        try {
          const verified = await importReviewedBatch({ output, batch, store, numbers: input.numbers, completeOnly: true });
          auto.clearFlags(verified.map(item => item.id));
          cached = listing = undefined;
          json(res, 200, { verified });
        }
        finally { importing = false; }
      } else if (req.method === 'POST' && pathname === '/api/chat') {
        chats++;
        try { json(res, 200, await chat(await body(req))); }
        finally { chats--; }
      } else {
        throw error(404, 'This page does not exist.');
      }
    } catch (issue) {
      const status = issue.status || issue.statusCode;
      if (!status) console.error(issue.message);
      json(res, status || 503, { error: status ? issue.message : 'Local AI could not finish this request. Check the local app log.' });
    }
  };
  handle.activity = () => ({ review: auto?.summary(),
    busy: Boolean(importing || continuing || chats || auto?.active || launchedWorkers.size) });
  handle.close = async () => { await auto?.stop(); await human.close(); };
  return handle;
}

module.exports = { createAiReviewHandler, batchFromKey, reviewState };
