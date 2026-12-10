"""Prepare a missing modern Gazette using printed headings and native PDF text."""

import hashlib
import importlib.util
import json
import logging
from datetime import date
from pathlib import Path
import re
import sys

from pypdf import PdfReader


spec = importlib.util.spec_from_file_location('recent_laws', Path(__file__).with_name('extract-recent-laws.py'))
recent = importlib.util.module_from_spec(spec)
spec.loader.exec_module(recent)
MONTHS = 'Ιανουαρίου Φεβρουαρίου Μαρτίου Απριλίου Μαΐου Ιουνίου Ιουλίου Αυγούστου Σεπτεμβρίου Οκτωβρίου Νοεμβρίου Δεκεμβρίου'.split()
CLOSING = recent.CLOSING
RATIFICATION_END = re.compile(r'\bέχ(?:ει|ουν)(?:,\s*κατά\s+λέξη,)?\s+ως\s+(?:εξής|ακολούθως)\s*:')
RATIFICATION_START = re.compile(r'\n[ \t]*(?:\d+\.\s+)?(?:Κυρώνεται|Κυρώνονται|Εγκρίνεται|Εγκρίνονται)[,\s]')
UNTITLED_RATIFICATION = re.compile(
    r'^Κυρ(?:ώνεται|ώνονται)(?:\s+σήμερα)?\s+και\s+(?:έχ(?:ει|ουν)\s+την\s+ισχύ|αποκτ(?:ά|ούν)\s+ισχύ\s+νόμου)\b')
COMMENCEMENT = re.compile(r'^[ΗH]\s+ισχύς\s+του\s+(?:παρόντος(?:\s+νόμου)?|νόμου(?:\s+αυτού)?)\s+αρχίζει\b')
COMMENCEMENT_TITLE = re.compile(r'^(?:Έναρξη[ \t]+ισχύος|Ισχύς)[ \t]*\n')
CONTRACT_INTRO = re.compile(
    r'\bτο\s+κείμενο\s+(?:της\s+οποίας|του\s+οποίου|των\s+οποίων)\s+ακολουθεί'
    r'(?:\s+στ(?:ην|η)\s+ελληνική\s+και\s+(?:την\s+)?αγγλική\s+γλώσσα'
    r'|,\s+μαζί\s+με\s+τα\s+προσαρτώμενα\s+σε\s+αυτήν?\s+Παραρτήματα[^:.\n]*(?:\n[^:.\n]+){0,4})?'
    r'\s*:\s*$')
PUBLISHER_ADDRESS = re.compile(r'\s*Καποδιστρίου 34, Τ\.Κ\. 104\s*32, Αθήνα\s*$')
PUBLICATION_ORDER = re.compile(
    r'Παραγγέλ{1,2}(?:ομε|ουμε)\s+τη\s+δημοσίευση\s+του\s+παρόντος\s+στην\s+Εφημερίδα\s+της\s+Κυβερνήσεως'
    r'\s+και\s+την\s+εκτέλεσή\s+του\s+ως\s+νόμου\s+του\s+Κράτους\.')
CONTENTS = re.compile(r'^[ \t]*(?:Π[ΙΊ]ΝΑΚΑΣ\s+ΠΕΡΙΕΧΟΜ[ΕΈ]ΝΩΝ|ΠΕΡΙΕΧ[ΟΌ]ΜΕΝΑ)[ \t]*$', re.I | re.M)
CONTENTS_ARTICLE = re.compile(r'^[ \t]*Άρθρ[οo][ \t]+(\d+)\b(?=[ \t:.)]|$)', re.M)


def native_page(page):
    parts = []

    def visit(text, _, matrix, _font, _size):
        if 55 <= matrix[5] < 760:
            parts.append(text)

    page.extract_text(visitor_text=visit)
    # Some scanned annexes put a non-printing glyph before the native law heading.
    return re.sub(r'[\x00-\x08\x0b\x0c\x0e-\x1f]', '', recent.clean(''.join(parts))).strip()


