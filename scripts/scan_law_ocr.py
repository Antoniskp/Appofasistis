"""Verify Greek Gazette transcriptions against two OCR readings of the original scan."""

import csv
from hashlib import sha256
from io import StringIO
import itertools
import json
from pathlib import Path
import re
import shutil
import subprocess
from tempfile import NamedTemporaryFile, TemporaryDirectory
import unicodedata
from typing import NamedTuple

from pypdf import PdfReader


ROOT = Path(__file__).resolve().parent.parent
PROFILE = 'scanned_gazette_ocr_v1'
LAW = re.compile(r"^[ΝN][ΟO][ΜM][ΟO]Σ *[ΥY]Π[’΄'′]? *[ΑA][ΡP](?:[ΙI]Θ[ΜM]?)?[.,]? *([1-9][0-9]*)[.,]?$")
ARTICLE = re.compile(r'^[«“"\']*[ΑA]?ΡΘΡ[ΟO] ([1-9][0-9]*|ΠΡΩΤΟ|ΔΕΥΤΕΡΟ|ΤΡΙΤΟ|ΤΕΤΑΡΤΟ|ΠΕΜΠΤΟ|ΜΟΝΟ)[.]?$')
ARTICLE_PREFIX = re.compile(r'^[«“"\']*[ΑA]?ΡΘΡ[ΟO]\b')
NUMBER_LIKE_HEADING = re.compile(r'[ΑA]?ΡΘΡ[ΟO] [0-9ΙIΟO]{1,3}[.]?')
CLOSING = re.compile(r'^ΠΑΡΑΓΓΕΛ{1,2}(?:ΟΜΕ|ΟΥΜΕ) ΤΗ ΔΗΜΟΣΙΕΥΣΗ ')
ORDINALS = {'ΠΡΩΤΟ': 1, 'ΔΕΥΤΕΡΟ': 2, 'ΤΡΙΤΟ': 3, 'ΤΕΤΑΡΤΟ': 4, 'ΠΕΜΠΤΟ': 5, 'ΜΟΝΟ': 1}
PRESIDENT = re.compile(r'^[ΟOΗH] ΠΡΟΕΔΡΟΣ\b')
RUNNING_HEADER = re.compile(r'^(?:[0-9]{3,6} )?ΕΦΗΜΕΡΙ(?:Σ|ΔΑ) ΤΗΣ ΚΥΒΕΡΝΗΣΕΩΣ'
                            r'(?: \(ΤΕΥΧΟΣ ΠΡΩΤΟ\))?(?: [0-9]{3,6})?$')


class Line(NamedTuple):
    text: str
    confidence: tuple
    word_boxes: tuple = ()


def heading_key(text):
    return ''.join(character for character in unicodedata.normalize('NFD', text.upper())
                   if not unicodedata.combining(character)).strip()


def read_lines(tsv):
    table = csv.DictReader(StringIO(tsv), delimiter='\t', quoting=csv.QUOTE_NONE)
    if not {'level', 'text', 'conf', 'block_num', 'par_num', 'line_num'}.issubset(table.fieldnames or []):
        raise ValueError('Tesseract did not produce the OCR word positions and confidence scores.')
    words = (row for row in table if row['level'] == '5' and row['text'].strip())
    return [Line(' '.join(row['text'].strip() for row in group),
                 tuple((row['text'].strip(), float(row['conf'])) for row in group),
                 tuple(tuple(int(word[field]) for field in ('left', 'top', 'width', 'height')) for word in group))
            for _, rows in itertools.groupby(words, lambda row: (row['block_num'], row['par_num'], row['line_num']))
            for group in [list(rows)]]


def trusted_body(lines):
    words = [entry for line in lines for entry in line.confidence]
    return bool(words) and sum(confidence for _, confidence in words) >= 80 * len(words) and all(
        confidence >= 88 for word, confidence in words if re.search(r'[0-9]', word))


def article_text(lines):
    text = unicodedata.normalize('NFC', '\n'.join(line.text for line in lines).replace('µ', 'μ'))
    return re.sub(r'(?<=[Α-Ωα-ωάέήίόύώϊϋΐΰ])[-\u00ad]\n(?=[α-ωάέήίόύώϊϋΐΰ])', '', text).strip()


