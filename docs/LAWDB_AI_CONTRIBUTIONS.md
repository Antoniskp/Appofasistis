# Add laws to LawDB with your AI

Ask the LawDB maintainer for a missing law or a range to work on. Give this
guide and the original ΦΕΚ PDF to your AI. Send the maintainer the resulting
JSON and the original PDF. A chat with PDF support is enough to prepare a
contribution.

## Prompt to copy

> Prepare the attached official Greek Gazette PDF for LawDB using the format
> below. Make one downloadable `law-NUMBER-YEAR.json` file per numbered law.
> Copy the Greek article text and printed numbering from the PDF. Keep native
> paragraph numbers, list markers and legal citations. Record the PDF pages
> for each article. Flag unreadable or omitted material. If the law number,
> date, Gazette reference or official URL is uncertain, ask me to confirm it.

## JSON format for the AI

Use one version 1 object per numbered law from ΦΕΚ series Α. Keep law and
Gazette numbers as strings. They identify different things. Use the printed
publication date in `YYYY-MM-DD` format. For `source_url`, use the official
address for the PDF you read. Supply the original PDF page count and use
one-based physical PDF page numbers throughout. Preserve each article label,
including words such as `Άρθρο πρώτο`. Use `"1"` as the article number for a
printed first or sole article. Use `null` for an untitled article.

Each `text` contains the article body verbatim. Keep line breaks that mark
paragraphs or lists. In `source_pages`, list the pages the article actually
covers in ascending order. For a law that shares a Gazette issue with other
acts, include only that law’s provisions. Keep annexes, maps and other material
in the original PDF and identify omitted material in the coverage note. If the
AI can extract only part of an article, omit that article and identify it in
the coverage note. Use `"articles"` when every numbered article was
transcribed. Use `"excerpt"` when any are missing and explain the gaps in
`coverage_note`. Keep summaries and legal analysis outside the JSON.

The following is a format example. Replace every value with evidence from
the attached PDF before submitting.

```json
{
  "version": 1,
  "number": "5265",
  "year": "2026",
  "title": "<Τίτλος όπως δημοσιεύτηκε στο ΦΕΚ>",
  "published_at": "2026-01-10",
  "fek_number": "3",
  "source_url": "https://api.et.gr/apiLAW/1/2026/5265/pdf",
  "page_count": 184,
  "coverage": "excerpt",
  "coverage_note": "<Εξηγήστε ποια άρθρα ή σελίδες δεν μεταγράφηκαν>",
  "sections": [
    {
      "number": "1",
      "label": "Άρθρο 1",
      "title": null,
      "text": "<Ακριβές κείμενο του άρθρου>",
      "source_pages": [1, 2]
    }
  ]
}
```

