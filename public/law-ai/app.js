'use strict';

const $ = selector => document.querySelector(selector);
const html = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const number = value => Number(value).toLocaleString();
const label = law => `${law.number}/${law.year}`;
const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
let state;
let selectedBatch = new URLSearchParams(location.search).get('batch') || undefined;
let refreshVersion = 0;
let lastRefresh;
let queueUnavailable = false;
let batchStarting = false;
let automaticAction = false;
const readyToAdd = law => law.pdf && law.total && law.checked === law.total && law.report &&
  !law.added && !law.archivalScan && !law.incompleteText && !law.automationFlag && !law.humanReview;
const hasPageTotal = law => law.total > 0 && law.checked <= law.total && !(law.added && !law.checked);

async function request(path, data, signal) {
  const options = data === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', 'x-local-request': '1' }, body: JSON.stringify(data) };
  const response = await fetch(path, { ...options, signal });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error);
  return body;
}

function artifact(law, kind, page) {
  const query = new URLSearchParams({ year: law.year, law: law.number, kind });
  return `api/file?${query}${page ? '#page=' + Number(page) : ''}`;
}

function pdfLink(law, page, text = 'Official Gazette') {
  const source = `https://api.et.gr/apiLAW/1/${encodeURIComponent(law.year)}/${encodeURIComponent(law.number)}/pdf`;
  return `<a href="${html(source + (page ? '#page=' + Number(page) : ''))}" target="_blank" rel="noopener">${html(text)}</a>`;
}

function findingsButton(law, text = 'Findings') {
  return `<button type="button" class="link-button" data-law="${html(law.number)}" data-year="${html(law.year)}">${html(text)}</button>`;
}

function reviewButton(law) {
  const caption = law.humanReview ? 'Resume review' : 'Review';
  return `<button type="button" class="button review-law" data-compare="law:${html(law.number)}:${html(law.year)}"
    aria-label="${caption} law ${html(label(law))}">${caption}${law.pageCount ? ' (' + number(law.pageCount) + ')' : ''}</button>`;
}

function findingItem(item) {
  return `<li>${item.kind === 'unreadable' ? '<strong>Hard to read.</strong> ' : ''}${html(item.detail)}</li>`;
}

function renderLatest(batch) {
  const latest = batch.activity[0];
  const count = $('#latest-count');
  count.hidden = !latest;
  if (!latest) {
    $('#latest-result').innerHTML = '<p class="muted latest-reference">The first page check will appear here.</p>';
    return;
  }
  const findings = latest.findings || [];
  const title = batch.laws.find(law => law.number === latest.number)?.title;
  count.textContent = `${findings.length} ${findings.length === 1 ? 'finding' : 'findings'}`;
  $('#latest-result').innerHTML = `<p class="latest-reference">Law ${html(label(latest))} · PDF page ${number(latest.page)} of ${number(latest.total)}</p>
    ${title ? `<p class="law-title latest-law-title" lang="el">${html(title)}</p>` : ''}
    ${findings.length ? `<ul>${findings.slice(0, 2).map(findingItem).join('')}</ul>`
      : '<p class="muted">No findings on this page.</p>'}
    <div class="latest-result-actions">${pdfLink(latest, latest.page, 'Open Gazette page')}${findingsButton(latest, 'See law findings')}</div>`;
}

function renderBatch(batch) {
  const measured = batch.laws.filter(hasPageTotal);
  const checked = measured.reduce((sum, law) => sum + law.checked, 0);
  const total = measured.reduce((sum, law) => sum + law.total, 0);
  const added = batch.laws.filter(law => law.added).length;
  const active = batch.laws.find(law => law.number === batch.activeLaw);
  const status = $('#batch-state');
  status.dataset.state = batch.status;
  status.textContent = { running: 'Review running', complete: 'Ready for source review', paused: 'Review paused',
    needs_attention: batch.done ? 'Partial batch' : 'Needs review' }[batch.status];
  if (added === batch.laws.length) status.textContent = 'Added to LawDB';
  $('#updated').textContent = `Updated ${clock.format(batch.updated)}`;
  $('#batch-title').textContent = batch.first === batch.last ? `Law ${batch.first}/${batch.year}` : `Laws ${batch.first}–${batch.last}/${batch.year}`;
  const activeStage = batch.readingScan ? 'Reading the scanned Gazette for law' :
    batch.preparing ? 'Preparing Gazette for law' : 'Checking Gazette pages for law';
  let action = active && `${activeStage} ${label(active)}`;
  if (active && batch.scanPage) action += ` · OCR page ${number(batch.scanPage)} of ${number(batch.scanPages)}`;
  if (active && batch.downloadPercent !== undefined) action = `Downloading Gazette for law ${label(active)} · ${batch.downloadPercent}%`;
  $('#batch-description').textContent = added === batch.laws.length ? 'The saved laws and their Gazette links are available below.' :
    action || {
      running: 'Starting the review worker…', complete: 'The drafts and Gazette references are ready to inspect.',
      paused: 'Resume the remaining page checks.',
      needs_attention: `${batch.blocked} ${batch.blocked === 1 ? 'law needs' : 'laws need'} attention. See the affected rows below.`,
    }[batch.status];
  const progress = $('#batch-progress');
  progress.max = Math.max(total, 1);
  progress.value = checked;
  $('#metrics').innerHTML = `<div><dt>Laws checked</dt><dd>${batch.done} / ${batch.laws.length}</dd></div>
    <div><dt>Pages checked</dt><dd>${total ? `${number(checked)} / ${number(total)}` : '—'}</dd></div>
    <div><dt>Added to LawDB</dt><dd>${added} / ${batch.laws.length}</dd></div>`;
  const resume = $('#resume-batch');
  resume.hidden = added === batch.laws.length || !['paused', 'needs_attention'].includes(batch.status);
  resume.textContent = state.canWrite ? 'Check and add remaining laws' : 'Resume page checks';
  $('#add-reviewed').hidden = !state.canWrite || !batch.laws.some(readyToAdd);

  $('#queue-rows').innerHTML = batch.laws.map(law => {
    const problem = !law.added && (law.automationFlag || law.preparationError);
    const isActive = law.number === active?.number;
    const lawStatus = law.added ? 'complete' : isActive ? 'running' : problem || law.archivalScan || law.incompleteText ? 'partial' :
      readyToAdd(law) ? 'complete' : law.checked ? 'partial' : 'queued';
    const text = law.added ? 'Article text in LawDB' : !isActive && law.incompleteText ? 'Coverage limits' :
      !isActive && law.catalogued ? 'Catalogue only' : !isActive && law.archivalScan ? 'Law text missing' : problem && !isActive ? 'Needs review' :
      { complete: 'Ready for review', running: law.total ? 'Reviewing' : 'Preparing', partial: 'Partly checked', queued: 'Queued' }[lawStatus];
    const library = new URLSearchParams({ law: `law:${law.number}:${law.year}` });
    const pages = hasPageTotal(law)
      ? `<div class="row-progress"><progress value="${law.checked}" max="${law.total}" aria-label="Pages checked for law ${html(label(law))}"></progress><span>${number(law.checked)} / ${number(law.total)}</span></div>`
      : law.checked ? `${number(law.checked)} saved ${law.checked === 1 ? 'check' : 'checks'}` : law.added ? 'Verified text' : '—';
    return `<tr${lawStatus === 'running' ? ' class="is-active"' : ''}>
      <th scope="row">${html(label(law))}${law.title ? `<span class="law-title" lang="el" title="${html(law.title)}">${html(law.title)}</span>` : ''}<span>${number(law.articles)} ${law.articles === 1 ? 'article' : 'articles'}</span></th>
      <td><span class="law-state ${lawStatus}">${text}</span></td>
      <td>${pages}</td>
      <td><div class="file-links">${state.canWrite && state.reviewEditor && !isActive && !law.added && !law.incompleteText ? reviewButton(law) : ''}
        ${pdfLink(law)}${law.draft ? `<a href="${html(artifact(law, 'draft'))}" download>Draft</a>` : ''}
        ${law.ocrDraft ? `<a href="${html(artifact(law, 'ocr'))}" download>OCR review draft</a>` : ''}
        ${law.checked ? findingsButton(law) : ''}${law.report ? `<a href="${html(artifact(law, 'report'))}" download>Report</a>` : ''}
        ${law.added || law.catalogued || law.archivalScan || law.incompleteText ? `<a href="/laws/#${html(library)}">Open in LawDB</a>` : ''}</div>
        ${problem && !isActive ? `<p class="verification-line">${html(problem)}</p>` : ''}
        ${law.coverageNote ? `<p class="verification-line" lang="el">${html(law.coverageNote)}</p>` : ''}
        ${law.verified ? `<p class="verification-line">${number(law.verified.citations)} citations verified · ${number(law.verified.resolved)} targets available · ${number(law.verified.pending)} pending</p>` : ''}</td>
    </tr>`;
  }).join('');
  renderLatest(batch);
}