def digit_crop(box, render, pdf, image, tesseract, options):
    x, y, width, height = box
    left, top = max(x - 8, 0), max(y - 8, 0)
    crop = ['-x', str(left), '-y', str(top), '-W', str(width + x - left + 8), '-H', str(height + y - top + 8)]
    subprocess.run([*render, *crop, str(pdf), str(image)], **options)
    result = subprocess.run([tesseract, str(image.with_suffix('.png')), 'stdout', '-l', 'eng',
                             '--psm', '7', '-c', 'tessedit_char_whitelist=0123456789',
                             '-c', 'tessedit_create_tsv=1'], **options)
    words = [word for line in read_lines(result.stdout.decode('utf8')) for word in line.confidence]
    return words[0] if len(words) == 1 and re.fullmatch(r'[0-9]+', words[0][0]) else ('', 0)


def confirm_heading_numbers(lines, number, render, pdf, image, tesseract, options):
    fixed = []
    for line in lines:
        key = heading_key(line.text)
        heading = LAW.fullmatch(key)
        if heading and heading[1] != number and line.word_boxes:
            found = heading[1]
            close = len(found) == len(number) and sum(a != b for a, b in zip(found, number)) <= 2
            close = close or len(found) == len(number) + 1 and any(found[:i] + found[i + 1:] == number for i in range(len(found)))
            if close:
                # Read only the printed digits with a different recognizer. An
                # OCR guess from the surrounding Greek must never set identity.
                digits, _ = digit_crop(line.word_boxes[-1], render, pdf, image, tesseract, options)
                if digits == number:
                    line = line._replace(text=re.sub(r'[0-9]+(?=[.,]?\s*$)', number, line.text))
        elif line.word_boxes and not ARTICLE.fullmatch(key) and NUMBER_LIKE_HEADING.fullmatch(key):
            digits, _ = digit_crop(line.word_boxes[-1], render, pdf, image, tesseract, options)
            if re.fullmatch(r'[1-9][0-9]{0,2}', digits):
                line = line._replace(text='Άρθρο ' + digits)
        fixed.append(line)
    return fixed


def quote_depth(text, depth):
    for character in text:
        if character == '«':
            depth += 1
        elif character == '»' and depth:
            depth -= 1
    return depth


class LawScope:
    """Track one reading across pages without rescanning the entire prefix after each page."""

    def __init__(self, number):
        self.number = number
        self.opening = self.closing = None
        self.depth = 0
        self.title = ''
        self.scope = []
        self.finished = False

    def feed(self, physical_page, lines):
        if self.finished:
            return
        for line in lines:
            key = heading_key(line.text)
            printed = not self.depth and LAW.fullmatch(key)
            if printed:
                if self.opening is not None:
                    # The next law ends this scope but cannot prove a missing closing order.
                    self.finished = True
                    return
                if printed[1] == self.number:
                    self.opening = physical_page
                continue
            if self.opening is None:
                continue
            if not self.title and PRESIDENT.match(key):
                self.title = ' '.join(item.text for _, item in self.scope).strip()
            if not self.depth and CLOSING.match(key):
                self.closing = physical_page
                self.finished = True
                return
            self.scope.append((physical_page, line))
            self.depth = quote_depth(line.text, self.depth)

    def result(self):
        if self.opening is not None:
            return self.opening, self.closing, self.title, self.scope


def law_scope(pages, number):
    scope = LawScope(number)
    for physical_page, lines in enumerate(pages, 1):
        scope.feed(physical_page, lines)
        if scope.finished:
            break
    return scope.result()


def article_parts(body, first_page):
    parts = []
    for physical_page, group in itertools.groupby(body, lambda item: item[0]):
        lines = [line for _, line in group]
        if physical_page != first_page:
            header = next((i for i, line in enumerate(lines[:2]) if RUNNING_HEADER.fullmatch(heading_key(line.text))), None)
            if header is None or any(not re.fullmatch(r'[0-9]{3,6}', line.text) for line in lines[:header]):
                return []
            lines = lines[header + 1:]
        if lines:
            if not trusted_body(lines) or any(LAW.match(heading_key(line.text)) for line in lines):
                return []
            parts.append((physical_page, article_text(lines)))
    return parts


