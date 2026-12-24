'use strict';

const fs = require('node:fs');
const files = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { atomicWrite } = require('./releases');
const { assertCompleteSource, importReviewedBatch, lawId } = require('./aiImport');
const { prepareGazette, prepareScanText } = require('../../scripts/prepare-law-gazette');
const { makeDraft } = require('../../scripts/review-laws-local');
const { discoverBuildLaw } = require('./aiCoverage');
const reviewedScans = require('../../config/law-ai-reviewed-scans.json');

// Retry failures affected by each extractor upgrade once.
const reviewVersion = 5;
const extractionFailure = /^(?:The Gazette is a scan|OCR |No complete articles passed|The printed article sequence|The primary ratification|The (?:sole article|ratified text|full law text)|An article crosses a PDF-only page|Gazette page \d+ has no verified law text)/;
const scans = new Set(reviewedScans.map(scan => lawId(scan.number, scan.year)));
const idOf = law => lawId(law.number, law.year);
const turns = ['earlier', 'fresh', 'retry', 'ocr'];
function workType(law, flags) {
  if (law.checkpoint) return 'ocr';
  if (flags[idOf(law)]) return 'retry';
  return law.earlier ? 'earlier' : 'fresh';
}

// Keep one persisted queue so old passes can resume. Rotate between kinds of
// work, preserving FIFO order within each, including unfinished OCR slices.
function nextWork(build, flags) {
  for (let offset = 0; offset < turns.length; offset++) {
    const turn = ((build.turn || 0) + offset) % turns.length;
    const type = turns[turn];
    const index = build.queue.findIndex(law => workType(law, flags) === type &&
      (build.queue.length === 1 || idOf(law) !== build.lastCheckpoint));
    if (index >= 0) return { index, turn: (turn + 1) % turns.length };
    if (type === 'earlier' && !build.earlierDone && Number(build.oldest?.number) > 1) return { discoverEarlier: true };
  }
  return null;
}

function needsRecheck(id, flag) {
  if (flag.reviewVersion >= reviewVersion) return false;
  // Version 5 only changes native page extraction and the article sequence it produces.
  if (flag.reviewVersion >= 4) return /^The printed article sequence\b/.test(flag.reason);
  if (scans.has(id) || extractionFailure.test(flag.reason)) return true;
  if ((flag.reviewVersion ?? 0) < 3 && /^Page \d+ (?:has findings|needs source review)/.test(flag.reason)) return true;
  if (flag.reviewVersion >= 1) return false;
  return /^(The printed law number, date, title, or Gazette issue could not be verified\.|fetch failed)/.test(flag.reason) ||
    flag.reason.includes('law-ai-reviewed-scans.json');
}

function upgradeQueue(output, flags, queue) {
  const pending = new Set(queue.map(law => lawId(law.number, law.year)));
  const eligible = Object.entries(flags).filter(([id, flag]) => !pending.has(id) && needsRecheck(id, flag));
  const pages = eligible.filter(([, flag]) => !extractionFailure.test(flag.reason))
    .map(([, { year, number, batchKey }]) => {
      const file = path.join(output, 'law-ai', year, number, `law-${number}-${year}.draft.json`);
      return { year, number, key: batchKey, size: fs.statSync(file, { throwIfNoEntry: false })?.size ?? Infinity };
    })
    .sort((a, b) => a.size - b.size)
    .map(({ size, ...law }) => law);
  // Alternate expensive scans and supplements with the existing pass.
  const groups = [[], [], []];
  for (const [, flag] of eligible) {
    if (!extractionFailure.test(flag.reason)) continue;
    const group = /article sequence/.test(flag.reason) ? 0 : /scan|OCR/.test(flag.reason) ? 2 : 1;
    groups[group].push({ year: flag.year, number: flag.number, key: flag.batchKey });
  }
  const combined = [...pages];
  const rounds = Math.max(...groups.map(group => group.length), Math.ceil(queue.length / 4));
  for (let i = 0; i < rounds; i++) {
    for (const group of groups) if (group[i]) combined.push(group[i]);
    combined.push(...queue.slice(i * 4, i * 4 + 4));
  }
  return combined;
}