function notice(message) {
  const target = $('#state-error');
  if (target.textContent !== message) target.textContent = message;
  target.hidden = !message;
}

function progressMessage(message) {
  $('#action-status').textContent = message;
  $('#action-status').hidden = !message;
}

function updateActions() {
  const unavailable = !state || queueUnavailable;
  const disabled = unavailable || batchStarting || automaticAction || Boolean(state?.busy);
  const automatic = state?.automation;
  const autoActive = ['running', 'stopping'].includes(automatic?.status);
  const automaticDisabled = unavailable || automaticAction || autoActive || batchStarting || !state?.canWrite || state.importing || state.continuing;
  const resume = $('#resume-automatic');
  $('#build-library').hidden = autoActive || Boolean(automatic?.build);
  $('#build-library').disabled = disabled;
  resume.textContent = automatic?.retryOnly ? 'Resume flagged retries' : automatic?.build ? 'Resume building LawDB' : 'Resume automatic review';
  resume.hidden = !automatic?.resumable;
  resume.disabled = automaticDisabled;
  const start = $('#start-automatic');
  start.hidden = autoActive || Boolean(automatic?.build) || !state?.batch || (automatic?.resumable && automatic.batchKey === state.batch.key);
  start.disabled = automaticDisabled;
  const stop = $('#stop-automatic');
  stop.hidden = !autoActive;
  stop.disabled = unavailable || automaticAction || automatic?.status !== 'running';
  const retryDisabled = automaticDisabled || Boolean(automatic?.build && (!automatic.preservesBuildOnRetry || automatic.retryOnly));
  $('#retry-flagged').disabled = retryDisabled || !retryIds.length;
  $('#retry-matches').disabled = retryDisabled || !matchingIds.length;
  for (const button of $('#automatic-flag-list').querySelectorAll('[data-retry-law]')) button.disabled = retryDisabled;
  $('#new-batch').disabled = disabled;
  $('#new-batch').textContent = state?.canWrite ? 'Check and add prepared laws' : 'Check prepared laws';
  $('#continue-batch').hidden = !state?.canWrite || !state.batch;
  $('#continue-batch').disabled = disabled;
  $('#resume-batch').disabled = disabled;
  $('#add-reviewed').disabled = unavailable || batchStarting || automaticAction || autoActive || Boolean(state?.importing || state?.continuing);
}

function renderCoverage(coverage) {
  $('#library-coverage').hidden = !coverage;
  if (!coverage) return;
  const fields = { tracked: 'Tracked', text: 'Text, no limits noted', limited: 'Limited text', scans: 'Scan only',
    ...(Number.isInteger(coverage.metadata) ? { metadata: 'Catalogue only', missing: 'No record' } : { missing: 'Catalogue or absent' }) };
  $('#coverage-counts').innerHTML = Object.entries(fields).map(([field, title]) =>
    `<div><dt>${title}</dt><dd>${number(coverage[field])}</dd></div>`).join('');
  const flagged = new Map();
  for (const flag of state.automation.flags) flagged.set(flag.year, (flagged.get(flag.year) || 0) + 1);
  $('#coverage-head').innerHTML = ['Year', 'Flagged', ...Object.values(fields)].map(title => `<th scope="col">${title}</th>`).join('');
  $('#coverage-years').innerHTML = coverage.years.map(row =>
    `<tr><th scope="row">${html(row.year)}</th><td>${flagged.has(row.year)
      ? `<button class="link-button" data-flag-year="${html(row.year)}" aria-label="Review flags for ${html(row.year)}">${number(flagged.get(row.year))}</button>`
      : '0'}</td>${Object.keys(fields).map(field => `<td>${number(row[field])}</td>`).join('')}</tr>`).join('');
  const search = coverage.unconfirmed ? `new publications and ${number(coverage.unconfirmed)} numbering gaps` : 'new publications';
  $('#build-description').textContent = state.automation?.build
    ? 'Catalogue lookups add publication details and official links. Only a separate text review can add articles.'
    : `Build LawDB checks ${search}, reviews ${number(coverage.pending)} candidates and looks for older laws. Existing text is preserved.`;
}

function renderAutomation(automatic, previous) {
  $('#automatic-review').hidden = !automatic;
  if (!automatic) return;
  const messages = { idle: 'Choose a batch or build the library one law at a time.',
    running: automatic.current ? `Automatic review · Law ${label(automatic.current)}` :
      automatic.legacyBusy ? 'Automatic review will start after the current manual batch finishes.' :
        automatic.retriesRemaining ? 'Preparing the next flagged law…' : 'Finding the next missing law…',
    stopping: 'Stopping automatic review. Any import already saving will finish.',
    stopped: 'Automatic review stopped.',
    paused: 'Automatic review paused.', complete: 'Automatic review finished.' };
  const detailsText = [automatic.message];
  if (automatic.build && !automatic.preservesBuildOnRetry && automatic.resumable) {
    detailsText.push('Restart the local app before retrying flagged laws to preserve this pass.');
  }
  const metrics = [];
  if (automatic.build) {
    const build = automatic.build;
    metrics.push(['Checked this pass', build.checked], ['Still queued', build.pending],
      ['First checks queued', build.newLaws], ['Retries queued', build.rechecks], ['OCR checkpoints', build.ocrPaused]);
    if (build.oldest) detailsText.push('Oldest tracked law ' + label(build.oldest));
    if (build.unconfirmed) detailsText.push(number(build.unconfirmed) + ' unconfirmed gaps');
  }
  if (automatic.retriesRemaining) detailsText.push(`${number(automatic.retriesRemaining)} flagged to retry`);
  if (automatic.catalogue) {
    const { added, pending, unresolved, message } = automatic.catalogue;
    if (added !== undefined) detailsText.push(`${number(added)} catalogue records added this run, ${number(pending)} to look up`);
    if (unresolved) detailsText.push(`${number(unresolved)} unconfirmed records`);
    if (message) detailsText.push(message);
  }
  if (automatic.remaining && !automatic.retryOnly && !automatic.retriesRemaining) detailsText.push(`${number(automatic.remaining)} left in batch`);
  if (automatic.status !== 'idle') metrics.push(['Auto imports to date', automatic.added]);
  const status = messages[automatic.status] || automatic.status;
  if ($('#automatic-status').textContent !== status) $('#automatic-status').textContent = status;
  $('#run-detail').textContent = detailsText.filter(Boolean).join(' · ');
  $('#run-counts').hidden = !metrics.length;
  $('#run-counts').innerHTML = metrics.filter(([, count]) => Number.isInteger(count)).map(([title, count]) =>
    `<div><dt>${title}</dt><dd>${number(count)}</dd></div>`).join('');
  if (automatic.flags === previous?.flags && automatic.current?.number === previous?.current?.number &&
      automatic.current?.year === previous?.current?.year) return;
  const details = $('#automatic-flags');
  details.hidden = !automatic.flagged;
  $('#automatic-flag-count').textContent = `Flagged laws (${number(automatic.flagged)})`;
  const year = $('#flag-year');
  const selected = year.value;
  const years = [...new Set(automatic.flags.map(flag => flag.year))].sort().reverse();
  // Keep the selected filter even if its final flag was just resolved.
  if (selected && !years.includes(selected)) years.unshift(selected);
  year.innerHTML = '<option value="">All years</option>' + years.map(value => `<option>${html(value)}</option>`).join('');
  year.value = selected;
  const scans = scanQueue();
  $('#review-scans').hidden = !scans.length;
  $('#review-scans').textContent = 'Review scans (' + number(scans.length) + ')';
  if (details.open) renderFlags();
  if (location.hash === '#scans') {
    history.replaceState(null, '', '#review');
    if (scans.length) startQueue(scans);
    else notice('No scans available for review right now.');
  }
}

