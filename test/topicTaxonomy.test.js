const {test}=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');const vm=require('node:vm');
const taxonomy=require('../public/laws/topicTaxonomy');const guides=require('../config/law-collection.json');const categories=[...new Set(Object.values(guides).map(g=>g.category))];
test('Topic taxonomy retains every original category exactly once, with 12 featured groups',()=>{
  const groups=taxonomy.available(categories);assert.equal(groups.filter(g=>g.featured).length,12);assert.equal(groups.length,20);
  const all=groups.flatMap(g=>g.categories);assert.equal(all.length,categories.length);assert.deepEqual([...all].sort(),[...categories].sort());
  assert.deepEqual(taxonomy.matchingCategories('topic:consumer'),['Καταναλωτής','Προστασία καταναλωτή']);
  assert.deepEqual(taxonomy.matchingCategories('Ιδιωτικότητα'),['Ιδιωτικότητα']);
  assert.deepEqual(taxonomy.matchingCategories(''),[]);assert.deepEqual(taxonomy.matchingCategories('unknown'),['unknown']);
  assert.equal(taxonomy.available([...categories,'Νέο θέμα']).at(-1).label,'Νέο θέμα');
});
test('Homepage chips sit immediately after search, and library supports narrower existing categories',()=>{
  const html=fs.readFileSync(path.resolve(__dirname,'../public/laws/index.html'),'utf8');
  assert.ok(html.indexOf('id="home-search-form"')<html.indexOf('id="home-topic-filters"'));assert.ok(html.indexOf('id="home-topic-filters"')<html.indexOf('id="gazette-home-dashboard"'));
  assert.ok(html.indexOf('id="library-featured-topics"')<html.indexOf('id="library-filters"'));
  const js=fs.readFileSync(path.resolve(__dirname,'../public/laws/app.js'),'utf8');const state={guides,category:'topic:consumer'};const nodes=new Map();const $=key=>{if(!nodes.has(key))nodes.set(key,{innerHTML:'',hidden:false});return nodes.get(key)};
  const context=vm.createContext({$,state,topicTaxonomy:taxonomy,esc:s=>String(s).replaceAll('&','&amp;'),categorySummaries:new Map()});vm.runInContext(js.slice(js.indexOf('function renderFilters()'),js.indexOf('function renderTopicCards()')),context);vm.runInContext('renderFilters()',context);
  assert.equal(($('#home-topic-filters').innerHTML.match(/data-home-category=/g)||[]).length,12);assert.equal(($('#home-extra-topics').innerHTML.match(/data-home-category=/g)||[]).length,8);
  assert.match($('#library-featured-topics').innerHTML,/data-category="topic:consumer" aria-pressed="true"/);assert.match($('#library-subtopic-filters').innerHTML,/data-category="Προστασία καταναλωτή"/);
  state.category='Προστασία καταναλωτή';vm.runInContext('renderFilters()',context);assert.match($('#library-subtopic-filters').innerHTML,/data-category="Προστασία καταναλωτή" aria-pressed="true"/);
  state.category='topic:history';vm.runInContext('renderFilters()',context);assert.equal($('#library-all-topics').open,true);assert.equal($('#library-subtopics').hidden,true);
});

test('Quick keyword search is distinct from topic filters and uses legal terminology for homicide',()=>{
  const html=fs.readFileSync(path.resolve(__dirname,'../public/laws/index.html'),'utf8');
  const quick=html.slice(html.indexOf('id="home-keywords"'),html.indexOf('id="home-keyword-more"'));
  assert.equal((quick.match(/data-home-query=/g)||[]).length,8);
  for(const q of ['οδήγηση','κλοπή','ανθρωποκτονία','ναρκωτικά','προδοσία','εμπόριο','πλειστηριασμοί','ενοίκιο']) assert.ok(quick.includes('data-home-query="'+q+'"'));
  assert.match(quick,/data-home-query="ανθρωποκτονία"[^>]*>Φόνος<\/button>/);
  assert.ok(html.indexOf('id="home-keywords"')<html.indexOf('id="home-topic-filters"'));
  assert.match(html,/data-home-query="4727\/2020"/);
});
