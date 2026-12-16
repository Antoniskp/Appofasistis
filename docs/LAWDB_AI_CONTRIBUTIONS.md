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
After those checks, the worker takes turns searching backward from the
oldest tracked law, checking other missing texts, retrying eligible failures
and continuing saved OCR. Empty groups are skipped. The oldest tracked law
shows how far discovery has reached. The local app
must remain running. You can close the browser. After Stop or a restart,
choose **Resume building LawDB** to continue the saved pass. Starting a
different batch replaces that pass after a warning. A targeted retry on a
paused library pass keeps the rest of the queue. Filter the flagged list by
issue, law or year, then use **Retry shown** for just the visible rows.
Use **Show more** to extend that selection or **Retry all matches** to include
the other matching laws. Interrupted retries resume first.
After retries finish, resume the library pass to continue queued work and OCR.
When a library pass
finishes, any interrupted retry list retains only outstanding work. A law
checked during the pass is removed from that list even if it stays flagged.

While the library pass runs, a separate catalogue lookup checks missing
records in the queue and flagged list. It matches the official law heading,
year and PDF link to one Series A issue in the National Printing House
catalogue. A match adds a searchable record with the publication date and
official links. Its title identifies the law by number and year. The record
has no articles or saved PDF and remains eligible for text review. Existing
records are preserved. Stop also stops catalogue lookups. Resume skips
records already in the library.

The homepage counts imported law records. It separates text with no recorded
limits, text with coverage notes or excerpts, scans and metadata. No recorded
limits is a description of the stored data, not a guarantee of completeness.
Adding verified text to an existing record leaves that total unchanged.
The Local AI dashboard reports catalogue additions for the current run
separately from automatic text imports. During a temporary connection
failure, the library pass retries the unfinished check after one minute,
doubling the wait up to fifteen minutes. Stop cancels the wait.

**Coverage by year** counts unique tracked law numbers and publication years.
Article text excludes records with coverage notes, PDF-only pages or an
explicit partial coverage designation. Existing texts with limits need
correction review. The scan count identifies records without searchable
articles. **Catalogue only** identifies records with publication metadata.
**No record** identifies tracked candidates absent from LawDB. Both groups
are eligible for checking. Flags can overlap those categories. The tracked list is not an
official inventory of all laws. These are original publications, without
consolidation of later amendments. Automatic checks use temporary PDF files
and keep official links and checksums with the imported text.

### Automatic extraction

**Build LawDB** revisits earlier scan, annex and numbering failures once
after this upgrade. The queue grows when those retries are added. The worker
interleaves them with unfinished laws and keeps existing source texts intact.

* **Article boundaries.** The parser checks consecutive printed headings.
  It recognizes unaccented Αρθρο and can keep a quoted chapter or convention
  inside its enacting article across page breaks. It checks where the law's
  numbering resumes. Unexplained gaps stay flagged.
* **Annexes.** A separate annex can follow the final numbered article or
  occupy the pages between a ratification clause and the next provision or
  publication order. The worker checks these boundaries, keeps the physical
  page numbers and saves the text as a separate unit in LawDB. It can also
  read image pages inside one continuous article. Ambiguous boundaries and
  unreadable pages still block automatic import.
* **OCR.** Install Tesseract with both Greek and English data. The worker
  compares readings at different resolutions and tries a third reading
  when necessary. It checks words and numeric evidence before accepting
  text. The library pass shares raw scan readings across laws printed in the
  same Gazette under `output/law-ai/<year>/ocr-raw-v1/<PDF checksum>/`.
  Heading corrections, earlier checkpoints and annex readings remain under
  `output/law-ai/<year>/<law>/ocr-v4/<PDF checksum>/`. The worker checks each
  law's identity and boundaries separately and processes up to six new OCR
  pages per turn. Long scans return to the queue automatically.
  A changed PDF starts a new set of readings. Keep the local app running.

Disputed OCR in an otherwise complete annex or article draft appears under
**Compare pages**. Check it against the image. An unresolved reading blocks
automatic import even when the image model has no additional findings.
Use Local AI for these drafts so the annex and page checks are preserved.

### Review flags while the build runs

Choose a flag count in **Coverage by year** to open that year's list, or
open **Flagged laws** and set **Review type** to **Compare pages**. The
shortest drafts appear first. Leave **Automatic recheck** to the worker.
After a verifier update the queue can grow when the worker revisits earlier
page findings. Stop the worker before starting a targeted retry.

1. Select **Review** beside a law in **Flagged laws** or **Review queue**.
   Click the Gazette page to zoom. Check every page, even when the AI reported
   no findings. The app also flags unexplained empty pages and large images
   that may contain missing tables.
2. Select **Edit text** to correct headings, fix the transcription or add
   articles and annex text. Use **Show raw PDF or OCR text** as a reference.
   Compare every word, amount, table row and footnote with the printed page.
3. **Save changes** stores edits locally, separately from the original draft.
   **Review changes** cycles through edited pages. Red strikethrough shows
   removed text and green shows additions. Use **Download edits** for a JSON
   copy. To discard a saved edit, choose **Edit text**, **Restore original**
   and **Save changes**.
4. For a long page, choose **Paragraphs**. Set each passage to **Checked**
   or **Review later** as you work. The view separates numbered lines and
   blank-line breaks within each article or annex on this page. The count
   starts over on each page and has no effect on printed paragraph numbers.
   Editing a passage clears its check. Unchanged passages keep their checks
   if the heading and title stay the same.
5. Choose **Mark diagram** to set a page aside. After inspecting the image
   and transcribing any text, captions and tables, choose **Confirm diagram
   page**. This works for mixed pages and for pages containing only diagrams.
   The reader links to the original PDF pages. An article or annex can
   continue after an intervening diagram-only page.
6. **Needs correction** marks a whole page. Use **Next unresolved** to work
   through unchecked pages first and **Next marked** to revisit diagrams,
   corrections and paragraphs marked for later. To resume after closing the
   viewer, select **Saved reviews** in **Flagged laws** or **Resume review**
   in the batch queue.
7. Resolve any paragraphs marked **Review later** before confirming the page.
   **Page matches** or **Confirm corrected page** confirms the entire page,
   including any remaining unchecked passages. **Undo page decision** reopens
   the page. Every edit requires a fresh page confirmation. Once every page
   is confirmed, confirm completeness and choose **Import verified law**.

When extraction failed, start with **Add text**. Transcribe the entire law.
Number articles in order from 1 and copy the printed headings. For a continuation,
repeat the article number and leave its heading and title empty. Use **No
provisions on this page** only for pages outside the law. Each page needs a
decision. Unverified Gazette identities allow local edits and downloads only.
Existing LawDB texts and excerpts still require the correction workflow.

The viewer opens one law at a time and expires after 30 minutes of inactivity.
Saved edits and decisions reopen against the same PDF and extraction. A
saved human review blocks automatic import of that draft. If findings change,
check the draft again. The importer verifies the PDF and rebuilds the source
page ranges and graph links from the reviewed text.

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
**Retry shown** checks the visible drafts again and removes a flag when its law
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