let filteredQueue = [];
let queue = [];
let queueIndex = 0;
function reviewable(flag) {
  const { current } = state.automation;
  return state.canWrite && state.reviewEditor && !flag.reason.startsWith('The saved text has coverage limits') &&
    !(flag.number === current?.number && flag.year === current?.year);
}
function scanQueue() {
  return state.automation.flags.filter(flag => reviewable(flag) && /scan|OCR|Tesseract/i.test(flag.reason))
    .sort((a, b) => Number(b.humanReview) - Number(a.humanReview) ||
      Number(/^Page /.test(a.reason)) - Number(/^Page /.test(b.reason)));
}
function startQueue(flags, first = flags[0]) {
  if (!first) return;
  queue = flags;
  queueIndex = flags.indexOf(first);
  openComparison(first);
}
$('#review-scans').addEventListener('click', () => startQueue(scanQueue()));
$('#review-matches').addEventListener('click', () => startQueue(filteredQueue));
let flagLimit = 40;
let retryIds = [];
let matchingIds = [];
const types = {
  all: ['All flags', 'Use Review to correct a draft or transcribe a missing article. Start with Compare pages for completed drafts.'],
  marked: ['Flagged by reviewer', 'Revisit pages and paragraphs marked for correction or diagram review.'],
  saved: ['Saved reviews', 'Resume a local review to finish unchecked pages or revisit marked paragraphs and diagrams.'],
  pages: ['Compare pages', 'Review the original beside the draft. Edit any page, including pages with no AI findings.'],
  queued: ['Automatic recheck', 'The worker retries scans, annexes and article numbering automatically. The reasons below are from earlier checks.'],
  scans: ['Scans and OCR', 'Review the scan and save transcriptions. Unverified Gazette identities stay in draft.'],
  coverage: ['Missing material', 'Transcribe the complete law from the PDF, including all articles, tables and annexes.'],
  extraction: ['Other extraction issues', 'Check the Gazette identity, headings and article boundaries before retrying.'],
};
function flagType(flag) {
  if (flag.queued) return 'queued';
  if (/^Page \d+ (?:has findings|needs source review)/.test(flag.reason)) return 'pages';
  if (/scan|OCR|Tesseract/i.test(flag.reason)) return 'scans';
  if (/annex|ratifi|coverage|PDF-only|no verified law text|full law text/i.test(flag.reason)) return 'coverage';
  return 'extraction';
}
function renderFlags() {
  const automatic = state.automation;
  const query = $('#filter-flags').value.trim().toLowerCase();
  const type = $('#flag-type').value || 'all';
  const year = $('#flag-year').value;
  const flags = year ? automatic.flags.filter(flag => flag.year === year) : automatic.flags;
  const groups = { all: flags, saved: flags.filter(flag => flag.humanReview), marked: flags.filter(flag => flag.marked) };
  for (const flag of flags) (groups[flagType(flag)] ??= []).push(flag);
  $('#flag-type').innerHTML = Object.entries(types).map(([key, [title]]) =>
    `<option value="${key}">${title} (${number(groups[key]?.length || 0)})</option>`).join('');
  $('#flag-type').value = type;
  $('#flag-help').textContent = types[type][1];
  const matches = (groups[type] || []).filter(flag => !query || (label(flag) + ' ' + flag.reason).toLowerCase().includes(query));
  if (type === 'pages') matches.sort((a, b) => (a.pageCount || Infinity) - (b.pageCount || Infinity));
  filteredQueue = matches.filter(reviewable);
  $('#review-matches').disabled = !filteredQueue.length;
  $('#review-matches').textContent = 'Review in order (' + number(filteredQueue.length) + ')';
  const visible = matches.slice(0, flagLimit);
  matchingIds = matches.map(flag => `law:${flag.number}:${flag.year}`);
  retryIds = matchingIds.slice(0, flagLimit);
  $('#retry-matches').hidden = matches.length <= flagLimit;
  $('#retry-matches').textContent = `Retry all matches (${number(matches.length)})`;
  $('#flag-match-count').textContent = `Showing ${number(visible.length)} of ${number(matches.length)} matching laws.`;
  $('#retry-flagged').textContent = `Retry shown (${number(visible.length)})`;
  $('#more-flags').hidden = matches.length <= flagLimit;
  $('#automatic-flag-list').innerHTML = visible.map(flag => {
    const retrying = flag.number === automatic.current?.number && flag.year === automatic.current?.year;
    const id = html(`law:${flag.number}:${flag.year}`);
    const compare = reviewable(flag);
    const page = /^(?:Gazette page|Page) (\d+) /.exec(flag.reason)?.[1];
    return `<li><a href="?${html(new URLSearchParams({ batch: flag.batchKey }))}">Law ${html(label(flag))}</a> ·
      ${compare ? reviewButton(flag) + ' · ' : ''}
      ${pdfLink(flag, page, page ? 'Gazette page ' + page : 'Official PDF')} ·
      ${flag.marked ? '<strong>Reviewer flagged · </strong>' : ''}${flag.queued ? 'Automatic recheck · ' : ''}${html(retrying ? 'Checking again…' : flag.reason)}
      <button type="button" class="link-button" data-retry-law="${id}" aria-label="Retry law ${html(label(flag))}">Retry</button></li>`;
  }).join('') || '<li>No matching flags.</li>';
  updateActions();
}

// The server fingerprints both long lists. Compare only the changing fields.
function dashboardSummary({ catalog, automation, ...rest }) {
  return JSON.stringify({ ...rest, automation: automation && { ...automation, flags: undefined } });
}

