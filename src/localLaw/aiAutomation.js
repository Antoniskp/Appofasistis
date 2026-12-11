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

async function processLaw({ output, batch, number, signal, store }) {
  const id = lawId(number, batch.year);
  const sources = await store.sourceKinds([id], { completeOnly: true });
  if (sources.get(id) === 'source_text') return false;
  if (sources.get(id) === 'source_excerpt') throw new Error('The saved text is an excerpt. It needs a complete source review.');
  signal.throwIfAborted();
  fs.mkdirSync(batch.directory, { recursive: true });
  const log = line => fs.appendFileSync(batch.log, line + '\n');
  const tempRoot = await files.realpath(os.tmpdir());
  const scratch = await files.mkdtemp(path.join(tempRoot, 'appofasistis-law-'));
  try {
    const name = `law-${number}-${batch.year}`;
    const input = path.join(scratch, `laws-${batch.year}`);
    let proof = await prepareGazette({ output: scratch, year: batch.year, number, verify: true, allowScan: true, log, signal });
    const scan = proof.scan;
    if (scan) {
      const reviewDraft = path.join(batch.directory, number, 'ocr.txt');
      proof = await prepareScanText({ output: scratch, scan, reviewDraft, signal, log });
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
      sourceProof: proof, completeOnly: true, retainPdf: false, signal });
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

function createAutomation({ output, getBatch, nextBatch, openBatch, process, initialize = async () => {} }) {
  const filename = path.join(output, 'law-ai', 'automation.json');
  const empty = { status: 'idle', batchKey: null, remaining: [], flags: {}, added: 0, scansSaved: 0 };
  let state = fs.existsSync(filename) ? JSON.parse(fs.readFileSync(filename, 'utf8')) : empty;
  if (['running', 'stopping'].includes(state.status)) {
    state = { ...state, status: 'stopped', current: null, message: 'The previous run was interrupted. Its progress is saved.' };
  }
  let task;
  let aborter;

  function canResume() {
    return ['stopped', 'paused'].includes(state.status) && Boolean(state.retries?.length || (!state.retryOnly && state.batchKey));
  }

  function save(changes) {
    const updated = { ...state, ...changes };
    atomicWrite(filename, JSON.stringify(updated));
    state = updated;
  }

  async function attempt(batch, number, signal) {
    const id = lawId(number, batch.year);
    openBatch(batch);
    save({ current: { number, year: batch.year, batchKey: batch.key }, message: '' });
    let added = false;
    const flags = { ...state.flags };
    try {
      added = await process({ output, batch, number, signal });
      delete flags[id];
    } catch (issue) {
      signal.throwIfAborted();
      if (issue.pauseAutomation) throw issue;
      const reason = issue.message.slice(0, 400);
      flags[id] = { batchKey: batch.key, number, year: batch.year, reason };
    }
    save({ flags, added: state.added + Number(added === true), current: null });
  }

  async function run(signal) {
    await initialize(signal);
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
      const id = lawId(number, batch.year);
      if (!state.flags[id]) await attempt(batch, number, signal);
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
    flagsFor(key) { return Object.values(state.flags).filter(flag => flag.batchKey === key); },
    clearFlags(ids) {
      if (!ids.some(id => state.flags[id])) return;
      const flags = { ...state.flags };
      for (const id of ids) delete flags[id];
      save({ flags });
    },
    snapshot() {
      const { flags, remaining, retries, retryOnly, singleBatch, ...status } = state;
      const flagged = Object.values(flags);
      return { ...status, remaining: remaining.length, retriesRemaining: retries?.length || 0, retryOnly: Boolean(retryOnly),
        resumable: canResume(), flagged: flagged.length, flags: flagged.reverse() };
    },
    start(batch, { singleBatch = false } = {}) {
      if (task) return;
      const resume = state.batchKey === batch.key && ['stopped', 'paused'].includes(state.status);
      const existing = getBatch(batch.key);
      if (!existing || !existing.active && existing.numbers.join(',') !== batch.numbers.join(',')) openBatch(batch);
      save({ status: 'running', batchKey: batch.key, remaining: resume ? state.remaining : [...batch.numbers], current: null, message: '',
        retries: resume ? state.retries : [], retryOnly: false, singleBatch });
      startTask();
    },
    resume() {
      if (task || !canResume()) return false;
      save({ status: 'running', current: null, message: '' });
      startTask();
      return true;
    },
    retry(ids, resume) {
      const retries = [...new Set(ids || Object.keys(state.flags))].filter(id => state.flags[id]);
      if (task || !retries.length) return false;
      save({ status: 'running', retries, retryOnly: !resume, current: null, message: '' });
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

module.exports = { createAutomation, processLaw };
