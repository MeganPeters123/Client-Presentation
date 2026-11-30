/* Persists fund snapshots across sessions (localStorage), keyed by fund + month, so past
   periods can be browsed/compared/trended without re-uploading source files every time.
   Also supports exporting/importing the whole store as a single portable .json file. */
"use strict";

const HISTORY_STORAGE_KEY = "aum-dashboard-history-v1";

function monthKeyFromDate(date) {
  if (!(date instanceof Date) || isNaN(date)) return null;
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}
function monthLabelFromKey(key) {
  const [y, m] = key.split("-").map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString(undefined, { year: "numeric", month: "short" });
}

/* Where the saved history lives.
 *
 * It used to live in localStorage, which browsers cap at about 5MB a site. At roughly 8.5KB
 * a fund-month that was 3.2MB for 380 snapshots and a wall about a year out — and hitting it
 * is quiet: the write throws, the figures on screen stay right, and the next refresh comes up
 * empty until Load latest is pressed again. IndexedDB has no such cap (the browser hands out
 * hundreds of MB and asks the user before it runs out), so that is where the history sits.
 *
 * Two things follow. IndexedDB is read asynchronously, so the store is empty for an instant
 * at startup and hydrateHistoryFromDb fills it and re-renders. And a browser that cannot open
 * a database at all still works exactly as before: every path falls back to localStorage.
 */
const HISTORY_DB_NAME = "aum-dashboard";
const HISTORY_DB_STORE = "history";
const HISTORY_DB_KEY = "v1";

function historyDbAvailable() {
  try { return typeof indexedDB !== "undefined" && indexedDB !== null; } catch (e) { return false; }
}

function openHistoryDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(HISTORY_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(HISTORY_DB_STORE)) db.createObjectStore(HISTORY_DB_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("could not open the local database"));
    req.onblocked = () => reject(new Error("another tab is holding the local database open"));
  });
}

/** One transaction, closed whichever way it ends — an open connection blocks the next
 *  version change, and a tab that never closes one is a tab that cannot be upgraded. */
function historyDbRun(mode, fn) {
  return openHistoryDb().then(db => new Promise((resolve, reject) => {
    let request;
    const tx = db.transaction(HISTORY_DB_STORE, mode);
    try {
      request = fn(tx.objectStore(HISTORY_DB_STORE));
    } catch (e) {
      try { tx.abort(); } catch (ignored) {}
      db.close();
      reject(e);
      return;
    }
    tx.oncomplete = () => { db.close(); resolve(request ? request.result : undefined); };
    tx.onerror = () => { db.close(); reject(tx.error); };
    tx.onabort = () => { db.close(); reject(tx.error || new Error("the write was aborted")); };
  }));
}

/** The stored form back into the working one: dates are written as strings and every reader
 *  downstream expects Date objects. */
function reviveHistoryStore(parsed) {
  const periods = {};
  Object.entries((parsed && parsed.periods) || {}).forEach(([key, snap]) => {
    // The stored copy carries the names the funds had when it was written, and this is the
    // one route into the store that reads something saved before a rename was known about —
    // so the key is rebuilt here too, not just on the way in from Supabase or a file.
    // Without it a browser that already had the history kept showing the old name until
    // someone pressed Load latest, which looks exactly like the page not having updated.
    const fund = canonicalFundName(snap.fund || key.split("|")[0]);
    const period = snap.period || key.split("|")[1];
    const revived = { ...snap, fund, period,
      asOf: snap.asOf ? new Date(snap.asOf) : null,
      savedAt: snap.savedAt ? new Date(snap.savedAt) : null };
    // a rename can land two saved rows on one key; the one saved most recently wins
    const held = periods[`${fund}|${period}`];
    if (held && held.savedAt && revived.savedAt && held.savedAt > revived.savedAt) return;
    periods[`${fund}|${period}`] = revived;
  });
  return { periods, trades: (parsed && parsed.trades) || {} };
}

/** Whatever localStorage still holds: an older copy from before the move, or the fallback
 *  this browser is using because it has no IndexedDB. Empty is the normal answer now. */
function loadHistoryStore() {
  try {
    const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) return { periods: {}, trades: {} };
    return reviveHistoryStore(JSON.parse(raw));
  } catch (e) {
    console.error("Could not read saved history", e);
    return { periods: {}, trades: {} };
  }
}

function serializeHistoryStore() {
  const out = { periods: {}, trades: historyStore.trades || {} };
  Object.entries(historyStore.periods).forEach(([key, snap]) => {
    out.periods[key] = { ...snap, asOf: snap.asOf ? snap.asOf.toISOString() : null, savedAt: snap.savedAt ? snap.savedAt.toISOString() : null };
  });
  return out;
}