async function refresh(background = false) {
  const version = ++refreshVersion;
  try {
    const query = new URLSearchParams();
    if (selectedBatch) query.set('batch', selectedBatch);
    if (background && state?.lists) query.set('lists', state.lists);
    const next = await request('api/state' + (query.size ? '?' + query : ''), undefined, AbortSignal.timeout(10_000));
    if (version !== refreshVersion) return;
    if (next.lists && next.lists === state?.lists) {
      next.catalog = state.catalog;
      if (next.automation) next.automation.flags = state.automation.flags;
    }
    const recovered = queueUnavailable;
    queueUnavailable = false;
    lastRefresh = Date.now();
    notice(next.batch?.lastError || '');
    if (!recovered && next.lists && next.lists === state?.lists && dashboardSummary(state) === dashboardSummary(next)) return;
    const previous = state;
    state = next;
    if (state.automation?.flags !== previous?.automation?.flags ||
      Boolean(state.automation?.build) !== Boolean(previous?.automation?.build) ||
      JSON.stringify(state.coverage) !== JSON.stringify(previous?.coverage)) renderCoverage(state.coverage);
    renderAutomation(state.automation, previous?.automation);
    const recent = state.recentlyAdded || [];
    $('#recent-imports').hidden = !recent.length;
    if (JSON.stringify(recent) !== JSON.stringify(previous?.recentlyAdded)) {
      $('#recent-import-list').innerHTML = recent.map(law =>
        `<li><a href="/laws/#${html(new URLSearchParams({ law: law.id }))}">Law ${html(label(law))}</a></li>`).join('');
    }
    const model = $('#model-status');
    model.textContent = state.online ? 'Qwen 3.5 4B online' : 'Qwen is offline';
    model.classList.toggle('online', state.online);
    const batch = state.batch;
    $('#batch-content').hidden = !batch;
    $('#loading').hidden = Boolean(batch);
    $('#loading').textContent = state.coverage ? 'Choose Build LawDB to find missing laws or start with a prepared batch.' : 'No review batches yet. Start one from prepared Gazettes and extractions.';
    $('#batch-picker').hidden = state.catalog.length < 2;
    if (state.catalog !== previous?.catalog && JSON.stringify(state.catalog) !== JSON.stringify(previous?.catalog)) {
      $('#batch-select').innerHTML = state.catalog.map(item => `<option value="${html(item.key)}">${html(item.first === item.last ? label({ number: item.first, year: item.year }) : `${item.first}–${item.last}/${item.year}`)}</option>`).join('');
    }
    if (batch) {
      $('#batch-select').value = batch.key;
      if (JSON.stringify(batch) !== JSON.stringify(previous?.batch)) renderBatch(batch);
    }
    updateActions();
  } catch (error) {
    if (version !== refreshVersion) return;
    queueUnavailable = true;
    const message = error.name === 'TimeoutError' ? 'The queue took too long to respond.' : 'The local queue could not be refreshed.';
    notice([message, lastRefresh && `Showing progress from ${clock.format(lastRefresh)}.`, 'Use Refresh queue to try again.'].filter(Boolean).join(' '));
    if (!state?.batch) $('#loading').hidden = true;
    $('#model-status').textContent = 'Qwen status unavailable';
    $('#model-status').classList.remove('online');
    updateActions();
  } finally {
    if (!background && !polling) schedulePoll();
  }
}

async function setAutomatic(action, input = {}) {
  automaticAction = true;
  updateActions();
  progressMessage('');
  try {
    await request(`api/automation/${action}`, input);
    if (action !== 'stop') selectedBatch = undefined;
    await refresh();
  } catch (issue) {
    progressMessage(issue.message);
  } finally {
    automaticAction = false;
    updateActions();
  }
}

$('#build-library').addEventListener('click', () => setAutomatic('build'));
$('#coverage-years').addEventListener('click', event => {
  const year = event.target.closest('[data-flag-year]')?.dataset.flagYear;
  if (!year) return;
  $('#automatic-flags').open = true;
  $('#flag-year').value = year;
  $('#flag-type').value = 'all';
  $('#filter-flags').value = '';
  flagLimit = 40;
  renderFlags();
  $('#flag-year').focus();
});
$('#automatic-flags').addEventListener('toggle', event => {
  if (event.target.open && state?.automation) renderFlags();
});
$('#filter-flags').addEventListener('input', () => { flagLimit = 40; renderFlags(); });
$('#flag-year').addEventListener('change', () => { flagLimit = 40; renderFlags(); });
$('#flag-type').addEventListener('change', () => { flagLimit = 40; renderFlags(); });
$('#more-flags').addEventListener('click', () => { flagLimit += 40; renderFlags(); });
$('#start-automatic').addEventListener('click', () => setAutomatic('start', { key: state.batch.key }));
$('#resume-automatic').addEventListener('click', () => setAutomatic('resume'));
$('#stop-automatic').addEventListener('click', () => setAutomatic('stop'));
$('#refresh-queue').addEventListener('click', async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try { await refresh(); }
  finally { button.disabled = false; }
});
$('#retry-flagged').addEventListener('click', () => {
  if (retryIds.length) setAutomatic('retry', { ids: retryIds });
});
$('#retry-matches').addEventListener('click', () => {
  if (matchingIds.length && window.confirm(`Retry all ${number(matchingIds.length)} matching laws, including those outside the visible list?`)) {
    setAutomatic('retry', { ids: matchingIds });
  }
});
$('#automatic-flag-list').addEventListener('click', event => {
  const compare = event.target.closest('[data-compare]');
  if (compare) {
    const flag = state.automation.flags.find(item => `law:${item.number}:${item.year}` === compare.dataset.compare);
    if (flag) startQueue(filteredQueue, flag);
    return;
  }
  const button = event.target.closest('[data-retry-law]');
  if (button && !button.disabled) setAutomatic('retry', { ids: [button.dataset.retryLaw] });
});

$('#queue-rows').addEventListener('click', event => {
  const button = event.target.closest('[data-compare]');
  if (!button) return;
  const law = state.batch.laws.find(item => `law:${item.number}:${item.year}` === button.dataset.compare);
  if (law) startQueue([{ ...law, batchKey: state.batch.key, reason: law.automationFlag || law.preparationError }]);
});

const comparison = $('#compare-dialog');
let review;
let currentPage;
let opening = 0;
let paragraphView = false;
const changedPages = () => Object.keys(review.changes || {}).map(Number);
const confirmed = page => ['matches', 'outside', 'diagramChecked'].includes(review.decisions[page]);
const diagram = page => ['diagram', 'diagramChecked'].includes(review.decisions[page]);
const checksFor = page => Object.values(review.checks?.[page] || {});
const marked = page => ['diagram', 'correction'].includes(review.decisions[page]) || checksFor(page).includes('correction');
const pendingPages = () => review.pages.map((_, i) => i + 1).filter(page => !confirmed(page));
const nextIn = pages => pages.find(page => page > currentPage) || pages[0];
function nextPending() {
  const pending = pendingPages().filter(page => page !== currentPage);
  return nextIn(pending.filter(page => !marked(page))) || nextIn(pending);
}

function showDecision() {
  const pending = pendingPages();
  const markedCount = pending.filter(marked).length;
  const changed = changedPages();
  $('#compare-status').textContent = `${review.pages.length - pending.length} of ${review.pages.length} pages checked · ${pending.length} unresolved · ${markedCount} marked · ` +
    (review.canImport === false ? 'Local draft only. The printed Gazette identity could not be verified.' :
      'Decisions save locally. Check every page before import.');
  $('#compare-changes').hidden = $('#compare-export').hidden = !changed.length;
  $('#compare-changes').textContent = `Review changes (${changed.length})`;
  $('#compare-pending').disabled = !nextPending();
  $('#compare-marked').hidden = !markedCount;
  $('#compare-marked').textContent = `Next marked (${markedCount})`;
  $('#compare-page').innerHTML = review.pages.map((_, index) => {
    const page = index + 1;
    const state = review.decisions[page];
    const checks = checksFor(page);
    const status = { matches: 'Matched', outside: 'No provisions', diagramChecked: 'Diagram checked', diagram: 'Diagram to review',
      correction: 'Correction' }[state] || (marked(page) ? 'Marked' : checks.length ? 'In progress' : 'Unchecked');
    const note = ' · ' + status + (review.changes?.[page] ? ' · Edited' : '') +
      (!confirmed(page) && checks.length ? ` · ${checks.filter(value => value === 'matches').length}/${review.paragraphs[index].length} checked` : '');
    return `<option value="${page}">Page ${page} / ${review.pages.length}${note}</option>`;
  }).join('');
  $('#compare-page').value = String(currentPage);
  const match = $('[data-choice="matches"]');
  const flagged = checksFor(currentPage).includes('correction');
  match.disabled = $('#edit-page').disabled || flagged;
  const empty = review.manual && !review.changes[currentPage] && !diagram(currentPage);
  match.textContent = diagram(currentPage) ? 'Confirm diagram page' : empty ? 'No provisions on this page' :
    review.changes?.[currentPage] ? 'Approve corrected page' : 'Approve page';
  match.classList.toggle('primary', !empty);
  $('#edit-page').classList.toggle('primary', Boolean(empty));
  $('[data-choice="diagram"]').hidden = !review.paragraphs || diagram(currentPage);
  $('#compare-saved').textContent = flagged ? 'Resolve the marked paragraphs before confirming this page.' :
    { matches: 'Saved as matching', outside: 'Saved as outside the law', correction: 'Saved for correction',
      diagram: 'Check the diagram and transcribe any text or tables before confirming. The image stays in the PDF.',
      diagramChecked: 'Diagram checked. The original stays linked.' }[review.decisions[currentPage]] ||
    (checksFor(currentPage).length ? 'Progress saved. Page confirmation also checks remaining paragraphs.' :
      review.changes?.[currentPage] ? 'Saved locally. Check the highlighted changes.' : '');
  $('#compare-finish').hidden = Boolean(pending.length || review.canImport === false || review.manual && !changed.length);
  $('#compare-confirm').checked = false;
  $('#compare-import').disabled = true;
}

