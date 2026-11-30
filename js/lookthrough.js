/* Asset allocation look-through.
 *
 * A listed allocation says where a share is *quoted*. Aylett presents where the underlying
 * revenue is *earned*: a JSE-listed counter that earns most of its money offshore is not
 * really SA exposure. So each equity position is split by that company's SA-derived revenue
 * percentage — SA Inc gets `weight x saInc`, and the remainder goes offshore, landing in
 * "Offshore Equity" for a share held offshore or "Quasi-Offshore" for an SA-listed one.
 *
 * The revenue percentages are firm research (the "SA Income Categories" tab of the analyst
 * workbook). They are loaded in the browser like every other file here — never committed.
 *
 * Holdings in the firm's own funds are expanded into that fund's own positions, recursively,
 * so a feeder fund holding the Global Equity Fund resolves all the way down to the shares. */
"use strict";

const SAINC_STORAGE_KEY = "aum-dashboard-sa-income-v1";
const SAINC_SHEET_HINT = "sa income";

/* Cash and fixed income are taken from the snapshot's own segments rather than from the
 * position rows — the segments already carry the SA/global split the custodian applied. */
const SEGMENT_TO_BUCKET = {
  "SA Cash": "SA Cash",
  "Global Cash": "Offshore Cash",
  "SA Fixed Income": "SA Fixed Income",
  "Global Fixed Income": "Offshore Fixed Income"
};
const FUND_CATEGORY = /collective investment|unit trust|fund of fund/i;

/** Cash and fixed income are taken from the segments, so the position rows behind them must
 *  be skipped or they land in the total twice. The three source formats word these categories
 *  quite differently — "Cash" and "Bonds" from the custodian HTML, "SA Fixed Income" from the
 *  flat CSV, "Domestic (South African rand MMA)" from the IPD extract — so matching only one
 *  format's wording double-counts every fund on the others. */
const NON_EQUITY_CATEGORY = /cash|bond|money market|fixed income|\bMMA\b|deposit|liquidity/i;

function isNonEquityHolding(h) {
  const c = h.category || "";
  return NON_EQUITY_CATEGORY.test(c) || Object.prototype.hasOwnProperty.call(SEGMENT_TO_BUCKET, c);
}

/** Cash as against fixed income, for listing what a cash figure is made of. Decided on the
 *  category alone: a bill filed under Money Market is cash and its value sits in the cash
 *  segment, while the same bill filed under SA Fixed Income is not and does not. The
 *  instrument test that portfolio changes uses would disagree with the segment it has to
 *  add up to. */
const CASH_ONLY_CATEGORY = /cash|money market|\bMMA\b|deposit|liquidity|call/i;

function isCashCategory(h) {
  const c = h.category || "";
  return CASH_ONLY_CATEGORY.test(c) && !/bond|fixed income/i.test(c);
}

/** The categories whose name is itself the custodian's local/foreign call.
 *
 *  The IPD extracts carry no currency column at all, and SA/offshore is decided on currency,
 *  so every position in them defaulted to offshore — a fund of JSE blue chips reported as
 *  91% offshore equity while its own custodian called it 91% JSE-listed. Matching the
 *  category is what answers that, in holdingCcy below. */
const SA_CATEGORY = /^(jse|sa\b|domestic|local)/i;

/** Bloomberg exchange codes, narrowed to the exchanges this book has actually traded on.
 *
 *  Narrow on purpose. A general two-letter table reads Hudaco (HDC) as Danish, Stor-Age
 *  (SSS) as Swedish and Bid Corp (BID) as Irish -- 882 wrong answers across the saved
 *  history. Every one of those is a JSE share answered by its category long before a ticker
 *  is consulted, so none would in fact have been asked; but the next odd three-letter code
 *  may not be, and a map that cannot be wrong is better than one that merely happens not to
 *  be. Add a code here when a fund first holds something on that exchange. */
const EXCHANGE_CCY = {
  SJ: "ZAR",
  LN: "GBP",
  US: "USD", UN: "USD", UQ: "USD",
  HK: "HKD",
  FP: "EUR", NA: "EUR", SM: "EUR", GY: "EUR", IM: "EUR",
  AU: "AUD",
  SW: "CHF",
  CN: "CAD"
};

/** The currency a ticker's own spelling implies, or "".
 *
 *  Two forms occur and both are read: `DGE LN` as Bloomberg writes it, and `DGELN` run
 *  together as the IPD exports do, numeric Hong Kong codes (`700HK`) included. Nothing
 *  shorter than four characters is considered, because a bare JSE code cannot carry a
 *  suffix and ANH is not a listing in the Netherlands. */
function ccyFromTicker(ticker) {
  const s = String(ticker == null ? "" : ticker).trim().toUpperCase();
  if (s.length < 4) return "";
  const m = s.match(/^(.+?)\s([A-Z]{2})$/) || s.match(/^(.+?)([A-Z]{2})$/);
  return (m && EXCHANGE_CCY[m[2]]) || "";
}

/* The same company's currency from elsewhere in the saved history.
 *
 *  Some exports write an identifier no rule can read -- Becle arrives as the ISIN body
 *  MX01CU010 -- while another fund's file holds the same company with its currency stated.
 *  The company name is then the only thing the two have in common, which is exactly the
 *  position the sector lookup is in, so this uses that lookup's own normaliser and its own
 *  discipline: exact on the normalised name, never fuzzy, and a name that means two
 *  currencies anywhere in the history is dropped rather than guessed.
 *
 *  Built once per loaded history. The cache is keyed on the periods object itself and on
 *  how many periods it holds, so a reload or an import rebuilds it; a stale map could only
 *  ever fail to answer, never answer differently, since a company's trading currency does
 *  not change under it. */
let ccyByName = null, ccyByNameFrom = null, ccyByNameCount = -1;

function buildCcyByName(periods) {
  const seen = new Map();          // nameKey -> currency, or null once it has disagreed
  Object.values(periods || {}).forEach(snap => {
    (snap.holdings || []).forEach(h => {
      const ccy = String((h && h.ccy) || "").trim().toUpperCase();
      if (!ccy) return;
      const k = gicsNameKey(h.name);
      if (!k) return;
      if (!seen.has(k)) seen.set(k, ccy);
      else if (seen.get(k) !== ccy) seen.set(k, null);
    });
  });
  return seen;
}

function ccyFromKnownName(name) {
  const periods = (typeof historyStore !== "undefined" && historyStore.periods) || {};
  const count = Object.keys(periods).length;
  if (ccyByNameFrom !== periods || ccyByNameCount !== count) {
    ccyByNameFrom = periods;
    ccyByNameCount = count;
    ccyByName = buildCcyByName(periods);
  }
  const k = gicsNameKey(name);
  return (k && ccyByName.get(k)) || "";
}

/** A holding's trading currency, falling back to what its category already implies.
 *
 *  The IPD extracts carry no currency column at all, and SA/offshore is decided on currency,
 *  so every position in them defaulted to offshore — a fund of JSE blue chips reported as
 *  91% offshore equity while its own custodian called it 91% JSE-listed. The category is the
 *  custodian's own local/foreign call, so it answers the question when the currency cannot.
 *
 *  A foreign category used to yield nothing, which was honest but not the end of it: it says
 *  offshore without saying which currency, and 371 global-listed lines across the four IPD
 *  funds landed in "Unknown" on the Exposure tab — 18.4% of Momentum, which then read 73.4%
 *  rand on a book about a fifth of which trades offshore. The ticker and, failing that, the
 *  same company's currency elsewhere in the history answer 320 of them, with no disagreement
 *  against any of the 14,827 lines that state their own currency. What neither answers still
 *  yields "", because saying nothing is the only honest alternative to knowing. */