def quoted_numbered_headings(pages, headings):
    nested = {}
    for (prior_page, prior), (page, heading), (next_page, following) in zip(headings, headings[1:], headings[2:]):
        if prior_page != page or next_page != page or int(following[1]) != int(prior[1]) + 1:
            continue
        text = pages[page - 1]
        before = text[prior.end():heading.start()]
        quoted = re.search(r'ως\s+εξής\s*:\s*«', before)
        if not quoted:
            continue
        before_heading = before[quoted.end() - 1:]
        after_heading = text[heading.end():following.start()]
        depth = before_heading.count('«') - before_heading.count('»')
        if depth <= 0 or depth + after_heading.count('«') != after_heading.count('»'):
            continue
        first_line = re.match(r'\n[^\n]+', after_heading)
        if first_line:
            nested[page, heading.start()] = dict(page=page, anchor=heading[0] + first_line[0])
    return nested


def numbered_contents(pages, headings):
    marker = CONTENTS.search(pages[0])
    if not marker or any(page == 1 and heading.start() < marker.start() for page, heading in headings):
        return None
    contents = [(page, match) for page, text in enumerate(pages, 1) for match in CONTENTS_ARTICLE.finditer(text)
                if page > 1 or match.start() >= marker.end()]
    for index, (page, heading) in enumerate(headings):
        if heading[1] != '1' or (page == 1 and heading.start() < marker.end()):
            continue
        labels = [int(match[1]) for _, match in headings[index:]]
        if len(labels) < 2 or labels != list(range(1, len(labels) + 1)):
            continue
        listed = [int(match[1]) for i, match in contents if (i, match.start()) < (page, heading.start())]
        if listed == labels:
            return page, headings[:index]
    return None


def reviewed_profile(entry):
    profile_file = recent.ROOT / 'config' / 'law-ai-extraction-profiles.json'
    profiles = json.loads(profile_file.read_text(encoding='utf8'))['entries']
    profile = next((p for p in profiles if (p['year'], p['number']) == (entry['year'], entry['number'])), None)
    if not profile:
        return {}
    if profile['pdf_sha256'] != entry['pdf_sha256']:
        raise ValueError('The Gazette differs from the verified extraction profile.')
    return profile


def reviewed_nested_headings(profile, pages, headings):
    nested = {}
    for known in profile.get('contents_headings', []):
        page = known['page']
        text = pages[page - 1]
        anchor = known['anchor']
        if text.count(anchor) != 1 or not recent.HEADING.match(text, text.index(anchor)):
            raise ValueError('The verified table-of-contents heading has changed.')
        nested[page, text.index(anchor)] = known
    if 'embedded_articles' not in profile:
        return nested, {}
    embedded = profile['embedded_articles']
    parent = embedded['enclosing_article']
    expected = [parent, *range(embedded['first'], embedded['last'] + 1), parent + 1]
    labels = [int(heading[1]) for _, heading in headings]
    matches = [i for i in range(len(labels)) if labels[i:i + len(expected)] == expected]
    if len(matches) != 1:
        raise ValueError('The verified sequence of embedded articles has changed.')
    start = matches[0]
    for page, heading in headings[start + 1:start + len(expected) - 1]:
        title = re.match(r'\n[^\n]+', pages[page - 1][heading.end():])
        if not title:
            raise ValueError('A verified embedded article title is missing.')
        nested[page, heading.start()] = dict(page=page, anchor=heading[0] + title[0])
    return nested, {'coverage_note': profile['coverage_note'],
                    'articles_before_structural_headings': profile.get('articles_before_structural_headings', [])}


