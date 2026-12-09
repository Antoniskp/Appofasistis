'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { promisify, isDeepStrictEqual } = require('node:util');
const { downloadOfficialGazette } = require('./download-official-gazette');
const { atomicWrite, sha256 } = require('../src/localLaw/releases');

const run = promisify(execFile);
const root = path.join(__dirname, '..');
const readSource = async filename => {
  try { return JSON.parse((await fs.readFile(filename, 'utf8')).replace(/^\uFEFF/, '')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
};

async function runStage(directory, year, number, target, signal) {
  const python = process.env.LAWDB_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const pythonPath = [path.join(root, '.runtime', 'law-ai', 'python'), process.env.PYTHONPATH].filter(Boolean).join(path.delimiter);
  const env = { ...process.env, PYTHONPATH: pythonPath, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf8' };
  try {
    const { stdout } = await run(python, [path.join(__dirname, 'stage-official-law.py'), directory, year, number, target],
      { env, windowsHide: true, timeout: 180_000, encoding: 'utf8', signal });
    return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
  } catch (error) {
    signal?.throwIfAborted();
    throw new Error(error.stderr?.trim().split(/\r?\n/).at(-1) || error.message, { cause: error });
  }
}

function identifyGazette(directory, year, number, signal) {
  return runStage(directory, year, number, '--identify', signal);
}

function identifyGazettes(directory, year, numbers) {
  return runStage(directory, year, numbers.join(','), '--identify-many');
}

async function prepareGazette({ output, year, number, verify = false, log = console.log, signal, onPdfReady }) {
  const name = `law-${number}-${year}`;
  const directory = path.join(output, `laws-${year}`);
  const base = path.join(directory, name);
  await fs.mkdir(directory, { recursive: true });
  signal?.throwIfAborted();
  log(`${name}: preparing official Gazette.`);
  try { await fs.access(base + '.pdf'); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await downloadOfficialGazette(year, number, base + '.pdf', (received, total) =>
      log(`${name}: downloaded ${Math.round(received / total * 100)}% of the official Gazette.`), signal);
  }
  if (onPdfReady) {
    try {
      const identity = await identifyGazette(directory, year, number, signal);
      await onPdfReady(base + '.pdf', identity);
    } catch (error) {
      signal?.throwIfAborted();
      log(`${name}: PDF archive needs attention. ${error.message}`);
    }
    signal?.throwIfAborted();
  }
  const filename = base + '.json';
  const prior = await readSource(filename);
  if (prior && !verify) return;
  const temporary = filename + '.' + randomUUID() + '.tmp';
  try {
    const evidence = await runStage(directory, year, number, temporary, signal);
    signal?.throwIfAborted();
    const extracted = await readSource(temporary);
    if (!extracted || !extracted.sections.length) throw new Error('No articles were extracted from the Gazette.');
    if (!prior) {
      const bytes = await fs.readFile(temporary);
      signal?.throwIfAborted();
      atomicWrite(filename, bytes);
      return { hash: sha256(bytes), ...evidence };
    }
    // Keep an existing extraction and its checkpoints if the Gazette reproduces
    // the text, source spans and coverage. Only the printed metadata can be fixed here.
    const sourceFields = ['sha256', 'number', 'year', 'source_url', 'page_count', 'sections', 'closing', 'annex'];
    if (!sourceFields.every(field => isDeepStrictEqual(prior[field], extracted[field])) ||
        !isDeepStrictEqual(prior.pdf_only_pages || [], extracted.pdf_only_pages || []) ||
        (prior.coverage || 'articles') !== (extracted.coverage || 'articles') || prior.coverage_note !== extracted.coverage_note) {
      throw new Error('The saved draft differs from a fresh Gazette extraction. Its text or coverage needs review.');
    }
    const printed = ['title', 'fek_number', 'published_at'];
    if (printed.some(field => prior[field] !== extracted[field])) {
      for (const field of printed) prior[field] = extracted[field];
      atomicWrite(filename, JSON.stringify(prior, null, 2) + '\n');
      log(`${name}: corrected draft metadata from the Gazette masthead.`);
    }
    return { hash: sha256(await fs.readFile(filename)), ...evidence };
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

module.exports = { identifyGazette, identifyGazettes, prepareGazette };