const editing = () => !$('#page-editor').hidden;
const originalParts = () => review.parts[currentPage - 1];
const savedParts = () => review.changes[currentPage] || originalParts();
function setEditing(value) {
  $('#page-editor').hidden = $('#save-edits').hidden = $('#cancel-edits').hidden = !value;
  $('#edit-page').hidden = value || !review.parts;
  $('#compare-text').hidden = value;
  $('#toggle-paragraphs').hidden = value || !review.paragraphs?.[currentPage - 1]?.length;
  $('#paragraph-review').hidden = true;
  $('#compare-decisions').inert = $('#compare-finish').inert = value;
  $('#use-reference').hidden = value || !review.manual || Boolean(savedParts().length) || !referenceText;
  $('#compare-content > .review-actions').inert = value;
  $('#reset-edits').hidden = !value || !review.changes?.[currentPage];
  $('#review-pane').scrollTop = 0;
  $('#compare-error').textContent = '';
}

function highlightChange(before, after) {
  if (before === after) return html(before);
  const left = Array.from(before);
  const right = Array.from(after);
  let start = 0, end = 0;
  while (start < left.length && left[start] === right[start]) start++;
  while (end < Math.min(left.length, right.length) - start && left.at(-end - 1) === right.at(-end - 1)) end++;
  const slice = (chars, from, to) => html(chars.slice(from, to).join(''));
  return slice(left, 0, start) + '<del>' + slice(left, start, left.length - end) + '</del>' +
    '<ins>' + slice(right, start, right.length - end) + '</ins>' + slice(right, right.length - end);
}

function showParagraphs() {
  const paragraphs = review.paragraphs[currentPage - 1];
  const parts = savedParts();
  const checks = review.checks[currentPage] || {};
  const target = $('#paragraph-review');
  target.hidden = false;
  $('#compare-text').hidden = true;
  const count = confirmed(currentPage) ? paragraphs.length : checksFor(currentPage).filter(value => value === 'matches').length;
  $('#draft-label').textContent = `${count} / ${paragraphs.length} checked`;
  target.innerHTML = paragraphs.map(({ id, part, start, end }, i) => {
    const { number, label, title, text } = parts[part];
    const heading = label || (number === 'annex' ? 'Annex' : 'Article ' + number) + ' · continued';
    const status = confirmed(currentPage) ? 'matches' : checks[id] || 'pending';
    return `<section data-status="${status}"><div class="review-actions">
      <span>${html(heading)} · Paragraph ${i + 1}</span>
      <select aria-label="Paragraph ${i + 1}" data-paragraph="${id}">
        <option value="pending">Unchecked</option>
        <option value="matches" ${status === 'matches' ? 'selected' : ''}>Checked</option>
        <option value="correction" ${status === 'correction' ? 'selected' : ''}>Review later</option>
      </select></div>
      ${title && paragraphs[i - 1]?.part !== part ? '<p lang="el"><strong>' + html(title) + '</strong></p>' : ''}
      <p lang="el">${html(text.slice(start, end))}</p></section>`;
  }).join('');
  target.inert = $('#edit-page').disabled;
}

function showDraft() {
  setEditing(false);
  const changes = review.changes?.[currentPage];
  $('#edit-page').textContent = review.manual && !changes ? 'Add text' : 'Edit text';
  $('#page-reference').hidden = !review.parts;
  const byParagraph = paragraphView && !$('#toggle-paragraphs').hidden;
  $('#toggle-paragraphs').setAttribute('aria-pressed', String(byParagraph));
  if (byParagraph) return showParagraphs();
  const target = $('#compare-text');
  $('#draft-label').textContent = changes ? 'Draft → Your changes' : review.manual ? 'Your transcription' : 'Draft text';
  if (!changes) {
    target.textContent = review.pages[currentPage - 1] || 'No article text on this page. Check for omitted provisions.';
    return;
  }
  const removed = originalParts().filter(prior => !changes.some(part => part.number === prior.number));
  target.innerHTML = [...removed.map(part => `<del>[Continuation · ${html(part.number)}]\n${html(part.text)}</del>`), ...changes.map(part => {
    const prior = originalParts().find(item => item.number === part.number);
    const heading = part.label ? '' : `[Continuation · ${html(part.number)}]\n`;
    return heading + ['label', 'title', 'text'].filter(key => prior?.[key] || part[key])
      .map(key => highlightChange(prior?.[key] || '', part[key])).join('\n');
  })].join('\n\n');
}

$('#toggle-paragraphs').addEventListener('click', () => {
  paragraphView = !paragraphView;
  showDraft();
});

function appendPart(part) {
  const fieldset = document.createElement('fieldset');
  const existing = originalParts().some(item => item.number === part.number);
  const annex = part.number === 'annex';
  fieldset.dataset.join = part.join;
  fieldset.innerHTML = `<legend>${annex ? 'Annex' : existing ? 'Article ' + html(part.number) : 'Additional article'}</legend>
    <label ${annex || existing ? 'hidden' : ''}>Article number<input name="number" value="${html(part.number)}"></label>
    <label ${existing && !part.label ? 'hidden' : ''}>Printed heading<input lang="el" name="label" placeholder="${annex ? 'Παράρτημα' : 'Άρθρο 1'}"></label>
    <label ${annex || existing && !part.label ? 'hidden' : ''}>Title (if printed)<textarea rows="2" lang="el" name="title"></textarea></label>
    <label>Text on this page<textarea lang="el" name="text" rows="9" spellcheck="false"></textarea></label>
    <div class="review-actions">
      <button type="button" class="link-button" data-insert>Insert article above</button>
      ${existing && part.label ? '' : `<button type="button" class="link-button" data-remove>${existing ? 'Remove incorrect continuation' : 'Remove addition'}</button>`}
    </div>`;
  for (const key of ['label', 'title', 'text']) fieldset.elements[key].value = part[key];
  $('#edit-parts').append(fieldset);
  return fieldset;
}

function editPage(parts) {
  $('#page-reference').open = false;
  setEditing(true);
  $('#draft-label').textContent = 'Edit transcription';
  $('#edit-parts').replaceChildren();
  parts.forEach(appendPart);
}

function addPart(annex, before) {
  const fieldset = appendPart({ number: annex ? 'annex' : '', label: '', title: '', text: '', join: '\n\n' });
  if (before) before.before(fieldset);
  fieldset.elements[annex ? 'label' : 'number'].focus();
}

