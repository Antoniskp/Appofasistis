'use strict';

const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const chunkBytes = 8 * 1024 * 1024;
const maxBytes = 512 * 1024 * 1024;

async function fetchRange(url, start, end, size, signal) {
  for (let attempt = 0; ; attempt++) {
    try {
      const timeout = AbortSignal.timeout(40_000);
      const response = await fetch(url, {
        redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout, headers: { range: `bytes=${start}-${end}` },
      });
      const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range'));
      if (response.status !== 206 || !range || !response.headers.get('content-type')?.startsWith('application/pdf')) {
        await response.body?.cancel();
        throw Object.assign(new Error(`Official Gazette download returned HTTP ${response.status} for bytes ${start}–${end}.`),
          { retry: response.status === 429 || response.status >= 500 });
      }
      const [, low, high, total] = range.map(Number);
      if (total > maxBytes || (size !== undefined && size !== total) || low !== start || high !== Math.min(end, total - 1)) {
        await response.body?.cancel();
        throw Object.assign(new Error(total > maxBytes ? 'The official Gazette exceeds the 512 MB download limit.' :
          'The official Gazette returned an inconsistent byte range.'), { retry: false });
      }
      const bytes = Buffer.allocUnsafe(high - low + 1);
      let received = 0;
      for await (const chunk of response.body) {
        if (received + chunk.byteLength > bytes.length) throw new Error('The official Gazette response exceeded the requested range.');
        bytes.set(chunk, received);
        received += chunk.byteLength;
      }
      if (received !== bytes.length) throw new Error('The official Gazette response ended before the requested range was complete.');
      return { bytes, total };
    } catch (issue) {
      signal?.throwIfAborted();
      if (attempt === 2 || issue.retry === false) throw issue;
      await delay(500 * (attempt + 1), undefined, { signal });
    }
  }
}

async function downloadOfficialGazette(year, number, filename, progress = () => {}, signal) {
  if (!/^\d{4}$/.test(year) || !/^[1-9]\d{0,5}$/.test(number)) throw new Error('Invalid Gazette identity.');
  const url = `https://api.et.gr/apiLAW/1/${year}/${number}/pdf`;
  const { bytes, total } = await fetchRange(url, 0, chunkBytes - 1, undefined, signal);
  if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new Error('The official Gazette source did not return a PDF.');
  const pending = `${filename}.${randomUUID()}.part`;
  let written = bytes.length;
  const write = async (file, buffer, start) => {
    for (let offset = 0; offset < buffer.length;) {
      const { bytesWritten } = await file.write(buffer, offset, buffer.length - offset, start + offset);
      if (!bytesWritten) throw new Error('The Gazette could not be written to disk.');
      offset += bytesWritten;
    }
  };
  try {
    const file = await fs.open(pending, 'wx');
    try {
      await write(file, bytes, 0);
      if (written < total) progress(written, total);
      for (let start = written; start < total; start += 4 * chunkBytes) {
        const offsets = [start, start + chunkBytes, start + 2 * chunkBytes, start + 3 * chunkBytes].filter(offset => offset < total);
        const chunks = await Promise.all(offsets.map(offset => fetchRange(url, offset, Math.min(offset + chunkBytes, total) - 1, total, signal)));
        for (const [index, chunk] of chunks.entries()) {
          await write(file, chunk.bytes, offsets[index]);
          written += chunk.bytes.length;
        }
        progress(written, total);
      }
    } finally {
      await file.close();
    }
    signal?.throwIfAborted();
    await fs.rename(pending, filename);
  } finally {
    await fs.rm(pending, { force: true });
  }
}

module.exports = { downloadOfficialGazette };