function persistToLocalStorage(payload) {
  try {
    localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(payload));
    return true;
  } catch (e) {
    // the old failure, now only reachable where there is no database to fall back from
    console.error("Could not save history locally", e);
    if (typeof showToast === "function") {
      showToast("This browser is out of room for the saved history. What is on screen is fine, "
              + "but a refresh will need Load latest again.");
    }
    return false;
  }
}

// Writes go one at a time and in the order asked for: two saves racing on the same key would
// otherwise leave whichever finished last, not whichever was asked for last.
let historyWriteChain = Promise.resolve();
let historySavedHere = false;      // something was saved in this tab since the page opened

/** The database is the copy that counts, so anything still sitting in localStorage under the
 *  old key is dead weight against the 5MB the smaller stores share. Cleared on every
 *  successful write rather than once, since a spell on the fallback route puts it back. */
function clearLegacyLocalCopy() {
  try { if (localStorage.getItem(HISTORY_STORAGE_KEY) !== null) localStorage.removeItem(HISTORY_STORAGE_KEY); } catch (e) {}
}

function persistHistoryStore() {
  const payload = serializeHistoryStore();
  historySavedHere = true;
  if (!historyDbAvailable()) return persistToLocalStorage(payload);
  historyWriteChain = historyWriteChain
    .then(() => historyDbRun("readwrite", store => store.put(payload, HISTORY_DB_KEY)))
    .then(clearLegacyLocalCopy)
    .catch(e => {
      console.error("Could not save the history to the local database", e);
      persistToLocalStorage(payload);                 // cap and all, better than nothing
    });
  return true;
}

/** Reads the store back out at startup. Returns true when it put something on screen, so the
 *  caller knows to render again.
 *
 *  Anything saved in this tab since the page opened wins: the read is asynchronous, and a
 *  Load latest that landed first must not be undone by a copy that was already stale. */
async function hydrateHistoryFromDb() {
  if (!historyDbAvailable()) return false;
  let stored = null;
  try {
    stored = await historyDbRun("readonly", store => store.get(HISTORY_DB_KEY));
  } catch (e) {
    console.error("Could not read the saved history from the local database", e);
    return false;
  }
  if (historySavedHere) return false;
  if (stored) {
    historyStore = reviveHistoryStore(stored);
    clearLegacyLocalCopy();
    return true;
  }
  // nothing in the database yet: move this browser's existing copy in and give the 5MB back
  if (!Object.keys(historyStore.periods || {}).length && !Object.keys(historyStore.trades || {}).length) return false;
  try {
    await historyDbRun("readwrite", store => store.put(serializeHistoryStore(), HISTORY_DB_KEY));
    clearLegacyLocalCopy();
  } catch (e) {
    console.error("Could not move the saved history into the local database", e);
  }
  return false;
}

let historyStore = loadHistoryStore();

/* One mandate, two names.
 *
 * A fund can be renamed in the custodian's files without anything about the portfolio
 * changing, and the dashboard keys everything on the name — so the history splits in two,
 * the trend draws as two short lines, and the funds table reports the old name as missing
 * while the new one sits a few rows above it.
 *
 * The mandate below was renamed in June 2026 on a change of management company: same
 * account, the same thirty-eight holdings on either side of it, and a value that carries
 * straight across the month. It is read under the name the custodian sends today, and the
 * check that proves a rename is the account and the holdings, not the names, which say
 * nothing. Match on the exact saved name — these are two spellings of one mandate, not a
 * pattern to generalise, and a loose match would merge two funds that are genuinely
 * different. The same mapping is in the ETL's fund_name_overrides, so a rebuild writes the
 * new name at source; this is what merges the months already saved under the old one.
 */
const FUND_NAME_ALIASES = {
  "SELECT MGR BCI EQ FD-AYLETT": "SELECT MANAGER FR EQUITY FUND - AYLETT"
};

function canonicalFundName(fund) {
  const name = String(fund == null ? "" : fund).trim();
  return FUND_NAME_ALIASES[name] || fund;
}

/** Saves the given fund snapshots (state.holdingsSnapshots shape) into history, one entry per
 *  fund keyed by that snapshot's as-of month. Re-saving the same fund+month overwrites it. */
function saveSnapshotsToHistory(snapshots) {
  let saved = 0;
  snapshots.forEach(snap => {
    const monthKey = monthKeyFromDate(snap.asOf);
    if (!monthKey) return;
    const fund = canonicalFundName(snap.fund);
    const key = `${fund}|${monthKey}`;
    historyStore.periods[key] = {
      fund, fundCode: snap.fundCode, period: monthKey, asOf: snap.asOf,
      total: snap.total, segments: snap.segments, source: snap.source, format: snap.format,
      savedAt: new Date()
    };
    saved++;
  });
  if (saved) persistHistoryStore();
  return saved;
}

function deleteHistoryPeriod(fund, monthKey) {
  delete historyStore.periods[`${fund}|${monthKey}`];
  persistHistoryStore();
}

