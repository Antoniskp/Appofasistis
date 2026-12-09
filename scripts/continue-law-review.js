'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');
const { archiveGazettePdf } = require('../src/localLaw/aiGazetteArchive');
const { LawStore } = require('../src/localLaw/store');
const { prepareGazette } = require('./prepare-law-gazette');

async function main() {
  const { values, positionals: [year, ...numbers] } = parseArgs({ options: { output: { type: 'string' } }, allowPositionals: true });
  if (!/^\d{4}$/.test(year) || !numbers.length || numbers.length > 10 || numbers.some(number => !/^[1-9]\d{0,5}$/.test(number))) {
    throw new Error('Expected a year and up to ten law numbers.');
  }
  const root = path.join(__dirname, '..');
  const output = values.output || path.join(root, 'output');
  const archiveSettings = process.env.APPOFASISTIS_GAZETTE_ARCHIVE_DB;
  delete process.env.APPOFASISTIS_GAZETTE_ARCHIVE_DB;
  const store = archiveSettings && new LawStore({ ...JSON.parse(archiveSettings), recoverInterruptedJobs: false });
  const ready = [];
  try {
    let onPdfReady;
    if (store) {
      try {
        await store.ready;
        onPdfReady = (filename, proof) => archiveGazettePdf(store, filename, proof);
      } catch (issue) {
        console.error('PDF archive needs attention. ' + issue.message);
      }
    }
    for (const number of numbers) {
      try {
        await prepareGazette({ output, year, number, onPdfReady });
        ready.push(number);
      } catch (issue) {
        console.error(`law-${number}-${year}: preparation needs attention. ${issue.message}`);
      }
    }
  } finally {
    if (store) await store.close();
  }
  if (!ready.length) return 1;
  const result = spawnSync(process.execPath, [path.join(__dirname, 'review-laws-local.js'), `--year=${year}`, `--only=${ready.join(',')}`, `--output=${output}`],
    { windowsHide: true, stdio: 'inherit' });
  if (result.error) throw result.error;
  return result.status === 0 && ready.length === numbers.length ? 0 : 1;
}

main().then(code => { process.exitCode = code; }).catch(issue => {
  console.error(issue.message);
  process.exitCode = 1;
});