/** The positions in one fund-month that nothing could give a currency.
 *
 *  Walks the same way computeBreakdown does, in-house funds included where the caller is
 *  looking through them, so the list matches the weight the Unknown row actually shows
 *  rather than a plausible neighbour of it. */
function unknownCcyPositions(fund, monthKey, expandFunds) {
  const out = new Map();
  const fundsWithHoldings = listFundsWithHoldings();

  (function walk(name, month, scale, visited) {
    const snap = getFundSnapshotAtOrBefore(name, month, null);
    if (!snap || !snap.total) return false;
    const stamp = `${name}|${snap.period}`;
    if (visited.has(stamp)) return false;
    visited.add(stamp);
    (snap.holdings || []).forEach(h => {
      const w = scale * (h.pct || 0);
      if (!w) return;
      if (isFundHolding(h) && expandFunds) {
        const target = resolveFundForHolding(h, fundsWithHoldings);
        if (target && walk(target, month, scale * (h.pct || 0) / 100, visited)) return;
      }
      if (isNonEquityHolding(h) || holdingCcy(h)) return;
      const k = rawTicker(h.ticker) || h.name;
      const prev = out.get(k);
      if (prev) prev.weight += w;
      else out.set(k, { name: displayName(h), ticker: h.ticker, weight: w });
    });
    return true;
  })(fund, monthKey, 1, new Set());

  return [...out.values()].filter(u => Math.abs(u.weight) > 0.005)
    .sort((a, b) => b.weight - a.weight);
}

function holdingCcy(h) {
  const ccy = String((h && h.ccy) || "").trim().toUpperCase();
  if (ccy) return ccy;
  if (SA_CATEGORY.test((h && h.category) || "")) return "ZAR";
  return ccyFromTicker(h && h.ticker) || ccyFromKnownName(h && h.name) || "";
}

const LOOKTHROUGH_BUCKETS = [
  "SA Inc", "Quasi-Offshore", "Offshore Equity",
  "SA Cash", "Offshore Cash", "SA Fixed Income", "Offshore Fixed Income"
];
const LISTED_BUCKETS = [
  "SA Equity", "Offshore Equity", "SA Property", "Offshore Property",
  "SA Cash", "Offshore Cash", "SA Fixed Income", "Offshore Fixed Income"
];

/** Listed property, shown on the listed bar as its own slice rather than inside equity.
 *
 *  No file we receive marks it: Stor-age arrives as "Equities" from the custodian and
 *  "JSE-listed Equity" from the flat CSV, so the call is made here from the name. It is the
 *  only property holding in the archive, which is why a pattern is enough — if the firm ever
 *  buys a REIT whose name says neither (Redefine, NEPI Rockcastle), add it to PROPERTY_NAMES
 *  rather than widening the pattern and catching an operating company by accident.
 *
 *  This splits the listed bar only. On the look-through bar a REIT still divides by its SA
 *  revenue share like any other share, because the question that bar answers is where the
 *  earnings come from, not what the instrument is. */
const PROPERTY_PATTERN = /\bREITS?\b|propert/i;
const PROPERTY_NAMES = [];   // exact names or tickers the pattern cannot see

function isProperty(h) {
  const name = h.name || "", ticker = rawTicker(h.ticker) || "";
  if (PROPERTY_NAMES.some(p => p.toUpperCase() === name.toUpperCase() ||
                               p.toUpperCase() === ticker.toUpperCase())) return true;
  return PROPERTY_PATTERN.test(name);
}
/** How the buckets are presented, as distinct from how they are computed.
 *
 *  The engine keeps Quasi-Offshore apart from Offshore Equity, because the difference — the
 *  offshore earnings of a JSE-listed company versus a share listed offshore — is the whole
 *  point of the revenue research, and the per-position table still shows it. The deck adds
 *  them together and calls the result Global Equity, so that is what the charts show.
 *  "Offshore" reads as "Global" throughout, matching the rest of the house wording. */
const BUCKET_DISPLAY = {
  "Quasi-Offshore": "Global Equity",
  "Offshore Equity": "Global Equity",
  "Offshore Cash": "Global Cash",
  "Offshore Fixed Income": "Global Fixed Income"
};

/** The listed side is the custodian's own numbers, so it carries the custodian's own names.
 *  It read "SA Equity" while the allocation pie and the period comparison — the same figures
 *  from the same segments — read "JSE-listed Equity", which made a row that ties exactly look
 *  like a row that does not. */
const LISTED_DISPLAY = {
  "SA Equity": "JSE-listed Equity",
  "Offshore Equity": "Global-listed Equity",
  "SA Property": "JSE-listed Property",
  "Offshore Property": "Global-listed Property",
  "Offshore Cash": "Global Cash",
  "Offshore Fixed Income": "Global Fixed Income"
};

/** Stacking and row order across both views — SA-linked first, so the equity block a bar
 *  starts with is the one it splits into on the other bar. */
const ALLOCATION_ORDER = [
  "JSE-listed Equity", "SA Inc", "Global Equity", "Global-listed Equity",
  "JSE-listed Property", "Global-listed Property",
  "SA Cash", "Global Cash", "SA Fixed Income", "Global Fixed Income"
];

/** Computed buckets folded into the names and groupings the deck uses. Pass LISTED_DISPLAY
 *  for the custodian side, which keeps the custodian's own wording. */
function displayBuckets(buckets, map = BUCKET_DISPLAY) {
  const out = {};
  Object.entries(buckets || {}).forEach(([k, v]) => {
    const key = map[k] || k;
    out[key] = (out[key] || 0) + v;
  });
  return out;
}

/** The eleven GICS sectors. No holdings file we receive carries GICS — the IPD extracts
 *  carry ICB ("Basic Materials", "Travel and Leisure"), which is a different scheme, and the
 *  custodian HTML exports carry no sector at all. So the mapping is the firm's own: a Sector
 *  column on the research tab if there is one, otherwise set per holding here. */
const GICS_SECTORS = [
  "Energy", "Materials", "Industrials", "Consumer Discretionary", "Consumer Staples",
  "Health Care", "Financials", "Information Technology", "Communication Services",
  "Utilities", "Real Estate"
];

/* ---------- the SA-revenue map ---------- */

function loadSaIncStore() {
  const empty = { source: {}, manual: {}, funds: {}, listing: {}, sector: {}, sectorSource: {},
                  gicsSource: {}, gicsNames: {}, gicsCanonical: {}, gicsFileName: "", gicsLoadedAt: null,
                  fileName: "", sheetName: "", loadedAt: null };
  try {
    const raw = localStorage.getItem(SAINC_STORAGE_KEY);
    if (!raw) return empty;
    return { ...empty, ...JSON.parse(raw) };
  } catch (e) {
    console.error("Could not read the saved SA income map", e);
    return empty;
  }
}

let saIncStore = loadSaIncStore();

function persistSaIncStore() {
  try {
    localStorage.setItem(SAINC_STORAGE_KEY, JSON.stringify(saIncStore));
        // and centrally, so a second machine signs in rather than re-uploading
    if (typeof cloudSaveState === "function") cloudSaveState("sa_income", saIncStore);
    return true;
  } catch (e) {
    console.error("Could not save the SA income map locally", e);
    return false;
  }
}

