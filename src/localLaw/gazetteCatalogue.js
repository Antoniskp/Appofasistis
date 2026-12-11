'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./releases');
const { inventories } = require('../../config/gazette-catalogue.json');

const searchApi = 'https://searchetv99.azurewebsites.net/api/simplesearch';
const searchPage = 'https://search.et.gr/el/simple-search/';
const checkInterval = 60 * 60 * 1000;
const retryInterval = 5 * 60 * 1000;
const athensDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Athens', dateStyle: 'short' });
const inventoryKey = ({ year, seriesCode }) => `${year}:${seriesCode}`;
const inventorySource = (year, seriesCode) => `${searchPage}?selectYear=${year}&selectIssue=${seriesCode}`;
const isIssue = number => Number.isSafeInteger(number) && number > 0;

function includesKnownIssues(issues, previous = []) {
  if (!Array.isArray(issues) || !issues.length || !issues.every(isIssue)) return false;
  const distinct = new Set(issues);
  return distinct.size === issues.length && previous.every(issue => distinct.has(issue));
}

async function fetchGazetteRows(fetchImpl, year, seriesCode, signal) {
  const deadline = AbortSignal.timeout(10_000);
  const response = await fetchImpl(searchApi, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ selectYear: [String(year)], selectIssue: [String(seriesCode)],
      documentNumber: '', searchText: '', datePublished: '', dateReleased: '' }),
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  });
  if (!response.ok) throw new Error('Official Gazette search failed.');
  const result = await response.json();
  const rows = result.status === 'ok' && JSON.parse(result.data);
  if (!Array.isArray(rows)) throw new Error('Invalid official Gazette search response.');
  return rows;
}

async function fetchInventory(fetchImpl, { year, seriesCode, issues: previous }) {
  const rows = await fetchGazetteRows(fetchImpl, year, seriesCode);
  const issues = rows.map(row => {
    const number = Number(row.search_DocumentNumber);
    if (Number(row.search_IssueGroupID) !== seriesCode || !String(row.search_PrimaryLabel).trim().endsWith(` ${number}/${year}`)) {
      throw new Error('Official Gazette search returned an unrelated issue.');
    }
    return number;
  });
  if (!includesKnownIssues(issues, previous)) throw new Error('Incomplete official Gazette inventory.');
  return issues.sort((a, b) => a - b);
}

function createGazetteCatalogue(directory, { fetchImpl = fetch, now = Date.now } = {}) {
  const filename = path.join(directory, 'gazette-catalogue.json');
  const current = new Map(inventories.map(inventory => [inventoryKey(inventory), inventory]));
  const tracked = new Map(inventories.filter(inventory => inventory.openYear).map(inventory => [inventory.seriesCode, inventory]));
  const cached = new Map();
  const nextCheck = new Map();

  try {
    for (const snapshot of JSON.parse(fs.readFileSync(filename, 'utf8'))) {
      const { year, seriesCode, issues, verifiedAt } = snapshot;
      const template = tracked.get(seriesCode);
      const key = inventoryKey(snapshot);
      const previous = current.get(key);
      if (!template || !Number.isInteger(year) || year < 1833 || !/^\d{4}-\d{2}-\d{2}$/.test(verifiedAt) ||
          Number(verifiedAt.slice(0, 4)) < year ||
          verifiedAt < (previous?.verifiedAt || '') || !includesKnownIssues(issues, previous?.issues)) continue;
      const inventory = { ...snapshot, series: template.series, openYear: Number(verifiedAt.slice(0, 4)) === year,
        sourceUrl: inventorySource(year, seriesCode) };
      current.set(key, inventory);
      cached.set(key, snapshot);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('Could not read the cached Gazette catalogue:', error.message);
  }

  async function refresh(groups = []) {
    const started = now();
    const verifiedAt = athensDate.format(started);
    const year = Number(verifiedAt.slice(0, 4));
    const targets = new Map([...current].filter(([, inventory]) => inventory.openYear && inventory.year <= year));
    for (const template of tracked.values()) {
      if (year < template.year) continue;
      const { series, seriesCode } = template;
      const target = { year, series, seriesCode, sourceUrl: inventorySource(year, seriesCode) };
      const key = inventoryKey(target);
      targets.set(key, current.get(key) || target);
      for (const group of groups) {
        if (group.total !== null || group.series !== series || group.year >= year) continue;
        const historical = { year: group.year, series, seriesCode, sourceUrl: inventorySource(group.year, seriesCode) };
        const historicalKey = inventoryKey(historical);
        if (!current.has(historicalKey)) targets.set(historicalKey, historical);
      }
    }
    await Promise.all([...targets].map(async ([key, target]) => {
      if (started < (nextCheck.get(key) || 0)) return;
      nextCheck.set(key, Infinity);
      try {
        const issues = await fetchInventory(fetchImpl, target);
        const snapshot = { year: target.year, seriesCode: target.seriesCode, issues, verifiedAt };
        current.set(key, { ...target, ...snapshot, openYear: target.year === year });
        cached.set(key, snapshot);
        nextCheck.set(key, now() + checkInterval);
        try { atomicWrite(filename, JSON.stringify([...cached.values()])); }
        catch (error) { console.warn('Could not save the Gazette catalogue:', error.message); }
      } catch {
        nextCheck.set(key, now() + retryInterval);
      }
    }));
  }

  return { refresh, inventories: () => [...current.values()] };
}

module.exports = { createGazetteCatalogue, fetchGazetteRows };