def source_sections(scope):
    opening, closing_page, _, lines = scope
    if closing_page is None:
        # A first-page article can still be checked between two printed
        # consecutive headings when the final publication order is unreadable.
        lines = [(page, line) for page, line in lines if page == opening]
    headings = []
    uncertain = []
    depth = 0
    for i, (_, line) in enumerate(lines):
        key = heading_key(line.text)
        if not depth and not key.startswith(('«', '“', '"', "'")):
            match = ARTICLE.fullmatch(key)
            if match:
                headings.append((i, match[1]))
            elif ARTICLE_PREFIX.match(key):
                uncertain.append(i)
        depth = quote_depth(line.text, depth)
    if not headings:
        return [], set(), False
    numeric = headings[0][1].isdigit()
    # A damaged numeral in an early heading leaves a gap. An unknown
    # ordinal before a numbered sequence could instead enclose that sequence.
    for i in uncertain:
        if i >= headings[0][0]:
            break
        if not numeric or not NUMBER_LIKE_HEADING.fullmatch(heading_key(lines[i][1].text)):
            return [], set(), False
    roots = [(i, int(label) if numeric else ORDINALS[label]) for i, label in headings if label.isdigit() == numeric]
    numbers = {number for _, number in roots}
    if len(numbers) != len(roots):
        return [], set(), False
    complete = closing_page is not None and [number for _, number in roots] == list(range(1, len(roots) + 1))
    if uncertain or depth:
        complete = False
    uncertain.extend(i for i, label in headings if label.isdigit() != numeric)
    sections = []
    for k, (start, number) in enumerate(roots):
        if k + 1 < len(roots):
            end, next_number = roots[k + 1]
            if next_number != number + 1:
                continue
            end_page = lines[end][0]
        else:
            end, end_page = len(lines), closing_page
        page, heading = lines[start]
        if end_page is None or any(start < i < end for i in uncertain):
            continue
        parts = article_parts(lines[start + 1:end], page)
        if not parts or [item[0] for item in parts] != list(range(page, parts[-1][0] + 1)):
            continue
        text = '\n'.join(part for _, part in parts)
        if not text or not re.search(r'[Α-Ωα-ω]', text):
            continue
        spans = []
        start_offset = 0
        for physical_page, part in parts:
            end_offset = start_offset + len(part)
            spans.append(dict(page=physical_page, start=start_offset, end=end_offset))
            start_offset = end_offset + 1
        printed = ARTICLE.fullmatch(heading_key(heading.text))[1]
        ordinal = dict(ΠΡΩΤΟ='πρώτο', ΔΕΥΤΕΡΟ='δεύτερο', ΤΡΙΤΟ='τρίτο', ΤΕΤΑΡΤΟ='τέταρτο', ΠΕΜΠΤΟ='πέμπτο', ΜΟΝΟ='μόνο')
        label = 'Άρθρο ' + ordinal.get(printed, printed)
        sections.append(dict(number=str(number), label=label, original_label=label, title=None, text=text,
                             source_pages=[physical_page for physical_page, _ in parts], page_spans=spans))
    return sections, numbers, complete


def verify_transcription(first, second, identity):
    return verify_scopes(law_scope(first, identity['number']), law_scope(second, identity['number']), identity)


def verify_scopes(left, right, identity):
    number, year = identity['number'], identity['year']
    if not left or not right or left[0] != right[0]:
        raise ValueError('OCR could not confirm the same printed law number in both readings.')
    if left[1] != right[1]:
        left, right = (left[0], None, *left[2:]), (right[0], None, *right[2:])
    initial, left_numbers, left_complete = source_sections(left)
    confirmation, right_numbers, right_complete = source_sections(right)
    by_number = {section['number']: section for section in confirmation}
    agreed = []
    for section in initial:
        other = by_number.get(section['number'])
        if (other and section['label'] == other['label'] and section['source_pages'] == other['source_pages'] and
                all(section['text'][span['start']:span['end']].split() ==
                    other['text'][second_span['start']:second_span['end']].split()
                    for span, second_span in zip(section['page_spans'], other['page_spans']))):
            agreed.append(section)
    if not agreed:
        raise ValueError('No complete articles passed the two OCR text and page checks.')
    apply_reviewed_corrections(agreed, identity)
    complete = left_complete and right_complete and len(agreed) == len(left_numbers) == len(right_numbers)
    title = left[2] if 0 < len(left[2]) <= 500 and left[2] == right[2] else f'Νόμος {number}/{year}'
    source = dict(number=number, year=year, title=title, published_at=identity['published_at'],
                  fek_number=identity['fek_number'], sha256=identity['pdf_sha256'], page_count=identity['page_count'],
                  source_url=f'https://api.et.gr/apiLAW/1/{year}/{number}/pdf',
                  extraction_profile=PROFILE, sections=agreed, coverage='articles' if complete else 'excerpt')
    if not complete:
        source['coverage_note'] = ('Περιλαμβάνονται μόνο τα άρθρα των οποίων το κείμενο επιβεβαιώθηκε από δύο αναγνώσεις. '
                                   'Τα υπόλοιπα άρθρα παραμένουν διαθέσιμα στο πρωτότυπο ΦΕΚ.')
    return source


