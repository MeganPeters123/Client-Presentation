/* Active share.
 *
 *     Active Share = 1/2 * sum |w_fund,i - w_index,i|
 *
 * Three things decide what the number means, and each one moves it, so none of them is
 * buried:
 *
 *   cash      excluded, and the equity side rescaled to 100%. A fund sitting on 13% cash
 *             would otherwise score 13% "active" for holding no shares at all.
 *
 *   futures   an index future carries full index exposure at a market value of zero,
 *             because it is marked to market daily and the profit sits in variation margin.
 *             Taken at face value a 26-contract ALSI position counts for nothing. Here the
 *             notional (contracts x index level x R10 a point) is spread across that index
 *             at index weight, which is what the position actually is.
 *
 *   offshore  no SA index contains offshore shares, so the Global Equity Fund holding has
 *             nothing to difference against. Either measure the SA sleeve alone, or count
 *             offshore as fully active — a toggle, because both are defensible.
 *
 * The index weights are loaded in the browser like every other file here, never committed.
 */
"use strict";

const INDEX_WEIGHTS_KEY = "aum-dashboard-index-weights-v1";

/* JSE equity index futures are quoted in index points and settle at R10 a point. Checked
 * against initial margin: R102,240 per ALSI contract in two funds independently, 9.3% of
 * notional at this multiplier. */
const RAND_PER_INDEX_POINT = 10;

/* J200 is the house benchmark. The others are reached for only in the odd case where a fund
 * holds a derivative tracking something else, so they are offered but never the default. */
const PRIMARY_INDEX = "J200";

/** Dual listings, consolidated under one issuer for active share.
 *
 *  A share quoted on two exchanges is one economic exposure, and the index carries it once,
 *  under its JSE code. Holding the London line instead of — or as well as — the Johannesburg
 *  one is not an active decision against the benchmark, so both legs are counted as the same
 *  position here. Without this the fund reads as underweight a company it actually owns, and
 *  active share is overstated.
 *
 *  The test is whether the two lines are the *same* underlying exposure. These are: four
 *  fungible dual listings, one ADR over the same shares, and one dual-listed company whose
 *  two entities are economically equalised. A share merely *similar* to another does not
 *  belong here.
 *
 *  This applies to active share only. In the asset allocation those offshore legs really are
 *  offshore-listed, which is what the SA/offshore split is there to report. */
/* Keyed on the stem, not the Bloomberg form. The same line reaches us spelled both ways
 * depending on which system exported it — "N91 LN" from the IPD extracts and a bare "N91"
 * from the Pres valuations, 74 rows against 138 — so keying on "N91 LN" silently left the
 * larger half unconsolidated. None of these stems collides with a JSE code. */
const ISSUER_ALIASES = {
  "AAL": "AGL",     // Anglo American plc — LSE and JSE lines of one company
  "BHP": "BHG",     // BHP Group Ltd
  "MNDI": "MNP",    // Mondi plc
  "BATS": "BTI",    // British American Tobacco plc
  "BUD": "ANH",     // AB InBev — the NYSE ADR over the same shares as the JSE listing
  "N91": "NY1",     // Ninety One plc / Ninety One Ltd, an equalised dual-listed company
  "VALT": "VAL",    // Valterra Platinum — the London line over the same shares as the JSE one
  // Heineken Holding NV counted as Heineken NV, on Megan's instruction. Unlike the rest of
  // this map these are not two listings of one share: HEIO is a parent holding about half
  // of HEIA, and it trades at a standing discount. Treated as one issuer because the house
  // reads them as one position — the firm held HEIO for 23 months, HEIA for the last 3, and
  // only once both at the same time, which is a switch rather than two decisions.
  "HEIO": "HEIA"
};

/** The code a position should be compared under: its issuer's JSE code where the line is one
 *  leg of a dual listing, otherwise the ticker as given. */
/** The codes an alias points at. A primary leg has to answer to its own bare code whether it
 *  arrives suffixed or not, or it never meets the secondary that resolves to it: HEIO NA
 *  became HEIA while HEIA NA stayed HEIA NA. The JSE pairs hid this, their primaries having
 *  no suffix to shed.
 *
 *  Only these codes are normalised, never every ticker. The suffix is what tells same-stem
 *  tickers apart — AMS is Amadeus in Madrid and Anglo American Platinum in Johannesburg, AIM
 *  is Aimia and AI-Media — so stripping it wholesale merges companies that share three
 *  letters and nothing else. */