def reviewed_ratification(entry, title, pages, headings, profile):
    first_page = profile['first_page']
    first_anchor = profile['first_heading']
    first_text = pages[first_page - 1]
    if first_text.count(first_anchor) != 1:
        raise ValueError('The verified opening heading has changed.')
    opening = (first_page, first_text.index(first_anchor))
    closing_page = profile['closing_page']
    closing = list(CLOSING.finditer(pages[closing_page - 1]))
    if len(closing) != 1:
        raise ValueError('The verified publication order has changed.')
    closing_start = closing[0].start()
    ordinal = profile.get('ordinal', True)
    headings = [(page, heading) for page, heading in headings
                if opening <= (page, heading.start()) < (closing_page, closing_start)]
    labels = [recent.heading_number(heading, ordinal) for _, heading in headings]
    if not headings or (headings[0][0], headings[0][1].start()) != opening or labels != [
        str(number) for number in range(1, profile['article_count'] + 1)
    ]:
        raise ValueError('The verified ratification headings have changed.')
    sections = []
    supplements = set()
    ends = profile['ratified_text_after']
    resumes = profile.get('resumed_text', {})
    structural_ends = profile.get('articles_before_structural_headings', [])
    for index, (page, heading) in enumerate(headings):
        number = labels[index]
        if index + 1 < len(headings):
            last, following = headings[index + 1]
            finish = following.start()
        else:
            last, finish = closing_page, closing_start
        texts = [pages[i - 1][heading.end() if i == page else 0:finish if i == last else None].strip()
                 for i in range(page, last + 1)]
        if number in ends:
            end_page, anchor = ends[number]
            end_index = end_page - page
            if not 0 <= end_index < len(texts) or texts[end_index].count(anchor) != 1:
                raise ValueError('The verified ratified text boundary has changed.')
            end = texts[end_index].index(anchor) + len(anchor)
            supplements.update(range(end_page + 1, last))
            transcribed = [*texts[:end_index], texts[end_index][:end]]
            if number in resumes:
                continuation = texts[-1]
                if last <= end_page or not continuation.startswith(resumes[number]):
                    raise ValueError('The verified continuation after a ratified text has changed.')
                transcribed.extend([''] * (last - end_page - 1))
                transcribed.append(continuation)
            texts = transcribed
        if number in structural_ends:
            boundaries = [i for i, text in enumerate(texts)
                          if re.search(r'(?m)^(?:ΚΕΦΑΛΑΙΟ|ΜΕΡΟΣ) ', text)]
            if len(boundaries) != 1:
                raise ValueError('The verified chapter or part heading has changed.')
            boundary = boundaries[0]
            texts = [*texts[:boundary], re.split(r'(?m)^(?:ΚΕΦΑΛΑΙΟ|ΜΕΡΟΣ) ', texts[boundary], maxsplit=1)[0].strip()]
        if number not in ends and any(not text for text in texts[:-1]):
            raise ValueError('A verified ratification article crosses an empty page.')
        body = ''
        spans = []
        for i, text in enumerate(texts, page):
            if not text:
                continue
            if body:
                body += '\n'
            start = len(body)
            body += text
            spans.append(dict(page=i, start=start, end=len(body)))
        if not spans:
            raise ValueError('A verified ratification article has no text.')
        article_title = None
        if '\n' in body and not re.match(r'^(?:Κυρώνεται|Κυρώνονται|Εγκρίνεται|Εγκρίνονται)[,\s]', body):
            commencement = RATIFICATION_START.search(body) if number in ends else None
            article_title = body[:commencement.start()] if commencement else body.splitlines()[0]
        label = heading[0].strip()
        sections.append(dict(number=number, label=label, original_label=label, title=article_title,
                             text=body, source_pages=[span['page'] for span in spans], page_spans=spans))
    fully_omitted = supplements - {page for section in sections for page in section['source_pages']}
    return dict(**entry, title=title, page_count=len(pages), sha256=entry['pdf_sha256'], sections=sections,
                source_url=f"https://api.et.gr/apiLAW/1/{entry['year']}/{entry['number']}/pdf",
                coverage='excerpt', coverage_note=profile['coverage_note'], pdf_only_pages=sorted(fully_omitted),
                format_pdf_page_ranges=True)