def apply_reviewed_corrections(sections, identity):
    profile_file = ROOT / 'config' / 'law-ai-extraction-profiles.json'
    profiles = json.loads(profile_file.read_text(encoding='utf-8'))['entries']
    profile = next((entry for entry in profiles if (entry['number'], entry['year']) ==
                    (identity['number'], identity['year']) and entry.get('ocr_article_corrections')), None)
    if not profile:
        return
    if profile['pdf_sha256'] != identity['pdf_sha256']:
        raise ValueError('The scan differs from the Gazette used to review the OCR corrections.')
    corrections = {correction['number']: correction for correction in profile['ocr_article_corrections']}
    for section in sections:
        correction = corrections.get(section['number'])
        if not correction:
            continue
        if section['source_pages'] != [correction['page']] or section['text'] not in (correction['recognized'], correction['printed']):
            raise ValueError('The OCR text differs from the reviewed article.')
        section['text'] = correction['printed']
        section['page_spans'][0]['end'] = len(section['text'])


def write_review_draft(path, readings, identity):
    lines = [f"Law {identity['number']}/{identity['year']}", 'Unverified OCR draft. Check all text against the original PDF.', '']
    for page, reading in enumerate(readings, 1):
        lines.extend([f'--- PDF page {page} ---', *(line.text for line in reading), ''])
    path.write_text('\n'.join(lines), encoding='utf-8')


def reviewed_scan(identity, review):
    """Rebuild a complete, page-checked transcription of a specific printing."""
    for key in ('pdf_sha256', 'number', 'year', 'fek_number', 'published_at', 'page_count'):
        if review[key] != identity[key]:
            raise ValueError('The Gazette differs from the reviewed scan.')
    articles = review['articles']
    if not articles or len(articles) != review['article_count']:
        raise ValueError('The reviewed scan is missing articles.')
    sections = []
    last_page = 1
    for number, article in enumerate(articles, 1):
        page = article['page']
        text = article['text'].strip()
        if (article['number'] != number or not last_page <= page <= identity['page_count']
                or not text or '\ufffd' in text):
            raise ValueError('Invalid reviewed article or source page.')
        last_page = page
        title = article.get('title')
        if title:
            text = title + '\n' + text
        label = f'Άρθρο {number}'
        sections.append(dict(number=str(number), label=label, original_label=label, title=title, text=text,
                             source_pages=[page], page_spans=[dict(page=page, start=0, end=len(text))]))
    number, year = identity['number'], identity['year']
    return dict(number=number, year=year, title=review['title'], published_at=identity['published_at'],
                fek_number=identity['fek_number'], sha256=identity['pdf_sha256'], page_count=identity['page_count'],
                source_url=f'https://api.et.gr/apiLAW/1/{year}/{number}/pdf',
                extraction_profile=PROFILE, sections=sections, coverage='articles')


def consensus(readings):
    """Keep the original layout. Never vote away a conflicting number or a missing line."""
    if len(readings) != 3 or not readings[0] or len({len(lines) for lines in readings}) != 1:
        return None
    result = []
    for lines in zip(*readings):
        if len({len(line.confidence) for line in lines}) != 1:
            return None
        words = []
        for alternatives in zip(*(line.confidence for line in lines)):
            variants = [unicodedata.normalize('NFC', word) for word, _ in alternatives]
            word = next((value for value in variants if variants.count(value) >= 2), None)
            if word is None or (len(set(variants)) > 1 and any(re.search('[0-9]', value) for value in variants)):
                return None
            scores = sorted(score for value, (_, score) in zip(variants, alternatives) if value == word)
            if scores[-2] < (88 if re.search('[0-9]', word) else 80):
                return None
            words.append((word, scores[-2]))
        result.append(Line(' '.join(word for word, _ in words), tuple(words), lines[0].word_boxes))
    return result