For an entire issue PDF, use
`https://api.et.gr/apiFEK/1/YEAR/ISSUE/pdf`. Check the number against the
[official Gazette catalogue](https://search.et.gr/el/simple-search/).

## Review and import

Run the command below from the repo with Node.js dependencies installed.
It checks the file format, identity fields and declared page ranges and prints
the law ID and PDF checksum. This step works with the local database offline.

```powershell
npm run laws:contribution -- path/to/law.json path/to/official.pdf
```

Confirm the original PDF matches the official source and compare the metadata,
headings and transcription with the page images. Check the Gazette index for
existing coverage. Then start LawDB and run the same command with `--apply`.

```powershell
npm run laws:contribution -- path/to/law.json path/to/official.pdf --apply
```

The importer adds missing source text to LawDB, including laws that have only
Parliament metadata. It saves the original PDF and uses the existing graph
builder for article, paragraph and citation links. A law with source text or
a scan already on record goes through correction review. Historical acts and
incorporated codes have their own import workflows.
[Historical sources](HISTORICAL_ORIGINS.md) · [Recent laws](RECENT_LAWS_2026.md)

## Review extracted recent laws with local AI

Choose **Local AI** on the Appofasistis homepage or sidebar to follow page
checks, open source PDFs and findings, start or resume a prepared batch, or chat
with Qwen. The dashboard opens at `/laws/ai/` on the same address as the library.
Appofasistis also starts the port 3010 shortcut on this PC. With Appofasistis running,
the **Local AI** button next to **Αρχική** in the Appofa reader opens the dashboard
for signed-in admins. Sending a chat message starts the installed Ollama runtime.
Choose **Think longer** for a message that needs more reasoning. Chat keeps the
full conversation in the browser and gives Qwen the latest question and recent
turns that fit the input budget.

**Build LawDB** starts a library-wide pass from the [review dashboard](http://127.0.0.1:3001/laws/ai/#review).
It compares modern numbered laws (1974 onward) in Neo4j, the bundled recent
law lists, all saved batches and the flags. It checks consecutive new
publications after the newest saved source until the first number it cannot
confirm. It also checks internal numbering gaps against the National Printing
House. A catalogue hit must link the requested law number and year to its PDF.
The worker revisits missing texts, eligible older failures and unreviewed
scans, then searches backward from the oldest tracked law. The local app
must remain running. You can close the browser. After Stop or a restart,
choose **Resume building LawDB** to continue the saved pass. Starting a
different batch or retry operation replaces that pass. The original interrupted
retry list remains available when a library pass finishes.

**Coverage by year** counts unique tracked law numbers and publication years.
Article text excludes records with coverage notes, PDF-only pages or an
explicit partial coverage designation. Existing texts with limits need
correction review. The scan count identifies records without searchable
articles. Missing text includes metadata-only records and candidates with no
import. Flags can overlap those categories. The tracked list is not an
official inventory of all laws. These are original publications, without
consolidation of later amendments. Automatic checks use temporary PDF files
and keep official links and checksums with the imported text.

### Review flags while the build runs

Open **Flagged laws** and set **Review type** to **Compare pages**. The
shortest drafts appear first. Leave **Automatic recheck** to the worker.
After a verifier update the queue can grow when the worker revisits earlier
page findings. Avoid starting **Retry all flagged laws** during a library pass.

1. Select **Compare pages** beside a law. The viewer downloads the official
   PDF again and reconstructs the draft. Click the page to zoom or use
   **Open official PDF**. Read the finding and check the whole page, including
   headings, numbers, footnotes and words continued on adjacent pages.
2. Select **Page matches** for an exact transcription. **Needs correction**
   keeps the law flagged and blocks import of that extraction. Use **Undo
   decision** to clear a mistaken choice. Decisions save locally. Reopening
   the same review restores them when the source, draft and checks still match.
3. Check the entire law, including tables and annexes. Once all flagged pages
   match, confirm completeness and select **Import verified law**. The importer
   rechecks the source and page findings before saving the text and graph links.

The viewer opens one law at a time and expires after 30 minutes of inactivity.
It cannot edit a draft or approve missing material. For scans, open the law's
batch to download an OCR draft if available. For missing text or extraction
errors, use the official PDF and the contribution or correction workflow above.

### Other automatic review options

**Start automatic review** processes one missing law at a time from the selected batch and then
looks for earlier Gazettes. It regenerates the source extraction and checks
whether the article text matches the uncropped PDF text in printed column order.
Qwen reviews pages that still need an image check. The worker imports laws that
pass the source and graph checks. It can
correct publication metadata when the Gazette reproduces the saved text and
page spans. Unresolved findings and extraction failures go into **Flagged laws**
while other laws continue. **Stop** cancels review and prevents a new import from
starting. An import already committing can finish. **Resume automatic review**
preserves unfinished work. Continuous review gives older masthead and page-check
failures one fresh attempt with the updated verifier before discovering earlier laws.
An interrupted retry list resumes at the unfinished law. **Check and add remaining laws**
rechecks the selected batch, including previously flagged laws, and stops there.
**Retry all flagged laws** checks those drafts again and removes a flag when its law
is saved. Verification can clear a missing-text claim when the exact quotation
is already in the draft and can recognize verified printer notices and signatures.
Only complete, verified text counts as added. For scans, the worker compares two
OCR readings. A page-checked transcription in `config/law-ai-reviewed-scans.json`
can supply the numbered articles for a specific printing. Its PDF checksum, issue,
publication date, page count and law identity must match. Unverified OCR drafts
and excerpts stay out of automatic imports.

**Find and add earlier laws** checks the official Gazette catalogue for up to ten
earlier laws, including the previous publication year when needed. It skips sources
already saved in LawDB, fetches the confirmed Gazettes and imports passing laws
automatically. **Check and add prepared laws** runs the same checks and imports
for a selected range. **Recently added to LawDB** links to saved laws across all batches.
Large Gazettes download in verified byte ranges, with progress shown in the queue.
The worker prepares drafts from native PDF text and queues page checks. A Gazette
with ambiguous article boundaries stays marked in its own row for source review.
Retrying a partial batch resumes the unfinished laws from their saved checks.
Pages with material available only in the original PDF receive a rendering check
and a coverage note. Preparation uses Python with `pypdf` and `fonttools`, from
the local AI runtime or the configured Python installation.

Use **Add reviewed laws** as soon as the selected drafts have been checked
against their source pages. The rest of the batch can continue in the background.
The import rechecks the PDF checksum and exact reviewed extraction, then verifies
article and paragraph relationships, citation targets, and source attachments
inside the database transaction. The queue links to the resulting LawDB records
and reports citation targets that are still pending.

Run the staged review from the repository root in PowerShell.

```powershell
npm run laws:ai-review -- --year=2026 --automatic
```

The worker reads matched PDFs and extraction JSON from the selected year's
output folder. The year defaults to the current year in Greece. It finds pairs
outside the year's recent-law manifests. Use `--only` to select law numbers
explicitly or `--all-staged` to include pairs already listed in a manifest.
For each law it checks the saved PDF checksum and page count, prepares
a contribution draft, and gives Qwen 3.5 each Gazette page image alongside the
extracted articles on that page. It saves results after every page. Rerunning the
command resumes from the remaining pages. Use `--max-pages=3` to check a few
pages or `--stage-only` to prepare drafts without running the model. For a
separately staged excerpt, use `--transcribed-pages-only` to limit the review
to pages with draft text.

Open `output/law-ai/<year>/<law>/review.md` for the findings and PDF page links.
Compare the generated `*.draft.json` with the original Gazette and save any
corrections to a separate copy. The worker regenerates draft files from the
extraction. Use the reviewed copy with the contribution validator and importer
above. Incorporating missing treaty text or historical scans into the database
uses the corresponding collection import workflow.

The worker connects to Ollama at `127.0.0.1:11434`. It can start a standalone
Windows install in `.runtime/law-ai/ollama/` with cloud features disabled and
models in `.runtime/law-ai/models/`. With an existing Ollama installation, start
Ollama and run `ollama pull qwen3.5:4b-q4_K_M`. The worker also needs Poppler's
`pdfinfo` and `pdftoppm` on `PATH` or in `.runtime/law-ai/poppler/`.
