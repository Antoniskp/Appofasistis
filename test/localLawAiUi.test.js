'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { batchFromKey, reviewState } = require('../scripts/start-law-ai-ui');

test('Local AI lists live findings before the worker writes the final report', t => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'lawdb-ai-'));
  t.after(() => fs.rmSync(output, { recursive: true, force: true }));
  const batch = { ...batchFromKey(output, '2024-5092-5093'), active: true, updated: 1 };
  const law = path.join(batch.directory, '5092');
  const cache = path.join(law, 'pages', 'a'.repeat(64));
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(batch.log, 'law-5092-2024: staged 63 articles across a 64-page original.\nlaw-5092-2024: PDF page 3/64, 1 findings.\n');
  fs.writeFileSync(batch.errors, "Syntax Error: No display font for 'ArialUnicode'\n");
  fs.writeFileSync(path.join(cache, '3.json'), JSON.stringify([{ kind: 'text', detail: 'Compare the heading.' }]));

  const result = reviewState(output, batch);
  assert.equal(result.status, 'running');
  assert.equal(result.lastError, '');
  assert.equal(result.laws[0].checked, 1);
  assert.equal(result.laws[0].report, false);
  assert.equal(result.activity[0].page, 3);
  assert.equal(result.activity[0].findings[0].detail, 'Compare the heading.');
});

test('Local AI only accepts consecutive batches of up to ten laws', () => {
  assert.equal(batchFromKey('output', '2024-5092-5101').numbers.length, 10);
  for (const key of ['../2024-5092-5101', '2024-5092-5102', '2024-5101-5092']) {
    assert.throws(() => batchFromKey('output', key), { status: 400 });
  }
});
