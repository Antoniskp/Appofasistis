"""Prepare a missing modern Gazette using printed headings and native PDF text."""

import hashlib
import importlib.util
import json
import logging
from collections import Counter
from datetime import date
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unicodedata

from pypdf import PdfReader
from pypdf.generic import DecodedStreamObject, NameObject


spec = importlib.util.spec_from_file_location('recent_laws', Path(__file__).with_name('extract-recent-laws.py'))
recent = importlib.util.module_from_spec(spec)
spec.loader.exec_module(recent)
MONTHS = 'Ιανουαρίου Φεβρουαρίου Μαρτίου Απριλίου Μαΐου Ιουνίου Ιουλίου Αυγούστου Σεπτεμβρίου Οκτωβρίου Νοεμβρίου Δεκεμβρίου'.split()
MONTH_GLYPHS = {'Ι': '[ΙI]', 'Ο': '[ΟO]', 'Ν': '[ΝN]', 'ο': '[οo]'}
MONTH_PATTERN = '|'.join(''.join(MONTH_GLYPHS.get(character, character) for character in month) for month in MONTHS)
MONTH_TRANSLATION = str.maketrans('IONo', 'ΙΟΝο')
PRINTED_DATE = r'([0-9]{1,2})[ \t]+(' + MONTH_PATTERN + r')[ \t]+([0-9]{4})'
PRINTED_ISSUE = r'ΤΕΥΧΟΣ[ \t]+ΠΡΩΤΟ[ \t]+Αρ\.[ \t]*Φύλλου[ \t]*([1-9][0-9]*)'
DATE_FIRST = re.compile(r'(?m)^[ \t]*' + PRINTED_DATE + r'[ \t]+' + PRINTED_ISSUE + r'[ \t]*$')
ISSUE_FIRST = re.compile(r'(?m)^[ \t]*' + PRINTED_ISSUE + r'[ \t]*\n[ \t]*' + PRINTED_DATE + r'[ \t]*$')
LAW_HEADING = re.compile(
    r"(?m)^[ \t]*[ΝN][ \t]*[ΟO][ΜM][ΟO][ΣS][ \t]+[ΥY]Π(?:[ \t]*[’΄'′][ \t]*|[ \t]+)"
    r"[ΑA][ΡP](?:[ΙI]Θ[ΜM]?)?(?:\.[ \t]*|[ \t]+)([1-9][0-9]*)"
    r"(?=[ \t]*(?:\([1-9][0-9]*\)|\.)?[ \t]*$)")
PRESIDENT = re.compile(r'(?m)^[ \t]*[ΟOΗH][ \t]+ΠΡΟΕΔΡΟΣ\b')
LEGACY_FONT = re.compile(r'/(?:[A-Z]{6}\+)?MSTT[0-9a-fA-F]+$')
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
    r'\s+και\s+την\s+εκτέλεσ[ηή]\s+του\s+ως\s+νόμου\s+του\s+Κράτους\.')
CONTENTS = re.compile(r'^[ \t]*(?:Π[ΙΊ]ΝΑΚΑΣ\s+ΠΕΡΙΕΧΟΜ[ΕΈ]ΝΩΝ|ΠΕΡΙΕΧ[ΟΌ]ΜΕΝΑ)[ \t]*$', re.I | re.M)
CONTENTS_ARTICLE = re.compile(r'^[ \t]*Άρθρ[οo][ \t]+(\d+)\b(?=[ \t:.)]|$)', re.M)


class GazetteScan(ValueError):
    pass


def legacy_greek_cmap():
    # These pre-Unicode Greek fonts use Windows-1253 byte positions. Give
    # pypdf the correct characters while keeping the original PDF bytes intact.
    mappings = []
    for code in range(256):
        character = bytes([code]).decode('cp1253', errors='replace')
        if character.isascii() and not character.isprintable():
            character = '\ufffd'
        mappings.append(f'<{code:02X}> <{ord(character):04X}>')
    sections = ['1 begincodespacerange\n<00> <FF>\nendcodespacerange']
    for start in range(0, len(mappings), 100):
        chunk = mappings[start:start + 100]
        sections.extend([f'{len(chunk)} beginbfchar', *chunk, 'endbfchar'])
    return '\n'.join(sections).encode('ascii')


LEGACY_GREEK_CMAP = legacy_greek_cmap()


def decode_legacy_fonts(page):
    resources = page.get('/Resources')
    resources = resources.get_object() if resources else {}
    fonts = resources.get('/Font')
    if not fonts:
        return
    for reference in fonts.get_object().values():
        font = reference.get_object()
        if (font.get('/Subtype') != '/Type1' or '/ToUnicode' in font or
                not LEGACY_FONT.fullmatch(font.get('/BaseFont', ''))):
            continue
        encoding = font.get('/Encoding')
        encoding = encoding.get_object() if encoding else None
        if not isinstance(encoding, dict) or encoding.get('/Differences') != [127, '/G7F', 128, '/G80']:
            continue
        cmap = DecodedStreamObject()
        cmap.set_data(LEGACY_GREEK_CMAP)
        font[NameObject('/ToUnicode')] = cmap


