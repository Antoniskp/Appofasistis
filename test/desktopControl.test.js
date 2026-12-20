'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { createDesktopControl } = require('../src/desktopControl');
const { startInternalApiServer } = require('../src/internalApi');

test('only the current desktop stop request can stop an idle server', { timeout: 10000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'appofasistis-panel-'));
  let busy = true;
  let stops = 0;
  const options = { directory, shutdown() { stops++; }, getActivity: () => ({ busy, tasks: busy ? 1 : 0 }) };
  const old = createDesktopControl(options);
  old.close();
  const desktop = createDesktopControl(options);
  const close = startInternalApiServer({ port: 0, logger: { info() {} }, desktop });
  t.after(() => {
    close();
    desktop.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  await once(close.server, 'listening');
  const url = 'http://127.0.0.1:' + close.server.address().port;
  const health = await (await fetch(url + '/health')).json();
  assert.equal(health.desktop.pid, process.pid);
  assert.equal(health.desktop.tasks, 1);
  assert.equal(health.desktop.busy, true);
  assert.equal(health.desktop.instance, desktop.status().instance);
  assert.notEqual(health.desktop.instance, old.status().instance);
  assert.equal((await fetch(url + '/stop', { method: 'POST' })).status, 404);
  const request = path.join(directory, 'stop-' + health.desktop.instance);
  fs.writeFileSync(request, '');
  while (fs.existsSync(request)) await delay(50);
  assert.equal(stops, 0);
  busy = false;
  fs.writeFileSync(path.join(directory, 'stop-' + old.status().instance), '');
  await delay(1000);
  assert.equal(stops, 0);
  fs.writeFileSync(request, '');
  while (!stops) await delay(50);
  assert.equal(stops, 1);
});