/** Bloomberg-style tickers carry an exchange suffix ("BATS LN", "700 HK") and JSE class
 *  suffixes ("PGAGEFB3"); the research tab keys on the bare code. Stripping them is only ever
 *  a *fallback* — see lookupSaInc — because some dual listings ("N91" vs "N91 LN") are
 *  deliberately held apart and must not be collapsed into one another. */
function normTicker(t) {
  let s = String(t == null ? "" : t).trim().toUpperCase().replace(/\*/g, "");
  const m = s.match(/^(\S+)\s+([A-Z]{2})$/);
  if (m) s = m[2] === "HK" ? "HK" + m[1] : m[1];
  // Hong Kong codes arrive both spaced ("700 HK") and run together ("700HK") depending on the
  // export, and the tab keys them as "HK700". Only a numeric code can take this form, so the
  // test cannot catch a lettered ticker that merely ends in HK.
  s = s.replace(/^(\d{1,5})HK$/, "HK$1");
  return s.replace(/(B\d|A\d)$/, "");
}

function rawTicker(t) {
  return String(t == null ? "" : t).trim().toUpperCase().replace(/\*/g, "");
}

/** Returns { pct, origin } where pct is a fraction 0..1 and origin is one of
 *  "manual" (set by hand here), "source" (from the research file), "blank" (listed in the
 *  research file but with no value yet) or null (not in the file at all). */
function lookupSaInc(ticker, name) {
  const keys = saIncCandidates(ticker, name);
  for (const k of keys) {
    if (k && Object.prototype.hasOwnProperty.call(saIncStore.manual, k)) {
      return { pct: saIncStore.manual[k], origin: "manual" };
    }
  }
  for (const k of keys) {
    if (k && Object.prototype.hasOwnProperty.call(saIncStore.source, k)) {
      const v = saIncStore.source[k];
      return typeof v === "number" ? { pct: v, origin: "source" } : { pct: 0, origin: "blank" };
    }
  }
  return { pct: 0, origin: null };
}

function setManualSaInc(ticker, pct) {
  const k = rawTicker(ticker);
  if (!k) return;
  saIncStore.manual[k] = Math.max(0, Math.min(1, pct));
  persistSaIncStore();
}

function clearManualSaInc(ticker) {
  delete saIncStore.manual[rawTicker(ticker)];
  persistSaIncStore();
}

/** Where a position counts as *listed*, which decides where its non-SA revenue lands.
 *
 *  The default is the trading currency, and that is not a guess: for every fund checked it
 *  reproduces the custodian's own JSE-listed/Global-listed split to the third decimal. But a
 *  few lines are held as SA exposure despite quoting offshore — an ADR like BUD UN, or the
 *  offshore leg of a dual listing — which is what the exceptions list in the sample workbook
 *  is for. Those are a house call, so they are set here by hand and kept. */
function lookupListing(ticker, ccy) {
  const override = saIncStore.listing[rawTicker(ticker)];
  if (override === "SA" || override === "Offshore") return { listing: override, overridden: true };
  return { listing: String(ccy || "").trim().toUpperCase() === "ZAR" ? "SA" : "Offshore", overridden: false };
}

function setListingOverride(ticker, listing) {
  const k = rawTicker(ticker);
  if (!k) return;
  if (listing === "SA" || listing === "Offshore") saIncStore.listing[k] = listing;
  else delete saIncStore.listing[k];
  persistSaIncStore();
}

/** Sector for a ticker: what you set here first, then a Sector column off the research tab. */
/** Sector for a holding. The name is optional and is tried only once every identifier has
 *  failed: some exports carry an ISIN the GICS workbook does not, and the company name is
 *  then the only thing the two have in common. Exact match on a normalised name, never
 *  fuzzy — a near-miss here puts a company in the wrong sector on a client slide. */
function gicsNameKey(name) {
  return String(name == null ? "" : name).toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function lookupSector(ticker, name) {
  const keys = [rawTicker(ticker), normTicker(ticker)];
  for (const k of keys) if (k && saIncStore.sector[k]) return { sector: saIncStore.sector[k], origin: "manual" };
  for (const k of keys) if (k && (saIncStore.gicsSource || {})[k]) return { sector: saIncStore.gicsSource[k], origin: "gics" };
  for (const k of keys) if (k && saIncStore.sectorSource[k]) return { sector: saIncStore.sectorSource[k], origin: "source" };
  const n = gicsNameKey(name);
  if (n && (saIncStore.gicsNames || {})[n]) return { sector: saIncStore.gicsNames[n], origin: "gics-name" };
  return { sector: null, origin: null };
}

function setManualSector(ticker, sector) {
  const k = rawTicker(ticker);
  if (!k) return;
  if (sector) saIncStore.sector[k] = sector; else delete saIncStore.sector[k];
  persistSaIncStore();
}

function setFundLookThrough(ticker, fundName) {
  const k = rawTicker(ticker);
  if (!k) return;
  if (fundName) saIncStore.funds[k] = fundName; else delete saIncStore.funds[k];
  persistSaIncStore();
}

function saIncCounts() {
  const src = Object.values(saIncStore.source);
  return {
    tickers: src.length,
    valued: src.filter(v => typeof v === "number").length,
    manual: Object.keys(saIncStore.manual).length,
    listing: Object.keys(saIncStore.listing).length
  };
}

/** Reads the "SA Income Categories" tab: a Ticker column and a "% SA Inc" column. */
async function importSaIncFromFile(file) {
  const wb = XLSX.read(await file.arrayBuffer(), { type: "array" });
  const sheet = wb.SheetNames.find(n => n.toLowerCase().includes(SAINC_SHEET_HINT)) || wb.SheetNames[0];
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[sheet], { header: 1, defval: null });
  if (!rows.length) throw new Error("that sheet is empty");

  const header = (rows[0] || []).map(h => String(h == null ? "" : h).toLowerCase().replace(/[^a-z0-9]/g, ""));
  const tickerCol = header.findIndex(h => h.includes("ticker") || h === "code" || h === "share");
  const pctCol = header.findIndex(h => h.includes("sainc") || h.includes("sarevenue") || h.includes("sa"));
  // optional: add a Sector column to the same tab and the sector split fills itself in
  const sectorCol = header.findIndex(h => h.includes("sector") || h.includes("gics"));
  if (tickerCol < 0 || pctCol < 0) {
    throw new Error(`could not find a ticker and a "% SA Inc" column on the "${sheet}" tab`);
  }

  const source = {};
  const sectorSource = {};
  const suspicious = [];
  const blankAsZero = [];
  rows.slice(1).forEach(r => {
    const key = rawTicker(r[tickerCol]);
    if (!key) return;
    if (sectorCol >= 0 && r[sectorCol]) {
      const s = String(r[sectorCol]).trim();
      // accept any spelling the sheet uses, but snap to a GICS name where it matches
      sectorSource[key] = GICS_SECTORS.find(g => g.toLowerCase() === s.toLowerCase()) || s;
    }
    const v = r[pctCol];
    if (typeof v === "number") {
      // the tab holds fractions (0.9 = 90% SA-derived); anything above 1 is a data-entry slip
      // and would overstate SA exposure many times over, so it is flagged, not silently used
      if (v > 1) { suspicious.push({ ticker: key, value: v }); return; }
      source[key] = v;
    } else {
      // Megan's ruling, 2026-10-26: a blank cell means 0% SA revenue, not "not yet looked at".
      // Every blank on the tab is an offshore name where nil SA revenue is the right answer,
      // so they count as researched rather than showing as gaps. The figures do not move -
      // an unresearched holding already contributed 0% - but the coverage reading becomes
      // honest instead of understating what the tab actually covers.
      source[key] = 0;
      blankAsZero.push(key);
    }
  });

  saIncStore.source = source;
  saIncStore.sectorSource = sectorSource;
  saIncStore.fileName = file.name;
  saIncStore.sheetName = sheet;
  saIncStore.loadedAt = new Date().toISOString();
  persistSaIncStore();
  return { ...saIncCounts(), sheet, suspicious, blankAsZero,
           sectors: Object.keys(sectorSource).length };
}