def native_page(page, entry=None, widen=False):
    decode_legacy_fonts(page)
    parts = []
    ceiling = recent.native_body_ceiling(page) if widen else 760

    def visit(text, _, matrix, _font, _size):
        if 55 <= matrix[5] < ceiling:
            parts.append(text)

    raw = page.extract_text(visitor_text=visit)
    # Some scanned annexes put a non-printing glyph before the native law heading.
    text = re.sub(r'[\x00-\x08\x0b\x0c\x0e-\x1f]', '', recent.clean(''.join(parts)))
    return (recent.remove_printer_footer(text, raw, entry) if entry else text).strip()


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
    # A quoted amendment can insert an entire chapter, including headings
    # on subsequent pages. Require the enclosing sequence to resume and
    # prove that all the intervening headings are inside the quotation.
    for i, (page, parent) in enumerate(headings[:-2]):
        expected = int(parent[1]) + 1
        if int(headings[i + 1][1][1]) == expected:
            continue
        j = i + 1
        # A quoted convention may itself run from Article 1 past the
        # expected number. Only consider the complete run, never a prefix.
        if headings[j][1][1] == '1':
            while j + 1 < len(headings) and int(headings[j+1][1][1]) == int(headings[j][1][1]) + 1:
                j += 1
            j += 1
        while j < len(headings) and int(headings[j][1][1]) != expected:
            if j > i + 1 and int(headings[j][1][1]) != int(headings[j - 1][1][1]) + 1:
                break
            j += 1
        if j == len(headings) or int(headings[j][1][1]) != expected:
            continue
        last_page, following = headings[j]
        if any(not body for body in pages[page-1:last_page]):
            continue
        pieces = pages[page-1:last_page]
        pieces[-1] = pieces[-1][:following.start()]
        pieces[0] = pieces[0][parent.end():]
        body = '\n'.join(pieces)
        matches = list(recent.GAZETTE_HEADING.finditer(body))
        if len(matches) != j-i-1:
            continue
        intro = list(re.finditer(r'ως\s+εξής\s*:\s*«', body[:matches[0].start()]))
        if not intro:
            continue
        depth = 1
        for token in re.finditer('[«»]', body[intro[-1].end():]):
            depth += 1 if token[0] == '«' else -1
            if not depth:
                break
        if depth or intro[-1].end() + token.start() <= matches[-1].end():
            # Some chapter insertions omit a closing guillemet. Require the
            # printed insertion number, repeated chapter name and a return
            # to the next chapter of the enacting law.
            insertion = re.search(
                r'Μετά\s+από\s+το\s+άρθρο\s+(\d+)\s+του\s+ν\.\s+\d+/\d{4}\s+\([^)]+\)\s+'
                r'προστίθεται\s+Κεφάλαιο\s+([Α-ΩA-Z]+)[’΄]\s+ως\s+εξής\s*:\s*«ΚΕΦΑΛΑΙΟ\s+\2[’΄]',
                body[:matches[0].start()])
            if (not insertion or int(insertion[1]) + 1 != int(matches[0][1]) or
                    not re.search(r'(?m)^ΚΕΦΑΛΑΙΟ [Α-ΩA-Z]+[’΄]\s*\n', body[matches[-1].end():])):
                continue
        for p, heading in headings[i+1:j]:
            text = pages[p-1]
            anchor = text[heading.start():].split('\n', 2)
            anchor = '\n'.join(anchor[:2])
            if text.count(anchor) == 1:
                nested[p, heading.start()] = dict(page=p, anchor=anchor)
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


def printed_identity(first, year, number):
    if not first or re.fullmatch(r'\*[0-9]+\*', first):
        raise GazetteScan('The Gazette is a scan without a readable law text layer.')
    gazettes = {match.groups() for match in DATE_FIRST.finditer(first)}
    gazettes.update((day, month, printed_year, issue)
                    for issue, day, month, printed_year in ISSUE_FIRST.findall(first))
    headings = list(LAW_HEADING.finditer(first))
    if len(gazettes) != 1 or len(headings) != 1 or headings[0][1] != number:
        raise ValueError('The printed law number, date, title, or Gazette issue could not be verified.')
    day, month, printed_year, issue = gazettes.pop()
    president = PRESIDENT.search(first, headings[0].end())
    title = ' '.join(first[headings[0].end():president.start()].split()) if president else ''
    if printed_year != year or not re.search(r'[Α-Ωα-ω]', title) or '\ufffd' in title:
        raise ValueError('The printed law number, date, title, or Gazette issue could not be verified.')
    published = date(int(year), MONTHS.index(month.translate(MONTH_TRANSLATION)) + 1, int(day))
    return published.isoformat(), issue, title


def read_gazette(directory, year, number):
    pdf = directory / f'law-{number}-{year}.pdf'
    reader = PdfReader(pdf)
    first_page = reader.pages[0]
    decode_legacy_fonts(first_page)
    published, issue, title = printed_identity(recent.clean(first_page.extract_text() or ''), year, number)
    entry = dict(number=number, year=year, published_at=published,
                 fek_number=issue, pdf_sha256=pdf_digest(pdf))
    return reader, entry, title


def pdf_digest(pdf):
    digest = hashlib.sha256()
    with pdf.open('rb') as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def ocr_uppercase(text):
    return ''.join(c for c in unicodedata.normalize('NFD', text.upper()) if not unicodedata.combining(c))