const ISSUER_PRIMARIES = new Set(Object.values(ISSUER_ALIASES));

function resolveIssuer(ticker, name) {
  const raw = rawTicker(ticker);
  const stem = normTicker(raw);
  // a company that changed ticker counts under the surviving code, so a ticker change does
  // not split one holding into two. Name-aware, because the old code may since have been
  // taken by someone else — AMS was Anglo American Platinum and is now Amadeus.
  if (typeof resolveRenamedIssuer === "function") {
    const r = resolveRenamedIssuer(stem, name);
    if (r.renamed) return r.stem;
  }
  const alias = ISSUER_ALIASES[raw] || ISSUER_ALIASES[stem];
  if (alias) return alias;
  return ISSUER_PRIMARIES.has(stem) ? stem : null;
}

/** The same rename applied to an index's own constituent list, which is keyed on the raw
 *  code the weights file carries and so would otherwise still call Valterra AMS for the
 *  months before the change — leaving the fund and the index unable to see each other and
 *  overstating active share by the position twice over.
 *
 *  These are JSE indices, so a bare code here needs no name to disambiguate it: Amadeus is
 *  Madrid-listed and is never a constituent. */
function renameIndexConstituents(weights, month) {
  let out = weights;
  RENAMED_ISSUERS.forEach(r => {
    if (!r.until || month >= r.until) return;
    if (!Object.prototype.hasOwnProperty.call(out, r.stem)) return;
    if (out === weights) out = { ...weights };
    out[r.becomes] = (out[r.becomes] || 0) + out[r.stem];
    delete out[r.stem];
  });
  return out;
}

/* Which index each contract tracks. DCAP is the capped-SWIX top 40, which is the index the
 * J430 block carries — and is what the older Balanced positions were written against before
 * they rolled into CTOP. FINI is the financial 15, which the weights export carries as
 * FINI15: Balanced closed its CTOP short in October 2026 and opened a FINI long, and until
 * this line was here that position was not recognised as an index future at all — not
 * spread, not reported as unsized, simply absent from a measure built on it. DTOP is
 * deliberately absent: no index code in the weights export corresponds to it, so a DTOP
 * contract should report as unsized rather than be quietly charged to the wrong index. */
const FUTURE_INDEX = [[/ALSI/i, "J200"], [/CTOP/i, "J300"], [/DCAP/i, "J430"], [/FINI/i, "FINI15"]];

function loadIndexWeights() {
  const empty = { months: {}, fileName: "", loadedAt: null };
  try {
    const raw = localStorage.getItem(INDEX_WEIGHTS_KEY);
    return raw ? { ...empty, ...JSON.parse(raw) } : empty;
  } catch (e) {
    console.error("Could not read the saved index weights", e);
    return empty;
  }
}

let indexWeightsStore = loadIndexWeights();

function persistIndexWeights() {
  try {
    localStorage.setItem(INDEX_WEIGHTS_KEY, JSON.stringify(indexWeightsStore));
        // and centrally, so a second machine signs in rather than re-uploading
    if (typeof cloudSaveState === "function") cloudSaveState("index_weights", indexWeightsStore);
    return true;
  } catch (e) {
    console.error("Could not save the index weights locally", e);
    return false;
  }
}

/** YYYY-MM-DD from whatever a date arrives as: a Date, an ISO string, or an Excel serial
 *  (which is what a CSV date column becomes once the sheet reader has had it). */