function pendingRechecks(output, flags) {
  const candidates = [];
  for (const [id, flag] of Object.entries(flags)) {
    if (!needsRecheck(id, flag)) continue;
    if (scans.has(id)) {
      candidates.push({ id, size: 0, partial: false });
      continue;
    }
    const staged = path.join(output, 'laws-' + flag.year, `law-${flag.number}-${flag.year}.json`);
    const size = fs.statSync(staged, { throwIfNoEntry: false })?.size;
    // An old draft orders the queue only. Always regenerate the text from the official PDF.
    let partial = false;
    if (size && size <= 1024 * 1024) {
      try {
        const draft = JSON.parse(fs.readFileSync(staged, 'utf8').replace(/^\uFEFF/, ''));
        partial = Boolean(draft.coverage_note || draft.annex || draft.pdf_only_pages?.length);
      } catch { partial = true; }
    }
    candidates.push({ id, size: size ?? Number.MAX_SAFE_INTEGER, partial });
  }
  return candidates.sort((a, b) => Number(a.partial) - Number(b.partial) || a.size - b.size).map(item => item.id);
}

async function reviewLaw({ output, input, batch, number, signal }) {
  const stdout = fs.openSync(batch.log, 'a');
  const stderr = fs.openSync(batch.errors, 'a');
  try {
    await new Promise((resolve, reject) => {
      const script = path.join(__dirname, '..', '..', 'scripts', 'review-laws-local.js');
      const child = spawn(process.execPath, [script, `--year=${batch.year}`, `--only=${number}`, `--output=${output}`,
        `--input=${input}`, '--automatic'],
        { windowsHide: true, signal, stdio: ['ignore', stdout, stderr] });
      let failed;
      child.once('error', issue => { failed = issue; });
      // Wait until the worker has released its file handles, even on Stop.
      child.once('close', code => failed ? reject(failed) : code === 0 ? resolve() :
        reject(new Error('The review did not finish. Open the saved findings or retry later.')));
    });
  } finally {
    fs.closeSync(stdout);
    fs.closeSync(stderr);
  }
}

