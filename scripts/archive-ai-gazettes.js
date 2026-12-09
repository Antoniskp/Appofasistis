'use strict';

require('dotenv').config();
const fs = require('node:fs/promises');
const path = require('node:path');
const { identifyGazettes } = require('./prepare-law-gazette');
const { archiveGazettePdf } = require('../src/localLaw/aiGazetteArchive');
const { LawStore } = require('../src/localLaw/store');
const { graphSettings } = require('../src/localLaw/runtime');

const yearFolder = /^laws-([1-9]\d{3})$/;
const lawFile = /^law-([1-9]\d{0,5})-(\d{4})\.pdf$/;

async function archiveYear(store, directory, year, saved) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const numbers = entries.flatMap(entry => {
    const match = lawFile.exec(entry.name);
    return entry.isFile() && match?.[2] === year ? [match[1]] : [];
  });
  let archived = 0;
  let alreadySaved = 0;
  const unverified = [];
  // Keep the command line and verifier run time bounded for large caches.
  for (let offset = 0; offset < numbers.length; offset += 25) {
    const verified = await identifyGazettes(directory, year, numbers.slice(offset, offset + 25));
    for (const { number, proof, error } of verified) {
      const file = `law-${number}-${year}.pdf`;
      if (!proof) {
        unverified.push({ file, reason: error });
        continue;
      }
      const id = `fek:Α:${Number(proof.fek_number)}:${year}`;
      if (saved.has(id)) {
        alreadySaved++;
        continue;
      }
      await archiveGazettePdf(store, path.join(directory, file), proof);
      saved.add(id);
      archived++;
    }
  }
  return { year, archived, alreadySaved, unverified };
}

async function main(year) {
  if ((year !== undefined && !yearFolder.test('laws-' + year)) || process.argv.length > 3) {
    throw new Error('Usage: node scripts/archive-ai-gazettes.js [year]');
  }
  const output = path.join(__dirname, '..', 'output');
  const years = year ? [year] : (await fs.readdir(output, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && yearFolder.test(entry.name)).map(entry => yearFolder.exec(entry.name)[1]).sort();
  if (!years.length) return;
  const store = new LawStore({ ...graphSettings(), recoverInterruptedJobs: false });
  try {
    const index = await store.gazetteIndex([]);
    const saved = new Set(index.issues.filter(row => row.saved).map(row => row.id));
    for (const value of years) {
      console.log(JSON.stringify(await archiveYear(store, path.join(output, 'laws-' + value), value, saved)));
    }
  } finally {
    await store.close();
  }
}

main(process.argv[2]).catch(error => { console.error(error.message); process.exitCode = 1; });
