'use strict';

const { isDeepStrictEqual } = require('node:util');
const { sha256 } = require('./releases');
const invalid = message => Object.assign(new Error(message), { status: 422 });

// Keep the extractor's code-point offsets and whitespace between page fragments.
// The editor never receives offsets or authority to change the source identity.
function pageParts(source) {
  const pages = Array.from({ length: source.page_count }, () => []);
  for (const section of [...source.sections, ...(source.annex ? [source.annex] : [])]) {
    const chars = Array.from(section.text);
    const spans = section.page_spans || [{ page: section.source_pages[0], start: 0, end: chars.length }];
    const embedded = section.title && section.text.startsWith(section.title + '\n');
    // A guessed title sometimes consumes the whole first page of a split article.
    const titleOnly = embedded && spans[0].end <= Array.from(section.title).length + 1;
    for (const [i, span] of spans.entries()) {
      const { page, start, end } = span;
      const title = !i && !titleOnly && section.title || '';
      const skip = embedded && title ? Array.from(title).length + 1 : 0;
      pages[page - 1].push({ number: section === source.annex ? 'annex' : section.number,
        label: i ? '' : section.original_label || section.label, title,
        text: chars.slice(start + skip, end).join(''),
        join: i ? chars.slice(spans[i - 1].end, start).join('') : '' });
    }
  }
  return pages;
}

function validateParts(original, parts) {
  if (!Array.isArray(parts) || parts.length > 200) throw invalid('Invalid page changes.');
  const seen = new Set();
  for (const part of parts) {
    if (!part || !['number', 'label', 'title', 'text', 'join'].every(field => typeof part[field] === 'string') ||
        !/^(?:[1-9]\d{0,5}|annex)$/.test(part.number) ||
        seen.has(part.number) || !part.text.trim() || !/^\s*$/u.test(part.join) ||
        Object.keys(part).length !== 5) throw invalid('Give each article a unique number and non-empty text on this page.');
    seen.add(part.number);
    const prior = original.find(item => item.number === part.number);
    if (prior && (prior.join !== part.join || Boolean(prior.label) !== Boolean(part.label.trim()))) {
      throw invalid('Keep the original article boundaries.');
    }
  }
  if (original.some(part => part.label && !seen.has(part.number))) throw invalid('An existing article or annex cannot be removed.');
  return parts;
}

// Review fragments are local to a physical page. These breaks never change
// the transcription or assign legal paragraph numbers in the graph.
function reviewParagraphs(parts) {
  const paragraphs = [];
  for (const [part, { number, label, title, text }] of parts.entries()) {
    const breaks = /\r?\n(?:[ \t]*\r?\n)+|\r?\n(?=[ \t]*\d+[.)][ \t]+)/g;
    let start = 0;
    function append(end) {
      const fragment = text.slice(start, end);
      if (!fragment.trim()) return;
      const id = sha256(JSON.stringify([number, label, title, fragment]));
      paragraphs.push({ part, start, end, id });
    }
    for (const match of text.matchAll(breaks)) {
      append(match.index);
      start = match.index + match[0].length;
    }
    append(text.length);
  }
  // Identical passages must be checked independently. Invalidate ambiguous
  // matches if an edit changes the number or position of duplicates.
  const seen = new Set(), repeated = new Set();
  for (const { id } of paragraphs) {
    if (seen.has(id)) repeated.add(id);
    seen.add(id);
  }
  for (const item of paragraphs) {
    if (repeated.has(item.id)) item.id = sha256(JSON.stringify([item.id, item.start, parts[item.part].text]));
  }
  return paragraphs;
}

function applyEdits(source, changes, diagramPages = []) {
  const pages = pageParts(source);
  const touched = new Set();
  for (const [page, parts] of Object.entries(changes)) {
    if (!/^[1-9]\d*$/.test(page) || !pages[page - 1]) throw invalid('Invalid edited page.');
    const prior = pages[page - 1];
    pages[page - 1] = validateParts(prior, parts);
    for (const part of [...prior, ...parts]) {
      if (!isDeepStrictEqual(prior.find(item => item.number === part.number), parts.find(item => item.number === part.number))) {
        touched.add(part.number);
      }
    }
  }
  const sections = [];
  let annex;
  let current;
  let offset = 0;
  let lastPage = 0;
  for (const [index, parts] of pages.entries()) {
    const page = index + 1;
    if (!parts.length && diagramPages.includes(page)) continue;
    for (const { number, label, title, text, join } of parts) {
      const isAnnex = number === 'annex';
      const continuation = current && (current === annex ? isAnnex : current.number === number);
      if (continuation) {
        if (label || title || current.source_pages.at(-1) !== lastPage) {
          throw invalid(`Check the continuation of ${number} on page ${page}. Leave its heading and title empty.`);
        }
      } else {
        if (!label.trim() || (isAnnex && (annex || title))) throw invalid(`Check the printed heading on page ${page}.`);
        const previous = isAnnex ? source.annex : source.sections.find(item => item.number === number);
        current = { ...previous, label: previous && label === previous.original_label ? previous.label : label,
          text: '', source_page: page, source_pages: [], page_spans: [] };
        if (isAnnex) annex = current;
        else {
          if (number !== String(sections.length + 1)) throw invalid(`Expected article ${sections.length + 1} on page ${page}. Check the article order.`);
          Object.assign(current, { number, original_label: label, title: title || null });
          sections.push(current);
        }
        offset = 0;
      }
      const fragment = title ? title + '\n' + text : text;
      if (continuation) {
        current.text += join;
        offset += Array.from(join).length;
      }
      const start = offset;
      current.text += fragment;
      offset += Array.from(fragment).length;
      current.source_pages.push(page);
      current.page_spans.push({ page, start, end: offset });
    }
    lastPage = page;
  }
  if (!sections.length) throw invalid('Transcribe at least one complete article.');
  const result = { ...source,
    sections: sections.map(item => touched.has(item.number) ? item : source.sections.find(section => section.number === item.number)),
    annex: touched.has('annex') ? annex : source.annex };
  if (!isDeepStrictEqual(pageParts(result), pages)) throw invalid('The updated text changed a page boundary. Check the titles and continuations.');
  return result;
}

module.exports = { pageParts, validateParts, reviewParagraphs, applyEdits };