def reconcile_readings(candidates):
    """Keep disagreements in the two readings for the section verifier."""
    first, second = candidates[:2]
    if len(candidates) != 3:
        return first, second
    third = candidates[2]
    if len({len(lines) for lines in candidates}) != 1:
        # Do not silently drop a third reading that spots a missing line.
        if [line.text for line in first] == [line.text for line in second]:
            return first, third
        return first, second
    left, right = [], []
    for lines in zip(*candidates):
        agreed = consensus([[line] for line in lines])
        left.append(agreed[0] if agreed else lines[0])
        # Consensus rejected the line: preserve a dissenting third reading
        # even when the first two agree, especially for amounts and dates.
        dissent = lines[2] if lines[0].text == lines[1].text else lines[1]
        right.append(agreed[0] if agreed else dissent)
    return left, right


def cached_readings(filename):
    if filename and filename.is_file():
        try:
            payload = json.loads(filename.read_text(encoding='utf8'))
            if payload['hash'] == sha256(payload['data'].encode()).hexdigest():
                return [[Line(*line) for line in lines] for lines in json.loads(payload['data'])]
        except (KeyError, ValueError, TypeError, AttributeError):
            pass


def save_readings(filename, readings):
    filename.parent.mkdir(parents=True, exist_ok=True)
    data = json.dumps(readings, ensure_ascii=False, separators=(',', ':'))
    with NamedTemporaryFile(dir=filename.parent, delete=False, mode='w', encoding='utf8') as temporary:
        json.dump(dict(data=data, hash=sha256(data.encode()).hexdigest()), temporary, ensure_ascii=False)
    Path(temporary.name).replace(filename)