def sole_ratification(entry, title, pages, page, heading):
    tail = pages[page - 1][heading.end():].lstrip()
    body = re.match(r'(?:Κυρώνεται|Κυρώνονται|Εγκρίνεται)\s+.+?\bως\s+ακολούθως\s*:', tail, re.S)
    endings = [i for i, text in enumerate(pages, 1) if i > page and publication_order_only(text)]
    if not body or len(endings) != 1:
        raise ValueError('The sole article and its annex boundary need manual source review.')
    appendix = tail[body.end():].strip()
    appendix = re.sub(r'^ΕΦΗΜΕΡΙ[Δ∆]Α\b.*?Αρ\.\s*Φύλλου\s*' + entry['fek_number'] + r'\b', '', appendix, count=1, flags=re.S).strip()
    last = endings[0]
    annex_pages = set(range(page + (not appendix), last))
    if not annex_pages:
        raise ValueError('The sole article has no identifiable continuation in the Gazette.')
    supplements = sorted(annex_pages | {i for i, text in enumerate(pages, 1) if i > page and not text})
    text = body[0].strip()
    label = heading[0].strip()
    section = dict(number='1', label=label, original_label=label, title=None, text=text,
                   source_pages=[page], page_spans=[dict(page=page, start=0, end=len(text))])
    return dict(**entry, title=title, page_count=len(pages), sha256=entry['pdf_sha256'], sections=[section],
                source_url=f"https://api.et.gr/apiLAW/1/{entry['year']}/{entry['number']}/pdf",
                coverage='excerpt', coverage_note='Η κυρωτική διάταξη είναι μεταγραμμένη. Το κυρούμενο υλικό παραμένει στο πρωτότυπο ΦΕΚ.',
                pdf_only_pages=supplements)


def publication_order_only(text):
    closing = CLOSING.search(text)
    return closing is not None and not PUBLISHER_ADDRESS.sub('', text[:closing.start()]).strip()


def ratification_end(text, issue):
    return RATIFICATION_END.search(text) or CONTRACT_INTRO.search(recent.without_masthead(text, issue))


def untitled_ratification(entry, title, pages, headings):
    # The ratification opens before the treaty. Later provisions must be bounded
    # by printed headings or by the closing publication order.
    first_page, first = headings[0]
    resumed_page, resumed = headings[1]
    last_page, last = headings[-1]
    first_text = pages[first_page - 1][first.end():].lstrip()
    end = ratification_end(first_text, entry['fek_number'])
    final_page = pages[last_page - 1]
    closing = list(CLOSING.finditer(final_page, last.end()))
    if not end or first_page >= resumed_page or len(closing) > 1:
        raise ValueError('The ratified text boundary needs manual source review.')
    if not closing and (last_page >= len(pages) or not publication_order_only(pages[last_page])):
        raise ValueError('The ratified text boundary needs manual source review.')
    closing_body = PUBLISHER_ADDRESS.sub('', final_page[last.end():closing[0].start() if closing else None]).strip()
    title_match = COMMENCEMENT_TITLE.match(closing_body)
    final_title = closing_body.splitlines()[0] if title_match else None
    commencement = closing_body[title_match.end():].lstrip() if title_match else closing_body
    if not COMMENCEMENT.match(re.sub(r'^1\.\s*', '', commencement)) or not closing_body.endswith('.'):
        raise ValueError('The ratified text boundary needs manual source review.')
    intervening = []
    for (page, heading), (next_page, following) in zip(headings[1:], headings[2:]):
        if next_page != page and (next_page != page + 1 or pages[next_page - 1][:following.start()].strip()):
            raise ValueError('The ratified text boundary needs manual source review.')
        body = pages[page - 1][heading.end():following.start() if page == next_page else None].strip()
        if not body.endswith(('.', '.»')) or CLOSING.search(body):
            raise ValueError('The ratified text boundary needs manual source review.')
        intervening.append(body)
    sections = []
    for number, ((page, heading), body) in enumerate(zip(headings, [first_text[:end.end()], *intervening, closing_body]), 1):
        label = heading[0].strip()
        article_title = final_title if number == len(headings) else None
        sections.append(dict(number=str(number), label=label, original_label=label, title=article_title, text=body,
                             source_pages=[page], page_spans=[dict(page=page, start=0, end=len(body))]))
    supplements = set(range(first_page + 1, resumed_page))
    first_tail = recent.without_masthead(pages[first_page - 1], entry['fek_number'])[first.end():].lstrip()
    if first_tail[end.end():].strip():
        supplements.add(first_page)
    if pages[resumed_page - 1][:resumed.start()].strip():
        supplements.add(resumed_page)
    if not supplements:
        raise ValueError('The ratified text boundary needs manual source review.')
    supplements.update(i for i, text in enumerate(pages, 1) if i > last_page and not text)
    return dict(**entry, title=title, page_count=len(pages), sha256=entry['pdf_sha256'], sections=sections,
                source_url=f"https://api.et.gr/apiLAW/1/{entry['year']}/{entry['number']}/pdf",
                coverage='excerpt', coverage_note='Οι κυρωτικές διατάξεις έχουν μεταγραφεί. Το κυρούμενο κείμενο παραμένει στο πρωτότυπο ΦΕΚ.',
                pdf_only_pages=sorted(supplements), format_pdf_page_ranges=True)