function clearSaIncSource() {
  saIncStore.source = {};
  saIncStore.fileName = "";
  saIncStore.loadedAt = null;
  persistSaIncStore();
}

/* ---------- looking a fund holding through to its own positions ---------- */

/** The fund in saved history that a "Collective Investment Schemes" row refers to, or null.
 *  A manual mapping wins; otherwise the holding name is matched against the fund names we
 *  hold, longest first, so "Aylett Global Equity Fund B3" resolves past the class suffix. */
function resolveFundForHolding(h, funds) {
  const manual = saIncStore.funds[rawTicker(h.ticker)];
  if (manual) return manual;
  // the ticker is the reliable identifier — names are abbreviated differently per source
  const byTicker = fundFromTicker(h.ticker);
  if (byTicker) return byTicker;
  const name = String(h.name || "").trim().toLowerCase();
  if (!name) return null;
  const exact = funds.find(f => f.toLowerCase() === name);
  if (exact) return exact;
  const starts = funds.filter(f => name.startsWith(f.toLowerCase()));
  if (starts.length) return starts.sort((a, b) => b.length - a.length)[0];
  return null;
}

/** Tickers by which the firm's own funds appear inside other funds' holdings.
 *
 *  The category alone does not find them. Only the custodian HTML files these as "Collective
 *  Investment Schemes"; the IPD extract puts the same holding under "Foreign (non-South
 *  African rand MMA)" and the flat CSV under "Global-listed Equity", so a category test
 *  misses both and the look-through quietly does nothing — one of them an 11% position.
 *  Names do not rescue it either: one file writes "AYLETT GBL EQY FD-BUSDACC".
 *
 *  The share class suffix varies (A2, B3, B, BID), so these match on the stem. */
const IN_HOUSE_FUND_TICKERS = [
  [/^PGAGEF/i, "Aylett Global Equity Fund"],
  [/^AGFF/i, "Aylett Global EQ Prescient FF"]
];

/** The in-house fund a ticker names, if that fund is one we actually hold holdings for. */
function fundFromTicker(ticker) {
  const t = rawTicker(ticker);
  if (!t) return null;
  const hit = IN_HOUSE_FUND_TICKERS.find(([re]) => re.test(t));
  if (!hit) return null;
  return listFundsWithHoldings().includes(hit[1]) ? hit[1] : null;
}

function isFundHolding(h) {
  return FUND_CATEGORY.test(h.category || "") || !!fundFromTicker(h.ticker);
}

function emptyBuckets(keys) {
  const o = {};
  keys.forEach(k => { o[k] = 0; });
  return o;
}

/** The listed allocation exactly as the custodian classified it — the reported starting point,
 *  before any of the firm's own revenue research or listing calls are applied. */
function computeCustodianAllocation(fund, monthKey) {
  const snap = historyStore.periods[`${fund}|${monthKey}`];
  const buckets = emptyBuckets(LISTED_BUCKETS);
  if (!snap || !snap.total) return buckets;
  const map = { ...SEGMENT_TO_BUCKET, "JSE-listed Equity": "SA Equity", "Global-listed Equity": "Offshore Equity" };
  (snap.segments || []).forEach(s => {
    const bucket = map[s.category];
    if (bucket) buckets[bucket] += (s.value / snap.total) * 100;
  });
  return buckets;
}

/** The month a fund actually has, at or before the one asked for.
 *
 *  No age limit, matching computeLookThrough's own walk -- a fund that stopped reporting in
 *  March still has a March allocation, and refusing to show it would leave a blank column
 *  where the honest answer is "March". How far behind it is, is the caller's to say. */
function allocationMonthAtOrBefore(fund, monthKey) {
  const snap = getFundSnapshotAtOrBefore(fund, monthKey, null);
  return snap ? snap.period : null;
}

/** Several funds' allocation at one date, both bases, ready to stack.
 *
 *  These mandates are run against one house view, so the question the book raises is not
 *  what each fund holds but how differently the same view has been expressed -- which is a
 *  comparison of weights, not of values, and so of bars rather than of pies.
 *
 *  Both bases come back on every column because they cost nothing extra: computeLookThrough
 *  builds `listed` from the same walk as `buckets`, so the two sides of a column see exactly
 *  the same positions and the only thing that differs between them is the revenue split.
 *  Reading the custodian's segments separately for the reported side would reintroduce the
 *  disagreement the allocation card already had to fix once.
 *
 *  A fund with nothing saved at or before the date is dropped rather than drawn empty; the
 *  caller is told which, so a comparison of three funds is never silently shown as two. */
function computeAllocationComparison(funds, monthKey, { expandFunds = true } = {}) {
  const columns = (funds || []).map(fund => {
    const month = allocationMonthAtOrBefore(fund, monthKey);
    if (!month) return null;
    const lt = computeLookThrough(fund, month, { expandFunds });
    if (!lt) return null;
    return {
      fund,
      month,
      lookthrough: displayBuckets(lt.buckets),
      listed: displayBuckets(lt.listed, LISTED_DISPLAY),
      coverage: lt.coverage,
      expanded: lt.expanded || [],
      unresolvedFunds: lt.unresolvedFunds || []
    };
  }).filter(Boolean);

  const dropped = (funds || []).filter(f => !columns.some(c => c.fund === f));
  return { columns, dropped };
}

/** One basis of a comparison as rows, widest disagreement first.
 *
 *  A bucket every fund leaves empty is left out entirely rather than drawn as a row of
 *  dashes. The noise floor is a magnitude, not a value: an overdrawn cash balance is a real
 *  negative weight and belongs in the table even though the bar cannot draw it. */
function allocationComparisonRows(columns, basis) {
  const side = basis === "listed" ? "listed" : "lookthrough";
  return ALLOCATION_ORDER
    .filter(b => columns.some(c => Math.abs(c[side][b] || 0) > 0.005))
    .map(b => {
      const vals = columns.map(c => c[side][b] || 0);
      return {
        bucket: b,
        vals,
        spread: Math.max(...vals) - Math.min(...vals)
      };
    });
}

/** The sector row that is not a sector: cash and bonds, which have none. */
const SECTOR_NON_EQUITY = "Cash & Fixed Income";
/** The currency cut keeps these two apart, because calling a bond cash had Balanced
 *  reporting 31.5% cash against the 13.3% it actually holds. */
const CCY_CASH = "Cash";
const CCY_BONDS = "Fixed Income";
/** The row that is not a position: NAV the fund's own export never itemised. */
const EXPOSURE_UNITEMISED = "Not itemised in the export";
/** Rows that are not exposure to anything, so `equityOnly` drops them and re-bases. */
const EXPOSURE_NON_EQUITY = [SECTOR_NON_EQUITY, CCY_CASH, CCY_BONDS, EXPOSURE_UNITEMISED];