$('#edit-page').addEventListener('click', () => {
  editPage(savedParts());
  if (!savedParts().length) addPart(false);
});
$('#cancel-edits').addEventListener('click', showDraft);
$('#reset-edits').addEventListener('click', () => editPage(originalParts()));
$('#add-article').addEventListener('click', () => addPart(false));
$('#add-annex').addEventListener('click', () => addPart(true));
$('#edit-parts').addEventListener('click', event => {
  if (event.target.matches('[data-remove]')) event.target.closest('fieldset').remove();
  if (event.target.matches('[data-insert]')) addPart(false, event.target.closest('fieldset'));
});
$('#compare-changes').addEventListener('click', () => {
  const pages = changedPages();
  showPage(nextIn(pages), false);
});
$('#compare-export').addEventListener('click', () => {
  const { number, year, pdfHash, decisions, changes, parts } = review;
  const pages = changedPages().map(page => ({ page, before: parts[page - 1], after: changes[page], decision: decisions[page] }));
  const link = document.createElement('a');
  link.download = `law-${number}-${year}.changes.json`;
  link.href = URL.createObjectURL(new Blob([JSON.stringify({ number, year, pdfHash, pages }, null, 2)], { type: 'application/json' }));
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
});
let referenceText = '';
$('#use-reference').addEventListener('click', () => {
  if (!referenceText || editing() || savedParts().length || $('#edit-page').disabled) return;
  $('#page-reference').open = false;
  editPage([]);
  const field = appendPart({ number: '', label: '', title: '', text: referenceText, join: '\n\n' });
  field.elements.number.focus();
});
$('#page-reference').addEventListener('toggle', loadReference);
async function loadReference() {
  const target = $('#page-reference pre');
  if (!$('#page-reference').open || target.textContent) return;
  const page = currentPage;
  const { token } = review;
  target.textContent = 'Reading the page…';
  try {
    const result = await request('api/review/reference', { token, page });
    if (review.token === token && currentPage === page) {
      referenceText = result.text?.trim() || '';
      target.textContent = referenceText || 'No readable text layer. Use the image.';
      $('#use-reference').hidden = editing() || !review.manual || Boolean(savedParts().length) || !referenceText;
    }
  } catch (issue) {
    if (review.token === token && currentPage === page) target.textContent = issue.message;
  }
}
$('#save-edits').addEventListener('click', async () => {
  const parts = Array.from(document.querySelectorAll('#edit-parts fieldset'), field => {
    const { number, label, title, text } = field.elements;
    const id = number.value.trim();
    return { number: id, label: label.value.trim(), title: title.value.trim(), text: text.value,
      join: label.value.trim() ? '' : field.dataset.join };
  });
  const { token } = review;
  const page = currentPage;
  $('#compare-content').inert = true;
  try {
    const result = await request('api/review/edit', { token, page, parts });
    if (review.token !== token) return;
    if (result.parts) review.changes[page] = result.parts;
    else delete review.changes[page];
    review.decisions = result.decisions;
    review.checks = result.checks;
    if (result.paragraphs) review.paragraphs[page - 1] = result.paragraphs;
    paragraphView = false;
    showDraft();
    showDecision();
  } catch (issue) { $('#compare-error').textContent = issue.message; }
  finally { $('#compare-content').inert = false; }
});
function guardClose(event) {
  if ($('#compare-content').inert) return event.preventDefault();
  if (!$('#compare-content').hidden && editing() && !confirm('Discard unsaved edits on this page?')) event.preventDefault();
}
comparison.addEventListener('cancel', guardClose);
comparison.querySelector('form').addEventListener('submit', guardClose);
window.addEventListener('beforeunload', event => {
  if (comparison.open && !$('#compare-content').hidden && editing()) event.preventDefault();
});

function showPage(page, byParagraph = paragraphView || !confirmed(page) && checksFor(page).length > 0) {
  currentPage = page;
  paragraphView = byParagraph;
  $('#compare-error').textContent = '';
  $('#compare-prev').disabled = page === 1;
  $('#compare-next').disabled = page === review.pages.length;
  $('#compare-original').innerHTML = pdfLink(review, page, 'Open official PDF');
  const issue = review.issues.find(item => item.page === page);
  $('#compare-findings').innerHTML = issue ? issue.findings.map(findingItem).join('') :
    review.manual ? `<li>${html(review.reason || 'No verified draft available.')} Use the original as the source for every edit.</li>` :
      '<li>No unresolved automatic finding on this page.</li>';
  $('#compare-findings').scrollTop = 0;
  referenceText = '';
  $('#use-reference').disabled = true;
  $('#page-reference').open = review.manual && !review.changes[page];
  $('#page-reference pre').textContent = '';
  loadReference();
  $('#edit-page').disabled = true;
  showDraft();
  if (byParagraph && !$('#paragraph-review').hidden) {
    const target = $('#paragraph-review [data-status="correction"]') || $('#paragraph-review [data-status="pending"]');
    if (target) $('#review-pane').scrollTop = target.offsetTop - $('#review-pane .edit-bar').offsetHeight;
  }
  $('#compare-zoom').classList.remove('zoomed');
  $('#compare-zoom').parentElement.scrollTo(0, 0);
  const image = new Image();
  image.id = 'compare-image';
  image.alt = `Loading Gazette page ${page}…`;
  image.onload = () => {
    if (image.isConnected) {
      $('#use-reference').disabled = $('#edit-page').disabled = $('#paragraph-review').inert = false;
      $('[data-choice="matches"]').disabled = checksFor(page).includes('correction');
    }
    image.alt = `Gazette page ${page}`;
  };
  image.onerror = () => {
    image.alt = 'Page unavailable';
    if (image.isConnected) $('#compare-error').textContent = 'Could not load the original page. Close and reopen this review.';
  };
  $('#compare-image').replaceWith(image);
  image.src = 'api/review/image?' + new URLSearchParams({ token: review.token, page });
  showDecision();
}

async function openComparison(flag) {
  const version = ++opening;
  $('#next-law').hidden = !queue[queueIndex + 1];
  $('#next-law').disabled = true;
  comparison.scrollTop = 0;
  $('#compare-title').textContent = `Law ${label(flag)}` + (queue.length > 1 ? ` · ${queueIndex + 1} of ${queue.length}` : '');
  $('#compare-status').textContent = 'Downloading the official Gazette and checking the saved draft against it…';
  $('#compare-content').hidden = true;
  $('#compare-error').textContent = '';
  if (!comparison.open) comparison.showModal();
  try {
    const data = await request('api/review/open', { key: flag.batchKey, number: flag.number });
    if (opening !== version || !comparison.open) return;
    review = { ...data, reason: flag.reason };
    $('#compare-content').hidden = false;
    paragraphView = false;
    const pending = pendingPages();
    const reported = Number(/^(?:Gazette page|Page) (\d+) /.exec(flag.reason)?.[1]);
    const priority = [reported, ...review.issues.map(issue => issue.page)];
    showPage(($('#flag-type').value === 'marked' && pending.find(marked)) ||
      priority.find(page => pending.includes(page) && !marked(page)) ||
      pending.find(page => checksFor(page).length && !marked(page)) || pending.find(page => !marked(page)) || pending[0] || 1);
  } catch (issue) {
    if (opening !== version) return;
    $('#compare-status').textContent = 'This law is still flagged.';
    $('#compare-error').textContent = issue.message;
  } finally {
    if (opening === version) $('#next-law').disabled = false;
  }
}

