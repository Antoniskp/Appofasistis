'use strict';

// Parse only complete, unambiguous law citations. Leave free-text queries to Lucene.
function lawTarget(value) {
  let text = String(value || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();
  const law = /(?:ν(?:ομου|ομος|ομοσ)?\.?\s*|n\.?\s*)?(\d{1,6})\s*\/\s*(\d{4})/u;
  const article = /(?<!\p{L})(?:αρθρο(?:υ)?|αρθρ\.?|αρ\.)\s*(\d+[α-ωa-z]?)/u;
  const paragraph = /(?:παραγραφο[υσς]?|παρ\.?)\s*(\d+[α-ωa-z]?)/u;
  const match = text.match(law);
  if (!match) return null;
  text = text.replace(law, ' ');
  const a = text.match(article);
  const p = text.match(paragraph);
  if (p && !a) return null;
  if (text.replace(article, ' ').replace(paragraph, ' ').replace(/(?:του|τησ|της|[\s,·.])/gu, '')) return null;
  return { id: 'law:' + match[1] + ':' + match[2], number: match[1], year: match[2],
    article: a?.[1] || null, paragraph: p?.[1] || null };
}

function checkMarks(items, documentId) {
  if (!Array.isArray(items) || items.length > 1000 || items.some(m =>
    !m || typeof m.unit !== 'string' || !m.unit.startsWith(documentId + ':') || m.unit.length > 500 ||
    typeof m.label !== 'string' || m.label.length > 500 ||
    typeof m.note !== 'string' || m.note.length > 5000 ||
    typeof m.quote !== 'string' || m.quote.length > 5000 ||
    !Number.isSafeInteger(m.start) || m.start < 0 ||
    !['bookmark', 'highlight'].includes(m.kind) || (m.kind === 'highlight' && !m.quote.trim()))) {
    throw Object.assign(new Error('Invalid passage annotations.'), { statusCode: 400 });
  }
  return items.map(({ unit, label, quote, start, note, kind }) => ({ unit, label, quote, start, note, kind }));
}

// Keep publication dates and local import timestamps in separate collections.
async function historyFor(tx, id) {
  const versions = await tx.run('MATCH (:LegalEntity {namespace:$ns,id:$id})-[:HAS_TEXT_VERSION]->(v:TextVersion) RETURN v.id AS id,v.created_at AS saved ORDER BY saved DESC', { id });
  const rows = await tx.run(
    'MATCH (d:LegalDocument {namespace:$ns,imported:true})-[:HAS_REFERENCE]->(r:LegalReference)-[:TARGETS]->(:LegalEntity {namespace:$ns,id:$id}) ' +
    'WHERE d.id<>$id RETURN d.id AS id,d.title AS title,d.chronology_key AS published,d.catalogue_metadata AS metadata, ' +
    'r.payload AS ref,r.review_status AS status ORDER BY published,id', { id });
  const events = [];
  for (const row of rows.records) {
    const { ref, metadata, ...source } = row.toObject();
    const item = JSON.parse(ref);
    if (!['amends','replaces','repeals','applies'].includes(item.relation_type)) continue;
    const doc = JSON.parse(metadata || '{}');
    events.push({ ...source, published: source.published === '9999' ? '' : source.published,
      label: doc.publication_label || doc.fek_raw, url: doc.source_url,
      unit: item.from_unit_id, target: item.target_canonical_id, article: item.article,
      relation: item.relation_type, evidence: item.raw_text });
  }
  return { events, versions: versions.records.map(r => r.toObject()) };
}

async function savedText(tx, id, version, unit) {
  const result = await tx.run('MATCH (:LegalEntity {namespace:$ns,id:$id})-[:HAS_TEXT_VERSION]->(v:TextVersion {id:$version}) RETURN v.payload AS payload', { id, version });
  if (!result.records.length) throw Object.assign(new Error('Unknown source version.'), { statusCode: 404 });
  const snapshot = JSON.parse(result.records[0].get('payload'));
  const text = unit ? snapshot.units.find(u => u.id === unit)?.text :
    snapshot.document.source_text || snapshot.units.filter(u => !u.parent_id).map(u => u.text).join('\n\n');
  return { text: text ?? null, url: snapshot.document.source_url };
}

module.exports = { lawTarget, checkMarks, historyFor, savedText };