def ratification(entry, title, pages, headings, ordinal=True):
    first_page, first_heading = headings[0]
    if ordinal and len(headings) == 1 and first_page <= 4 and first_heading[1].casefold() == 'μόνο':
        return sole_ratification(entry, title, pages, first_page, first_heading)
    labels = [recent.heading_number(heading, ordinal) for _, heading in headings]
    if len(labels) < 2 or labels != [str(i + 1) for i in range(len(labels))] or headings[0][0] > 4:
        raise ValueError('The primary ratification headings need manual source review.')
    if ordinal and UNTITLED_RATIFICATION.match(pages[first_page - 1][first_heading.end():].lstrip()):
        return untitled_ratification(entry, title, pages, headings)
    sections = []
    supplements = set()
    for index, (page, heading) in enumerate(headings):
        next_page = headings[index + 1][0] if index + 1 < len(headings) else None
        tail = pages[page - 1][heading.end():].lstrip()
        continuation = None
        if next_page == page:
            tail = pages[page - 1][heading.end():headings[index + 1][1].start()].strip()
        if next_page and next_page > page:
            end = ratification_end(tail, entry['fek_number'])
            start = RATIFICATION_START.search(tail[:end.start()]) if end else None
            if end and start:
                body = tail[:end.end()].strip()
                article_title = body[:start.start()].strip()
                supplements.update(range(page + 1, next_page))
            elif supplements and next_page == page + 1:
                continuation = pages[page][:headings[index + 1][1].start()].strip()
                body = tail.strip()
                article_title = body.splitlines()[0] if body else ''
            else:
                raise ValueError('The ratified text boundary needs manual source review.')
        else:
            if next_page is None:
                closing = CLOSING.search(tail)
                if closing:
                    tail = tail[:closing.start()].strip()
                elif page >= len(pages) or not publication_order_only(pages[page]):
                    raise ValueError('The publication closing needs manual source review.')
            body = (PUBLISHER_ADDRESS.sub('', tail) if next_page is None else tail).strip()
            article_title = None if next_page is None and COMMENCEMENT.match(body) and body.endswith('.') else (
                body.splitlines()[0] if body else '')
        if article_title is not None and (not article_title or not body.startswith(article_title + '\n')):
            raise ValueError('An article is missing a source heading or body.')
        label = heading[0].strip()
        spans = [dict(page=page, start=0, end=len(body))]
        if continuation:
            start = len(body) + 1
            body += '\n' + continuation
            spans.append(dict(page=next_page, start=start, end=len(body)))
        sections.append(dict(number=str(index + 1), label=label, original_label=label, title=article_title,
                             text=body, source_pages=[span['page'] for span in spans], page_spans=spans))
    note = 'Τα κυρούμενα κείμενα και τα παραρτήματά τους παραμένουν στο πρωτότυπο ΦΕΚ.'
    return dict(**entry, title=title, page_count=len(pages), sha256=entry['pdf_sha256'], sections=sections,
                source_url=f"https://api.et.gr/apiLAW/1/{entry['year']}/{entry['number']}/pdf",
                coverage='articles', coverage_note=note, pdf_only_pages=sorted(supplements | {
                    i for i, text in enumerate(pages, 1) if not text
                }))