$('#next-law').addEventListener('click', () => {
  if ($('#compare-content').inert || (!$('#compare-content').hidden && editing() && !confirm('Discard unsaved edits on this page?'))) return;
  openComparison(queue[++queueIndex]);
});
comparison.addEventListener('close', () => {
  opening++;
  refresh();
});
document.addEventListener('keydown', event => {
  if (!comparison.open || event.repeat || event.altKey || $('#compare-content').hidden || $('#compare-content').inert) return;
  const key = event.code.startsWith('Key') ? event.code.slice(3).toLowerCase() : event.key.toLowerCase();
  if (event.ctrlKey || event.metaKey) {
    if (key === 's' && editing()) {
      event.preventDefault();
      $('#save-edits').click();
    }
    return;
  }
  if (editing() || event.target.matches('input, textarea, select')) return;
  const action = { e: '#edit-page', f: '[data-choice="correction"]', n: '#compare-pending', a: '[data-choice="matches"]' }[key];
  if (!action || (key === 'a' && review.manual && !review.changes[currentPage] && !diagram(currentPage))) return;
  event.preventDefault();
  $(action).click();
});

$('#compare-zoom').addEventListener('click', event => event.currentTarget.classList.toggle('zoomed'));
$('#compare-prev').addEventListener('click', () => showPage(currentPage - 1));
$('#compare-next').addEventListener('click', () => showPage(currentPage + 1));
$('#compare-page').addEventListener('change', event => showPage(Number(event.target.value)));
$('#compare-pending').addEventListener('click', () => showPage(nextPending()));
$('#compare-marked').addEventListener('click', () => showPage(nextIn(pendingPages().filter(marked))));
$('#paragraph-review').addEventListener('change', event => {
  const { paragraph } = event.target.dataset;
  if (paragraph) saveDecision(event.target.value, paragraph);
});
$('#compare-decisions').addEventListener('click', event => {
  const decision = event.target.dataset.choice;
  if (decision) saveDecision(decision);
});
async function saveDecision(decision, paragraph) {
  const { token } = review;
  const page = currentPage;
  if (!paragraph && decision === 'matches') {
    if (diagram(page)) decision = 'diagramChecked';
    else if (review.manual && !review.changes[page]) {
      if (!confirm('Exclude this page from the transcription? Only continue if the scan contains no provisions, tables or annexes for this law.')) return;
      decision = 'outside';
    }
  }
  $('#compare-error').textContent = '';
  $('#compare-content').inert = true;
  try {
    const result = await request('api/review/decide', { token, page, decision, paragraph });
    if (review.token !== token) return;
    review.decisions = result.decisions;
    review.checks = result.checks;
    const next = nextPending();
    if (confirmed(page) && next) showPage(next);
    else if (!paragraph && decision === 'correction' && next && !marked(next)) showPage(next);
    else if (!paragraph && decision === 'correction' && queue[queueIndex + 1]) await openComparison(queue[++queueIndex]);
    else {
      showDecision();
      if (!paragraph && !$('#paragraph-review').hidden) showParagraphs();
    }
  } catch (issue) { $('#compare-error').textContent = issue.message; }
  finally {
    $('#compare-content').inert = false;
    if (paragraph && review.token === token && page === currentPage) {
      showParagraphs();
      $(`[data-paragraph="${paragraph}"]`)?.focus({ preventScroll: true });
    }
  }
}
$('#compare-confirm').addEventListener('change', event => { $('#compare-import').disabled = !event.target.checked; });
$('#compare-import').addEventListener('click', async () => {
  const { token, number, year } = review;
  $('#compare-content').inert = true;
  try {
    await request('api/review/finish', { token, reviewed: $('#compare-confirm').checked });
    if (review.token === token && comparison.open) {
      if (queue[queueIndex + 1]) await openComparison(queue[++queueIndex]);
      else comparison.close();
    }
    progressMessage(`Imported law ${number}/${year} and verified its source and graph links.`);
    await refresh();
  } catch (issue) { $('#compare-error').textContent = issue.message; }
  finally { $('#compare-content').inert = false; }
});

async function openFindings(law) {
  const dialog = $('#findings-dialog');
  $('#findings-title').textContent = `Law ${label(law)}`;
  $('#findings-summary').textContent = 'Loading saved page checks…';
  $('#findings-list').replaceChildren();
  dialog.showModal();
  try {
    const query = new URLSearchParams({ law: law.number, year: law.year });
    const result = await request('api/findings?' + query);
    $('#findings-summary').textContent = `${number(result.checked)} pages checked. Compare the findings with the Gazette before changing the draft.`;
    $('#findings-list').innerHTML = result.pages.length ? result.pages.map(page => `<article>
      ${pdfLink(law, page.page, `PDF page ${page.page}`)}
      <ul>${page.findings.map(findingItem).join('')}</ul></article>`).join('') : '<p>No findings have been saved for this law.</p>';
  } catch (error) {
    $('#findings-summary').textContent = error.message;
  }
}

function canReplacePass() {
  return !state?.automation?.build || window.confirm('Starting another batch replaces the saved library pass and its queue. Continue?');
}

async function startBatch(key, automatic = false) {
  if (automatic && !canReplacePass()) return;
  batchStarting = true;
  progressMessage('');
  updateActions();
  $('#batch-form button').disabled = true;
  try {
    await request('api/batch', { key, automatic });
    selectedBatch = key;
    $('#batch-dialog').close();
    await refresh();
  } finally {
    batchStarting = false;
    $('#batch-form button').disabled = false;
    updateActions();
  }
}

function showMode() {
  const mode = location.hash === '#chat' ? 'chat' : 'review';
  for (const link of document.querySelectorAll('a[data-mode]')) {
    const visible = link.dataset.mode === mode;
    if (visible) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
    $('#' + link.dataset.mode + '-view').hidden = !visible;
  }
  if (mode === 'chat') {
    const view = $('#messages');
    view.scrollTop = view.scrollHeight;
  }
}

$('#new-batch').addEventListener('click', () => {
  $('#batch-form').elements.year.value = state?.batch?.year || new Date().getFullYear();
  $('#batch-error').textContent = '';
  $('#submit-batch').textContent = state.canWrite ? 'Check and add laws' : 'Start page checks';
  $('#batch-dialog').showModal();
});

$('#batch-form').addEventListener('submit', event => {
  event.preventDefault();
  const form = Object.fromEntries(new FormData(event.currentTarget));
  $('#batch-error').textContent = '';
  startBatch(`${Number(form.year)}-${Number(form.first)}-${Number(form.last)}`, state.canWrite)
    .catch(error => { $('#batch-error').textContent = error.message; });
});

$('#resume-batch').addEventListener('click', () => startBatch(state.batch.key, state.canWrite)
  .catch(error => progressMessage(error.message)));
$('#batch-select').addEventListener('change', event => { selectedBatch = event.target.value; progressMessage(''); refresh(); });

$('#continue-batch').addEventListener('click', async () => {
  if (!canReplacePass()) return;
  batchStarting = true;
  updateActions();
  progressMessage('Checking official Gazette records for earlier missing laws…');
  try {
    const batch = await request('api/continue', { key: state.batch.key });
    selectedBatch = batch.key;
    progressMessage('');
    await refresh();
  } catch (issue) {
    progressMessage(issue.message);
  } finally {
    batchStarting = false;
    updateActions();
  }
});

$('#add-reviewed').addEventListener('click', () => {
  const form = $('#import-form');
  form.reset();
  $('#import-error').textContent = '';
  $('#import-list').innerHTML = '<legend>Laws to add</legend>' + state.batch.laws.filter(readyToAdd).map(law =>
    `<label><input type="checkbox" name="law" value="${html(law.number)}" checked><span>${html(label(law))}${law.title ? ` · ${html(law.title)}` : ''}</span></label>`).join('');
  $('#import-dialog').showModal();
});

