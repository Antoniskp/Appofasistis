'use strict';

const { setTimeout: delay } = require('node:timers/promises');

// Leave room below the National Printing House's limit of 100 requests per minute.
const requestInterval = 800;
let nextRequest = 0;

async function fetchOfficialGazette(url, { signal, timeout, headers } = {}) {
  let wait;
  while ((wait = nextRequest - Date.now()) > 0) await delay(wait, undefined, { signal });
  signal?.throwIfAborted();
  nextRequest = Date.now() + requestInterval;

  const deadline = AbortSignal.timeout(timeout);
  const response = await fetch(url, { headers, redirect: 'error', signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
  if ([403, 429].includes(response.status)) {
    const now = Date.now();
    const retryAfter = response.headers.get('retry-after');
    const retryAt = /^\d+$/.test(retryAfter || '') ? now + Number(retryAfter) * 1000 : Date.parse(retryAfter);
    nextRequest = Math.max(nextRequest, now + 60_000, retryAt || 0);
  }
  return response;
}

module.exports = { fetchOfficialGazette };
