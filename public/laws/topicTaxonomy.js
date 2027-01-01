'use strict';

// Presentation groups only: preserve the original editorial categories and source records.
const topicTaxonomy = (() => {
  const definitions = [
    ['justice','Δικαιοσύνη & ποινικό δίκαιο',['Δικαιοσύνη','Ποινικό δίκαιο','Συνταγματικό δίκαιο','Δημόσια τάξη και δικαιοσύνη']],
    ['economy','Οικονομία & επενδύσεις',['Οικονομία','Ανάπτυξη','Επενδύσεις','Ανάπτυξη και επενδύσεις','Οικονομία και χρηματοπιστωτικές αγορές','Δημόσια οικονομικά']],
    ['tax','Φορολογία',['Φορολογία','Τελωνεία και φορολογία']],
    ['work','Εργασία & ασφάλιση',['Εργασία','Εργασία και ασφάλιση','Κοινωνική ασφάλιση']],
    ['health','Υγεία',['Υγεία','Δημόσια υγεία','Υγεία και ένοπλες δυνάμεις','Διεθνείς σχέσεις και υγεία']],
    ['family','Οικογένεια & κοινωνική προστασία',['Οικογένεια','Κοινωνική προστασία','Κοινωνική πολιτική','Κρατική αρωγή']],
    ['property','Ακίνητα & κτηματολόγιο',['Κτηματολόγιο']],
    ['consumer','Καταναλωτής',['Καταναλωτής','Προστασία καταναλωτή']],
    ['administration','Δημόσια διοίκηση',['Δημόσια διοίκηση','Τοπική αυτοδιοίκηση','Δημόσιες συμβάσεις','Εκλογές']],
    ['education','Παιδεία & έρευνα',['Παιδεία','Εκπαίδευση','Έρευνα και καινοτομία','Εκπαίδευση, θρησκεύματα και αθλητισμός']],
    ['environment','Περιβάλλον & ενέργεια',['Περιβάλλον','Ενέργεια','Ύδρευση','Ενέργεια και περιβάλλον','Περιβάλλον και διεθνείς σχέσεις']],
    ['digital','Ψηφιακά δικαιώματα & υπηρεσίες',['Ιδιωτικότητα','Προσωπικά δεδομένα','Ψηφιακή προστασία','Ψηφιακή διακυβέρνηση']],
    ['transport','Μεταφορές & ναυτιλία',['Μεταφορές','Ναυτιλία']],
    ['agriculture','Αγροτική οικονομία',['Αγροτική ανάπτυξη','Αγροτική οικονομία']],
    ['culture','Πολιτισμός & μέσα ενημέρωσης',['Πολιτισμός','Μέσα ενημέρωσης','Τύπος και μέσα ενημέρωσης']],
    ['tourism','Τουρισμός & αθλητισμός',['Τουρισμός','Αθλητισμός']],
    ['migration','Μετανάστευση & άσυλο',['Μετανάστευση και άσυλο']],
    ['international','Διεθνείς σχέσεις & άμυνα',['Διεθνείς σχέσεις','Εθνική άμυνα']],
    ['security','Πολιτική προστασία & ασφάλεια',['Πολιτική προστασία','Δημόσια ασφάλεια']],
    ['history','Ιστορικές αφετηρίες',['Ιστορικές αφετηρίες']],
  ];
  const groups = definitions.map(([id,label,categories],index) => ({ key:'topic:'+id,label,categories,featured:index<12 }));
  const byKey = new Map(groups.map(group => [group.key, group]));
  const known = new Set(groups.flatMap(group => group.categories));
  function matchingCategories(key) { return byKey.get(key)?.categories || (key ? [key] : []); }
  function label(key) { return byKey.get(key)?.label || key || 'Όλα τα θέματα'; }
  function available(categories) {
    const present = new Set(categories.filter(Boolean));
    return [...groups.map(group => ({...group,categories:group.categories.filter(category=>present.has(category))})).filter(group=>group.categories.length),
      ...[...present].filter(category=>!known.has(category)).sort((a,b)=>a.localeCompare(b,'el')).map(category=>({key:category,label:category,categories:[category],featured:false}))];
  }
  return {groups,matchingCategories,label,available};
})();
if (typeof module !== 'undefined' && module.exports) module.exports = topicTaxonomy;