OCR_MONTHS = [ocr_uppercase(month) for month in MONTHS]


def scan_metadata(text, number, year, barcode):
    # Normalize OCR output only for matching printed metadata.
    text = ocr_uppercase(text)
    lines = [' '.join(line.split()) for line in text.splitlines() if line.strip()][:35]
    head = '\n'.join(lines)
    if not re.search(r'\bΤΕΥΧΟΣ ΠΡΩΤΟ\b', head):
        return None
    law = re.compile(r"(?m)^[ΝN][ΟO][ΜM][ΟO]Σ *[ΥY]Π[’΄'′]? *[ΑA][ΡP](?:[ΙI]Θ[ΜM]?)?[.,]? *([1-9][0-9]*)\b")
    headings = list(law.finditer(head))
    contents = re.search(r'(?m)^ΝΟΜΟΙ\n', head)
    if contents and re.search(r'(?m)^' + re.escape(number) + r'\.[ \t]+[Α-Ω]', head[contents.end():]):
        head = head[:contents.start()]
    elif headings and headings[0][1] == number:
        head = head[:headings[0].start()]
    else:
        return None

    dates = re.findall(r'(?<![0-9])([0-9]{1,2}) (' + '|'.join(OCR_MONTHS) + r') (' + year + r')\b', head)
    issues = re.findall(r'(?:ΑΡ\. ΦΥΛΛΟΥ|ΤΕΥΧΟΣ ΠΡΩΤΟ) ([1-9][0-9]*)\b', head)
    if len(set(issues)) != 1:
        return None
    issue = issues[0]
    if barcode and issue == barcode[0] and not dates:
        return barcode
    publications = set()
    for day, month, _ in dates:
        try:
            publications.add(date(int(year), OCR_MONTHS.index(month) + 1, int(day)).isoformat())
        except ValueError:
            continue
    if len(publications) != 1:
        return None
    identity = issue, publications.pop()
    return identity if not barcode or identity == barcode else None


