'use strict';

// Search concepts, not just literal spellings. These are retrieval hints, not legal conclusions.
const fold = value => String(value || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/ς/g, 'σ');
const words = value => fold(value).match(/[\p{L}\p{N}]+/gu) || [];
const concepts = {
  'οδηγηση': ['οδηγη', 'αδει οδηγη', 'αδει οδηγου', 'αδει οδηγων', 'οδικ κυκλοφορι', 'οδικ ασφαλει'],
  'κλοπη': ['κλοπ', 'κλεπτ'],
  'ανθρωποκτονια': ['ανθρωποκτον', 'φονοσ', 'φονου'],
  'φονοσ': ['ανθρωποκτον', 'φονοσ', 'φονου'],
  'ναρκωτικα': ['ναρκωτικ', 'εξαρτησιογον'],
  'προδοσια': ['προδοσι', 'εσχατη προδοσ'],
  'εμποριο': ['εμποριο', 'εμποριου', 'εμπορικ δραστηριοτ', 'εμπορικ συναλλαγ'],
  'πλειστηριασμοι': ['πλειστηριασμ', 'αναγκαστικ εκτελεσ'],
  'ενοικιο': ['ενοικιο', 'ενοικιου', 'μισθωσ κατοικ', 'μισθωμα', 'μισθωτηρ'],
  'απολυση': ['απολυσ', 'καταγγελι συμβασ εργασ', 'καταγγελι τησ συμβασ εργασ', 'καταγγελι τησ συμβασ εξαρτημεν εργασ', 'καταγγελι συμβασ εξαρτημεν εργασ'],
  'διαζυγιο': ['διαζυγι', 'λυση γαμου'],
  'τροχαιο': ['τροχαι ατυχημ', 'οδικ ατυχημ', 'τροχαι συγκρουσ'],
  'αποζημιωση': ['αποζημιωσ'],
  'χρεη': ['χρεη', 'οφειλ', 'ρυθμισ οφειλ'],
  'μισθοσ': ['μισθο', 'μισθωτ αποδοχ', 'κατωτατ μισθ'],
  'προσωπικα δεδομενα': ['προσωπικ δεδομεν', 'δεδομεν προσωπικ'],
  'φοροδιαφυγη': ['φοροδιαφυγ'],
  'δωροδοκια': ['δωροδοκ', 'δωροληψ'],
  'δημοσιεσ συμβασεισ': ['δημοσι συμβα', 'δημοσι προμηθει'],
};
function plan(query) {
  const key = words(query).join(' ');
  if (!key || key.length > 100 || words(key).length > 5 || !/\p{L}/u.test(key) || words(key).some(word=>word.length<3)) return null;
  const groups = (Object.hasOwn(concepts,key) ? concepts[key] : [key]).map(words);
  const stems = [...new Set(groups.map(group => group[0]))];
  const accent = {α:'[αά]',ε:'[εέ]',η:'[ηή]',ι:'[ιίϊΐ]',ο:'[οό]',υ:'[υύϋΰ]',ω:'[ωώ]',σ:'[σς]'};
  const pattern = stem => [...stem].map(c => accent[c] || c).join('');
  return {key, groups, match: groups.map(group => '(' + group.map(t => t + '*').join(' AND ') + ')').join(' OR '),
    // Only fetch source units with a possible term; final matching uses normalized tokens.
    pattern: '(?isu).*?(?<![\\p{L}\\p{N}])(?:' + stems.map(pattern).join('|') + ').*'};
}
// Multi-word concepts must be a phrase (not unrelated words scattered through an article).
const groupAt = (tokens,group,i) => group.every((stem,j)=>tokens[i+j]?.startsWith(stem));
const matches = (tokens,group) => tokens.some((_,i)=>groupAt(tokens,group,i));
const headingContext = /προσον|κωλυμα|διορισμ|προσληψ|καταταξ|δικαιολογητικ|αδειοδοτ|προυποθεσ εισαγωγ/;
function rankProvision(unit, doc, search) {
  if (!unit || unit.parent_id || !unit.text || !['article','paragraph'].includes(unit.unit_type)) return null;
  const article = unit.navigation_number || unit.article_number || unit.paragraph_number;
  if (!article) return null;
  const heading = words(unit.title);
  const text = unit.text.replace(/\s+/gu,' ').trim();
  const body = words(text);
  const docTitle = words(doc.title);
  const groups = search.groups.filter(g => matches(body,g) || matches(heading,g));
  if (!groups.length) return null;
  const trafficContext = search.key === 'τροχαιο' && matches(docTitle,words('οδικ κυκλοφορι')) && matches(heading,words('ατυχημ'));
  const inHeading = trafficContext || groups.some(g => matches(heading,g));
  const inDoc = groups.some(g => matches(docTitle,g));
  const headingStart = groups.some(g => g.every((s,i) => heading[i]?.startsWith(s)));
  const hits = body.reduce((n,_,i)=>n+Number(groups.some(g=>groupAt(body,g,i))),0);
  // Numbered provisions with a topic-bearing heading are strong evidence. A list
  // of disqualifying offences in a recruitment provision is an incidental mention.
  const criminalRelease = search.key === 'απολυση' && (/ποινικ|σωφρονιστικ|στρατολογ/.test(docTitle.join(' ')) || /υπο ορο|κρατουμεν|καταδικ|φυλακ|εκτιση|ποινησ|στρατολογ|στρατιωτικ θητει/.test(heading.join(' ')));
  const incidental = criminalRelease || (headingContext.test(heading.join(' ')) && !headingStart);
  const amended = /τροποποι|αντικαταστ|καταργ|προσθηκ|συμπληρωσ|παραταση ισχυοσ|αναμορφωσ|πλαισιο ποινησ/.test(heading.join(' ')) || /(?:τροποποιηση|αντικατασταση|καταργηση|προσθηκη|αναμορφωση) (?:του|τησ|των|αρθρου|παραγραφου)/.test(body.slice(0,25).join(' ')) || /(?:αρθρο|παραγραφοσ|παρ) .{0,95}(?:τροποποιειται|αντικαθισταται|καταργειται|προστιθεται)/.test(body.slice(0,40).join(' '));
  // A domain-specific mention may establish a different legal procedure, not the offence itself.
  const specialized = search.key === 'κλοπη' && /μετοχικ|ασφαλισ|απωλει|εξοπλισμ/.test(heading.join(' '));
  let relevance, reason, score;
  if (inHeading && !incidental) {
    relevance = amended || specialized ? 'related' : 'direct';
    reason = amended ? 'Η διάταξη αφορά νομοθετική αλλαγή του θέματος.' : specialized ? 'Ειδική διαδικασία που συνδέεται με το θέμα, όχι ο ορισμός του αδικήματος.' : trafficContext ? 'Ο τίτλος και το κείμενο αφορούν ατυχήματα στον Κώδικα Οδικής Κυκλοφορίας.' : 'Το θέμα εμφανίζεται στον τίτλο της διάταξης.';
    const exactHeading = search.groups.some(g => g.length === 1 && heading.length === 1 && heading[0].startsWith(g[0]));
    const preferred = matches(heading,search.groups[0]);
    const drivingCode = search.key === 'οδηγηση' && matches(docTitle,words('οδικ κυκλοφορι'));
    const homeRent = search.key === 'ενοικιο' && /κατοικ|στεγασ|ακινήτ|ακινητ/.test(heading.join(' '));
    const employment = search.key === 'απολυση' && matches(docTitle,words('εργασ'));
    score = (amended || specialized ? 65 : 130) + (drivingCode || homeRent || employment || trafficContext ? 35 : 0) + (headingStart ? 20 : 0) + (heading.length <= 6 ? 10 : 0) + (exactHeading ? 45 : 0) + (preferred ? 15 : 0) + (inDoc ? 18 : 0);
  } else if (!incidental && inDoc && hits >= 2) {
    relevance = 'related'; reason = 'Το θέμα συνδέεται με τον τίτλο του νόμου και το κείμενο του άρθρου.'; score = 65;
  } else if (!incidental && amended && hits >= 2 && /«\s*(?:αρθρο|αρθρον)/u.test(fold(unit.text)) && (inDoc || hits / Math.max(body.length,1) >= .02)) {
    relevance = 'related'; reason = 'Πιθανή τροποποίηση σχετικής διάταξης· έλεγξε το κείμενο.'; score = 55;
  } else if (!incidental && hits >= 4 && hits / Math.max(body.length,1) >= .025 && /τιμωρειται|απαγορευεται|επιτρεπεται|οριζεται|υποχρεουται|δικαιουται|ρυθμιζεται|επιβαλλεται/.test(body.join(' '))) {
    relevance = 'related'; reason = 'Πιθανή συνάφεια: επαναλαμβανόμενος όρος σε ρυθμιστικό κείμενο.'; score = 35;
  } else return null;
  let start=0;
  const re=/[\p{L}\p{N}]+/gu;
  for(const hit of text.matchAll(re)) if(groups.some(g=>g[0] && fold(hit[0]).startsWith(g[0]))) { start = Math.max(0,hit.index-45); break; }
  const excerpt=(start?'…':'')+text.slice(start,start+260)+(text.length>start+260?'…':'');
  return { article:String(article), unit:unit.id, label:unit.label, title:unit.title || unit.label,
    excerpt, sourcePage:unit.source_page || null, relevance, reason, score:score+Math.min(10,hits) };
}
module.exports = { plan, rankProvision };