def read_gazette(directory, year, number):
    pdf = directory / f'law-{number}-{year}.pdf'
    reader = PdfReader(pdf)
    first = recent.clean(reader.pages[0].extract_text() or '')
    gazette = re.search(r'\b(\d{1,2})\s+(' + '|'.join(MONTHS) + r')\s+' + year +
                        r'\s+ΤΕΥΧΟΣ\s+ΠΡΩΤΟ\s+Αρ\.\s*Φύλλου\s*(\d+)\b', first)
    title = re.search(r'ΑΡΙΘ[ΜM]?\.?\s*' + number + r'\b(.*?)\n\s*[ΟOΗH] ΠΡΟΕΔΡΟΣ', first, re.S)
    if not gazette or not title:
        raise ValueError('The printed law number, date, title, or Gazette issue could not be verified.')
    digest = hashlib.sha256()
    with pdf.open('rb') as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            digest.update(chunk)
    published = date(int(year), MONTHS.index(gazette[2]) + 1, int(gazette[1]))
    entry = dict(number=number, year=year, published_at=published.isoformat(),
                 fek_number=gazette[3], pdf_sha256=digest.hexdigest())
    return reader, entry, ' '.join(title[1].split())


def identify_gazette(directory, year, number):
    reader, entry, _ = read_gazette(directory, year, number)
    return {**entry, 'page_count': len(reader.pages)}


def identify_many(directory, year, numbers):
    results = []
    for number in numbers:
        try:
            results.append({'number': number, 'proof': identify_gazette(directory, year, number)})
        except Exception as error:
            results.append({'number': number, 'error': str(error)})
    return results


