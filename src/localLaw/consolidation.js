'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { inferRelationType } = require('../legal/citations');
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (message, statusCode = 400) => { throw Object.assign(new Error(message), { statusCode }); };
const validDate = date => typeof date === 'string' && /^[1-9]\d{3}-\d\d-\d\d$/.test(date) &&
  Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date;
const kinds = new Set(['amends', 'repeals', 'replaces']);
const dayBefore = day => new Date(Date.parse(day) - 86400000).toISOString().slice(0, 10);

// A proposal is never an operative text. Only substitute a single explicitly quoted
// replacement, preserving surrounding paragraphs. Ambiguous changes need manual editing.
function proposal(text, candidate) {
  if (candidate.kind !== 'replaces') return null;
  if (/λέξ(?:η|εις)|φράση|εδάφιο|περίπτωση|στοιχείο|τίτλος/iu.test(candidate.evidence.split(/αντικαθίσταται/iu)[0])) return null;
  const match = candidate.evidence.match(/αντικαθίσταται\s+ως\s+εξής\s*[:.]?\s*«([^«»]+)»[.\s]*$/iu);
  if (!match) return null;
  const replacement = match[1].trim();
  if (candidate.target === candidate.article) return replacement;
  const number = candidate.target.split(':paragraph:')[1];
  if (!number || !/^\d+$/.test(number)) return null;
  const blocks = [...text.matchAll(/^[ \t]*(\d+)[.)]\s+/gm)];
  if (blocks.filter(m => m[1] === number).length !== 1) return null;
  const index = blocks.findIndex(m => m[1] === number);
  const marker = replacement.match(/^(\d+)[.)]\s+/);
  if (marker && marker[1] !== number) return null;
  const start = blocks[index].index;
  const end = blocks[index + 1]?.index ?? text.length;
  return text.slice(0, start) + (marker ? '' : blocks[index][0]) + replacement + (end < text.length ? '\n' : '') + text.slice(end);
}

function evaluate(article, date) {
  const withdrawn = new Set(article.log.map(e => e.withdraw).filter(Boolean));
  const live = article.log.filter(e => !e.withdraw && !withdrawn.has(e.id));
  const keys = new Set(article.candidates.map(c => c.key));
  for (const e of article.log) {
    e.withdrawn = withdrawn.has(e.id);
    e.stale = !e.withdraw && (e.base !== article.base || e.candidates.some(key => !keys.has(key)));
  }
  for (const c of article.candidates) {
    c.decision = live.find(e => !e.stale && e.candidates.includes(c.key))?.action || null;
  }
  const versions = live.filter(e => e.action !== 'reject').sort((a,b) => a.from.localeCompare(b.from));
  // Later reviews end earlier coverage. Never resurrect an older version after
  // a temporary period, a withdrawal or a source correction.
  for (const v of versions) {
    const next = article.log.filter(e => e.from > v.from).map(e => e.from).sort()[0];
    v.until = next && next <= v.through ? dayBefore(next) : v.through;
  }
  const selected = versions.find(v => v.from <= date && date <= v.until);
  const pending = article.candidates.filter(c => !c.decision).length;
  article.pending = pending;
  article.selected = selected?.id || null;
  article.status = !selected ? 'unknown' : selected.stale ? 'stale' : pending ? 'pending' :
    selected.action === 'repeal' ? 'repealed' : 'reviewed';
  const latest = versions.filter(v => v.from <= date).at(-1);
  article.prior = latest?.id || null;
  const prior = latest && !latest.stale && latest.action !== 'repeal' ? latest.text : article.text;
  for (const c of article.candidates) if (!c.decision) c.proposal = proposal(prior, c);
  return article;
}

