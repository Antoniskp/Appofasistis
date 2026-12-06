'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { downloadOfficialGazette } = require('./download-official-gazette');

async function main(year, numbers) {
  if (!/^\d{4}$/.test(year) || !numbers.length || numbers.length > 10 || numbers.some(number => !/^[1-9]\d{0,5}$/.test(number))) {
    throw new Error('Expected a year and up to ten law numbers.');
  }
  const root = path.join(__dirname, '..');
  const directory = path.join(root, 'output', `laws-${year}`);
  fs.mkdirSync(directory, { recursive: true });
  const bundledPython = path.join(root, '.runtime', 'law-ai', 'python');
  const python = process.env.LAWDB_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const pythonPath = [fs.existsSync(bundledPython) ? bundledPython : null, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter);
  const env = { ...process.env, PYTHONPATH: pythonPath, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf8' };
  const ready = [];
  for (const number of numbers) {
    const name = `law-${number}-${year}`;
    const base = path.join(directory, name);
    try {
      console.log(`${name}: preparing official Gazette.`);
      if (!fs.existsSync(base + '.pdf')) {
        await downloadOfficialGazette(year, number, base + '.pdf', (received, total) =>
          console.log(`${name}: downloaded ${Math.round(received / total * 100)}% of the official Gazette.`));
      }
      if (!fs.existsSync(base + '.json')) {
        execFileSync(python, [path.join(__dirname, 'stage-official-law.py'), directory, year, number],
          { env, windowsHide: true, timeout: 180_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      }
      ready.push(number);
    } catch (issue) {
      const detail = issue.stderr?.trim().split(/\r?\n/).at(-1) || issue.message;
      console.error(`${name}: preparation needs attention. ${detail}`);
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
