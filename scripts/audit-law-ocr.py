"""Read-only audit of disputed OCR numbers. Never changes legal documents.

Run with the LawDB Python dependencies: python scripts/audit-law-ocr.py
Use --live to compare candidates with the running local LawDB, and redirect
stdout to a JSON report. A disagreement is not a confirmed transcription error.
"""
import argparse
from collections import defaultdict, Counter
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import re
from urllib.parse import quote
from urllib.request import urlopen

from scan_law_ocr import cached_readings, consensus


def audit(root):
    pages = []
    by_pdf = defaultdict(set)
    by_page = defaultdict(set)
    for path in root.glob('*/*/ocr-v4/*/*.json'):
        year, number = path.parents[3].name, path.parents[2].name
        if not (year.isdigit() and number.isdigit()):
            continue
        fingerprint = (year, path.parent.name)
        by_pdf[fingerprint].add(number)
        by_page[(*fingerprint, path.stem.rsplit('-', 1)[-1])].add(number)
    scanned = 0
    for path in sorted(root.glob('*/ocr-raw-v1/*/*.json')):
        readings = cached_readings(path)
        if not readings or len(readings) != 3:
            continue
        scanned += 1
        if len(set(map(len, readings))) != 1:
            continue
        differences = []
        for index, (first, second, third) in enumerate(zip(*readings), 1):
            if (first.text == second.text != third.text and
                    re.findall(r'\d+', first.text) != re.findall(r'\d+', third.text) and
                    consensus([[first], [second], [third]]) is None):
                differences.append({'line': index, 'first_two': first.text, 'third': third.text})
        if differences:
            year, fingerprint, page = path.parents[2].name, path.parent.name, path.stem
            pages.append({'year': year, 'pdf_sha256': fingerprint, 'physical_page': int(page),
                          'same_page_laws': sorted(by_page[(year, fingerprint, page)]),
                          'same_pdf_laws': sorted(by_pdf[(year, fingerprint)]),
                          'numeric_disagreements': differences})
    return scanned, pages


def get_record(key):
    year, number = key
    identifier = f'law:{number}:{year}'
    try:
        with urlopen('http://127.0.0.1:3001/api/laws/document?id=' + quote(identifier), timeout=15) as response:
            document = json.load(response)['document']
        return {'id': identifier, **{field: document.get(field) for field in
                ('source_hash', 'text_kind', 'text_coverage', 'text_provenance')}}
    except Exception as error:
        return {'id': identifier, 'error': str(error)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=Path(__file__).resolve().parents[1] / 'output' / 'law-ai')
    parser.add_argument('--live', action='store_true', help='Read candidate records from the local LawDB API')
    args = parser.parse_args()
    scanned, pages = audit(args.root)
    keys = sorted({(page['year'], number) for page in pages for number in page['same_pdf_laws']})
    records = []
    if args.live:
        with ThreadPoolExecutor(max_workers=4) as executor:
            records = list(executor.map(get_record, keys))
    print(json.dumps({'three_reading_pages': scanned, 'disputed_pages': len(pages),
                      'disputed_pdfs': len({p['pdf_sha256'] for p in pages}),
                      'same_page_candidate_laws': len({(p['year'], n) for p in pages for n in p['same_page_laws']}),
                      'same_pdf_candidate_laws': len(keys),
                      'record_status_counts': dict(Counter(r.get('text_kind', 'error') for r in records)),
                      'records': records, 'pages': pages}, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