def identify_scan(directory, year, number):
    pdf = directory / f'law-{number}-{year}.pdf'
    reader = PdfReader(pdf)
    page_count = len(reader.pages)
    first = recent.clean(reader.pages[0].extract_text() or '')
    barcode = None
    if first:
        code = re.fullmatch(r'\*01([0-9]{5})([0-9]{2})([0-9]{2})' + year[-2:] + r'([0-9]{4})\*', first)
        if not code or int(code[4]) != page_count:
            raise ValueError('The scan barcode does not match the requested Gazette year or PDF page count.')
        barcode = str(int(code[1])), date(int(year), int(code[3]), int(code[2])).isoformat()

    bundled = recent.ROOT / '.runtime' / 'law-ai' / 'poppler' / 'pdftoppm.exe'
    renderer = str(bundled) if sys.platform == 'win32' and bundled.is_file() else shutil.which('pdftoppm')
    ocr = shutil.which('tesseract')
    if not renderer or not ocr:
        raise ValueError('Install Poppler and Tesseract with the Greek (ell) language pack to identify this scan.')
    options = dict(check=True, capture_output=True, timeout=30,
                   creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    matches = Counter()
    original_hash = pdf_digest(pdf)
    try:
        with TemporaryDirectory() as temporary:
            image = Path(temporary) / 'masthead'
            for dpi in ('300', '385', '450'):
                subprocess.run([renderer, '-f', '1', '-l', '1', '-r', dpi, '-gray', '-png', '-singlefile',
                                str(pdf), str(image)], **options)
                result = subprocess.run([ocr, str(image.with_suffix('.png')), 'stdout', '-l', 'ell', '--psm', '3'],
                                        **options)
                match = scan_metadata(result.stdout.decode('utf8'), number, year, barcode)
                if match is None:
                    continue
                matches[match] += 1
                if matches[match] == 2:
                    if pdf_digest(pdf) != original_hash:
                        raise ValueError('The PDF changed while verifying the scan.')
                    issue, published = match
                    return dict(number=number, year=year, published_at=published, fek_number=issue,
                                pdf_sha256=original_hash, page_count=page_count)
    except (subprocess.SubprocessError, OSError) as error:
        raise ValueError('Greek OCR could not read this scan. Check the Tesseract Greek (ell) language pack and Poppler.') from error
    raise ValueError('Greek OCR could not verify the printed law number, date, and Gazette issue. Open the PDF to review it.')


def scan_info(directory, year, number):
    pdf = directory / f'law-{number}-{year}.pdf'
    return dict(number=number, year=year, page_count=len(PdfReader(pdf).pages), pdf_sha256=pdf_digest(pdf))


GAZETTE_NAME = r'ΕΦΗΜΕΡΙ(?:[Δ∆]Α|Σ)[ \t]+[ΤT]ΗΣ[ \t]+ΚΥΒΕΡΝΗΣΕΩΣ'
RUNNING_MASTHEAD = re.compile(
    r'(?m)^[ \t]*(?:ΦΕΚ[ \t]+[0-9]+[ \t]+)?(?:[0-9]{1,6}[ \t]+)?' + GAZETTE_NAME +
    r'(?:[ \t]+\([ΤT]ΕΥΧΟΣ ΠΡΩΤΟ\)(?:[ \t]+[0-9]{1,6})?'
    r'|[ \t]*[0-9]{1,6}[ \t]*Τεύχος [ΑA][’΄] [0-9]+/[0-9]{2}\.[0-9]{2}\.[0-9]{4})[ \t]*(?:\n|$)')
TRAILING_MASTHEAD = re.compile(
    r'\nΕΦΗΜΕΡΙ[Δ∆]Α[ \t]*\n[ΤT]ΗΣ ΚΥΒΕΡΝΗΣΕΩΣ[ \t]*\nΤΗΣ ΕΛΛΗΝΙΚΗΣ [Δ∆]ΗΜΟΚΡΑΤΙΑΣ[ \t]*\n'
    r'(?:E[ \t]*\n)?' + PRINTED_DATE + r'[ \t]+' + PRINTED_ISSUE + r'[ \t]*$')


def review_text(text):
    text = unicodedata.normalize('NFC', recent.clean(text))
    text = re.sub(r'(?<=[' + recent.GREEK + r'])−[ \t]*\n\s*(?=[α-ωάέήίόύώϊϋΐΰ])', '', text)
    return ' '.join(text.split())


def ordered_columns(chunks, width, ceiling=760):
    right = False
    last_y = None
    last_x = None
    for _, _, x, y, horizontal in chunks:
        if not horizontal or not 0 <= x <= width or not 55 <= y < ceiling:
            return False
        is_right = x >= width * 0.47
        if right and not is_right:
            return False
        if is_right == right and last_y is not None:
            if y > last_y + 3 or abs(y - last_y) < 0.25 and x < last_x:
                return False
        right, last_y, last_x = is_right, y, x
    return bool(chunks)


def outside_body_graphics(operations, body):
    images = [i for i, (_, op) in enumerate(operations) if op == b'INLINE IMAGE']
    if not images:
        return True
    if len(images) != 1 or sum(op == b'cm' for _, op in operations) != 1:
        return False
    index = images[0]
    if index < 2 or [op for _, op in operations[index - 2:index + 2]] != [b'q', b'cm', b'INLINE IMAGE', b'Q']:
        return False
    width, shear_y, shear_x, height, _, bottom = operations[index - 1][0]
    settings = operations[index][0]['settings']
    return (settings.get('/BPC') == 1 and width > 0 and height > 0 and shear_x == shear_y == 0 and
            (bottom > max(chunk[3] for chunk in body) + 20 or bottom + height < min(chunk[3] for chunk in body) - 20))


def native_text_page(page, expected, first_heading, last, entry, joined_word=False):
    # Compare against the uncropped stream and confirm that the text is painted
    # in column order. Unverified graphics go to image review.
    operations = page.get_contents().operations
    if page.rotation or any(op in (b'Do', b'sh') or op == b'Tr' and args[0] for args, op in operations):
        return False
    decode_legacy_fonts(page)
    ceiling = recent.native_body_ceiling(page)
    chunks = []
    fragments = []
    length = 0

    def visit(text, current, matrix, _font, _size):
        nonlocal length
        x = matrix[4] * current[0] + matrix[5] * current[2] + current[4]
        y = matrix[4] * current[1] + matrix[5] * current[3] + current[5]
        chunks.append((length, length + len(text), x, y, not any((matrix[1], matrix[2], current[1], current[2]))))
        fragments.append(text)
        length += len(text)

    raw = page.extract_text(visitor_text=visit)
    if not raw or raw != ''.join(fragments):
        return False
    start, stop = 0, len(raw)
    if first_heading:
        heading = (recent.ORDINAL_HEADING if recent.ORDINAL_HEADING.fullmatch(first_heading)
                   else recent.GAZETTE_HEADING).search(raw)
        if not heading or heading[0].strip() != first_heading:
            return False
        start = heading.start()
    else:
        header = RUNNING_MASTHEAD.match(raw)
        if header:
            start = header.end()
    if last:
        order = CLOSING.search(raw, start)
        if not order or not PUBLICATION_ORDER.match(review_text(raw[order.start():])):
            return False
        stop = order.start()
    else:
        end_header = list(RUNNING_MASTHEAD.finditer(raw))
        if end_header and not raw[end_header[-1].end():].strip() and end_header[-1].start() > start:
            stop = end_header[-1].start()
    # Older issues can paint the page number between the last article and
    # the publication order. Only discard a standalone number in the margin.
    folio = re.search(r'\n[ \t]*[0-9]{1,6}\s*$', raw[:stop])
    if folio and folio.start() > start and all(
            not raw[max(begin, folio.start()):min(end, stop)].strip() or y >= ceiling or y < 55
            for begin, end, _, y, _ in chunks if end > folio.start() and begin < stop):
        stop = folio.start()
    if first_heading and not last:
        masthead = TRAILING_MASTHEAD.search(raw[:stop].rstrip())
        if masthead and masthead[3] == entry['year'] and masthead[4] == entry['fek_number']:
            stop = masthead.start()
    footer = recent.verified_printer_footer(raw, entry)
    ranges = [(start, stop)]
    if footer and start <= footer.start() < footer.end() <= stop:
        ranges = [(start, footer.start()), (footer.end(), stop)]
    actual = review_text('\n'.join(raw[begin:end] for begin, end in ranges))
    # The extractor joins a line-broken Greek word only across contiguous
    # spans of one article. Verify the following page first, in full.
    if joined_word and re.search(r'[' + recent.GREEK + r'][-\u00ad]$', actual):
        actual = actual[:-1]
    if not actual or '\ufffd' in actual or actual != review_text(expected):
        return False
    body = [chunk for chunk in chunks if any(raw[max(begin, chunk[0]):min(end, chunk[1])].strip() for begin, end in ranges)]
    return ordered_columns(body, float(page.mediabox.width), ceiling) and outside_body_graphics(operations, body)


def verify_native_text(directory, year, number):
    name = f'law-{number}-{year}'
    source_bytes = (directory / (name + '.json')).read_bytes()
    source = json.loads(source_bytes.decode('utf-8-sig'))
    pages = []
    if (source.get('extraction_profile') not in ('recent_gazette_v1', 'ratification_with_annex_v1') or
            source.get('coverage', 'articles') != 'articles' or source.get('coverage_note') or
            not source.get('closing')):
        return {'pages': pages}
    reader, entry, _ = read_gazette(directory, year, number)
    if source['sha256'] != entry['pdf_sha256'] or source['page_count'] != len(reader.pages):
        return {'pages': pages}
    sections = source['sections']
    first = sections[0]['source_pages'][0]
    last = source['closing']['source_page']
    expected = [[] for _ in reader.pages]
    joins = set()
    for section in sections + ([source['annex']] if source.get('annex') else []):
        for left, right in zip(section['page_spans'], section['page_spans'][1:]):
            if (right['page'] == left['page'] + 1 and left['end'] == right['start'] and
                    re.match(r'[α-ωάέήίόύώϊϋΐΰ]', section['text'][right['start']:])):
                joins.add(left['page'])
        for span in section['page_spans']:
            parts = expected[span['page'] - 1]
            if span['start'] == 0 and section is not source.get('annex'):
                parts.append(section['original_label'])
            parts.append(section['text'][span['start']:span['end']])
    for i in range(last, first - 1, -1):
        if i in source.get('ocr_pages', []) or not expected[i-1]:
            continue
        if native_text_page(reader.pages[i - 1], '\n'.join(expected[i - 1]),
                            sections[0]['original_label'] if i == first else None, i == last, entry,
                            joined_word=i in joins and bool(pages) and pages[-1] == i + 1):
            pages.append(i)
    pages.reverse()
    after_closing = source['closing'].get('source_pages', [last])[-1]
    blank_pages = [i for i in range(after_closing + 1, len(reader.pages) + 1) if blank_page(reader.pages[i - 1])]
    publisher_pages = [len(reader.pages)] if after_closing < len(reader.pages) and printer_notice(native_page(reader.pages[-1])) else []
    return {'pages': pages, 'publisherPages': publisher_pages, 'blankPages': blank_pages,
            'sourceHash': hashlib.sha256(source_bytes).hexdigest(),
            'pdfHash': entry['pdf_sha256']}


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


def printer_notice(text):
    if text.startswith('ÅÈÍÉÊÏ ÔÕÐÏÃÑÁÖÅÉÏ'):
        try:
            text = text.encode('cp1252').decode('cp1253')
        except UnicodeError:
            return False
    if (recent.HEADING.search(text) or recent.ORDINAL_HEADING.search(text) or
            LAW_HEADING.search(text) or CLOSING.search(text)):
        return False
    if text.startswith('Ταχυδρομική Διεύθυνση: Καποδιστρίου 34,'):
        return 'ΕΚΤΥΠΩΤΙΚΕΣ - ΕΚΔΟΤΙΚΕΣ ΑΝΑΓΚΕΣ' in text
    compact = ''.join(text.split())
    if (compact.startswith('ΕΘΝΙΚΟΤΥΠΟΓΡΑΦΕΙΟΕΦΗΜΕΡΙΔΑΤΗΣΚΥΒΕΡΝΗΣΕΩΣΤΙΜΗΠΩΛΗΣΗΣ') and
            compact.endswith('ΠΕΡΙΦΕΡΕΙΑΚΑΓΡΑΦΕΙΑΠΩΛΗΣΗΣΦ.Ε.Κ.')):
        return 'ΤΙΜΗΠΩΛΗΣΗΣΦΥΛΛΩΝ' in compact and 'ΦΩΤΟΑΝΤΙΓΡΑΦΑ' in ocr_uppercase(compact)
    if (compact.startswith('ΑΠΟΤΟΕΘΝΙΚΟΤΥΠΟΓΡΑΦΕΙΟ1.ΜΕΤΟΤΑΧΥΔΡΟΜΕΙΟ,ΤΟΤΗΛΕΦΩΝΟ') and
            compact.endswith('εκτυπωτικώναναγκώντουΔημοσίου.(ν.3469/2006,Α΄131).')):
        return 'ΤαχυδρομικήΔιεύθυνση:Καποδιστρίου34' in compact and 'ΤΜΗΜΑΤΑΕΞΥΠΗΡΕΤΗΣΗΣΚΟΙΝΟΥ' in compact
    if (compact.startswith('Τηνευθύνηγιατηνεκτύπωση,διαχείρισηκαικυκλοφορίατωνφύλλωντηςΕφημερίδας') and
            compact.endswith('καιαλληλογραφία:grammateia@et.gr')):
        return all(marker in compact for marker in ('ΥΠΗΡΕΣΙΕΣΠΟΥΠΑΡΕΧΕΙΤΟΕΘΝΙΚΟΤΥΠΟΓΡΑΦΕΙΟ',
                   'ΚΑΛΥΨΗΕΚΤΥΠΩΤΙΚΩΝΑΝΑΓΚΩΝ', 'Καποδιστρίου34', 'webmaster.et@et.gr'))
    return (compact.startswith('ΕΘΝΙΚΟΤΥΠΟΓΡΑΦΕΙΟΕΦΗΜΕΡΙΔΑΤΗΣΚΥΒΕΡΝΗΣΕΩΣΚΑΠΟΔΙΣΤΡΙΟΥ34') and
            'ΥΠΗΡΕΣΙΕΣΕΞΥΠΗΡΕΤΗΣΗΣΠΟΛΙΤΩΝ' in compact and
            'ΤΙΜΗΠΩΛΗΣΗΣΦΥΛΛΩΝΕΦΗΜΕΡΙΔΟΣΤΗΣΚΥΒΕΡΝΗΣΕΩΣ' in compact and
            'ΕΤΗΣΙΕΣΣΥΝΔΡΟΜΕΣΦ.Ε.Κ.' in compact and
            re.search(r'ΓΙΑΟΛΑΤΑΤΕΥΧΗΕΚΤΟΣΑ\.Ε\.&Ε\.Π\.Ε\.[0-9.,»]+$', compact) is not None)


def blank_page(page):
    contents = page.get_contents()
    return not page.get('/Annots') and (contents is None or all(
        operator in (b'q', b'Q', b'cm') for _, operator in contents.operations))


def large_page_image(page):
    """Detect substantial scanned material even on pages with selectable text."""
    resources = page.get('/Resources')
    objects = resources.get_object().get('/XObject') if resources else None
    objects = objects.get_object() if objects else {}
    contents = page.get_contents()
    if contents is None:
        return False
    area = float(page.mediabox.width) * float(page.mediabox.height)
    if area <= 0:
        return False
    painted = 0
    scale = 1
    stack = []
    for args, op in contents.operations:
        if op == b'q':
            stack.append(scale)
        elif op == b'Q':
            scale = stack.pop() if stack else 1
        elif op == b'cm':
            a, b, c, d = map(float, args[:4])
            scale *= abs(a * d - b * c)
        elif op == b'INLINE IMAGE' or (op == b'Do' and args[0] in objects and
                                       objects[args[0]].get_object().get('/Subtype') == '/Image'):
            painted += scale
            if painted >= area * 0.1:
                return True
    return False


def spanned_text(parts):
    spans, text = [], ''
    for page, part in parts:
        if not part.strip() or '\ufffd' in part:
            raise ValueError(f'Gazette page {page} has no verified law text. Check the original annex.')
        if spans:
            text += '\n\n'
        start = len(text)
        text += part
        spans.append(dict(page=page, start=start, end=len(text)))
    return dict(text=text, source_page=spans[0]['page'], source_pages=[span['page'] for span in spans], page_spans=spans)


ANNEX_TITLE = re.compile(r'ΠΑΡΑΡΤΗΜΑ(?:[ \t]+[Α-ΩA-Z0-9]+[΄’]?)?', re.I)


def separate_annex(source):
    """Split an explicitly labelled full-page annex out of the last numbered article."""
    last = source['sections'][-1]
    spans = last['page_spans']
    for i, span in enumerate(spans[1:], 1):
        label = last['text'][span['start']:span['end']].splitlines()[0].strip()
        if not ANNEX_TITLE.fullmatch(label):
            continue
        before = last['text'][:span['start']].rstrip()
        if not before.endswith(('.', ':')) or before.count('«') != before.count('»'):
            continue
        annex = spanned_text((s['page'], last['text'][s['start']:s['end']]) for s in spans[i:])
        if annex['source_pages'][-1] < source['closing']['source_page'] - 1:
            return
        last.update(text=before, page_spans=spans[:i], source_pages=last['source_pages'][:i])
        source['annex'] = dict(label=label, **annex)
        return


def ratification_range(source, pages, headings):
    # Only promote a single complete run of supplement pages bounded by
    # an introduction and the next enactment heading or publication order.
    if not headings or headings[0][0] != 1 or len(headings) != len(source['sections']):
        return
    first = source['sections'][0]
    intro = pages[0][headings[0][1].end():].strip()
    if (intro != first['text'] or not intro.endswith(':') or
            not re.search(r'(?m)^(?:\d+\.\s+)?(?:Κυρώνεται|Κυρώνονται|Εγκρίνεται|Εγκρίνονται)\b', intro)):
        return
    orders = [(i, m) for i, text in enumerate(pages, 1) for m in CLOSING.finditer(text)]
    if len(orders) != 1:
        return
    closing_page, order = orders[0]
    closing_text = pages[closing_page-1][order.start():]
    if not PUBLICATION_ORDER.match(review_text(closing_text)):
        return
    if len(headings) == 1:
        if not publication_order_only(pages[closing_page-1]):
            return
        end = closing_page
    else:
        end, resume = headings[1]
        if pages[end-1][:resume.start()].strip():
            return
        # The ratification parser can otherwise overlook a second embedded
        # agreement or a prefix before a later article.
        for index, (page, heading) in enumerate(headings[1:], 1):
            stop, marker = headings[index+1] if index+1 < len(headings) else orders[0]
            if stop < page:
                return
            body = pages[page-1:stop]
            body[-1] = body[-1][:marker.start()]
            body[0] = body[0][heading.end():]
            actual = PUBLISHER_ADDRESS.sub('', '\n'.join(body)) if index == len(headings)-1 else '\n'.join(body)
            if review_text(actual) != review_text(source['sections'][index]['text']):
                return
    if end <= 2 or any(text.strip() for text in pages[closing_page:]):
        return
    if set(range(2, end)) != {i for i in source['pdf_only_pages'] if i <= closing_page}:
        return
    source['closing'] = dict(source_page=closing_page, source_pages=[closing_page], text=closing_text)
    return list(range(2, end))


def recover_supplements(source, pages, headings, directory, cache, limit, progress):
    from scan_law_ocr import PageReader, article_text, consensus, trusted_body
    pending = set(source.get('pdf_only_pages', []))
    ratified = ratification_range(source, pages, headings) if headings else None
    if headings and not ratified:
        return
    if not headings:
        separate_annex(source)
    pdf = directory / f"law-{source['number']}-{source['year']}.pdf"
    ocr = PageReader(pdf, dict(pdf_sha256=source['sha256']), cache, limit)
    scanned, uncertain = [], []

    def get_page(i):
        text = pages[i-1]
        if text and not re.search(r'[\ufffd\u0250-\u02af\ue000-\uf8ff]', text):
            return text
        candidates = ocr.read(i, annex=True)
        progress(i, len(pages))
        scanned.append(i)
        agreed = consensus(candidates)
        if not agreed and all(trusted_body(lines) for lines in candidates) and len({
                article_text(lines) for lines in candidates}) == 1:
            agreed = candidates[0]
        if not agreed:
            uncertain.append(i)
        # Disputed OCR is only a comparison draft. It cannot clear a page.
        return article_text(agreed or max(candidates, key=lambda lines: sum(
            score for line in lines for _, score in line.confidence)))

    if ratified:
        source['annex'] = dict(label='Κυρούμενο κείμενο', **spanned_text((i, get_page(i)) for i in ratified))
        pending.difference_update(ratified)
        source.pop('coverage_note', None)
        source['coverage'] = 'articles'
        source['extraction_profile'] = 'ratification_with_annex_v1'
    elif pending:
        # A page inside a continuous article can be a scanned schedule.
        # Do not infer the parent across a gap between separate articles.
        for section in source['sections'] + ([source['annex']] if source.get('annex') else []):
            spans = section['page_spans']
            missing = pending.intersection(range(spans[0]['page'] + 1, spans[-1]['page']))
            if not missing:
                continue
            parts = {s['page']: section['text'][s['start']:s['end']] for s in spans}
            for i in sorted(missing):
                recovered = get_page(i)
                if section is not source.get('annex') and re.search(r'(?im)^\s*[ΑΆA]ρθρο\b', recovered):
                    raise ValueError(f'An article boundary on OCR page {i} needs source review.')
                parts[i] = recovered
            section.update(spanned_text(sorted(parts.items())))
            pending.difference_update(missing)
    if scanned:
        source['ocr_pages'] = scanned
        source['ocr_review_pages'] = uncertain
    if ratified or scanned:
        source['pdf_only_pages'] = sorted(pending)
        if pdf_digest(pdf) != source['sha256']:
            raise ValueError('The Gazette changed during annex extraction.')


def prepare(directory, year, number, output=None, cache=None, limit=None, progress=None):
    reader, entry, law_title = read_gazette(directory, year, number)
    output = output or directory / f'law-{number}-{year}.json'
    profile = reviewed_profile(entry)
    page_order = profile.get('page_order', {})
    pdf_only = set()
    for first_page, last_page in profile.get('pdf_only_ranges', []):
        if not 1 <= first_page <= last_page <= len(reader.pages):
            raise ValueError('The verified PDF-only range is invalid.')
        pdf_only.update(range(first_page, last_page + 1))
    publisher_pages = []
    if len(reader.pages) > 1 and printer_notice(native_page(reader.pages[-1])):
        publisher_pages.append(len(reader.pages))
        pdf_only.update(publisher_pages)
    pages = ['' if i in pdf_only else recent.reviewed_page_order(native_page(page, entry, widen=not profile), page_order.get(str(i)))
             for i, page in enumerate(reader.pages, 1)]
    if 'ratification' in profile or (cache and not profile):
        pages[0] = recent.without_masthead(pages[0], entry['fek_number'])
    ordinals = [(page, match) for page, text in enumerate(pages, 1) for match in recent.ORDINAL_HEADING.finditer(text)]
    numbers = [(page, match) for page, text in enumerate(pages, 1) for match in recent.GAZETTE_HEADING.finditer(text)]
    contents_pages = []
    drafted = None
    if 'ratification' in profile:
        review = profile['ratification']
        drafted = reviewed_ratification(entry, law_title, pages, ordinals if review.get('ordinal', True) else numbers, review)
    elif 'numbered_ratification_pages' in profile:
        if [page for page, _ in numbers] != profile['numbered_ratification_pages']:
            raise ValueError('The verified ratification pages have changed.')
        drafted = ratification(entry, law_title, pages, numbers, ordinal=False)
        drafted['format_pdf_page_ranges'] = True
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
                                        'native_gazette_layout': True, 'native_body_crop': not profile}, output, reader=reader,
                           verified_title=law_title)
        elif ordinals and recent.heading_number(ordinals[0][1], True) == '1':
            drafted = ratification(entry, law_title, pages, ordinals)
        else:
            raise ValueError('The printed article sequence is ambiguous and needs manual source review.')
    if drafted:
        if any('\ufffd' in section['text'] for section in drafted['sections']):
            raise ValueError('An article contains undecodable Gazette text and needs source review.')
        output.write_text(json.dumps(drafted, ensure_ascii=False, indent=2) + '\n', encoding='utf8')
    source = drafted if drafted else json.loads(output.read_text(encoding='utf8'))
    if cache and not profile and (drafted or source.get('extraction_profile') == 'recent_gazette_v1'):
        recover_supplements(source, pages, ordinals if drafted else [], directory, cache, limit, progress)
        if source.get('annex') or source.get('ocr_pages'):
            output.write_text(json.dumps(source, ensure_ascii=False, indent=2) + '\n', encoding='utf8')
    closing = source.get('closing')
    after_closing = closing.get('source_pages', [closing['source_page']])[-1] if closing else len(pages)
    blank_pages = [i for i in range(after_closing + 1, len(pages) + 1) if blank_page(reader.pages[i - 1])]
    publication_orders = {}
    for i, text in enumerate(pages, 1):
        order = CLOSING.search(text)
        if order:
            sentence = PUBLICATION_ORDER.match(text[order.start():].lstrip())
            if sentence:
                publication_orders[i] = sentence[0]
    return {
        'imagePages': [i for i, page in enumerate(reader.pages, 1)
                       if i not in source.get('reviewed_table_pages', []) and
                       i not in source.get('ocr_pages', []) and large_page_image(page)],
        'annexPages': source['annex']['source_pages'] if source.get('annex') and cache else [],
        'ocrReviewPages': source.get('ocr_review_pages', []),
        'contentsPages': contents_pages,
        'publisherPages': publisher_pages,
        'blankPages': blank_pages,
        'publicationOrders': publication_orders,
    }


