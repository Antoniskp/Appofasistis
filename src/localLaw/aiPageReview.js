'use strict';

const fs = require('node:fs');
const files = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { prepareGazette } = require('../../scripts/prepare-law-gazette');
const { model, ollama } = require('../../scripts/review-laws-local');
const { atomicWrite } = require('./releases');
const { prepareReviewedLaw, importReviewedBatch } = require('./aiImport');

const problem = (message, status = 409) => Object.assign(new Error(message), { status });
const execute = promisify(execFile);

async function renderPage(pdf, page) {
  const bundled = path.join(__dirname, '../../.runtime/law-ai/poppler/pdftoppm.exe');
  const { stdout } = await execute(fs.existsSync(bundled) ? bundled : 'pdftoppm',
    ['-f', String(page), '-l', String(page), '-scale-to', '2200', '-singlefile', '-png', pdf],
    { windowsHide: true, timeout: 30000, maxBuffer: 24 * 1024 * 1024, encoding: 'buffer' });
  if (!stdout.length) throw problem('This page could not be rendered.', 422);
  return stdout;
}

// Keep one temporary original open on this PC. Only page decisions and their
// evidence fingerprint survive closing the viewer or restarting the app.
function createPageReview({ store, prepare = prepareGazette, render = renderPage }) {
  let active;
  let timer;
  let busy = false;
  async function close() {
    clearTimeout(timer);
    const previous = active;
    active = undefined;
    if (previous) await files.rm(previous.output, { recursive: true, force: true, maxRetries: 3 });
  }
  function touch() {
    clearTimeout(timer);
    timer = setTimeout(() => close().catch(console.error), 30 * 60 * 1000);
    timer.unref();
  }
  function session(token) {
    if (!active || active.token !== token) throw problem('Review expired or changed. Reopen this law.');
    touch();
    return active;
  }
  function snapshot() {
    const { token, number, batch, evidence, decisions } = active;
    return { token, number, year: batch.year, title: evidence.title, pages: evidence.pages,
      issues: evidence.issues, decisions };
  }
  function save(changes) {
    const decisions = { ...active.decisions, ...changes };
    atomicWrite(active.filename, JSON.stringify({ key: active.evidence.key, extraction: active.proof.hash,
      updated: new Date().toISOString(), decisions }, null, 2));
    active.decisions = decisions;
  }
  function validatePage(review, page) {
    if (!Number.isInteger(page) || page < 1 || page > review.evidence.pages.length) throw problem('Invalid page.', 400);
  }
  return {
    close,
    async open(batch, number) {
      if (busy) throw problem('Wait for the current review request.');
      busy = true;
      try {
        await close();
        const output = await files.mkdtemp(path.join(os.tmpdir(), 'lawdb-page-review-'));
        try {
          const proof = await prepare({ output, number, year: batch.year, verify: true, log() {} });
          const tags = await ollama('/api/tags');
          const digest = tags.models?.find(item => item.name === model)?.digest;
          if (!digest) throw problem('Start the local Qwen model to identify this review.', 503);
          const evidence = prepareReviewedLaw(output, batch, number, digest, [], proof, { completeOnly: true, inspect: true });
          const filename = path.join(batch.directory, number, 'human-review.json');
          const saved = fs.existsSync(filename) && JSON.parse(fs.readFileSync(filename, 'utf8'));
          const decisions = saved?.key === evidence.key ? saved.decisions : {};
          const pdf = path.join(output, 'laws-' + batch.year, `law-${number}-${batch.year}.pdf`);
          active = { token: randomUUID(), output, number, batch, proof, evidence, filename, decisions, pdf, rendered: new Set() };
          touch();
          return snapshot();
        } catch (issue) {
          await files.rm(output, { recursive: true, force: true, maxRetries: 3 });
          if (issue.status) throw issue;
          throw problem('Could not reconstruct the exact draft. Retry the law to refresh its checks. ' + issue.message.slice(0, 180), 422);
        }
      } finally { busy = false; }
    },
    async image(token, page) {
      const current = session(token);
      validatePage(current, page);
      const bytes = await render(current.pdf, page);
      current.rendered.add(page);
      return bytes;
    },
    decide({ token, page, decision }) {
      if (busy) throw problem('Wait for the current review request.');
      const current = session(token);
      validatePage(current, page);
      if (!['matches', 'correction', 'pending'].includes(decision)) throw problem('Invalid review decision.', 400);
      if (decision === 'matches' && !current.rendered.has(page)) throw problem('Open the original page before confirming it.', 400);
      save({ [page]: decision });
      return current.decisions;
    },
    async finish({ token, reviewed }) {
      if (busy) throw problem('Wait for the current review request.');
      const { output, batch, number, proof, evidence, decisions } = session(token);
      if (reviewed !== true || Object.values(decisions).includes('correction') ||
          evidence.issues.some(issue => decisions[issue.page] !== 'matches')) {
        throw problem('Check each flagged page and confirm that the draft is complete before importing.', 400);
      }
      busy = true;
      clearTimeout(timer);
      try {
        const verified = await importReviewedBatch({ output, batch, store, numbers: [number],
          completeOnly: true, sourceProof: proof, confirmation: evidence.key });
        if (!verified.length) throw problem('LawDB already has a source for this law. Check the library.');
        await close();
        return verified;
      } finally {
        busy = false;
        if (active) touch();
      }
    },
  };
}

module.exports = { createPageReview };