async function dossier(tx, id, date) {
  if (!validDate(date) || typeof id !== 'string' || !id) fail('Μη έγκυρη ημερομηνία ή νόμος.');
  const units = await tx.run(`MATCH (d:LegalDocument {namespace:$ns,id:$id,imported:true})-[:HAS_UNIT]->(u:LegalUnit {active:true})
    WHERE NOT EXISTS { MATCH (:LegalUnit {active:true})-[:CONTAINS]->(u) }
    RETURN d.catalogue_metadata AS metadata,coalesce(d.edition_hash,d.updated_at) AS edition,u.payload AS unit ORDER BY u.position`, { id });
  if (!units.records.length) fail('Δεν υπάρχει διαθέσιμο κείμενο.', 404);
  const doc = JSON.parse(units.records[0].get('metadata') || '{}');
  const articles = new Map();
  for (const row of units.records) {
    const u = JSON.parse(row.get('unit'));
    if (u.parent_id || !u.text || !['article','paragraph'].includes(u.unit_type)) continue;
    articles.set(u.id, { id: u.id, label: [u.scope_title,u.label].filter(Boolean).join(' · '), text: u.text,
      base: digest([u.id,u.text,doc.source_url,doc.source_hash,row.get('edition')]), candidates: [], log: [] });
  }
  const incoming = await tx.run(`MATCH (s:LegalDocument {namespace:$ns,imported:true})-[:HAS_REFERENCE]->(r:LegalReference)-[:TARGETS]->(:LegalEntity {namespace:$ns,id:$id})
    WHERE r.relation_type IS NULL OR r.relation_type IN ['replaces','amends','repeals','mentions']
    MATCH (r)-[:FROM_UNIT]->(u)
    RETURN s.id AS source,coalesce(s.edition_hash,s.updated_at) AS edition,s.catalogue_metadata AS metadata,
      r.payload AS ref,u.payload AS unit ORDER BY r.id`, { id });
  const unassigned = [];
  for (const row of incoming.records) {
    const ref = JSON.parse(row.get('ref'));
    const evidence = JSON.parse(row.get('unit') || '{}').text || ref.raw_text;
    // Recheck plain mentions imported before newer amendment patterns were supported.
    const kind = ref.relation_type === 'mentions' && Number.isInteger(ref.start) && Number.isInteger(ref.end)
      ? inferRelationType(evidence, ref.start, ref.end) : ref.relation_type;
    if (!kinds.has(kind)) continue;
    const source = JSON.parse(row.get('metadata') || '{}');
    const target = ref.target_canonical_id || id;
    const article = articles.get(target) || articles.get(target.split(':paragraph:')[0]);
    const item = { source: row.get('source'), unit: ref.from_unit_id, target, article: article?.id,
      kind, evidence, url: source.source_url, publication: source.published_at || source.fek_raw };
    item.key = digest([item,source.source_hash,row.get('edition')]);
    const list = article ? article.candidates : unassigned;
    if (!list.some(c => c.key === item.key)) list.push(item);
  }
  // A new law-wide change requires a fresh scope check even when its article is unknown.
  const scope = digest(unassigned.map(c => c.key).sort());
  for (const article of articles.values()) article.base = digest([article.base, scope]);
  const reviews = await tx.run(`MATCH (:LegalEntity {namespace:$ns,id:$id})-[:HAS_REVIEW]->(r:ProvisionReview)
    RETURN r.payload AS payload ORDER BY r.sequence`, { id });
  const log = reviews.records.map(row => JSON.parse(row.get('payload')));
  for (const e of log) articles.get(e.article)?.log.push(e);
  const revision = digest([Array.from(articles.values(), a => [a.base,a.candidates.map(c => c.key)]),unassigned.map(c => c.key),log.map(e => e.id)]);
  return { id, date, revision, sequence: log.length, url: doc.source_url, unassigned,
    orphaned: log.filter(e => !articles.has(e.article)),
    articles: [...articles.values()].map(article => evaluate(article, date)) };
}

async function review(tx, input) {
  if (!input || input.confirmed !== true) fail('Απαιτείται ρητή επιβεβαίωση του ελέγχου.');
  const data = await dossier(tx, input.id, input.date);
  if (input.revision !== data.revision) fail('Οι πηγές ή οι έλεγχοι άλλαξαν. Άνοιξε ξανά την κωδικοποίηση.', 409);
  const a = data.articles.find(a => a.id === input.article);
  if (!a) fail('Άγνωστη διάταξη.');
  const field = (name, limit) => {
    const value = input[name];
    if (typeof value !== 'string' || !value.trim() || value.length > limit) fail('Συμπλήρωσε όλα τα στοιχεία ελέγχου.');
    return value.trim();
  };
  const entry = { id: 'review:' + randomUUID(), article: a.id, base: a.base, action: input.action,
    reviewer: field('reviewer',120), reason: field('reason',4000), saved: new Date().toISOString() };
  if (input.action === 'withdraw') {
    if (!a.log.some(e => e.id === input.withdraw && !e.withdraw && !e.withdrawn)) fail('Μη διαθέσιμος έλεγχος.');
    entry.withdraw = input.withdraw;
  } else {
    if (!['original','consolidate','repeal','reject'].includes(input.action)) fail('Άγνωστη ενέργεια.');
    const c = a.candidates.find(c => c.key === input.candidate);
    if ((input.candidate && !c) || c?.decision || (!c && input.action === 'reject') || (c && input.action === 'original')) fail('Μη έγκυρη παραπομπή.');
    const extra = input.additional ?? [];
    if (!Array.isArray(extra) || (extra.length && (!c || input.action !== 'consolidate')))
      fail('Οι συναφείς αλλαγές απαιτούν ενοποιημένη έκδοση.');
    const picked = new Set(c ? [c.key, ...extra] : []);
    const evidence = a.candidates.filter(item => picked.has(item.key) && !item.decision);
    if (picked.size !== evidence.length) fail('Μη διαθέσιμη ένδειξη.');
    entry.candidates = [...picked];
    entry.evidence = evidence.map(({ source, unit, target, evidence: quote, kind, url }) =>
      ({ source, unit, target, quote, kind, url }));
    entry.url = field('url', 2048);
    if (!URL.canParse(entry.url) || !['https:','http:'].includes(new URL(entry.url).protocol)) fail('Απαιτείται σύνδεσμος προς το πρωτότυπο.');
    if (input.action !== 'reject') {
      if (!validDate(input.from) || !validDate(input.through) || input.from > input.through) fail('Έλεγξε την έναρξη και το τέλος της περιόδου.');
      if (a.log.some(e => !e.withdrawn && e.from === input.from)) fail('Υπάρχει έκδοση με την ίδια έναρξη. Ανακάλεσέ την πριν τη διόρθωση.',409);
      entry.from = input.from;
      entry.through = input.through;
      if (input.action === 'original') entry.text = a.text;
      if (input.action === 'consolidate') entry.text = field('text', 500000);
      if (input.action === 'repeal' && c && c.target !== a.id) fail('Για κατάργηση παραγράφου καταχώρισε το υπόλοιπο άρθρο.');
    }
  }
  await tx.run(`MATCH (d:LegalEntity {namespace:$ns,id:$id})
    CREATE (d)-[:HAS_REVIEW]->(:LegalEntity:ProvisionReview {namespace:$ns,id:$key,sequence:$sequence,payload:$payload})`,
  { id: input.id, key: entry.id, sequence: data.sequence + 1, payload: JSON.stringify(entry) });
  return { id: entry.id };
}

module.exports = { dossier, review, proposal, evaluate };