$('#import-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  const submit = $('#import-form button');
  batchStarting = true;
  submit.disabled = true;
  updateActions();
  $('#import-error').textContent = 'Saving and checking the graph links…';
  try {
    const result = await request('api/import', { key: state.batch.key, numbers: form.getAll('law'), reviewed: form.has('reviewed') });
    $('#import-dialog').close();
    const citations = result.verified.reduce((sum, item) => sum + item.citations, 0);
    progressMessage(`Added ${result.verified.length} ${result.verified.length === 1 ? 'law' : 'laws'} to LawDB with complete text and official Gazette links. ${number(citations)} citation ${citations === 1 ? 'link' : 'links'} verified.`);
    await refresh();
  } catch (issue) {
    $('#import-error').textContent = issue.message;
  } finally {
    batchStarting = false;
    submit.disabled = false;
    updateActions();
  }
});

document.addEventListener('click', event => {
  const button = event.target.closest('button[data-law]');
  if (button) openFindings({ number: button.dataset.law, year: button.dataset.year });
});

function setupChat() {
  const prefix = 'lawdb.local-ai.chat.v1:';
  const unsavedMessage = 'Some conversations could not be saved in this browser. Keep this page open to retain them.';
  const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const chats = new Map();
  const unsaved = new Set();
  const drafts = new Map();
  const list = $('#chat-history-list');
  const view = $('#messages');
  const input = $('#chat-input');
  const think = $('#chat-think');
  const status = $('#chat-status');
  const storageStatus = $('#chat-storage-status');
  const send = $('#chat-form button');
  const start = $('#new-chat');
  const remove = $('#delete-chat');
  let active;
  let busy = false;

  function readChat(key, value) {
    try {
      const chat = JSON.parse(value);
      if (chat?.id !== key.slice(prefix.length) || typeof chat.updatedAt !== 'string' || !Number.isFinite(Date.parse(chat.updatedAt)) ||
        !Array.isArray(chat.messages) || chat.messages[0]?.role !== 'user' ||
        !chat.messages.every(message => ['user', 'assistant'].includes(message?.role) && typeof message.content === 'string')) return;
      return chat;
    } catch { return; }
  }

  function storageMessage(message) {
    storageStatus.textContent = message;
    storageStatus.hidden = !message;
  }

  function recentChats() {
    return [...chats.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  function renderHistory() {
    list.innerHTML = recentChats().map(chat => {
      const title = chat.messages[0].content.replace(/\s+/g, ' ').slice(0, 90);
      return `<li><button type="button" data-chat="${html(chat.id)}" ${chat.id === active?.id ? 'aria-current="true"' : ''} ${busy ? 'disabled' : ''}>
        <span title="${html(title)}">${html(title)}</span><time datetime="${html(chat.updatedAt)}">${html(date.format(new Date(chat.updatedAt)))}</time></button></li>`;
    }).join('');
    $('#chat-history-empty').hidden = chats.size > 0;
    start.disabled = send.disabled = think.disabled = busy;
    remove.disabled = busy || !active;
  }

  function renderMessages(messages = active?.messages ?? []) {
    view.innerHTML = messages.map(message => `<article class="message ${message.role}"><span>${message.role === 'user' ? 'You' : 'Qwen'}</span><p>${html(message.content)}</p></article>`).join('');
    view.scrollTop = view.scrollHeight;
  }

  function openChat(chat) {
    if (input.value) drafts.set(active?.id, input.value);
    else drafts.delete(active?.id);
    active = chat;
    input.value = drafts.get(chat?.id) ?? '';
    think.checked = false;
    status.textContent = '';
    renderHistory();
    renderMessages();
  }

  // Serialize writes from other chat tabs where browser locks are supported.
  function changeStorage(change) {
    return navigator.locks ? navigator.locks.request(prefix, change) : change();
  }

  async function saveChat(messages) {
    const chat = { id: active?.id ?? crypto.randomUUID(), updatedAt: new Date().toISOString(), messages };
    try {
      await changeStorage(() => {
        // Keep both copies if this conversation changed while Qwen was replying.
        if (active && !unsaved.has(active.id) && localStorage.getItem(prefix + active.id) !== JSON.stringify(active)) {
          chat.id = crypto.randomUUID();
        }
        localStorage.setItem(prefix + chat.id, JSON.stringify(chat));
      });
      unsaved.delete(chat.id);
    } catch {
      unsaved.add(chat.id);
    }
    chats.set(chat.id, chat);
    active = chat;
    storageMessage(unsaved.size ? unsavedMessage : '');
  }

  try {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(prefix)) continue;
      const chat = readChat(key, localStorage.getItem(key));
      if (chat) chats.set(chat.id, chat);
    }
  } catch {
    storageMessage('Conversation history is unavailable in this browser.');
  }
  openChat(recentChats()[0]);

  window.addEventListener('storage', event => {
    if (!event.key?.startsWith(prefix)) return;
    const id = event.key.slice(prefix.length);
    if (unsaved.has(id)) return;
    const chat = readChat(event.key, event.newValue);
    if (chat) chats.set(id, chat);
    else chats.delete(id);
    if (!busy && active?.id === id) openChat(chat);
    else renderHistory();
  });

  list.addEventListener('click', event => {
    const button = event.target.closest('button[data-chat]');
    if (busy || !button) return;
    openChat(chats.get(button.dataset.chat));
    input.focus();
  });
  start.addEventListener('click', () => {
    openChat();
    input.focus();
  });

  remove.addEventListener('click', async () => {
    if (busy || !active || !window.confirm('Delete this conversation?')) return;
    const id = active.id;
    busy = true;
    renderHistory();
    try {
      await changeStorage(() => localStorage.removeItem(prefix + id));
      chats.delete(id);
      unsaved.delete(id);
      input.value = '';
      openChat();
      drafts.delete(id);
      storageMessage(unsaved.size ? unsavedMessage : '');
    } catch {
      storageMessage('This conversation could not be deleted from browser storage.');
    } finally {
      busy = false;
      renderHistory();
      input.focus();
    }
  });

  $('#chat-form').addEventListener('submit', async event => {
    event.preventDefault();
    const content = input.value.trim();
    if (busy || !content) return;
    busy = true;
    input.value = '';
    drafts.delete(active?.id);
    const messages = [...(active?.messages ?? []), { role: 'user', content }];
    renderHistory();
    renderMessages(messages);
    status.textContent = think.checked ? 'Qwen is thinking…' : 'Qwen is replying…';
    try {
      const context = messages.slice(-11).map(({ role, content }) => ({ role, content: content.slice(0, input.maxLength) }));
      const encoder = new TextEncoder();
      // Leave room under the server's request body limit for JSON escaping and metadata.
      while (context.length > 1 && encoder.encode(JSON.stringify(context)).length > 75_000) context.splice(0, 2);
      const reply = await request('api/chat', { messages: context, think: think.checked });
      await saveChat([...messages, { role: 'assistant', content: reply.content }]);
      think.checked = false;
      const notices = [];
      if (reply.thinkingLimited) notices.push('Qwen reached its thinking limit and answered in quick mode.');
      if (reply.truncated) notices.push('Qwen reached its reply limit. Ask it to continue if needed.');
      status.textContent = notices.join(' ');
    } catch (error) {
      if (!input.value) input.value = content;
      status.textContent = error.message;
    } finally {
      busy = false;
      renderHistory();
      renderMessages();
    }
  });
}

window.addEventListener('hashchange', showMode);
showMode();
setupChat();
let pollTimer;
let polling = false;
function schedulePoll() {
  clearTimeout(pollTimer);
  if (!document.hidden && location.hash !== '#chat') pollTimer = setTimeout(poll, state?.busy ? 3500 : 20000);
}
async function poll() {
  clearTimeout(pollTimer);
  if (polling || document.hidden || (state && location.hash === '#chat')) return;
  polling = true;
  try { await refresh(true); }
  finally {
    polling = false;
    schedulePoll();
  }
}
document.addEventListener('visibilitychange', poll);
window.addEventListener('hashchange', poll);
poll();