/** Several funds' exposure at one date, by GICS sector or by trading currency.
 *
 *  `by` is passed through to computeBreakdown, so each column is the same walk the
 *  single-fund card makes -- but the currency cut needs the card's own presentation on top
 *  of it, and that is done here so both cards get it from one place:
 *
 *    the engine returns each currency's WHOLE exposure, cash included, so a rand row would
 *    carry the rand cash as well as the rand equity. The card instead shows cash and fixed
 *    income whole, in rows of their own, and nets each currency down to its equity. Four
 *    parts -- cash, bonds, the unitemised remainder and the equity by currency -- that add
 *    to exactly 100.
 *
 *  `equityOnly` re-bases each column on its own equity book. It is the only way a balanced
 *  fund and an equity fund can be compared at all: Balanced is about a third cash and fixed
 *  income, and as a share of NAV that flattens everything it holds against an equity fund's.
 *  The unitemised remainder is dropped from that base rather than re-based -- nobody knows
 *  whether it is equity, and assuming it is would invent the figure the row exists to flag.
 */
function computeExposureComparison(funds, monthKey,
                                   { by = "sector", expandFunds = true, equityOnly = false } = {}) {
  const columns = (funds || []).map(fund => {
    const month = allocationMonthAtOrBefore(fund, monthKey);
    if (!month) return null;
    const bd = computeBreakdown(fund, month, { by, expandFunds });
    if (!bd || !bd.rows.length) return null;

    // What the walk never saw. Three funds report a cash total their export does not
    // itemise, so these rows stop short of NAV.
    const unitemised = 100 - bd.total;
    const weights = {};

    if (by === "ccy") {
      const cashBy = bd.cashByKey || {}, bondBy = bd.bondByKey || {};
      bd.rows.forEach(r => {
        // the equity in this currency, with the cash and bonds held in it taken out --
        // they are reported whole, below, so leaving them here would count them twice
        const equity = r.weight - (cashBy[r.key] || 0) - (bondBy[r.key] || 0);
        if (Math.abs(equity) > 0.005) weights[r.key] = (weights[r.key] || 0) + equity;
      });
      if (Math.abs(bd.cash || 0) > 0.005) weights[CCY_CASH] = bd.cash;
      if (Math.abs(bd.bonds || 0) > 0.005) weights[CCY_BONDS] = bd.bonds;
    } else {
      bd.rows.forEach(r => { weights[r.key] = (weights[r.key] || 0) + r.weight; });
    }

    if (equityOnly) {
      // "Not classified" stays: those are equity positions whose sector is not known, which
      // is a different thing from not being equity.
      EXPOSURE_NON_EQUITY.forEach(k => { delete weights[k]; });
      const base = Object.values(weights).reduce((s, v) => s + v, 0);
      if (!base) return null;
      Object.keys(weights).forEach(k => { weights[k] = (weights[k] / base) * 100; });
      return { fund, month, weights, base, unitemised,
               unclassified: bd.unclassified, nav: false };
    }

    if (unitemised > 0.05) weights[EXPOSURE_UNITEMISED] = unitemised;
    return { fund, month, weights, base: 100, unitemised,
             unclassified: bd.unclassified, nav: true };
  }).filter(Boolean);

  const dropped = (funds || []).filter(f => !columns.some(c => c.fund === f));
  return { columns, dropped };
}

/** An exposure comparison as rows, widest disagreement first.
 *
 *  Cash and the unitemised remainder sort with everything else rather than being pinned to
 *  the top as they are on the single-fund card. There, cash leads because the card is
 *  describing one fund from the outside in. Here the question is where two funds part, and
 *  where they differ by thirty points of cash that IS the headline -- while where they do
 *  not, pinning it above a sector they differ on by fifteen would be choosing the tidier
 *  answer over the true one. They keep their own muted colours, so they still read as
 *  not-a-sector and not-a-currency. */
function exposureComparisonRows(columns) {
  const keys = new Set();
  columns.forEach(c => Object.keys(c.weights).forEach(k => keys.add(k)));
  return [...keys]
    .map(key => {
      const vals = columns.map(c => c.weights[key] || 0);
      return { key, vals, spread: Math.max(...vals) - Math.min(...vals) };
    })
    .filter(r => r.vals.some(v => Math.abs(v) > 0.005))
    .sort((a, b) => b.spread - a.spread);
}

/** Look-through allocation for one fund and month, as percentages of that fund.
 *
 *  Returns { buckets, positions, expanded, unresolvedFunds, coverage }. `positions` is every
 *  equity line after expansion, carrying the two inputs that decide its split — the SA revenue
 *  share and where it counts as listed — so both can be seen and overridden. A position with
 *  no researched split currently counts as 0% SA, which is an assumption, not a neutral. */