function listAllFundsInHistory() {
  return [...new Set(Object.values(historyStore.periods).map(s => s.fund))].sort();
}

function listAllPeriodMonths() {
  return [...new Set(Object.values(historyStore.periods).map(s => s.period))].sort().reverse();
}

/** All saved periods for one fund, newest first. */
function listPeriodsForFund(fund) {
  return Object.values(historyStore.periods)
    .filter(s => s.fund === fund)
    .sort((a, b) => b.period.localeCompare(a.period));
}

/** How many months a fund's last snapshot may be carried forward when it's missing for a
 *  month. Covers the odd late/missing file, but stops a closed mandate from propping up the
 *  consolidated total forever — that would silently overstate AUM on a client slide. */
const MAX_CARRY_FORWARD_MONTHS = 2;

function monthsBetween(fromKey, toKey) {
  const [fy, fm] = fromKey.split("-").map(Number);
  const [ty, tm] = toKey.split("-").map(Number);
  return (ty - fy) * 12 + (tm - fm);
}

/** That fund's most recent saved snapshot at or before the given month (handles funds not
 *  updated every single month) — or null if nothing saved for it, or it's gone stale. */
function getFundSnapshotAtOrBefore(fund, monthKey, maxAgeMonths = MAX_CARRY_FORWARD_MONTHS) {
  const candidates = listPeriodsForFund(fund).filter(s => s.period <= monthKey);
  if (!candidates.length) return null;
  const snap = candidates[0];
  if (maxAgeMonths != null && monthsBetween(snap.period, monthKey) > maxAgeMonths) return null;
  return snap;
}

/* ---------- consolidating across funds ---------- */

/* Two things stand between a pile of fund snapshots and a figure for the firm.
 *
 * The first is currency. The custodian reports each fund in the fund's own base currency
 * and nowhere says which that is, so the global fund's $110m used to be added to a rand
 * total as R110m — sixteen times too small. build_history.py now reads the base currency
 * and the month's rate out of the valuation files themselves (an FX cash line carries both
 * the amount held and what it is worth, so the line whose value equals its nominal names
 * the base) and writes them onto the snapshot.
 *
 * The second is that the funds own each other. Six mandates hold the global equity fund and
 * the trust holds the feeder, which holds it in turn, so adding the funds up counts that
 * money twice and sometimes three times. Each cross-holding comes out once, which leaves
 * every rand counted at the fund that actually holds the assets — and, as a side effect,
 * puts the global fund's real mix into the split in place of a single offshore-equity lump.
 */

/** The segments a consolidated figure is built from; anything else on a holding row is a
 *  source label that was folded into one of these when the snapshot was built. */
const CONSOLIDATED_SEGMENTS = new Set([
  "JSE-listed Equity", "Global-listed Equity", "SA Cash", "Global Cash",
  "SA Fixed Income", "Global Fixed Income", "SA Property", "Global Property"
]);

/** The firm's own fund that a holding line is, where one fund holds another. Ticker stems,
 *  not names — the same holding is written five different ways across the exports. */
function inHouseFundForHolding(h) {
  const ticker = String((h && h.ticker) || "").trim();
  if (!ticker) return null;
  const hit = IN_HOUSE_FUND_TICKERS.find(([re]) => re.test(ticker));
  return hit ? hit[1] : null;
}

/** The segment such a line sits in. A collective investment holding counts as equity, local
 *  or offshore by the currency it is priced in, which is why the trust's rand-priced feeder
 *  holding sits in JSE-listed Equity rather than offshore. */
function segmentForHolding(h) {
  const cat = String((h && h.category) || "").trim();
  if (CONSOLIDATED_SEGMENTS.has(cat)) return cat;
  return isLocalCcy(h && h.ccy) ? "JSE-listed Equity" : "Global-listed Equity";
}

/** The rand rate for a snapshot: 1 for a rand fund, the month's rate for anything else, and
 *  null when a foreign fund has no rate to convert by — which leaves it out rather than
 *  letting its own currency pass as rand. */
function snapshotZarRate(snap) {
  const base = String(snap.baseCcy || "ZAR").toUpperCase();
  if (base === "ZAR") return 1;
  return snap.zarRate || null;
}

/** Sums every fund's latest-known snapshot at or before the given month, ignoring funds whose
 *  last snapshot is too old to still count as current (see MAX_CARRY_FORWARD_MONTHS).
 *
 *  Also returns what it had to do to get there: `converted` (fund, currency, rate),
 *  `eliminated` (rand of cross-holdings taken out) and `unpriced` (left out for want of a
 *  rate), so a consolidated figure can say so rather than just be smaller than the parts. */