def prepare(directory, year, number, output=None):
    reader, entry, law_title = read_gazette(directory, year, number)
    output = output or directory / f'law-{number}-{year}.json'
    profile = reviewed_profile(entry)
    page_order = profile.get('page_order', {})
    pdf_only = set()
    for first_page, last_page in profile.get('pdf_only_ranges', []):
        if not 1 <= first_page <= last_page <= len(reader.pages):
            raise ValueError('The verified PDF-only range is invalid.')
        pdf_only.update(range(first_page, last_page + 1))
    pages = ['' if i in pdf_only else recent.reviewed_page_order(native_page(page), page_order.get(str(i)))
             for i, page in enumerate(reader.pages, 1)]
    if 'ratification' in profile:
        pages[0] = recent.without_masthead(pages[0], entry['fek_number'])
    ordinals = [(page, match) for page, text in enumerate(pages, 1) for match in recent.ORDINAL_HEADING.finditer(text)]
    numbers = [(page, match) for page, text in enumerate(pages, 1) for match in recent.HEADING.finditer(text)]
    contents_pages = []
    if 'ratification' in profile:
        review = profile['ratification']
        drafted = reviewed_ratification(entry, law_title, pages, ordinals if review.get('ordinal', True) else numbers, review)
        output.write_text(json.dumps(drafted, ensure_ascii=False, indent=2) + '\n', encoding='utf8')
    elif 'numbered_ratification_pages' in profile:
        if [page for page, _ in numbers] != profile['numbered_ratification_pages']:
            raise ValueError('The verified ratification pages have changed.')
        drafted = ratification(entry, law_title, pages, numbers, ordinal=False)
        drafted['format_pdf_page_ranges'] = True
        output.write_text(json.dumps(drafted, ensure_ascii=False, indent=2) + '\n', encoding='utf8')
    else:
        nested = quoted_numbered_headings(pages, numbers)
        verified, extraction_options = reviewed_nested_headings(profile, pages, numbers)
        nested.update(verified)
        contents = numbered_contents(pages, [item for item in numbers if (item[0], item[1].start()) not in nested])
        if contents:
            first_page, contents_headings = contents
            for page, heading in contents_headings:
                anchor = re.match(r'\s*\S[^\n]*', pages[page - 1][heading.end():])
                if not anchor:
                    raise ValueError('A table-of-contents heading needs manual source review.')
                nested[page, heading.start()] = dict(page=page, anchor=heading[0] + anchor[0])
            contents_pages = list(range(1, first_page))
        extraction_options.update({key: profile[key] for key in ('coverage', 'coverage_note',
                                  'articles_before_structural_headings') if key in profile})
        primary_numbers = [(page, match) for page, match in numbers if (page, match.start()) not in nested]
        labels = [int(match[1]) for _, match in primary_numbers]
        primary_numbered = primary_numbers and (not ordinals or (primary_numbers[0][0], primary_numbers[0][1].start()) <
                                                         (ordinals[0][0], ordinals[0][1].start()))
        if primary_numbered and labels == list(range(1, len(labels) + 1)):
            recent.extract(directory, {**entry, **extraction_options, 'article_count': len(labels),
                                        'reviewed_nested_headings': list(nested.values()), 'reviewed_page_order': page_order,
                                        'reviewed_pdf_only_pages': sorted(pdf_only),
                                        'native_gazette_layout': True}, output)
        elif ordinals and recent.heading_number(ordinals[0][1], True) == '1':
            drafted = ratification(entry, law_title, pages, ordinals)
            output.write_text(json.dumps(drafted, ensure_ascii=False, indent=2) + '\n', encoding='utf8')
        else:
            raise ValueError('The printed article sequence is ambiguous and needs manual source review.')
    publication_orders = {}
    for i, text in enumerate(pages, 1):
        order = CLOSING.search(text)
        if order:
            sentence = PUBLICATION_ORDER.match(text[order.start():].lstrip())
            if sentence:
                publication_orders[i] = sentence[0]
    return {
        'contentsPages': contents_pages,
        'publisherPages': [len(pages)] if pages[-1].startswith('Ταχυδρομική Διεύθυνση: Καποδιστρίου 34,')
        and 'ΕΚΤΥΠΩΤΙΚΕΣ - ΕΚΔΟΤΙΚΕΣ ΑΝΑΓΚΕΣ' in pages[-1] and not any(i == len(pages) for i, _ in numbers + ordinals) else [],
        'publicationOrders': publication_orders,
    }


if __name__ == '__main__':
    logging.getLogger('pypdf').setLevel(logging.ERROR)
    try:
        directory, year, number = Path(sys.argv[1]), sys.argv[2], sys.argv[3]
        if sys.argv[4:] == ['--identify']:
            print(json.dumps(identify_gazette(directory, year, number)))
        elif sys.argv[4:] == ['--identify-many']:
            print(json.dumps(identify_many(directory, year, number.split(','))))
        else:
            evidence = prepare(directory, year, number, Path(sys.argv[4]) if len(sys.argv) > 4 else None)
            if len(sys.argv) > 4:
                print(json.dumps(evidence))
    except Exception as error:
        sys.exit(str(error))