function computeLookThrough(fund, monthKey, { expandFunds = true } = {}) {
  const buckets = emptyBuckets(LOOKTHROUGH_BUCKETS);
  // the same positions without the revenue split, so the only thing that differs between the
  // two bars is the look-through itself rather than which positions each one happens to see
  const listed = emptyBuckets(LISTED_BUCKETS);
  const positions = new Map();
  const expanded = [];
  const unresolvedFunds = [];
  const futuresApplied = [];
  const futuresUnsized = [];
  const propertyHeld = [];
  const cashLines = [];
  const fundsWithHoldings = listFundsWithHoldings();
  let equityWeight = 0, mappedWeight = 0;

  function walk(fundName, month, scale, visited) {
    const snap = getFundSnapshotAtOrBefore(fundName, month, null);
    if (!snap || !snap.total) return false;
    const stamp = `${fundName}|${snap.period}`;
    if (visited.has(stamp)) return false;   // a fund holding itself would otherwise loop forever
    visited.add(stamp);

    (snap.segments || []).forEach(s => {
      const bucket = SEGMENT_TO_BUCKET[s.category];
      if (!bucket) return;
      const v = scale * (s.value / snap.total) * 100;
      buckets[bucket] += v;
      listed[bucket] += v;
    });

    (snap.holdings || []).forEach(h => {
      // An index future sits in the file at a value of zero, so without this it is simply
      // absent from the allocation. It is equity exposure bought with cash: the notional
      // goes into the index's own constituents, and the same amount comes off cash, so the
      // fund still totals its own NAV. A short future runs the other way and reduces equity.
      const fut = typeof futuresExposure === "function" ? futuresExposure(h) : null;
      if (fut) {
        if (fut.notional == null) {
          futuresUnsized.push({ name: h.name, code: fut.code });
          return;
        }
        const wFut = scale * (fut.notional / snap.total) * 100;
        const spread = spreadFutureAcrossIndex(fut.code, fut.notional, month);
        if (!spread.length) {
          futuresUnsized.push({ name: h.name, code: fut.code, noWeights: true });
          return;
        }
        spread.forEach(([share, rand]) => {
          const wi = scale * (rand / snap.total) * 100;
          const look = lookupSaInc(share);
          // ALSI and CTOP are JSE indices, so their constituents are SA-listed lines
          const listing = lookupListing(share, "ZAR");
          // coverage counts exposure, not direction: a short future spreads a negative
          // notional across the index, and taking those signed would subtract an
          // unresearched constituent from the denominator alone and read above 100%
          equityWeight += Math.abs(wi);
          if (look.origin === "source" || look.origin === "manual") mappedWeight += Math.abs(wi);
          buckets["SA Inc"] += wi * look.pct;
          buckets[listing.listing === "SA" ? "Quasi-Offshore" : "Offshore Equity"] += wi * (1 - look.pct);
          listed[listing.listing === "SA" ? "SA Equity" : "Offshore Equity"] += wi;
        });
        buckets["SA Cash"] -= wFut;
        listed["SA Cash"] -= wFut;
        futuresApplied.push({ name: h.name, code: fut.code, contracts: fut.contracts, weight: wFut });
        return;
      }
      if (isNonEquityHolding(h)) {
        // Cash is taken from the segments, not from these rows, so they are still skipped —
        // but the rows are what the segment is made of, and that is worth being able to see.
        // Bills and bonds are left out: they belong to fixed income, wherever filed.
        if (isCashCategory(h)) {
          const w = scale * (h.pct || 0);
          if (w) cashLines.push({ name: displayName(h), ccy: holdingCcy(h), weight: w,
                                  side: holdingCcy(h) === "ZAR" ? "SA" : "Global" });
        }
        return;   // counted via segments above
      }
      const w = scale * (h.pct || 0);
      if (!w) return;

      if (isFundHolding(h)) {
        const target = expandFunds ? resolveFundForHolding(h, fundsWithHoldings) : null;
        if (target && walk(target, month, scale * (h.pct || 0) / 100, visited)) {
          expanded.push({ name: h.name, ticker: h.ticker, weight: w, fund: target });
          return;
        }
        if (expandFunds) unresolvedFunds.push({ name: h.name, ticker: h.ticker, weight: w });
      }

      // reaching here for a fund holding means it is being held as a single line, either by
      // choice or because we have no saved holdings for it
      const heldAsLine = isFundHolding(h);
      const look = lookupSaInc(h.ticker, h.name);
      const listing = lookupListing(h.ticker, holdingCcy(h));
      equityWeight += Math.abs(w);
      if (look.origin === "source" || look.origin === "manual") mappedWeight += Math.abs(w);

      const key = rawTicker(h.ticker) || h.name;
      const prev = positions.get(key);
      if (prev) prev.weight += w;
      else positions.set(key, {
        name: displayName(h), ticker: h.ticker, ccy: holdingCcy(h), weight: w, isFund: heldAsLine,
        saInc: look.pct, origin: look.origin,
        listing: listing.listing, listingOverridden: listing.overridden
      });

      // the SA revenue share applies wherever the share is listed; only the *remainder's*
      // home differs — offshore for an offshore line, quasi-offshore for a JSE one
      buckets["SA Inc"] += w * look.pct;
      buckets[listing.listing === "SA" ? "Quasi-Offshore" : "Offshore Equity"] += w * (1 - look.pct);

      // the listed bar names the instrument, so a REIT comes out of equity into its own
      // slice; the look-through bar above has already split it on revenue like any share
      const prop = isProperty(h);
      if (prop) propertyHeld.push({ name: displayName(h), ticker: h.ticker, weight: w });
      listed[prop ? (listing.listing === "SA" ? "SA Property" : "Offshore Property")
                  : (listing.listing === "SA" ? "SA Equity" : "Offshore Equity")] += w;
    });
    return true;
  }

  walk(fund, monthKey, 1, new Set());
  return {
    buckets,
    listed,
    positions: [...positions.values()].sort((a, b) => b.weight - a.weight),
    expanded,
    unresolvedFunds,
    futuresApplied,
    futuresUnsized,
    propertyHeld,
    cashLines,
    coverage: equityWeight ? (mappedWeight / equityWeight) * 100 : 0
  };
}

/* ---------- other ways of cutting the same holdings ---------- */

/** Currency and sector splits over *every* position, cash included — unlike the asset
 *  allocation, where cash comes from the segments. Cash is where most of the rand exposure
 *  sits, so leaving it out would understate ZAR by roughly a tenth of the fund.
 *
 *  `by` is "ccy" or "sector". Returns { rows, unclassified, total } with rows as percentages
 *  of the fund, plus the positions behind any unclassified weight so they can be set. */
function computeBreakdown(fund, monthKey, { by = "ccy", expandFunds = true } = {}) {
  const groups = new Map();
  const cashByKey = new Map();
  const bondByKey = new Map();
  const unclassified = new Map();
  const fundsWithHoldings = listFundsWithHoldings();

  function walk(fundName, month, scale, visited) {
    const snap = getFundSnapshotAtOrBefore(fundName, month, null);
    if (!snap || !snap.total) return false;
    const stamp = `${fundName}|${snap.period}`;
    if (visited.has(stamp)) return false;
    visited.add(stamp);

    (snap.holdings || []).forEach(h => {
      const w = scale * (h.pct || 0);
      if (!w) return;
      if (isFundHolding(h) && expandFunds) {
        const target = resolveFundForHolding(h, fundsWithHoldings);
        if (target && walk(target, month, scale * (h.pct || 0) / 100, visited)) return;
      }
      let key;
      if (by === "sector") {
        // cash and bonds have no sector; calling them "unclassified" would hide the fact
        // that they are simply not equity, so they get their own row
        if (isNonEquityHolding(h)) key = "Cash & Fixed Income";
        else {
          key = lookupSector(h.ticker, h.name).sector;
          if (!key) {
            const uk = rawTicker(h.ticker) || h.name;
            const prev = unclassified.get(uk);
            if (prev) prev.weight += w;
            else unclassified.set(uk, { name: displayName(h), ticker: h.ticker, weight: w });
            key = "Not classified";
          }
        }
      } else {
        key = holdingCcy(h) || "Unknown";
        // Tracked alongside, not instead: the currency total is still the whole exposure,
        // and knowing what within it is not equity lets the chart show a pie of a pie.
        // Cash and fixed income are kept apart, because calling a bond cash would have had
        // Balanced reporting 31.5% cash against the 13.3% it actually holds.
        if (isNonEquityHolding(h)) {
          const m = isCashCategory(h) ? cashByKey : bondByKey;
          m.set(key, (m.get(key) || 0) + w);
        }
      }
      groups.set(key, (groups.get(key) || 0) + w);
    });
    return true;
  }

  walk(fund, monthKey, 1, new Set());
  const rows = [...groups.entries()]
    .map(([key, weight]) => ({ key, weight }))
    .sort((a, b) => b.weight - a.weight);
  return {
    rows,
    // what each currency's exposure is made of, so a caller can show the equity apart from
    // the cash without walking the holdings a second time
    cashByKey: Object.fromEntries(cashByKey),
    bondByKey: Object.fromEntries(bondByKey),
    cash: [...cashByKey.values()].reduce((s, v) => s + v, 0),
    bonds: [...bondByKey.values()].reduce((s, v) => s + v, 0),
    unclassified: [...unclassified.values()].sort((a, b) => b.weight - a.weight),
    total: rows.reduce((s, r) => s + r.weight, 0)
  };
}


/* ---------- consolidated across funds ---------- */

/** The look-through buckets for every fund at a month, weighted by each fund's own AUM.
 *
 *  computeLookThrough works in percentages of one fund, so summing those directly would
 *  give every fund an equal vote regardless of size. Each fund's buckets are re-weighted by
 *  its share of total AUM before being added. Funds with no saved snapshot at that month are
 *  simply absent, exactly as they are from the consolidated total itself. */