function getConsolidatedAtPeriod(monthKey) {
  const funds = listAllFundsInHistory();

  // Which funds made it in, and what happened to the ones that did not. A fund with nothing
  // saved for the month leaves the total quietly: the figure simply gets smaller, and the
  // only clue is a fund count nobody reads. Two cases are worth saying out loud, so they are
  // collected here rather than inferred from a shorter table — a fund standing on an older
  // month's figure (carried), and one too old to stand on at all (missing). A fund whose
  // history only starts later is neither; it was not a fund that month.
  const included = [], carried = [], missing = [];
  funds.forEach(fund => {
    const latest = getFundSnapshotAtOrBefore(fund, monthKey, null);
    if (!latest) return;
    const monthsOld = monthsBetween(latest.period, monthKey);
    if (monthsOld > MAX_CARRY_FORWARD_MONTHS) {
      missing.push({ fund, lastPeriod: latest.period, monthsOld,
                     total: latest.total, baseCcy: latest.baseCcy, zarRate: latest.zarRate });
      return;
    }
    if (monthsOld > 0) carried.push({ fund, period: latest.period, monthsOld });
    included.push(latest);
  });

  // Currency-blind history predates the rebuild that records a base currency. Converting
  // nothing and eliminating nothing is the figure this dashboard has always shown; doing
  // half the job — netting the cross-holdings while the dollar fund still counts as rand —
  // would be a new wrong answer rather than an old one, so the flag says which this is.
  // A rate, not just a currency. The migration that adds the columns defaults base_ccy to
  // 'ZAR' on the rows already there, which reads exactly like a fund genuinely reported in
  // rand — so between running the script and rebuilding, the dollar fund would have counted
  // as rand while the cross-holdings came out: R19.7bn, worse than the figure it replaced.
  // Every row gets a rate in the rebuild, 1 for a rand fund, so this waits for that.
  const currencyAware = included.some(s => s.baseCcy && s.zarRate != null);

  const priced = [], unpriced = [], converted = [], eliminations = [];
  included.forEach(snap => {
    const rate = currencyAware ? snapshotZarRate(snap) : 1;
    if (!rate) { unpriced.push({ fund: snap.fund, ccy: snap.baseCcy, total: snap.total }); return; }
    if (rate !== 1) converted.push({ fund: snap.fund, ccy: snap.baseCcy, rate });
    priced.push({ snap, rate });
  });
  const present = new Set(priced.map(p => p.snap.fund));

  let total = 0;
  const byCategory = new Map();
  const add = (category, value) => byCategory.set(category, (byCategory.get(category) || 0) + value);

  priced.forEach(({ snap, rate }) => {
    total += snap.total * rate;
    (snap.segments || []).forEach(seg => add(seg.category, seg.value * rate));
    if (!currencyAware) return;
    (snap.holdings || []).forEach(h => {
      const target = inHouseFundForHolding(h);
      // nothing to take out if the fund it names isn't in the figure in the first place
      if (!target || target === snap.fund || !present.has(target)) return;
      const value = (h.value || 0) * rate;
      total -= value;
      add(segmentForHolding(h), -value);
      eliminations.push({ holder: snap.fund, fund: target, value, segment: segmentForHolding(h) });
    });
  });

  const segments = [...byCategory.entries()]
    .map(([category, value]) => ({ category, value, pct: total ? (value / total) * 100 : 0 }))
    .sort((a, b) => b.value - a.value);
  return {
    total, segments, funds: included, currencyAware, converted, unpriced, eliminations,
    carried, missing,
    eliminated: eliminations.reduce((s, e) => s + e.value, 0)
  };
}

