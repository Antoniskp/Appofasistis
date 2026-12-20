'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { internalApiPort: port } = require('../src/config');
const { checkLocalStartup, isAppofasistisRunning } = require('../src/localLaw/startup');

async function main() {
  if (process.argv.includes('--port')) return console.log(port);
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Node.js 24 or newer is required.');
  if ((await checkLocalStartup(port)).alreadyRunning) {
    const graph = await require('../src/localLaw/runtime').ensureGraph();
    graph.owned?.unref();
    return;
  }
  const root = path.join(__dirname, '..');
  const logs = path.join(root, '.runtime');
  fs.mkdirSync(logs, { recursive: true });
  const fd = fs.openSync(path.join(logs, 'desktop.log'), 'a');
  let child;
  try {
    child = spawn(process.execPath, ['src/index.js'], {
      cwd: root, windowsHide: true, detached: true, stdio: ['ignore', fd, fd],
    });
  } finally { fs.closeSync(fd); }
  let failure;
  child.once('error', error => { failure = error; });
  child.unref();
  const deadline = Date.now() + 150000;
  while (Date.now() < deadline) {
    if (await isAppofasistisRunning(port)) return;
    if (failure) throw failure;
    if (child.exitCode !== null || child.signalCode) break;
    await delay(500);
  }
  throw new Error('The server did not start. Check the server log for details.');
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