function computeLookThroughConsolidated(monthKey, opts = {}) {
  const buckets = emptyBuckets(LOOKTHROUGH_BUCKETS);
  const listed = emptyBuckets(LISTED_BUCKETS);
  const positions = new Map();
  const futuresApplied = [], futuresUnsized = [], expanded = [], unresolvedFunds = [];
  let total = 0, equityWeight = 0, mappedWeight = 0;
  const funds = [];

  listFundsWithHoldings().forEach(fund => {
    const snap = getFundSnapshotAtOrBefore(fund, monthKey);
    if (!snap) return;
    const lt = computeLookThrough(fund, snap.period, opts);
    if (!lt) return;
    total += snap.total;
    funds.push(fund);
    Object.entries(lt.buckets).forEach(([k, v]) => { buckets[k] += v * snap.total / 100; });
    Object.entries(lt.listed).forEach(([k, v]) => { listed[k] += v * snap.total / 100; });
    equityWeight += snap.total;
    mappedWeight += (lt.coverage || 0) / 100 * snap.total;
    // positions too, in rand, so a firm-wide view can show which holdings still need a split
    lt.positions.forEach(p => {
      const key = rawTicker(p.ticker) || p.name;
      const prev = positions.get(key);
      const rand = (p.weight / 100) * snap.total;
      if (prev) prev.rand += rand;
      else positions.set(key, { ...p, rand });
    });
    lt.futuresApplied.forEach(f => futuresApplied.push({ ...f, fund }));
    lt.futuresUnsized.forEach(f => futuresUnsized.push({ ...f, fund }));
    lt.expanded.forEach(e => expanded.push({ ...e, fund: e.fund }));
    lt.unresolvedFunds.forEach(e => unresolvedFunds.push(e));
  });

  if (!total) return null;
  const pct = o => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, (v / total) * 100]));
  return {
    buckets: pct(buckets), listed: pct(listed), total, funds,
    positions: [...positions.values()]
      .map(p => ({ ...p, weight: (p.rand / total) * 100 }))
      .sort((a, b) => b.weight - a.weight),
    futuresApplied, futuresUnsized, expanded, unresolvedFunds,
    coverage: equityWeight ? (mappedWeight / equityWeight) * 100 : 0
  };
}

/** The same idea for the currency and sector cuts. */
function computeBreakdownConsolidated(monthKey, opts = {}) {
  const groups = new Map();
  const cashRand = new Map();
  const bondRand = new Map();
  let total = 0;
  listFundsWithHoldings().forEach(fund => {
    const snap = getFundSnapshotAtOrBefore(fund, monthKey);
    if (!snap) return;
    const bd = computeBreakdown(fund, snap.period, opts);
    if (!bd || !bd.rows.length) return;
    total += snap.total;
    bd.rows.forEach(r => groups.set(r.key, (groups.get(r.key) || 0) + r.weight * snap.total / 100));
    // carried through in rand like everything else here, so a big fund's cash weighs what
    // it should rather than counting equally with a small one's
    Object.entries(bd.cashByKey || {}).forEach(([k, w]) =>
      cashRand.set(k, (cashRand.get(k) || 0) + w * snap.total / 100));
    Object.entries(bd.bondByKey || {}).forEach(([k, w]) =>
      bondRand.set(k, (bondRand.get(k) || 0) + w * snap.total / 100));
  });
  if (!total) return null;
  const pct = m => Object.fromEntries([...m].map(([k, rand]) => [k, (rand / total) * 100]));
  const cashByKey = pct(cashRand), bondByKey = pct(bondRand);
  return {
    rows: [...groups.entries()]
      .map(([key, rand]) => ({ key, weight: (rand / total) * 100 }))
      .sort((a, b) => b.weight - a.weight),
    cashByKey, bondByKey,
    cash: Object.values(cashByKey).reduce((s, v) => s + v, 0),
    bonds: Object.values(bondByKey).reduce((s, v) => s + v, 0),
    total
  };
}

/* ---------- GICS sectors, from the Bloomberg pull ---------- */

/** Every spelling a holding might arrive under for one company.
 *
 *  The exports disagree about what a ticker is. The same share is "DGE LN" in one file,
 *  "DGELN" in another and the SEDOL "0237400" in a third, and Hong Kong codes are numeric
 *  so a bare 700 would collide with anything. Indexing each GICS row under all of them
 *  means lookupSector finds it whichever way round the holding is written.
 *
 *  The asterisk matters: Bloomberg writes Becle as "CUERVO* MM Equity", and leaving it in
 *  lost an 8% position. */
function gicsKeys(ticker, sedol) {
  const out = new Set();
  const t = String(ticker == null ? "" : ticker)
    .replace(/\s+Equity\s*$/i, "").replace(/\*/g, "").trim().toUpperCase();
  if (t) {
    out.add(t);
    out.add(t.replace(/\s+/g, ""));
    const m = t.match(/^(\S+)\s+([A-Z]{2})$/);
    if (m) out.add(m[2] === "HK" ? "HK" + m[1] : m[1]);
  }
  const s = String(sedol == null ? "" : sedol).trim().toUpperCase();
  if (s && !s.startsWith("#") && !/^SA |EQUITY$/i.test(s)) out.add(s);
  return [...out].filter(Boolean);
}

/** Read the GICS workbook: a Sedol column, a Ticker column, and a GICS sector per row.
 *
 *  The sheet carries the Bloomberg formulas and their pasted results side by side, so the
 *  formula columns read "#NAME?" on any machine without the terminal. Rather than assume a
 *  position, every column whose header looks like a sector is scored on how many usable
 *  values it holds and the best one wins — which picks the pasted results without caring
 *  where they sit. */
async function importGicsFromFile(file) {
  const wb = XLSX.read(await file.arrayBuffer(), { type: "array" });
  const sheet = wb.SheetNames[0];
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[sheet], { header: 1, defval: null });
  if (!rows.length) throw new Error("that sheet is empty");

  const norm = h => String(h == null ? "" : h).toLowerCase().replace(/[^a-z0-9]/g, "");
  const header = (rows[0] || []).map(norm);
  const sedolCol = header.findIndex(h => h.includes("sedol"));
  const tickerCol = header.findIndex(h => h.includes("ticker"));
  // the company-name column with the most filled cells — same trick as the sector column,
  // since the formula copy of it reads #NAME? without a Bloomberg terminal
  const nameCol = header
    .map((h, i) => ({ i, h }))
    .filter(c => c.h.includes("compname") || c.h.includes("name") && !c.h.includes("sector")
                 && !c.h.includes("industry"))
    .map(c => ({ ...c, score: rows.slice(1).filter(r => {
      const v = String(r[c.i] == null ? "" : r[c.i]).trim();
      return v && !v.startsWith("#");
    }).length }))
    .sort((a, b) => b.score - a.score)
    .map(c => c.i)[0];
  if (tickerCol < 0) throw new Error("no Ticker column on that sheet");

  const usable = v => {
    const s = String(v == null ? "" : v).trim();
    return s && !s.startsWith("#");
  };
  const candidates = header
    .map((h, i) => ({ i, h }))
    .filter(c => c.h.includes("gicssectorname") || (c.h.includes("sector") && !c.h.includes("sub")))
    .map(c => ({ ...c, score: rows.slice(1).filter(r => usable(r[c.i])).length }))
    .sort((a, b) => b.score - a.score);
  if (!candidates.length || !candidates[0].score) {
    throw new Error("no column with readable GICS sector names — are the Bloomberg values pasted in?");
  }
  const sectorCol = candidates[0].i;

  const map = {};
  // every identifier this security arrives under -> its plain ticker, which is how the
  // research tab is keyed. The bridge from a SEDOL to "STJ".
  const canonical = {};
  const names = {};          // normalised company name -> sector, for a last-resort match
  const nameClash = new Set();
  let securities = 0;
  const noSector = [];
  rows.slice(1).forEach(r => {
    const ticker = r[tickerCol];
    if (!ticker) return;                       // section headings sit alone in column A
    const raw = String(r[sectorCol] == null ? "" : r[sectorCol]).trim();
    if (!usable(raw)) { noSector.push(String(ticker).trim()); return; }
    const sector = GICS_SECTORS.find(g => g.toLowerCase() === raw.toLowerCase()) || raw;
    securities++;
    const keys = gicsKeys(ticker, sedolCol >= 0 ? r[sedolCol] : null);
    keys.forEach(k => { map[k] = sector; });
    // the plain code is the shortest key with no space — "STJ" out of STJ LN / STJLN / STJ
    const plain = keys.filter(k => !/\s/.test(k)).sort((a, b) => a.length - b.length)[0];
    if (plain) keys.forEach(k => { canonical[k] = plain; });
    const nameKey = gicsNameKey(nameCol >= 0 ? r[nameCol] : null);
    if (nameKey) {
      if (names[nameKey] && names[nameKey] !== sector) nameClash.add(nameKey);
      names[nameKey] = sector;
    }
  });

  // a name that means two different sectors is dropped rather than guessed at — the same
  // rule that keeps AMS from being Anglo American Platinum and Amadeus at once
  nameClash.forEach(k => { delete names[k]; });

  // its own field, so re-importing the revenue split workbook cannot wipe it
  saIncStore.gicsSource = map;
  saIncStore.gicsNames = names;
  saIncStore.gicsCanonical = canonical;
  saIncStore.gicsFileName = file.name;
  saIncStore.gicsLoadedAt = new Date().toISOString();
  persistSaIncStore();
  return { securities, keys: Object.keys(map).length, noSector };
}

