# Gazette index and annual progress

Open `http://localhost:3001/#gazettes`, choose **Ευρετήριο ΦΕΚ** in the sidebar,
or use the homepage's **Ευρετήριο & πρόοδος** card.

The index has year/series cards, issue search, topic and PDF filters, missing
issue numbers, official PDF links, links to imported acts, and a numbering guide.
It distinguishes a law number, a Gazette year/series/issue identity, and a
provision number within an act.

## What the counters mean

- A Gazette is counted once per normalized series, issue number, and publication
  year. Several acts and a standalone Gazette record may share one issue.
- **Saved PDF** requires a Gazette source attachment whose file actually exists
  in `data/files/`. Metadata and committee reports do not count as saved Gazettes.
- **With act text** means at least one imported act in that issue has active
  source-text units. It does not certify that the entire issue was transcribed.
- The official inventory total covers only the year/series combinations listed
  on the page. It is not the number of all Greek Gazettes.
- Year/series PDF completion requires all issues from an explicit, verified
  inventory. A maximum observed issue number is never used to infer a total.
  Unverified groups have an unknown denominator. Current-year snapshots cannot
  be marked as completed years.
- Category filters concern imported acts. Missing issues have no assigned topic,
  so a topic filter cannot be used to infer whole-year completion. The annual
  progress panel always retains the whole year/series denominator.

The endpoint `GET /api/laws/gazettes` reads imported documents, active unit counts,
and sources from Neo4j. Citation placeholders are excluded. The visible index
refreshes with status polling. The saved count for each verified inventory includes
only its issues. Saved PDFs outside the inventory still appear in the index.

Local AI verifies the issue from the PDF masthead and saves the PDF before
reviewing articles. The issue can be opened from the index while its law text
awaits review. Run `node scripts/archive-ai-gazettes.js` to register previously
downloaded PDFs across the local cache, or pass a year to limit the recovery.

## Official inventories

`config/gazette-catalogue.json` provides explicit issue numbers and verification
dates. The bundled Series A inventories were verified on 7 December 2026:

| Year | Series | Issues |
| --- | --- | ---: |
| 1833 | Α | 42 |
| 1989 | Α | 253 |
| 1999 | Α | 307 |
| 2006 | Α | 284 |
| 2010 | Α | 248 |
| 2019 | Α | 218 |
| 2020 | Α | 265 |
| 2021 | Α | 257 |
| 2022 | Α | 245 |
| 2023 | Α | 218 |
| 2024 | Α | 212 |
| 2025 | Α | 245 |
| 2026 | Α | 209 (open year) |

The 1833 Α series is
the present archive classification, not a claim that modern series divisions
were already in use in 1833.

Requests to the index trigger a background check of the open inventory and of
newly represented years in the tracked series through the
[National Printing House search](https://search.et.gr/el/simple-search/).
The server checks at most once per hour per tracked year and series after success
and retries a failed check after five minutes while the index is in use. The API
serves the last verified snapshot during a check or an outage. Successful checks
are cached in `data/gazette-catalogue.json`, and their dates appear in the index.
The server starts following the new calendar year for the same series and rechecks
an open prior-year inventory before it can count as complete.

To add another historical inventory, use the official search with its exact year
and series and record the explicit issue numbers and verification date in the
bundled configuration. Restart the server after changing the bundled configuration.

## Validation

`test/gazetteIndex.test.js` checks deduplication, exact inventories with gaps,
metadata/source exclusions, unexpected issues, series normalization, and open
years. The HTTP integration test covers the endpoint against Neo4j. The local
browser check is `node output/check-gazette-index.cjs`; it exercises progress,
filters, pagination, reader links, entry points, and responsive layouts.