function exportHistoryToFile() {
  const blob = new Blob([JSON.stringify(serializeHistoryStore(), null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `aum-dashboard-history-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

async function importHistoryFromFile(file) {
  const text = await file.text();
  const parsed = JSON.parse(text);
  let imported = 0, tradeMonths = 0;
  Object.entries(parsed.periods || {}).forEach(([key, snap]) => {
    // the key in the file carries whatever name the fund had when it was written, so it is
    // rebuilt rather than trusted — an exported history predates any rename since
    const fund = canonicalFundName(snap.fund);
    const period = snap.period || key.split("|")[1];
    historyStore.periods[`${fund}|${period}`] = { ...snap, fund,
      asOf: snap.asOf ? new Date(snap.asOf) : null, savedAt: snap.savedAt ? new Date(snap.savedAt) : null };
    imported++;
  });
  historyStore.trades = historyStore.trades || {};
  Object.entries(parsed.trades || {}).forEach(([month, entry]) => {
    historyStore.trades[month] = entry;
    tradeMonths++;
  });
  if (imported || tradeMonths) persistHistoryStore();
  return { snapshots: imported, tradeMonths };
}

/* ---------- position-level holdings ---------- */

function listFundsWithHoldings() {
  return [...new Set(Object.values(historyStore.periods)
    .filter(s => (s.holdings || []).length)
    .map(s => s.fund))].sort();
}

function getHoldings(fund, monthKey) {
  const snap = historyStore.periods[`${fund}|${monthKey}`];
  return (snap && snap.holdings) || [];
}

function listHoldingMonthsForFund(fund) {
  return Object.values(historyStore.periods)
    .filter(s => s.fund === fund && (s.holdings || []).length)
    .map(s => s.period)
    .sort()
    .reverse();
}

/** Tickers are more stable than names across periods, so key on ticker where present. */
/** What counts as one position.
 *
 *  Both legs of a dual listing key under the issuer, so holding Ninety One Plc and Ninety
 *  One Ltd is one holding at their combined weight, and switching from one leg to the other
 *  is not a portfolio change. Across the archive that is 14 month-to-month steps where the
 *  issuer was held throughout but the legs moved — each one a false exit, a false entry or
 *  both. Active share already compared on this basis; the holdings lists now agree with it.
 *
 *  resolveIssuer lives in activeshare.js, which loads after this file. */
/** Offshore shares as one export identifies them: by SEDOL, where every other source uses
 *  the ticker. The same company then ranked twice in one table — one mandate's Tencent
 *  beside everyone else's, two companies as far as the key was concerned, in Top 10
 *  Holdings, Portfolio Changes and Top Buys & Sells alike.
 *
 *  Every pair here was confirmed on the ISIN that both files carry, not on the names, which
 *  is what keeps the two Melcos apart: B092QP3 is Melco International in Hong Kong and
 *  B1KYHF2 is the Melco Resorts ADR in New York — different companies, alike enough in name
 *  to have been merged by anything less exact. A SEDOL belongs to one security for good, so
 *  these do not go stale; a new one needs the same ISIN check before it is added. */
const SEDOL_TICKERS = {
  "B039445": "DELFI SP",    // Delfi Ltd
  "B092QP3": "200 HK",      // Melco International Development
  "B156T57": "SBMO NA",     // SBM Offshore NV
  "B1KYHF2": "MLCO UW",     // Melco Resorts & Entertainment, the ADR
  "B5B1S13": "DG UN",       // Dollar General Corp
  "BDT88L2": "RUI FP",      // Rubis SCA
  "BJV2ZZ7": "XPEL UR",     // XPEL Inc
  "BMMV2K8": "700 HK",      // Tencent Holdings
  "BNZGVV1": "UMG NA",      // Universal Music Group NV
  "BWZMZF4": "FLUT UN",     // Flutter Entertainment PLC
  "BYM4063": "CUERVO MF"    // Becle SAB de CV
};

function holdingKey(h) {
  const given = String(h.ticker == null ? "" : h.ticker).trim().toUpperCase();
  const ticker = SEDOL_TICKERS[given] || h.ticker;
  const issuer = typeof resolveIssuer === "function" ? resolveIssuer(ticker, h.name) : null;
  if (issuer) return issuer;
  return hkNormalised((ticker || h.name || "").trim().toUpperCase());
}

/** A Hong Kong code arrives spaced from one export and run together from another, which
 *  split Tencent into two rows — most funds keyed on "700 HK" and one on "700HK", ranked
 *  as two companies in the same table. Only a numeric code can take either form, so
 *  no lettered ticker that happens to end in HK can be caught by this; every other ticker is
 *  left exactly as the file wrote it, which is what resolveIssuer's aliases are for. */
function hkNormalised(code) {
  return code.replace(/^(\d{1,5})\s*HK$/, "HK$1");
}

/** What a holding is called on screen, where the export's own name is out of date.
 *
 *  The custodian files still say "Reed Elsevier PLC" for a company that has been RELX since
 *  2015. Renaming here rather than in the source keeps the exports untouched and survives
 *  every rebuild.
 *
 *  Keyed on the ticker, exact spelling first and then the stem. A stem key must be checked
 *  against the archive before it is added: AMS is Anglo American Platinum on the JSE and
 *  Amadeus in Madrid, so a stem is only safe where one company answers to it. REL is. */
const SECURITY_NAMES = {
  "REL": "RELX PLC",     // renamed from Reed Elsevier in 2015
  "PRX": "Prosus"        // the files disagree — "PROSUS" from one, "Prosus NV" from another
};

function displayName(h) {
  const raw = String(h.ticker == null ? "" : h.ticker).trim().toUpperCase();
  const stem = typeof normTicker === "function" ? normTicker(raw) : raw;
  return SECURITY_NAMES[raw] || SECURITY_NAMES[stem] || h.name || "";
}

/** True for the secondary leg of a dual listing — the one that keys under another code. */
function isSecondaryLeg(h) {
  return typeof resolveIssuer === "function" && !!resolveIssuer(h.ticker, h.name);
}

/** Cash, call accounts, money-market funds and fee accruals aren't "holdings" for a
 *  top-10 or a portfolio-changes list — they're the residual the portfolio sits in. */
/** Cash and the instruments the firm treats as cash.
 *
 *  Treasury bills and NCDs are cash management, not positions: they are bought to mature and
 *  replaced when they do, so a list of portfolio changes fills with them. One fund showed 63
 *  entries and exits over a year of which 47 were bills and NCDs rolling.
 *
 *  They cannot be caught by category, because the same instrument is filed under "Money
 *  Market" in one fund and "SA Fixed Income" in another — 44 bills and 71 NCDs sit under the
 *  latter. So the name decides. Real bonds are untouched by this: an R2032 is a position and
 *  still shows, unless "Equities only" is on. */
const CASH_CATEGORY = /cash|money market|\bMMA\b/i;
// The trade files name the same instruments by internal code — AYTB0014, AYNCD072 — where
// the holdings files spell them out ("Republic Of South Africa TB 7.576% 28012026"), so the
// codes need their own alternative: there is no word boundary inside AYTB to match on.
const CASH_INSTRUMENT = /\bTB\b|\bNCD\b|treasury bill|negotiable certificate|\bAY(TB|NCD)\d/i;

function isCashLike(h) {
  return CASH_CATEGORY.test(h.category || "") || CASH_INSTRUMENT.test(h.name || "");
}

/** Bonds and bills. A fund holding one R2032 line at 12.9% has it sitting above every share
 *  it owns, which is right for the fund and wrong for a slide about stock picking — hence
 *  the toggle rather than a fixed rule. The three source formats word this differently:
 *  "Bonds" from the custodian, "SA Fixed Income" from the flat CSV. */
function isBondLike(h) {
  return /bond|fixed income|treasury|gilt|\bbill\b/i.test(h.category || "");
}

/** Futures, options and the like are never a holding for these lists. A derivative's market
 *  value is its unrealised profit rather than its exposure, so a contract opened in the
 *  period arrives as an entry at 0.0000% and a contract rolled to the next quarter reads as
 *  one position closed and another opened — neither of which is a stock pick.
 *
 *  The exposure is not lost by dropping it here: active share still takes the notional from
 *  nominal x price and spreads it across the index, and the allocation still counts it as
 *  equity with the cash offset against it. Only the holdings lists ignore it.
 *
 *  Category catches the usual wording, and the contract name carries a dated code
 *  ("17SEP26 CTOP") for any format that files a derivative somewhere unexpected. */
const DERIVATIVE_CATEGORY = /derivativ|future|option|swap|forward/i;
const CONTRACT_NAME = /^\s*\d{1,2}[A-Z]{3}\d{2}\b/i;

function isDerivative(h) {
  return DERIVATIVE_CATEGORY.test(h.category || "") || CONTRACT_NAME.test(h.name || "");
}

/** The same judgement for a trade record, which carries no category — only the security
 *  description and the transaction wording, so both have to be read.
 *
 *  Matching a bare word against a security name is the risk here: "Futuregrowth" is a real
 *  manager whose money-market funds these portfolios hold, and /future/ would take its
 *  trades out with the contracts. Hence word boundaries, and hence SAFEX is absent — the
 *  SAFEX ZAR call account is cash, not a derivative.
 *
 *  Margin and variation calls are the cash leg of a futures position rather than a trade in
 *  anything, and the ledger format writes them as a description with no quantity.
 *
 *  "Forward" is read in the description but not in a security name: Forward Air and Forward
 *  Industries are both listed companies, and losing a real equity trade is the worse error
 *  of the two. An FX forward named as a security stays in the blotter, where it can be seen. */
const DERIVATIVE_NAME = /\bfutures?\b|\boptions?\b|\bswaps?\b|\b(ALSI|CTOP|DCAP|DTOP)\b/i;
const DERIVATIVE_DESC = /\bfutures?\b|\boptions?\b|\bswaps?\b|\bforwards?\b|margin|variation call/i;

function isDerivativeTrade(t) {
  return CONTRACT_NAME.test(t.security || "") || DERIVATIVE_NAME.test(t.security || "")
      || DERIVATIVE_DESC.test(t.type || "");
}

/** Whether a row in the blotter is a trade at all.
 *
 *  Most of what these reports contain is not. Across the three sources, 6,817 of 19,124
 *  rows move no position: expense adjustments, accruals, dividends, coupons, interest,
 *  revaluations and corporate actions. Apex is the extreme — 50 distinct transaction codes,
 *  of which only a third of rows are buys or sells, and its 2,312 EXADJ+ rows outnumber
 *  every purchase and sale in the file combined.
 *
 *  Matched on the verb rather than a list of codes, because the list is open-ended and each
 *  system spells it differently: Prescient says BUY, Apex says BUY, RBUY, CBUY, RBBUY and
 *  BUYIK for in specie, Curo says "Share purchase". A verb test picks up a variant nobody
 *  has seen yet; an enumeration would quietly drop it. FUT is in the list because opening
 *  and closing a future is a trade (Apex writes those OPLFUT and CLLFUT) — but MTM is not,
 *  being a daily revaluation rather than anything transacted.
 *
 *  A code carrying no verb is treated as not a trade, so anything genuinely new shows up as
 *  a fall in the count rather than as a row silently asserted to be a trade. */
const TRADE_VERB = /BUY|SELL|PURCH|\bSALE\b|FUT/i;

function isTradeRow(t) {
  // Bills and NCDs are cash management on the way in as much as on the way out. Their
  // maturities were already out, being no transaction at all, and leaving the purchases in
  // showed the buy while hiding the roll-off. The instrument decides, not the code: Curo
  // files an R2032 and an AYNCD under the same "Fixed Interest Purchase", so a code test
  // would take real bond trades with them.
  return TRADE_VERB.test(t.type || "") && !CASH_INSTRUMENT.test(t.security || "");
}

/** SA or global, by the same rule the allocation uses: the trading currency, falling back to
 *  what the category implies for the formats that carry no currency. Applies to bonds as
 *  much as shares, so "SA only" is the whole South African book. */
function holdingSide(h) {
  const ccy = typeof holdingCcy === "function"
    ? holdingCcy(h) : String(h.ccy || "").trim().toUpperCase();
  return ccy === "ZAR" ? "sa" : "global";
}

function holdingsByKey(fund, monthKey,
                       { excludeCash = true, excludeBonds = false, expandFunds = false,
                         region = "all" } = {}) {
  const map = new Map();

  function add(h, scale) {
    // tested here rather than in the walk: a fund wrapper carries its own currency, so
    // filtering before expansion would drop a USD-denominated fund and take its JSE
    // holdings with it. Leaves are what get judged.
    if (region !== "all" && holdingSide(h) !== region) return;
    const k = holdingKey(h);
    if (!k) return;
    const pct = (h.pct || 0) * scale, value = (h.value || 0) * scale;
    // a security can appear more than once — different classes, different accounts, or the
    // same share held directly and again inside a fund we looked through — so combine
    const prev = map.get(k);
    if (prev) {
      prev.pct += pct; prev.value += value;
      // the issuer's own line names the merged row, rather than whichever leg the file
      // happened to list first — "Ninety One Ltd", not "Ninety One Plc"
      if (isSecondaryLeg(prev) && !isSecondaryLeg(h)) {
        prev.name = displayName(h); prev.ticker = h.ticker; prev.ccy = h.ccy; prev.category = h.category;
      }
    }
    // the top ten and the changes list both read this map, so the name is settled once here
    else map.set(k, { ...h, name: displayName(h), pct, value });
  }

  function walk(holdings, scale, visited) {
    holdings.forEach(h => {
      if (isDerivative(h)) return;
      if (excludeCash && isCashLike(h)) return;
      if (excludeBonds && isBondLike(h)) return;
      // A holding in one of the firm's own funds is not a stock pick; looked through, its
      // shares join the list and merge with any held directly, which is what the fund
      // actually owns. resolveFundForHolding lives in lookthrough.js, loaded after this.
      if (expandFunds && typeof isFundHolding === "function" && isFundHolding(h)) {
        const target = resolveFundForHolding(h, listFundsWithHoldings());
        const sub = target && !visited.has(target) && getFundSnapshotAtOrBefore(target, monthKey, null);
        if (sub && (sub.holdings || []).length) {
          visited.add(target);
          walk(sub.holdings, scale * (h.pct || 0) / 100, visited);
          return;
        }
      }
      add(h, scale);
    });
  }

  walk(getHoldings(fund, monthKey), 1, new Set([fund]));
  return map;
}

/** Top N by current weight, with the comparison period's weight alongside. */
function computeTopHoldings(fund, currentMonth, priorMonth, n = 10, opts = {}) {
  const now = holdingsByKey(fund, currentMonth, opts);
  const before = holdingsByKey(fund, priorMonth, opts);
  return [...now.values()]
    .sort((a, b) => b.pct - a.pct)
    .slice(0, n)
    .map(h => {
      const prior = before.get(holdingKey(h));
      const priorPct = prior ? prior.pct : 0;
      return { name: h.name, ticker: h.ticker, current: h.pct, prior: priorPct, change: h.pct - priorPct };
    });
}

/** An all-capitals name, as opposed to one that merely contains capitals.
 *
 *  Four letters in a row, so PSG, BHP and FirstRand are not mistaken for shouting. */
function isShoutedName(s) {
  const str = String(s || "");
  return str === str.toUpperCase() && /[A-Z]{4,}/.test(str) ? 1 : 0;
}

/** The month a fund actually has, at or before the one asked for.
 *
 *  Funds do not all land on the same month -- a mandate whose file has not arrived yet, or
 *  one reported quarterly, sits behind the rest. Comparing them by month key alone would
 *  hand back an empty column for those and read as "holds nothing", so each column falls
 *  back to that fund's own most recent month and says which it used. */
function holdingsMonthAtOrBefore(fund, monthKey) {
  return listHoldingMonthsForFund(fund).find(m => m <= monthKey) || null;
}

/** Several funds at one date, as weights, against each other.
 *
 *  Weights and not values, deliberately. The global fund is reported in dollars and the
 *  rest in rand, so a column of values would be adding currencies down the page; a weight
 *  is the same question asked of every fund whatever it is denominated in.
 *
 *  `shared` is the part of the book every chosen fund holds in common -- the sum over
 *  holdings of the smallest weight any of them carries. For two funds that is the usual
 *  overlap figure; for more it is the floor they all clear, which is the honest reading of
 *  "how much of this is the same portfolio".
 */
function computeFundComparison(funds, monthKey, opts = {}) {
  const columns = funds.map(fund => {
    const month = holdingsMonthAtOrBefore(fund, monthKey);
    return { fund, month, map: month ? holdingsByKey(fund, month, opts) : new Map() };
  }).filter(c => c.map.size);

  if (columns.length < 2) return { columns, rows: [], shared: 0, totals: [] };

  const keys = new Set();
  columns.forEach(c => c.map.forEach((_, k) => keys.add(k)));

  const rows = [...keys].map(key => {
    // held is kept apart from a zero weight: a fund that does not own the share at all and
    // one that owns a sliver rounding to 0.0% are different answers, and the table says so
    const cells = columns.map(c => {
      const h = c.map.get(key);
      return { held: !!h, pct: h ? h.pct : 0, name: h ? h.name : null };
    });
    // Which spelling names the row, where the files disagree. One export shouts
    // (BRITISH AMERICAN TOBACCO PLC), another does not, and they are the same company --
    // so the quieter spelling wins, and the biggest holder's only decides between two of
    // the same kind. Picking purely by weight meant the label changed with the month and
    // with which funds happened to be on screen; this does not. Only a spelling some file
    // actually produced is ever shown, so PSG and BHP are never title-cased into nonsense.
    const best = cells.filter(c => c.held)
      .sort((a, b) => (isShoutedName(a.name) - isShoutedName(b.name)) || (b.pct - a.pct))[0];
    const pcts = cells.map(c => c.pct);
    return {
      key,
      name: (best && best.name) || key,
      cells,
      held: cells.filter(c => c.held).length,
      max: Math.max(...pcts),
      spread: Math.max(...pcts) - Math.min(...pcts)
    };
  });

  const shared = rows.reduce((s, r) => s + Math.min(...r.cells.map(c => c.pct)), 0);
  const totals = columns.map((_, i) => rows.reduce((s, r) => s + r.cells[i].pct, 0));
  return { columns, rows, shared, totals };
}

/** Positions opened since the comparison period, and those closed out of it.
 *  minPct of 0 returns everything, including moves that round to 0.0%. */
function computePortfolioChanges(fund, currentMonth, priorMonth, minPct = 0, opts = {}) {
  const now = holdingsByKey(fund, currentMonth, opts);
  const before = holdingsByKey(fund, priorMonth, opts);

  const entries = [...now.values()]
    .filter(h => !before.has(holdingKey(h)) && h.pct >= minPct)
    .map(h => ({ name: h.name, ticker: h.ticker, change: h.pct }))
    .sort((a, b) => b.change - a.change);

  const exits = [...before.values()]
    .filter(h => !now.has(holdingKey(h)) && h.pct >= minPct)
    .map(h => ({ name: h.name, ticker: h.ticker, change: -h.pct }))
    .sort((a, b) => a.change - b.change);

  return { entries, exits };
}

/* ---------- trading activity ---------- */

function listTradeMonths() {
  return Object.keys(historyStore.trades || {}).sort();
}

/** [{ month, label, byClass }] oldest first, for the chart and table. */
function listTradeActivity() {
  return listTradeMonths().map(month => ({
    month,
    label: monthLabelFromKey(month),
    byClass: (historyStore.trades[month] || {}).byClass || {}
  }));
}

function tradeValue(month, assetClass, action) {
  const byClass = (historyStore.trades[month] || {}).byClass || {};
  return ((byClass[assetClass] || {})[action] || {}).value || 0;
}

/** Every asset class present across the loaded trade months. */
function listTradeAssetClasses() {
  const seen = new Set();
  Object.values(historyStore.trades || {}).forEach(entry => {
    Object.keys(entry.byClass || {}).forEach(c => seen.add(c));
  });
  return [...seen];
}
