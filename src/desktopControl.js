'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

// Only a local program with write access to this installation can ask it to
// stop. A stale request from a previous run cannot stop a new server.
function createDesktopControl({ directory, getActivity, shutdown }) {
  const instance = randomUUID();
  const stopFile = path.join(directory, 'stop-' + instance);
  fs.mkdirSync(directory, { recursive: true });
  let stopping = false;
  function checkRequest(stat) {
    if (!stat.isFile() || stopping) return;
    try { fs.unlinkSync(stopFile); } catch { return; }
    if (getActivity().busy) return;
    stopping = true;
    shutdown();
  }
  fs.watchFile(stopFile, { interval: 750, persistent: false }, checkRequest);
  return {
    status: () => ({ instance, pid: process.pid, uptime: Math.floor(process.uptime()),
      memory: Math.round(process.memoryUsage.rss() / 1048576), ...getActivity() }),
    close: () => fs.unwatchFile(stopFile, checkRequest),
  };
}

module.exports = { createDesktopControl };