function clearGicsSource() {
  saIncStore.gicsSource = {};
  saIncStore.gicsNames = {};
  saIncStore.gicsCanonical = {};
  saIncStore.gicsFileName = "";
  saIncStore.gicsLoadedAt = null;
  persistSaIncStore();
}

/* ---------- reaching a research entry however the holding is spelled ---------- */

/** Ticker stems that mean more than one company in the saved history.
 *
 *  AMS is Amadeus in Madrid and Anglo American Platinum in Johannesburg, and the research
 *  tab has one row for it. Matching on a stem is how a holding written one way reaches an
 *  entry written another, and it is also how one company's revenue split would be handed to
 *  a different company — so a stem that is not unique is never matched on.
 *
 *  Computed from the holdings rather than assumed, and recomputed when they change. */
let ambiguousStemCache = null, ambiguousStemFor = null;

/** Legal forms and filler the exports disagree about: one file writes "Tencent Holdings Ltd"
 *  and another "TENCENT HOLDINGS LIMITED" for the same company. */
const ISSUER_NOISE = new Set(["LTD", "LIMITED", "PLC", "INC", "CORP", "CORPORATION", "CO",
  "COMPANY", "GROUP", "GRP", "HOLDINGS", "HOLDING", "HLDGS", "SA", "SAB", "NV", "BV", "AG",
  "SE", "AB", "ASA", "SPA", "OYJ", "PTY", "LP", "DE", "CV", "ADR", "GDR", "THE", "CLASS"]);

/** The issuer behind a holding name, for telling one company from another rather than one
 *  spelling from another. The leading word is enough: it separates Amadeus from Anglo
 *  American Platinum, which is what the guard is for, while "Melco Resorts" and "Melco
 *  Crown Entertainment" stay one company. Comparing whole names instead treats every
 *  spelling variant as a second company and blocks matching that should happen. */
/** A company that changed ticker, where the old code has since been taken over by a
 *  different company. The code alone can no longer say who a holding is, so these are
 *  matched on the code *and* the issuer name, and the holding is then treated as the
 *  surviving company throughout.
 *
 *  Anglo American Platinum demerged from Anglo American plc and became Valterra Platinum on
 *  28 May 2025, moving from AMS to VAL on the JSE. The history carries it as AMS up to
 *  January 2025 and as VAL from June 2025, and AMS SQ is now Amadeus - so without this,
 *  AMS is a code shared by two companies and matching on it is refused for both. */
const RENAMED_ISSUERS = [
  { stem: "AMS", issuer: "ANGLO", becomes: "VAL", named: "VALTERRA", until: "2025-06" }
];

/** The code and issuer a holding should be read as, after any rename is applied. */
function resolveRenamedIssuer(stem, name) {
  const issuer = issuerNameKey(name);
  const hit = RENAMED_ISSUERS.find(r => r.stem === stem && r.issuer === issuer);
  return hit ? { stem: hit.becomes, issuer: hit.named, renamed: true }
             : { stem, issuer, renamed: false };
}

function issuerNameKey(name) {
  const words = String(name == null ? "" : name).toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ").trim().split(" ")
    .filter(w => w && !ISSUER_NOISE.has(w));
  if (!words.length) return "";
  return words[0].length > 2 ? words[0] : words.slice(0, 2).join("");
}

function ambiguousStems() {
  const stamp = Object.keys(historyStore.periods || {}).length;
  if (ambiguousStemCache && ambiguousStemFor === stamp) return ambiguousStemCache;
  const byStem = new Map();
  Object.values(historyStore.periods || {}).forEach(snap =>
    (snap.holdings || []).forEach(h => {
      const raw = normTicker(rawTicker(h.ticker));
      if (!raw) return;
      // a renamed company counts under its surviving code, so its old code is left to
      // whoever holds it now rather than looking like two companies sharing one
      const { stem: s, issuer: n } = resolveRenamedIssuer(raw, h.name);
      if (!s || !n) return;
      (byStem.get(s) || byStem.set(s, new Set()).get(s)).add(n);
    }));
  ambiguousStemCache = new Set([...byStem].filter(([, names]) => names.size > 1).map(([s]) => s));
  ambiguousStemFor = stamp;
  return ambiguousStemCache;
}

/** Every form of a holding's identifier worth trying against the research tab, ambiguous
 *  stems removed. The GICS workbook is used as the bridge from a SEDOL or a concatenated
 *  ticker to the plain code the tab is keyed on, because it is the one file that carries
 *  both for the same security. */
function saIncCandidates(ticker, name) {
  const raw = rawTicker(ticker);
  const risky = ambiguousStems();
  const out = [];
  const add = k => { if (k && !out.includes(k)) out.push(k); };

  // a renamed company is only ever itself: its old code now belongs to someone else, so the
  // surviving code is the single thing to look up and the old one must not be tried
  const renamed = resolveRenamedIssuer(normTicker(raw), name);
  if (renamed.renamed) return [renamed.stem];

  add(raw);
  const stem = normTicker(raw);
  if (!risky.has(stem)) add(stem);

  // via GICS: whatever this identifier is, which security is it, and what is that
  // security's plain ticker?
  const canon = (saIncStore.gicsCanonical || {})[raw] || (saIncStore.gicsCanonical || {})[stem];
  if (canon && !risky.has(canon)) add(canon);
  // the GICS workbook's own plain ticker can itself be a suffixed or run-together form
  // ("700HK" for Tencent), so a SEDOL only reaches the tab if the bridge is normalised too
  const canonStem = normTicker(canon);
  if (canonStem && canonStem !== canon && !risky.has(canonStem)) add(canonStem);
  return out;
}