async function processLaw({ output, batch, number, signal, store, pageBudget }) {
  const id = lawId(number, batch.year);
  const sources = await store.sourceKinds([id], { completeOnly: true });
  if (sources.get(id) === 'source_text') return false;
  if (sources.get(id) === 'source_excerpt') throw new Error('The saved text has coverage limits. It needs a complete source review.');
  signal.throwIfAborted();
  fs.mkdirSync(batch.directory, { recursive: true });
  const log = line => fs.appendFileSync(batch.log, line + '\n');
  const tempRoot = await files.realpath(os.tmpdir());
  const scratch = await files.mkdtemp(path.join(tempRoot, 'appofasistis-law-'));
  try {
    const name = `law-${number}-${batch.year}`;
    const input = path.join(scratch, `laws-${batch.year}`);
    const ocrCache = path.join(batch.directory, number);
    let proof = await prepareGazette({ output: scratch, year: batch.year, number, verify: true, allowScan: true,
      log, signal, ocrCache, pageBudget });
    const scan = proof.scan;
    if (scan) {
      const reviewDraft = path.join(batch.directory, number, 'ocr.txt');
      proof = await prepareScanText({ output: scratch, scan, reviewDraft, signal, log, pageBudget });
    }
    const extraction = JSON.parse(await files.readFile(path.join(input, name + '.json'), 'utf8'));
    assertCompleteSource(extraction, proof);
    if (scan) {
      atomicWrite(path.join(batch.directory, number, name + '.draft.json'), JSON.stringify(makeDraft(extraction), null, 2));
      log(`${name}: staged ${proof.articles} articles across a ${scan.page_count}-page original.`);
    } else {
      try { await startReviewRuntime(); }
      catch (issue) { throw Object.assign(issue, { pauseAutomation: true }); }
      signal.throwIfAborted();
      await reviewLaw({ output, input, batch, number, signal });
    }
    signal.throwIfAborted();
    const saved = await importReviewedBatch({ output: scratch, batch, store, numbers: [number],
      sourceProof: proof, completeOnly: true, signal });
    return Boolean(saved.length);
  } finally {
    if (path.dirname(scratch) === tempRoot && path.basename(scratch).startsWith('appofasistis-law-')) {
      await files.rm(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  }
}

async function startReviewRuntime() {
  const { model, ollama, startOllama } = require('../../scripts/review-laws-local');
  await startOllama();
  const tags = await ollama('/api/tags');
  if (!tags.models?.some(item => item.name === model)) throw new Error('The local Qwen model is unavailable.');
}

function createAutomation({ output, getBatch, nextBatch, openBatch, process, batchForLaw, reviewSources, catalogue,
  waitForNetwork, discover = discoverBuildLaw, initialize = async () => {} }) {
  const filename = path.join(output, 'law-ai', 'automation.json');
  const empty = { status: 'idle', batchKey: null, remaining: [], flags: {}, added: 0, scansSaved: 0 };
  let state = fs.existsSync(filename) ? JSON.parse(fs.readFileSync(filename, 'utf8')) : empty;
  if (['running', 'stopping'].includes(state.status)) {
    state = { ...state, status: 'stopped', current: null, message: 'The previous run was interrupted. Its progress is saved.' };
  }
  let task;
  let aborter;
  let catalogueStatus;

  function canResume() {
    return ['stopped', 'paused'].includes(state.status) && Boolean(state.build || state.retries?.length || (!state.retryOnly && state.batchKey));
  }

  function save(changes) {
    const updated = { ...state, ...changes };
    atomicWrite(filename, JSON.stringify(updated));
    state = updated;
  }

  async function attempt(batch, number, signal, progress = {}, previous) {
    const id = lawId(number, batch.year);
    openBatch(batch);
    save({ current: { number, year: batch.year, batchKey: batch.key }, message: '',
      ...(state.build && { build: { ...state.build, activeKey: batch.key } }) });
    let added = false;
    let failure;
    try {
      added = await process({ output, batch, number, signal, pageBudget: progress.build ? 6 : 0 });
    } catch (issue) {
      signal.throwIfAborted();
      if (issue.pauseAutomation || issue.status === 503 || issue.code === 'ENOSPC' || issue.name === 'TimeoutError' ||
          /^(fetch failed|Official Gazette download returned HTTP (403|429|5\d\d))/.test(issue.message)) throw issue;
      const reason = issue.message.slice(0, 400);
      if (progress.build && /^OCR checkpoint saved\. Continue from PDF page \d+\.$/.test(reason)) {
        const build = progress.build;
        const work = { year: batch.year, number, key: batch.key, checkpoint: reason };
        if (previous?.checkpoint !== reason) {
          build.queue = [...build.queue, work];
          build.checked--;
          build.lastCheckpoint = id;
          save({ current: null, ...progress });
          return;
        }
      }
      failure = { batchKey: batch.key, number, year: batch.year, reason, reviewVersion };
    }
    // A reviewer can finish a different law while this one is running.
    const flags = { ...state.flags };
    if (failure) flags[id] = failure;
    else delete flags[id];
    if (progress.build) {
      progress.build.activeKey = batch.key;
      // This attempt also satisfies any suspended batch or retry for the same law.
      if (state.retries?.includes(id)) progress.retries = state.retries.filter(item => item !== id);
      if (state.batchKey?.startsWith(batch.year + '-')) progress.remaining = state.remaining.filter(item => item !== number);
    }
    save({ flags, added: state.added + Number(added === true), current: null, ...progress });
  }

  async function runBuild(signal) {
    // Reconcile saved work once on resume, including imports made outside this worker.
    const sources = reviewSources ? await reviewSources() : new Map();
    signal.throwIfAborted();
    const flags = { ...state.flags };
    for (const id of Object.keys(flags)) if (sources.get(id) === 'source_text') delete flags[id];
    const upgrading = state.build.reviewVersion !== reviewVersion;
    const pending = upgrading ? upgradeQueue(output, flags, state.build.queue) : state.build.queue;
    const unique = new Map();
    for (const law of pending) {
      const id = idOf(law);
      if (['source_text', 'source_excerpt'].includes(sources.get(id))) continue;
      if (!law.checkpoint && flags[id] && !needsRecheck(id, flags[id])) continue;
      if (!unique.has(id) || law.checkpoint) unique.set(id, law);
    }
    if (state.build.found) unique.delete(idOf(state.build.found));
    // The selective v5 migration must not reset a paused pass's existing rotation.
    const turn = upgrading && state.build.reviewVersion !== 4 && pending.length && flags[idOf(pending[0])]
      ? turns.indexOf('retry') : state.build.turn;
    save({ flags, build: { ...state.build, turn, reviewVersion, queue: [...unique.values()] },
      retries: state.retries?.filter(id => flags[id]) });
    while (!signal.aborted) {
      const build = state.build;
      if (!build.found && (build.latest || build.gaps.length)) {
        const update = await discover(build, signal);
        signal.throwIfAborted();
        if (update.found) {
          const id = idOf(update.found);
          if (state.flags[id] || ['source_text', 'source_excerpt'].includes(sources.get(id)) ||
              build.queue.some(item => idOf(item) === id)) update.found = null;
        }
        save({ build: { ...build, ...update } });
        continue;
      }
      const work = build.found ? { turn: build.turn } : nextWork(build, state.flags);
      if (!work) {
        save({ status: 'stopped', build: null, message: `Library pass finished. ${build.checked} checked, ${build.unconfirmed || 0} gaps unconfirmed. See coverage and flagged laws.` });
        return;
      }
      if (work.discoverEarlier) {
        const batch = await nextBatch({ first: build.oldest.number, year: build.oldest.year }, signal);
        signal.throwIfAborted();
        if (!batch || Number(batch.year) < 1974) {
          save({ build: { ...build, earlierDone: true } });
          continue;
        }
        if (Number(batch.last) >= Number(build.oldest.number)) throw new Error('The Gazette search did not advance to earlier laws.');
        openBatch(batch);
        const earlier = batch.numbers.map(number => ({ year: batch.year, number, key: batch.key, earlier: true }));
        save({ build: { ...build, queue: [...build.queue, ...earlier], oldest: earlier[0] } });
        continue;
      }
      const queue = build.queue.slice();
      const law = build.found || queue.splice(work.index, 1)[0];
      await attempt(batchForLaw(law), law.number, signal, { build: {
        ...build, found: null, queue, lastCheckpoint: null, turn: work.turn, checked: build.checked + 1,
      } }, law);
    }
  }

  async function buildLibrary(signal) {
    const controller = new AbortController();
    const background = catalogue?.({
      signal: AbortSignal.any([signal, controller.signal]),
      candidates: () => [...(state.build?.queue || []), ...Object.values(state.flags)],
      report: status => { catalogueStatus = status; },
    }).catch(issue => {
      if (!signal.aborted && !controller.signal.aborted) {
        catalogueStatus = { ...catalogueStatus, message: 'Catalogue paused. ' + issue.message };
      }
    });
    try {
      let failures = 0;
      while (!signal.aborted) {
        const checked = state.build.checked;
        try {
          return await runBuild(signal);
        } catch (issue) {
          signal.throwIfAborted();
          const network = issue.name === 'TimeoutError' || /^(fetch failed|Official Gazette download returned HTTP (429|5\d\d)|Could not reach the National Printing House|The National Printing House is limiting requests)/.test(issue.message);
          if (!waitForNetwork || !network || issue.pauseAutomation) throw issue;
          if (state.build.checked > checked) failures = 0;
          const seconds = Math.min(60 * 2 ** failures++, 900);
          save({ current: null, message: `Gazette connection interrupted. Retrying in ${seconds} seconds.` });
          await waitForNetwork(seconds * 1000, undefined, { signal });
          save({ message: '' });
        }
      }
    } finally {
      controller.abort();
      await background;
      catalogueStatus = undefined;
    }
  }

  async function run(signal) {
    await initialize(signal);
    // A targeted retry can run between library sessions. Commit each result
    // together with its removal from the saved queue, even across a restart.
    if (state.build?.selectedRetries) {
      while (state.build.selectedRetries.length) {
        signal.throwIfAborted();
        const [id, ...selectedRetries] = state.build.selectedRetries;
        const flag = state.flags[id];
        const batch = flag && getBatch(flag.batchKey);
        const build = { ...state.build, selectedRetries };
        if (!batch) {
          save({ build });
          continue;
        }
        build.queue = build.queue.filter(item => idOf(item) !== id);
        if (build.found && idOf(build.found) === id) build.found = null;
        build.checked++;
        await attempt(batch, flag.number, signal, { build }, state.build.queue.find(item => idOf(item) === id));
      }
      const { selectedRetries, ...build } = state.build;
      save({ status: 'stopped', build, current: null, message: 'Selected retries finished. Resume the library pass to continue queued work.' });
      return;
    }
    if (state.build) return buildLibrary(signal);
    // Keep an interrupted retry list intact. A single-batch request must
    // never expand into a review of the entire library.
    let checkBacklog = !state.singleBatch && !state.retryOnly && !state.retries?.length;
    while (!signal.aborted) {
      if (state.retries?.length) {
        const [id, ...retries] = state.retries;
        const flag = state.flags[id];
        const retryBatch = flag && getBatch(flag.batchKey);
        if (retryBatch) await attempt(retryBatch, flag.number, signal);
        save({ retries });
        if (!retries.length && state.retryOnly) {
          save({ status: 'stopped', retryOnly: false });
          return;
        }
        continue;
      }
      let batch = getBatch(state.batchKey);
      if (!batch) throw new Error('The saved batch is no longer available. Choose a batch to start from.');
      if (!state.remaining.length) {
        if (state.singleBatch) {
          save({ status: 'complete', current: null, message: '' });
          return;
        }
        if (checkBacklog) {
          checkBacklog = false;
          const retries = pendingRechecks(output, state.flags);
          if (retries.length) {
            save({ retries });
            continue;
          }
        }
        batch = await nextBatch(batch, signal);
        signal.throwIfAborted();
        if (!batch) {
          save({ status: 'complete', current: null, message: 'No earlier missing laws were confirmed in the Gazette catalogue.' });
          return;
        }
        openBatch(batch);
        save({ batchKey: batch.key, remaining: [...batch.numbers] });
      }
      const number = state.remaining[0];
      // The selected batch is an explicit request to recheck its members.
      // Discovery already excludes flagged laws from subsequent batches.
      await attempt(batch, number, signal);
      save({ current: null, remaining: state.remaining.slice(1) });
    }
  }

  function startTask() {
    aborter = new AbortController();
    const { signal } = aborter;
    task = Promise.resolve().then(() => run(signal)).catch(issue => {
      if (!signal.aborted) save({ status: 'paused', current: null, message: issue.message });
    }).finally(() => {
      try { if (signal.aborted) save({ status: 'stopped', current: null, message: '' }); }
      finally { task = undefined; }
    });
    task.catch(console.error);
  }

  return {
    get active() { return Boolean(task); },
    get current() { return state.current; },
    summary() {
      return { status: state.status, checked: state.build?.checked, pending: state.build?.queue.length };
    },
    flagsFor(key) { return Object.values(state.flags).filter(flag => flag.batchKey === key); },
    clearFlags(ids) {
      if (!ids.some(id => state.flags[id])) return;
      const flags = { ...state.flags };
      for (const id of ids) delete flags[id];
      save({ flags });
    },
    snapshot() {
      const { flags, remaining, retries, retryOnly, singleBatch, build, ...status } = state;
      const queued = new Set(build?.queue.map(item => lawId(item.number, item.year)));
      const counts = { fresh: 0, earlier: 0, retry: 0, ocr: 0 };
      if (build) for (const law of build.queue) counts[workType(law, flags)]++;
      const flagged = Object.entries(flags).map(([id, flag]) => queued.has(id) ? { ...flag, queued: true } : flag);
      return { ...status, catalogue: catalogueStatus, batchKey: build?.activeKey || status.batchKey,
        remaining: build ? 0 : remaining.length, retriesRemaining: build ? build.selectedRetries?.length || 0 : retries?.length || 0,
        retryOnly: build ? Boolean(build.selectedRetries) : Boolean(retryOnly), preservesBuildOnRetry: true,
        ...(build && { build: { checked: build.checked, pending: build.queue.length, unconfirmed: build.unconfirmed || 0,
          ocrPaused: counts.ocr, newLaws: counts.fresh + counts.earlier, rechecks: counts.retry,
          oldest: build.oldest && { year: build.oldest.year, number: build.oldest.number } } }),
        resumable: canResume(), flagged: flagged.length, flags: flagged.reverse() };
    },
    build(plan) {
      if (task || state.build) return false;
      const flags = { ...state.flags };
      for (const id of plan.resolved) delete flags[id];
      save({ status: 'running', current: null, flags, message: '', build: { ...plan.build, reviewVersion } });
      startTask();
      return true;
    },
    start(batch, { singleBatch = false } = {}) {
      if (task) return;
      const existing = getBatch(batch.key);
      if (!existing || !existing.active && existing.numbers.join(',') !== batch.numbers.join(',')) openBatch(batch);
      save({ status: 'running', build: null, batchKey: batch.key, remaining: [...batch.numbers], current: null, message: '',
        retries: [], retryOnly: false, singleBatch });
      startTask();
    },
    resume() {
      if (task || !canResume()) return false;
      let retries = state.retries;
      if (!state.build && !retries?.length && !state.retryOnly && !state.singleBatch) {
        const year = getBatch(state.batchKey)?.year;
        const pending = new Set(state.remaining.map(number => lawId(number, year)));
        retries = pendingRechecks(output, state.flags).filter(id => !pending.has(id));
      }
      save({ status: 'running', retries, current: null, message: '' });
      startTask();
      return true;
    },
    retry(ids, resume) {
      const retries = [...new Set(ids || Object.keys(state.flags))].filter(id => state.flags[id]);
      if (task || state.build?.selectedRetries || !retries.length) return false;
      if (state.build) {
        save({ status: 'running', build: { ...state.build, selectedRetries: retries }, current: null, message: '' });
      } else save({ status: 'running', retries, retryOnly: !resume, current: null, message: '' });
      startTask();
      return true;
    },
    stop() {
      if (task && !aborter.signal.aborted) {
        save({ status: 'stopping' });
        aborter.abort();
      }
      return task;
    },
  };
}

module.exports = { createAutomation, processLaw, needsRecheck };