if __name__ == '__main__':
    logging.getLogger('pypdf').setLevel(logging.ERROR)
    try:
        directory, year, number = Path(sys.argv[1]), sys.argv[2], sys.argv[3]
        cache, limit = None, None
        if len(sys.argv) >= 8 and sys.argv[-3] == '--ocr-cache':
            cache, limit = Path(sys.argv[-2]), int(sys.argv[-1]) or None
            del sys.argv[-3:]
        def progress(page, total):
            print(f'OCR page {page}/{total}', flush=True)
        if sys.argv[4:] == ['--identify']:
            print(json.dumps(identify_gazette(directory, year, number)))
        elif sys.argv[4:] == ['--identify-many']:
            print(json.dumps(identify_many(directory, year, number.split(','))))
        elif sys.argv[4:] == ['--identify-scan']:
            print(json.dumps(identify_scan(directory, year, number)))
        elif sys.argv[4:] == ['--scan-info']:
            print(json.dumps(scan_info(directory, year, number)))
        elif sys.argv[4:] == ['--review-info']:
            info = scan_info(directory, year, number)
            try:
                _, entry, title = read_gazette(directory, year, number)
                info.update(entry, title=title)
            except ValueError:
                pass  # The reviewer can still save work against this PDF.
            print(json.dumps(info))
        elif len(sys.argv) == 6 and sys.argv[4] == '--page-text':
            reader = PdfReader(directory / f'law-{number}-{year}.pdf')
            page = reader.pages[int(sys.argv[5]) - 1]
            decode_legacy_fonts(page)
            print(json.dumps({'text': recent.clean(page.extract_text() or '')}))
        elif sys.argv[4:] == ['--verify-text']:
            print(json.dumps(verify_native_text(directory, year, number)))
        elif len(sys.argv) == 8 and sys.argv[4] == '--transcribe-scan':
            from scan_law_ocr import transcribe
            identity = json.loads(sys.argv[5])
            if (identity['year'], identity['number']) != (year, number):
                raise ValueError('The OCR request does not match the law identity.')
            source = transcribe(directory / f'law-{number}-{year}.pdf', identity, Path(sys.argv[7]),
                                progress=progress, cache=cache, limit=limit)
            Path(sys.argv[6]).write_text(json.dumps(source, ensure_ascii=False, indent=2) + '\n', encoding='utf8')
            print(json.dumps({'coverage': source['coverage'], 'articles': len(source['sections'])}))
        else:
            evidence = prepare(directory, year, number, Path(sys.argv[4]) if len(sys.argv) > 4 else None,
                               cache=cache, limit=limit, progress=progress)
            if len(sys.argv) > 4:
                print(json.dumps(evidence))
    except GazetteScan as error:
        print(str(error), file=sys.stderr)
        sys.exit(3)
    except Exception as error:
        sys.exit(str(error))
