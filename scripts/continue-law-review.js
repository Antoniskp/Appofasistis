'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { prepareGazette } = require('./prepare-law-gazette');

async function main(year, numbers) {
  if (!/^\d{4}$/.test(year) || !numbers.length || numbers.length > 10 || numbers.some(number => !/^[1-9]\d{0,5}$/.test(number))) {
    throw new Error('Expected a year and up to ten law numbers.');
  }
  const root = path.join(__dirname, '..');
  const output = path.join(root, 'output');
  const ready = [];
  for (const number of numbers) {
    try {
      await prepareGazette({ output, year, number });
      ready.push(number);
    } catch (issue) {
      console.error(`law-${number}-${year}: preparation needs attention. ${issue.message}`);
    }
  }
  if (!ready.length) return 1;
  const result = spawnSync(process.execPath, [path.join(__dirname, 'review-laws-local.js'), `--year=${year}`, `--only=${ready.join(',')}`],
    { windowsHide: true, stdio: 'inherit' });
  if (result.error) throw result.error;
  return result.status === 0 && ready.length === numbers.length ? 0 : 1;
}

main(process.argv[2], process.argv.slice(3)).then(code => { process.exitCode = code; }).catch(issue => {
  console.error(issue.message);
  process.exitCode = 1;
});