class PageReader:
    """Cache completed readings by printing and recognition settings, even across interrupted builds."""

    def __init__(self, pdf, identity, cache=None, limit=None, shared=None):
        self.pdf, self.identity = pdf, identity
        self.cache = cache / 'ocr-v4' / identity['pdf_sha256'] if cache else None
        self.shared = shared / 'ocr-raw-v1' / identity['pdf_sha256'] if shared else None
        self.remaining = limit
        local = ROOT / '.runtime' / 'law-ai'
        bundled = local / 'poppler' / 'pdftoppm.exe'
        self.renderer = str(bundled) if bundled.is_file() else shutil.which('pdftoppm')
        self.tesseract = shutil.which('tesseract')
        self.best = local / 'tessdata-best'

    def read(self, page, annex=False):
        mode = 'annex' if annex else 'law'
        filename = self.cache / f'{mode}-{page}.json' if self.cache else None
        saved = cached_readings(filename)
        # A Gazette may contain several laws. Share only raw page readings.
        # Correcting a printed heading depends on the requested law number.
        shared = self.shared / f'{page}.json' if self.shared and not annex else None
        raw = cached_readings(shared) or []
        reused = len(raw)
        if saved and len(saved) >= reused:
            return saved
        options = dict(check=True, capture_output=True, timeout=60,
                       creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        readings = []
        with TemporaryDirectory() as temporary:
            image = Path(temporary) / 'page'
            for dpi in ('300', '385', '340'):
                # A third reading already present in the shared cache is evidence,
                # even if the first two are high-confidence and identical.
                if len(readings) == 2 and reused <= 2 and readings[0] and all(trusted_body(lines) for lines in readings) and (
                        [line.text for line in readings[0]] == [line.text for line in readings[1]]):
                    break
                render = [self.renderer, '-f', str(page), '-l', str(page), '-r', dpi, '-gray', '-png', '-singlefile']
                if len(readings) < reused:
                    lines = raw[len(readings)]
                    readings.append(confirm_heading_numbers(lines, self.identity['number'], render, self.pdf, image,
                                                            self.tesseract, options))
                    continue
                if len(readings) == reused and self.remaining is not None:
                    if self.remaining <= 0:
                        raise ValueError(f'OCR checkpoint saved. Continue from PDF page {page}.')
                    self.remaining -= 1
                if not self.renderer or not self.tesseract:
                    raise ValueError('Scan transcription requires Poppler and Tesseract with the Greek (ell) language pack.')
                subprocess.run([*render, str(self.pdf), str(image)], **options)
                language = 'ell'
                if annex:
                    language = 'ell+eng'
                    if readings:
                        sample = article_text(readings[0])
                        greek = len(re.findall('[Α-Ωα-ω]', sample))
                        latin = len(re.findall('[A-Za-z]', sample))
                        if greek > 3 * latin:
                            language = 'ell'
                        elif latin > 3 * greek:
                            language = 'eng'
                model = (['--tessdata-dir', str(self.best)] if language == 'ell' and (annex or dpi != '340')
                         and (self.best / 'ell.traineddata').is_file() else [])
                result = subprocess.run([self.tesseract, str(image.with_suffix('.png')), 'stdout', '-l', language,
                                         '--oem', '1', '--psm', '3', *model, '-c', 'tessedit_create_tsv=1'], **options)
                lines = read_lines(result.stdout.decode('utf8'))
                if annex:
                    # Strip only a recognizable Gazette header in the top margin.
                    margin = [line for line in lines if all(y + h < int(dpi) * 1.12 for x, y, w, h in line.word_boxes)]
                    header = heading_key(article_text(margin))
                    if (('ΕΦΗΜΕΡΙΔΑ' in header and 'ΤΕΥΧΟΣ' in header and
                         all(re.fullmatch(r"(?:[0-9./]+|ΕΦΗΜΕΡΙΔΑ|ΤΗΣ|ΚΥ[ΒΡ]ΕΡΝΗΣΕΩΣ|ΤΕΥΧΟΣ|[ΑA][’΄']?[0-9./]*)",
                                          word) for word in header.split())) or
                            (language == 'eng' and margin and readings[0] and
                             all(y > 1.12 * 300 for x, y, w, h in readings[0][0].word_boxes) and
                             re.search(r'\d+/\d\d\.\d\d\.\d{4}', header) and 'KY' in header)):
                        lines = [line for line in lines if line not in margin]
                if not annex:
                    raw.append(lines)
                    lines = confirm_heading_numbers(lines, self.identity['number'], render, self.pdf, image,
                                                    self.tesseract, options)
                readings.append(lines)
        if shared:
            if len(raw) > reused:
                save_readings(shared, raw)
            # Only keep a second copy when a law-specific correction was needed.
            if filename and readings != raw[:len(readings)]:
                save_readings(filename, readings)
        elif filename:
            save_readings(filename, readings)
        return readings


def transcribe(pdf, identity, draft_path, progress=lambda page, total: None, cache=None, limit=None):
    original = pdf.read_bytes()
    if (sha256(original).hexdigest() != identity['pdf_sha256'] or
            len(PdfReader(pdf).pages) != identity['page_count']):
        raise ValueError('The Gazette scan changed after its identity was verified.')
    reviews = json.loads((ROOT / 'config' / 'law-ai-reviewed-scans.json').read_text(encoding='utf8'))
    for review in reviews:
        if (review['number'], review['year']) == (identity['number'], identity['year']):
            return reviewed_scan(identity, review)
    reader = PageReader(pdf, identity, cache, limit, shared=cache.parent if cache else None)
    draft = []
    left = LawScope(identity['number'])
    right = LawScope(identity['number'])
    try:
        for page in range(1, identity['page_count'] + 1):
            first, second = reconcile_readings(reader.read(page))
            left.feed(page, first)
            right.feed(page, second)
            draft.append(second)
            progress(page, identity['page_count'])
            if left.finished and right.finished:
                break
    except (subprocess.SubprocessError, OSError) as error:
        raise ValueError('Greek OCR could not finish reading the Gazette. Check Poppler and the Greek language pack.') from error
    if sha256(pdf.read_bytes()).hexdigest() != identity['pdf_sha256']:
        raise ValueError('The Gazette scan changed during OCR.')
    try:
        verified = verify_scopes(left.result(), right.result(), identity)
    except ValueError:
        write_review_draft(draft_path, draft, identity)
        raise
    if verified['coverage'] == 'excerpt':
        write_review_draft(draft_path, draft, identity)
    return verified
