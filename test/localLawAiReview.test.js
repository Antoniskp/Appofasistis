'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { draftByPage, makeDraft } = require('../scripts/review-laws-local');

const section = {
  number: '1', label: 'Άρθρο 1', original_label: 'Άρθρο πρώτο', title: 'Τίτλος', text: 'Α𐅃\n\nΒ',
  source_pages: [1, 2], page_spans: [{ page: 1, start: 0, end: 2 }, { page: 2, start: 4, end: 5 }],
};

test('local law review retains source page boundaries around whitespace and non-BMP characters', () => {
  assert.deepEqual(draftByPage([section], 3), ['Άρθρο πρώτο\nΤίτλος\nΑ𐅃', '[Continuation of article 1]\nΒ', '']);
});

test('local law review rejects overlapping spans and spans that silently omit text', () => {
  for (const end of [1, 5]) {
    const page_spans = [{ ...section.page_spans[0], end }, section.page_spans[1]];
    assert.throws(() => draftByPage([{ ...section, page_spans }], 2), /valid page_spans/);
  }
});

test('extractions with an inline title produce one heading in the review and the contribution', () => {
  const extracted = { ...section, text: 'Τίτλος\nΚείμενο', source_pages: [1], page_spans: undefined };
  assert.deepEqual(draftByPage([extracted], 1), ['Άρθρο πρώτο\nΤίτλος\nΚείμενο']);
  assert.deepEqual(makeDraft({ sections: [extracted] }).sections, [
    { number: '1', label: 'Άρθρο πρώτο', title: 'Τίτλος', text: 'Κείμενο', source_pages: [1] },
  ]);
});