function isoDate(v) {
  if (v == null || v === "") return null;
  if (v instanceof Date && !isNaN(v)) {
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, "0")}-${String(v.getDate()).padStart(2, "0")}`;
  }
  if (typeof v === "number" && v > 20000 && v < 80000) {
    return isoDate(new Date(Date.UTC(1899, 11, 30 + Math.round(v))));
  }
  const s = String(v).trim();
  const m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  const d = new Date(s);
  return isNaN(d) ? null : isoDate(d);
}

/** Reads the month-end index weights export: Month End, Source Date, Index Code,
 *  Portfolio, Index, Source Sheet, Share, Name, Weight. */
async function importIndexWeightsFromFile(file) {
  const wb = XLSX.read(await file.arrayBuffer(), { type: "array", cellDates: true });
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: null });
  if (!rows.length) throw new Error("that file has no rows");

  const pick = (r, ...names) => {
    for (const n of names) {
      const k = Object.keys(r).find(x => x.toLowerCase().replace(/[^a-z]/g, "") === n);
      if (k) return r[k];
    }
    return null;
  };
  if (pick(rows[0], "share") == null || pick(rows[0], "weight") == null) {
    // The pipeline writes two files of the same name. The .xlsx is the side-by-side layout
    // other workbooks import, one block per index; only the .csv is the flat table with a
    // row per constituent. Picking the wrong one is the likeliest way to land here, and
    // "expected Share and Weight columns" did not say which file to reach for instead.
    throw new Error(/\.xls[xm]?$/i.test(file.name)
      ? "that looks like the side-by-side workbook — import \"Index Weights - Month End.csv\" instead"
      : "expected Share and Weight columns");
  }

  const months = {};
  rows.forEach(r => {
    const me = isoDate(pick(r, "monthend"));
    const share = String(pick(r, "share") || "").trim().toUpperCase();
    const code = String(pick(r, "indexcode") || "").trim().toUpperCase();
    const weight = Number(pick(r, "weight"));
    if (!me || !share || !code || !isFinite(weight)) return;
    const month = me.slice(0, 7);
    const m = (months[month] = months[month] || { monthEnd: null, sourceDate: null, indices: {} });
    // Two dates, and only one of them means anything. RMB sends a weekly file each Friday
    // and one monthly file per month; the monthly file is that month's cut whether it
    // arrives on the last day or a few days later. So the month-end is the as-at date, and
    // the source date is just when the file happened to land — kept for reference, never
    // treated as a mismatch. (April 2026 reads 1 May for exactly this reason: the JSE was
    // shut for Workers' Day, so those are 30 April closes.)
    m.monthEnd = me;
    m.sourceDate = isoDate(pick(r, "sourcedate")) || me;
    const idx = (m.indices[code] = m.indices[code] || {
      label: tidyIndexLabel([code, pick(r, "portfolio")].filter(Boolean).join(" ")),
      sourceSheet: pick(r, "sourcesheet") || "",
      // kept per index as well as per month: the indices in one file do not share a source
      // date, and the month-level one is simply whichever index was read last. FINI15 lands
      // a few days before the others, so a J200 figure was being stamped with FINI15's date.
      sourceDate: isoDate(pick(r, "sourcedate")) || me,
      weights: {},
      // The constituent's name, which this file is the only source of for a share no fund
      // holds. Active share never needed it — it compares weights — but attribution has a
      // row for every index member, and the largest single effect in both equity funds is
      // Naspers, which neither of them owns. Without this it reads "NPN SJ" on a client
      // page. Absent on weights saved before this, so the lookup falls back to the ticker.
      names: {}
    });
    // the file carries decimals; percentages are what everything else here speaks
    idx.weights[share] = weight * 100;
    const shareName = pick(r, "name");
    if (shareName && !idx.names[share]) idx.names[share] = String(shareName).trim();
  });

  indexWeightsStore = { months, fileName: file.name, loadedAt: new Date().toISOString() };
  persistIndexWeights();
  return {
    months: Object.keys(months).length,
    indices: [...new Set(Object.values(months).flatMap(m => Object.keys(m.indices)))]
  };
}

function clearIndexWeights() {
  indexWeightsStore = { months: {}, fileName: "", loadedAt: null };
  persistIndexWeights();
}

function listIndexMonths() {
  return Object.keys(indexWeightsStore.months).sort().reverse();
}

function listIndexCodes(month) {
  const m = indexWeightsStore.months[month];
  return m ? Object.keys(m.indices).sort() : [];
}

/** The label an index is shown under: "J200 ALSI40", but plain "FINI15".
 *
 *  It is the index code followed by the portfolio name, which reads well while the two
 *  differ. FINI15 has no published JSE code, so the pipeline writes the same string into
 *  both columns and the label came out doubled. Repeats are collapsed on the way out as
 *  well as at the parse, so weights already saved — in this browser and in the shared
 *  store — read correctly without anyone re-importing the file.
 */
function tidyIndexLabel(label) {
  const seen = new Set();
  const kept = [];
  String(label || "").split(/\s+/).forEach(token => {
    if (!token) return;
    const key = token.toUpperCase();
    if (seen.has(key)) return;
    seen.add(key);
    kept.push(token);
  });
  return kept.join(" ");
}

function indexInfo(month, code) {
  const m = indexWeightsStore.months[month];
  const idx = (m && m.indices[code]) || null;
  if (!idx) return null;
  const weights = renameIndexConstituents(idx.weights, month);
  const label = tidyIndexLabel(idx.label);
  if (weights === idx.weights && label === idx.label) return idx;
  return { ...idx, weights, label };
}

/** Which index a futures line tracks, from its contract name. */
function futureIndexCode(h) {
  const s = `${h.name || ""} ${h.ticker || ""}`;
  const hit = FUTURE_INDEX.find(([re]) => re.test(s));
  return hit ? hit[1] : null;
}

/** A futures line as economic exposure: contracts x the live index price on the file x R10
 *  a point. Returns null for anything that is not an index future.
 *
 *  `notional` is null when the saved history predates the contract count being kept, which
 *  is worth telling apart from a fund holding no futures at all. */
function futuresExposure(h) {
  // Category alone does not find these. Of the four contracts open in September, two are
  // filed under "Derivatives" and the others under "SA Fixed Income" and "JSE-listed
  // Equity" — so those two were not recognised as futures at all, and their exposure went
  // missing without the card saying so. The dated contract name is the reliable signal, and
  // isDerivative already carries both tests for the holdings lists.
  const looksDerivative = typeof isDerivative === "function"
    ? isDerivative(h) : /derivative/i.test(h.category || "");
  if (!looksDerivative) return null;
  const code = futureIndexCode(h);
  if (!code) return null;
  const contracts = h.nominal, price = h.price;
  if (!contracts || !price) return { code, contracts: null, price: null, notional: null };
  return { code, contracts, price, notional: contracts * price * RAND_PER_INDEX_POINT };
}

/** The index constituents a future's notional resolves into: [[share, rand], ...].
 *  A long future is equity exposure bought with cash, so whatever this adds to equity has
 *  to come off cash or the fund totals more than its own NAV. The caller does that part. */
function spreadFutureAcrossIndex(code, notional, month) {
  const info = indexInfo(month, code);
  if (!info || !notional) return [];
  return Object.entries(info.weights).map(([share, pct]) => [share, (notional * pct) / 100]);
}

/** Equity exposure in rand, by JSE code, with offshore and futures kept separate so each
 *  can be reported and toggled rather than silently folded in. */
function fundEquityExposure(fund, month) {
  const snap = historyStore.periods[`${fund}|${month}`];
  if (!snap) return null;
  const sa = new Map();
  let offshore = 0;
  const futures = [];
  const consolidated = [];
  const total = snap.total;

  function walk(holdings, scale) {
    holdings.forEach(h => {
      // value and pct are zero on a futures line; nominal x price is the only record
      const fut = futuresExposure(h);
      if (fut) {
        futures.push({
          name: h.name, code: fut.code, contracts: fut.contracts,
          notional: fut.notional == null ? null : fut.notional * scale
        });
        return;
      }
      if (isNonEquityHolding(h)) return;
      const rand = ((h.pct || 0) / 100) * total * scale;
      if (!rand) return;
      if (isFundHolding(h)) {
        const target = resolveFundForHolding(h, listFundsWithHoldings());
        const sub = target && getFundSnapshotAtOrBefore(target, month, null);
        if (sub && sub.holdings) { walk(sub.holdings, scale * (h.pct || 0) / 100); return; }
      }
      // one leg of a dual listing counts under its issuer, wherever it happens to trade
      const issuer = resolveIssuer(h.ticker, h.name);
      if (issuer) {
        sa.set(issuer, (sa.get(issuer) || 0) + rand);
        const seen = consolidated.find(c => c.ticker === rawTicker(h.ticker));
        if (seen) seen.rand += rand;
        else consolidated.push({ name: h.name, ticker: rawTicker(h.ticker), issuer, rand });
      } else if (holdingCcy(h) === "ZAR") {
        const k = rawTicker(h.ticker) || (h.name || "").toUpperCase();
        sa.set(k, (sa.get(k) || 0) + rand);
      } else {
        offshore += rand;
      }
    });
  }
  walk(snap.holdings || [], 1);
  return { sa, offshore, futures, consolidated, total, asOf: isoDate(snap.asOf) };
}

/** Active share for one fund, month and index.
 *
 *  Returns null when there is nothing to compare. Both sides are that month's cut: the
 *  lookup is keyed on the month, and the monthly index file is the month's data whenever
 *  it happens to arrive. */
function computeActiveShare(fund, month, { indexCode, includeOffshore = false,
                                           includeNonEquity = false } = {}) {
  const exp = fundEquityExposure(fund, month);
  const info = indexInfo(month, indexCode);
  if (!exp || !info) return null;

  const sa = new Map(exp.sa);
  const applied = [];
  exp.futures.forEach(f => {
    const spread = spreadFutureAcrossIndex(f.code, f.notional, month);
    if (!spread.length) { applied.push({ ...f, applied: false }); return; }
    spread.forEach(([share, rand]) => sa.set(share, (sa.get(share) || 0) + rand));
    applied.push({ ...f, applied: true });
  });

  // The whole measurement from here on is a function of one exposure map, so it is written
  // as one. That lets the same month be measured a second time with the overlay left out,
  // which is the only way to tell a change in the book from a change in the hedge.
  function measure(saMap) {
    const saTotal = [...saMap.values()].reduce((s, v) => s + v, 0);
    if (!saTotal) return null;

    // Everything that is not equity, taken as the residual rather than classified: whatever
    // the NAV holds beyond SA and global equity is cash, bonds and the like. Taking it as a
    // residual also nets off the cash a long future is funded from, since the notional has
    // already been added to the SA leg above -- and leaves that cash standing in the
    // overlay-free measurement, which is what the fund would hold without the contract.
    const nonEquity = exp.total - saTotal - exp.offshore;

    const base = saTotal + (includeOffshore ? exp.offshore : 0)
                         + (includeNonEquity ? nonEquity : 0);
    if (base <= 0) return null;
    const fw = new Map([...saMap].map(([k, v]) => [k, (v / base) * 100]));
    const offshoreWeight = includeOffshore ? (exp.offshore / base) * 100 : 0;
    const nonEquityWeight = includeNonEquity ? (nonEquity / base) * 100 : 0;

    const rows = [];
    new Set([...fw.keys(), ...Object.keys(info.weights)]).forEach(k => {
      const f = fw.get(k) || 0, b = info.weights[k] || 0;
      rows.push({ share: k, fund: f, bench: b, active: f - b });
    });
    rows.sort((a, b) => Math.abs(b.active) - Math.abs(a.active));

    // neither global equity nor cash and bonds have a benchmark counterpart, so whatever
    // weight they carry is active in full
    const value = 0.5 * (rows.reduce((s, r) => s + Math.abs(r.active), 0)
                         + Math.abs(offshoreWeight) + Math.abs(nonEquityWeight));
    return { value, rows, nonEquity, offshoreWeight, nonEquityWeight };
  }

  const m = measure(sa);
  if (!m) return null;
  const { rows, nonEquity, offshoreWeight, nonEquityWeight } = m;

  // Only worth a second pass when an overlay was actually applied. A month with no future,
  // or with one the index file cannot place, already is its own overlay-free reading, and
  // saying so with null rather than a repeated number keeps the two apart.
  const bare = applied.some(f => f.applied) ? measure(exp.sa) : null;
  const mrec = indexWeightsStore.months[month] || {};

  return {
    value: m.value, rows, futures: applied,
    valueExFutures: bare ? bare.value : null,
    futuresEffect: bare ? m.value - bare.value : null,
    offshorePct: (exp.offshore / exp.total) * 100,
    nonEquityPct: (nonEquity / exp.total) * 100,
    offshoreWeight, nonEquityWeight,
    // both sides are that month's cut by construction — the lookup is keyed on the month
    fundAsOf: exp.asOf, indexMonthEnd: mrec.monthEnd || null,
    // the date of the index actually measured against, not of whichever was parsed last
    indexSourceDate: info.sourceDate || mrec.sourceDate || null,
    consolidated: exp.consolidated,
    sourceSheet: info.sourceSheet, label: info.label
  };
}

/** The same figure across every month both sides cover, for the trend chart. */
function activeShareSeries(fund, indexCode, opts = {}) {
  return listIndexMonths().slice().sort()
    .map(month => {
      const r = computeActiveShare(fund, month, { ...opts, indexCode });
      return r && { month, ...r };
    })
    .filter(Boolean);
}
