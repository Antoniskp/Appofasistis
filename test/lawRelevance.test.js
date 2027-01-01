'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {plan,rankProvision}=require('../src/localLaw/relevance');
const unit=(title,text,article='1')=>({id:'doc:article:'+article,unit_type:'article',article_number:article,label:'Άρθρο '+article,parent_id:null,title,text});
test('direct heading is ranked above incidental mention in employment qualification',()=>{
 const p=plan('κλοπή');
 const direct=rankProvision(unit('Κλοπή','Κλοπή. Όποιος αφαιρεί ξένο κινητό πράγμα τιμωρείται.'),{title:'Ποινικός Κώδικας'},p);
 assert.equal(direct.relevance,'direct');assert.equal(direct.article,'1');assert.ok(direct.excerpt.includes('Κλοπή'));
 assert.equal(rankProvision(unit('Προσόντα υποψηφίων','Δεν έχουν καταδικαστεί για κλοπή, απάτη ή δωροδοκία.'),{title:'Προσλήψεις'},p),null);
 assert.equal(rankProvision(unit('Απλή αναφορά','Η δήλωση κλοπής εξοπλισμού.'),{title:'Κανονισμός εργασίας'},p),null);
});
test('synonyms, inflection and source excerpt are supported',()=>{
 const p=plan('φόνος');assert.match(p.match,/ανθρωποκτον/);
 const hit=rankProvision(unit('Ανθρωποκτονία από αμέλεια','Ανθρωποκτονία από αμέλεια. Όποιος από αμέλεια σκότωσε άλλον.'),{title:'Ποινικός Κώδικας'},p);
 assert.equal(hit.relevance,'direct');assert.equal(hit.title,'Ανθρωποκτονία από αμέλεια');
 assert.ok(plan('προσωπικά δεδομένα').match.includes('AND'));
});
test('provision changes are labelled related and not current consolidated law',()=>{
 const hit=rankProvision(unit('Τροποποίηση διατάξεων περί κλοπής','Τροποποίηση διατάξεων περί κλοπής.'),{title:'Άλλες διατάξεις'},plan('κλοπή'));
 assert.equal(hit.relevance,'related');assert.match(hit.reason,/αλλαγή/);
});

test('multi-word topic does not match unrelated scattered terms',()=>{
 const p=plan('δημόσιες συμβάσεις');
 assert.equal(rankProvision(unit('Δημόσιες υπηρεσίες και άλλες συμβάσεις','Δημόσιες υπηρεσίες και άλλες συμβάσεις.'),{title:'Άλλες διατάξεις'},p),null);
 assert.equal(rankProvision(unit('Δημόσιες συμβάσεις','Δημόσιες συμβάσεις.'),{title:'Άλλες διατάξεις'},p).relevance,'direct');
});
test('amendment with truncated heading is not promoted to primary provision',()=>{
 const p=plan('κλοπή');
 const hit=rankProvision(unit('Κλοπή και μικρή αξία -','Κλοπή και μικρή αξία - Η παρ. 1 του άρθρου 377 τροποποιείται.'),{title:'Αλλαγές Ποινικού Κώδικα'},p);
 assert.equal(hit.relevance,'related');
});

test('specific civil procedure is related, not the definition of the offence',()=>{
 const p=plan('κλοπή');
 const hit=rankProvision(unit('Κλοπή, απώλεια κ.λπ. του μετοχικού τίτλου','Σε περίπτωση κλοπής εφαρμόζεται διαδικασία.'),{title:'Δίκαιο ανωνύμων εταιρειών'},p);
 assert.equal(hit.relevance,'related');
 const amendment=rankProvision(unit('Κλοπή και υπεξαίρεση μικρής αξίας -','Κλοπή και υπεξαίρεση μικρής αξίας - Τροποποίηση του πρώτου εδαφίου του άρθρου 377 ΠΚ.'),{title:'Αλλαγές Ποινικού Κώδικα'},p);
 assert.equal(amendment.relevance,'related');
 assert.equal(plan('α'),null);
});

test('ambiguous everyday words resolve to the intended topic',()=>{
 assert.equal(rankProvision(unit('Απόλυση υπό όρο','Η απόλυση του κρατουμένου υπό όρο.'),{title:'Ποινικός Κώδικας'},plan('απόλυση')),null);
 assert.equal(rankProvision(unit('Απόλυση εργαζομένου','Απόλυση εργαζομένου.'),{title:'Εργατικό δίκαιο'},plan('απόλυση')).relevance,'direct');
 assert.equal(rankProvision(unit('Τροχαίο υλικό','Τροχαίο υλικό σιδηροδρόμων.'),{title:'Σιδηρόδρομοι'},plan('τροχαίο')),null);
 assert.equal(rankProvision(unit('Τροχαία ατυχήματα','Τροχαία ατυχήματα.'),{title:'Οδική ασφάλεια'},plan('τροχαίο')).relevance,'direct');
});

test('traffic accident query finds official road-code heading even without the literal phrase',()=>{
 const p=plan('τροχαίο');
 const hit=rankProvision(unit('Συμπεριφορά σε περίπτωση ατυχήματος','Αν συμβεί οδικό τροχαίο ατύχημα.'),{title:'Κώδικας Οδικής Κυκλοφορίας'},p);
 assert.equal(hit.relevance,'direct');
 assert.match(hit.reason,/Κώδικα Οδικής Κυκλοφορίας/);
});
