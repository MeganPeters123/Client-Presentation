/* UI wiring: uploads, column-mapping modal, rendering, filters, theme, export. */
"use strict";

const state = { aum: [], allocation: [], trades: [], tradeSources: [], holdingsSnapshots: [] }; // tradeSources: [{ fileName, count }]; holdingsSnapshots: [{ fund, fundCode, asOf, total, segments, source, format }]
let pendingUpload = null; // { kind, headers, rows }
let pendingExcludedValues = new Set(); // values checked "exclude" in the row-filter panel
let tradeFilter = { type: "all", search: "", from: "", to: "", source: "all" };
let tradeSort = { key: "date", dir: "desc" };
let selectedFund = "all"; // "all" (consolidated) or a fund name (live or saved-to-history)
let selectedPeriod = "current"; // "current" (live upload) or a "YYYY-MM" saved history month
let hasAutoSelectedPeriod = false; // so a fresh page load with saved history (but no live upload yet) opens on the latest saved month instead of an empty "Current"

/* The position-level cards — look-through, active share, exposure breakdown, top 10 — are
 * four views of one fund, so they follow one choice instead of each keeping its own. They
 * used to default independently to whatever sorted first, which meant reviewing a fund took
 * four identical selections and any two cards could quietly be showing different funds. */
let positionFund = null;
let positionMonth = null;

/** Fund to show in the position-level cards: the last one chosen, else the largest by AUM,
 *  which is a better opening view than whatever happens to be first alphabetically. */
function defaultPositionFund(funds) {
  if (positionFund && funds.includes(positionFund)) return positionFund;
  const months = listAllPeriodMonths();
  if (months.length) {
    const sized = funds
      .map(f => ({ f, snap: getFundSnapshotAtOrBefore(f, months[0]) }))
      .filter(x => x.snap)
      .sort((a, b) => b.snap.total - a.snap.total);
    if (sized.length) return sized[0].f;
  }
  return funds[0];
}

/** Wires a card's fund/period selectors to the shared choice.
 *
 *  "All Funds" is one of the choices rather than a separate control, so the allocation pies
 *  and the cards below can never be on different scopes at once — which they were, and which
 *  made figures that tie exactly look like figures that do not. */
const ALL_FUNDS = "__all__";

function syncPositionSelectors(fundSel, periodSel, { allowAll = true } = {}) {
  const funds = listFundsWithHoldings();
  const opts = (allowAll ? [`<option value="${ALL_FUNDS}">All Funds (Consolidated)</option>`] : [])
    .concat(funds.map(f => `<option value="${escAttr(f)}">${f}</option>`));
  fundSel.innerHTML = opts.join("");
  const wanted = positionFund && (positionFund === ALL_FUNDS || funds.includes(positionFund))
    ? positionFund : defaultPositionFund(funds);
  // a card that cannot do consolidated still follows the shared month, but shows one fund
  fundSel.value = (wanted === ALL_FUNDS && !allowAll) ? defaultPositionFund(funds) : wanted;
  if (allowAll) positionFund = fundSel.value;

  if (!periodSel) return { fund: fundSel.value, month: positionMonth };
  const months = fundSel.value === ALL_FUNDS
    ? listAllPeriodMonths() : listHoldingMonthsForFund(fundSel.value);   // newest first
  periodSel.innerHTML = months.map(m => `<option value="${m}">${monthLabelFromKey(m)}</option>`).join("");
  periodSel.value = months.includes(positionMonth) ? positionMonth : months[0];
  positionMonth = periodSel.value;
  return { fund: fundSel.value, month: positionMonth };
}

/** Any card's selector changing moves them all, so the page always shows one fund. */
function onPositionSelectionChange(fundSel, periodSel) {
  positionFund = fundSel.value;
  if (periodSel) positionMonth = periodSel.value;
  renderAllocationSection();
  renderLookThroughSection();
  renderActiveShareSection();
  renderBreakdownSection();
  renderHoldingsSections();
}

/* ---------- theme ---------- */
(function initTheme() {
  let saved = null;
  try { saved = localStorage.getItem("aum-dashboard-theme"); } catch (e) {}
  if (saved) document.documentElement.setAttribute("data-theme", saved);
  document.getElementById("themeToggle").addEventListener("click", () => {
    const cur = document.documentElement.getAttribute("data-theme") ||
      (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    const next = cur === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    try { localStorage.setItem("aum-dashboard-theme", next); } catch (e) {}
    // Every chart reads its ink, grid and surface colours from the stylesheet when it is
    // built, and the fills pick their theme step the same way, so a chart drawn under the
    // other theme keeps that theme's colours until it is drawn again. Only the two oldest
    // charts were being redrawn here; the rest kept stale axes, stale slice gaps and - once
    // the palette gained a dark step - stale fills.
    renderAll();
  });
})();

/* ---------- data panel collapse ---------- */
document.getElementById("dataPanelHead").addEventListener("click", () => {
  document.getElementById("dataPanel").classList.toggle("collapsed");
});

/** Fund names and tickers come from uploaded files, so they can't be trusted raw in markup. */
function escAttr(s) {
  return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

/* ---------- toast ---------- */
let toastTimer = null;
function showToast(msg) {
  const t = document.getElementById("toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 2600);
}

/* ---------- upload wiring ---------- */
// every slot in the Data panel has to be named here — a slot left off this list still
// renders, and still looks droppable, while having no handler of any kind behind it
["aum", "allocation", "trades", "holdings", "saincome", "indexweights", "gics",
 "attribution"].forEach(kind => {
  const slot = document.getElementById("slot-" + kind);
  const input = document.getElementById("file-" + kind);
  // Attribution is a file per fund, so all of them are taken in one go rather than making
  // someone drop four files one at a time and watch four toasts.
  const many = kind === "attribution";
  const take = files => {
    if (!files.length) return;
    if (many) handleUploadMany(kind, Array.from(files));
    else handleUpload(kind, files[0]);
  };
  slot.addEventListener("click", () => input.click());
  slot.addEventListener("dragover", e => { e.preventDefault(); slot.classList.add("drag"); });
  slot.addEventListener("dragleave", () => slot.classList.remove("drag"));
  slot.addEventListener("drop", e => {
    e.preventDefault(); slot.classList.remove("drag");
    take(e.dataTransfer.files);
  });
  input.addEventListener("change", () => { take(input.files); input.value = ""; });
});

async function handleUpload(kind, file) {
  if (kind === "holdings") { await handleHoldingsUpload(file); return; }
  if (kind === "saincome") { await handleSaIncomeUpload(file); return; }
  if (kind === "indexweights") { await handleIndexWeightsUpload(file); return; }
  if (kind === "gics") { await handleGicsUpload(file); return; }
  try {
    const { headers, rows } = await parseFile(file);
    pendingUpload = { kind, headers, rows, fileName: file.name };
    openMappingModal(kind, headers);
  } catch (err) {
    console.error(err);
    showToast("Could not read that file: " + err.message);
  }
}

/* ---------- fund holdings (auto-detected format, no mapping step) ---------- */
async function handleHoldingsUpload(file) {
  try {
    const snapshots = await parseHoldingsFile(file);
    snapshots.forEach(snap => {
      state.holdingsSnapshots = state.holdingsSnapshots.filter(s => s.fund !== snap.fund);
      state.holdingsSnapshots.push(snap);
    });
    renderHoldingsSourceList();
    const names = snapshots.map(s => s.fund).join(", ");
    showToast(`Fund Holdings loaded — ${names} (${snapshots[0].format})`);
    renderAll();
  } catch (err) {
    console.error(err);
    showToast("Could not read that file: " + err.message);
  }
}

/* ---------- SA revenue split (research workbook) ---------- */
async function handleSaIncomeUpload(file) {
  try {
    const res = await importSaIncFromFile(file);
    renderSaIncomeSourceList();
    renderLookThroughSection();
    renderAllocationCompare();
    // blank cells count as 0% SA by ruling, so say how many were read that way rather than
    // letting a half-filled tab look fully researched
    const blanks = (res.blankAsZero || []).length;
    showToast(`SA revenue split loaded — ${res.tickers} tickers`
      + (blanks ? `, ${blanks} blank cell(s) read as 0% SA` : ""));
    if (blanks) console.info("Blank SA revenue cells read as 0%:", res.blankAsZero);
    // a value above 100% is almost certainly a stray decimal, and would multiply that
    // company's SA weighting on a client slide — say so rather than dropping it silently
    if (res.suspicious.length) {
      const list = res.suspicious.map(s => `${s.ticker} (${s.value})`).join(", ");
      console.warn("Ignored SA revenue percentages above 100%:", res.suspicious);
      setTimeout(() => showToast(`Ignored ${res.suspicious.length} value(s) above 100%: ${list}`), 2800);
    }
  } catch (err) {
    console.error(err);
    showToast("Could not read that file: " + err.message);
  }
}

/** Ask before something goes that cannot be brought back.
 *
 *  A native confirm on purpose. It cannot be missed, it cannot be clicked through by
 *  accident, and a prettier modal of our own would be exactly as safe. What matters is the
 *  wording: what goes, and whether it goes for everybody or only here. Those are different
 *  mistakes, and until now neither of them asked.
 */
function confirmDestructive(what, shared) {
  return window.confirm(
    what + "\n\n"
    + (shared
        ? "This is part of the shared store, so it goes for everyone signed in, not just "
          + "this browser."
        : "This browser only. Everyone else keeps theirs, and uploading the file again "
          + "brings it back.")
    + "\n\nThere is no undo."
  );
}

function renderSaIncomeSourceList() {
  const slot = document.getElementById("slot-saincome");
  const list = document.getElementById("saIncomeSourceList");
  const status = document.getElementById("status-saincome");
  const counts = saIncCounts();
  if (!counts.tickers && !counts.manual && !counts.listing) {
    slot.classList.remove("loaded");
    status.textContent = "";
    list.innerHTML = "";
    return;
  }
  slot.classList.add("loaded");
  status.textContent = `${counts.valued} of ${counts.tickers} researched`;
  const chip = (label, n, clear, title) =>
    `<div class="source-chip"><span>${label}</span><span class="n">${n}</span>
       <span class="rm" data-clear="${clear}" title="${title}">✕</span></div>`;
  list.innerHTML =
    (saIncStore.fileName ? chip(saIncStore.sheetName || saIncStore.fileName, counts.tickers, "source", "Remove this file") : "") +
    (counts.manual ? chip("Your revenue splits", counts.manual, "manual", "Clear all manual revenue splits") : "") +
    (counts.listing ? chip("Your listing calls", counts.listing, "listing", "Clear all listing overrides") : "");
  list.querySelectorAll(".rm").forEach(el => el.addEventListener("click", ev => {
    ev.stopPropagation();
    const which = el.dataset.clear;
    // the two bulk ones are the research itself — splits and calls made by hand, position
    // by position, and nowhere else
    const ask = which === "source"
      ? `Remove ${saIncStore.sheetName || saIncStore.fileName}, and the ${counts.tickers} `
        + `researched ticker${counts.tickers === 1 ? "" : "s"} it carries?`
      : which === "manual"
        ? `Clear ${counts.manual === 1 ? "the one revenue split" : `all ${counts.manual} revenue splits`} set by hand?`
        : `Clear ${counts.listing === 1 ? "the one listing call" : `all ${counts.listing} listing calls`} made by hand?`;
    if (!confirmDestructive(ask, true)) return;
    if (which === "source") clearSaIncSource();
    else if (which === "manual") Object.keys(saIncStore.manual).forEach(clearManualSaInc);
    else Object.keys(saIncStore.listing).forEach(t => setListingOverride(t, null));
    renderSaIncomeSourceList();
    renderLookThroughSection();
    renderAllocationCompare();
  }));
}

/* ---------- attribution (Bloomberg PORT) ---------- */

/** Several files at once, one per fund. Each is reported on its own: a file that cannot be
 *  read must not stop the ones after it, because the usual way this goes wrong is one export
 *  of the four being run with the wrong columns, and the other three are still worth having. */
async function handleUploadMany(kind, files) {
  if (kind !== "attribution") { await handleUpload(kind, files[0]); return; }
  const done = [], failed = [];
  for (const file of files) {
    try {
      const res = await importAttributionFromFile(file);
      done.push(res);
    } catch (err) {
      console.error(file.name, err);
      failed.push(`${file.name}: ${err.message}`);
    }
  }
  renderAttributionSourceList();
  renderAttributionSection();
  if (failed.length) showToast(failed.length === 1 ? `Could not read ${failed[0]}`
    : `${failed.length} files could not be read — see the console`);
  else if (done.length) {
    const withB = done.filter(d => d.hasBenchmark).length;
    // say when a window is new, since nothing is replaced any more and the tab opens on
    // whichever window was selected last — otherwise a first upload looks like it did nothing
    const fresh = new Set(done.filter(d => d.newPeriod).map(d => d.periodKey)).size;
    showToast(`${done.length} fund${done.length > 1 ? "s" : ""} loaded`
      + (withB ? `, ${withB} with benchmark columns` : "")
      + (fresh ? ` — ${fresh} new window${fresh > 1 ? "s" : ""}` : ""));
  }
}

function renderAttributionSourceList() {
  const slot = document.getElementById("slot-attribution");
  const list = document.getElementById("attributionSourceList");
  const status = document.getElementById("status-attribution");
  const periods = listAttributionPeriods();
  if (!periods.length) {
    slot.classList.remove("loaded");
    status.textContent = "";
    list.innerHTML = "";
    return;
  }
  slot.classList.add("loaded");
  const total = periods.reduce((n, k) => n + listAttributionFunds(k).length, 0);
  status.textContent = `${total} fund${total > 1 ? "s" : ""} across `
    + `${periods.length} window${periods.length > 1 ? "s" : ""}`;
  // Grouped by window, because the chips are the only place that shows what is held rather
  // than what is on screen — and a flat list of funds would hide that the same fund is in
  // two of them.
  list.innerHTML = periods.map(k => {
    const funds = listAttributionFunds(k);
    const chips = funds.map(f => {
      const a = attributionFor(f, k);
      return `<div class="source-chip">
        <span>${escAttr(f)}</span>
        <span class="n">${a.hasBenchmark ? "vs " + escAttr(a.benchmark || "index") : "contribution only"}</span>
        <span class="rm" data-period="${escAttr(k)}" data-fund="${escAttr(f)}" title="Remove this fund">✕</span>
      </div>`;
    }).join("");
    return `<div class="source-group">
      <div class="source-group-head">
        <span>${escAttr(attributionPeriodLabel(k))}</span>
        <span class="n">${funds.length} fund${funds.length > 1 ? "s" : ""}</span>
        <span class="rm" data-period="${escAttr(k)}" title="Remove this window">✕</span>
      </div>
      ${chips}
    </div>`;
  }).join("");
  list.querySelectorAll(".rm").forEach(el => el.addEventListener("click", ev => {
    ev.stopPropagation();
    const period = el.dataset.period;
    const label = attributionPeriodLabel(period);
    if (el.dataset.fund) {
      if (!confirmDestructive(`Remove ${el.dataset.fund} from ${label}?`, true)) return;
      removeAttributionFund(period, el.dataset.fund);
    } else {
      const n = listAttributionFunds(period).length;
      if (!confirmDestructive(
        `Remove the whole ${label} window, and `
        + `${n === 1 ? "the one fund" : `all ${n} funds`} in it?`, true)) return;
      removeAttributionPeriod(period);
    }
    renderAttributionSourceList();
    renderAttributionSection();
  }));
}

/** A diverging bar, zero in the middle, scaled to the biggest value shown. */
function attributionBar(value, max) {
  const w = max ? Math.abs(value) / max * 50 : 0;
  const side = value >= 0 ? "good" : "bad";
  const left = value >= 0 ? 50 : 50 - w;
  return `<div class="attr-track"><div class="attr-zero"></div>` +
         `<div class="attr-bar ${side}" style="left:${left}%;width:${w}%"></div></div>`;
}

function renderAttributionSection() {
  const card = document.getElementById("attributionCard");
  const empty = document.getElementById("attributionEmpty");
  const body = document.getElementById("attributionBody");
  const periods = listAttributionPeriods();
  if (!periods.length) {
    card.style.display = "none";
    return;
  }
  card.style.display = "block";
  empty.style.display = "none";
  body.style.display = "block";

  // The window comes first: it decides which funds there are to choose from. A fund chosen
  // under one window is kept when switching to another that also has it, so stepping through
  // windows follows one fund rather than jumping back to the first name every time.
  const periodSel = document.getElementById("attributionPeriod");
  const prevPeriod = periodSel.value;
  periodSel.innerHTML = periods.map(k =>
    `<option value="${escAttr(k)}">${escAttr(attributionPeriodLabel(k))}</option>`).join("");
  periodSel.value = periods.includes(prevPeriod) ? prevPeriod : periods[0];
  periodSel.style.display = periods.length > 1 ? "" : "none";

  const funds = listAttributionFunds(periodSel.value);
  const fundSel = document.getElementById("attributionFund");
  const prev = fundSel.value;
  fundSel.innerHTML = funds.map(f => `<option value="${escAttr(f)}">${escAttr(f)}</option>`).join("");
  fundSel.value = funds.includes(prev) ? prev : funds[0];
  const a = attributionFor(fundSel.value, periodSel.value);

  const countSel = document.getElementById("attributionCount");
  const limit = Number(countSel.value || 10);

  const pc = (v, dp = 2) => v === null || v === undefined ? "—"
    : `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(dp)}%`;
  const plain = (v, dp = 2) => v === null || v === undefined ? "—" : `${v.toFixed(dp)}%`;
  const cls = v => v === null || v === undefined ? "" : (v >= 0 ? "delta-up" : "delta-down");

  document.getElementById("attributionSubtitle").textContent =
    `${fundSel.value} · ${attributionPeriodLabel(periodSel.value)}`;
  document.getElementById("attributionHeadlineSub").textContent = a.hasBenchmark
    ? `Measured against ${a.benchmark || "the index"}`
    : "This export carried no benchmark columns, so there is no comparison to an index";

  const kpi = (label, value, sub, klass) =>
    `<div class="kpi"><div class="label">${escAttr(label)}</div>` +
    `<div class="value ${klass || ""}">${value}</div>` +
    `<div class="delta">${escAttr(sub || "")}</div></div>`;
  const kpis = [kpi("Fund return", pc(a.fundReturn), "over the period", cls(a.fundReturn))];
  if (a.hasBenchmark) {
    kpis.push(kpi(`${a.benchmark || "Index"} return`, pc(a.bmrkReturn), "same period", cls(a.bmrkReturn)));
    kpis.push(kpi("Active return", pc(a.activeReturn), "fund less index", cls(a.activeReturn)));
  }
  kpis.push(kpi("Unexplained", pc(a.residual, 3), "residual, not attributed to a holding"));
  document.getElementById("attributionKpis").innerHTML = kpis.join("");

  const warn = [];
  const unnamed = a.rows.filter(r => !r.named).length;
  if (unnamed) {
    // Nearly all of these are index members the fund does not hold, so there is no holding
    // row anywhere to take a name from. The index weights file carries one per constituent
    // and is the only source for them, but weights saved before that column was read have
    // no names in them — hence the specific instruction rather than a shrug.
    const haveIndexNames = Object.values((typeof indexWeightsStore !== "undefined"
      && indexWeightsStore.months) || {}).some(m =>
      Object.values(m.indices || {}).some(i => i.names && Object.keys(i.names).length));
    const many = unnamed > 1;
    // A line the fund has no weight in is one the index holds and it does not, so the index
    // weights file is the only place its name can come from. Only say so when that is
    // actually what these are: with one unmatched money-market line, telling someone to
    // re-upload the weights sends them to fix something that was never the problem.
    const fromIndex = a.rows.filter(r => !r.named && (r.wgt === null || r.wgt === undefined)).length;
    warn.push(`${unnamed} line${many ? "s" : ""} could not be matched to a name and `
      + `${many ? "show" : "shows"} the Bloomberg identifier instead. `
      + `${many ? "They are" : "It is"} still counted in every total.`
      + (!haveIndexNames && fromIndex ? ` ${fromIndex} of them ${fromIndex > 1 ? "are" : "is"} `
          + `in the index but not this fund — upload the Index Weights file again on the `
          + `Data tab to name ${fromIndex > 1 ? "those" : "it"}.` : ""));
  }
  if (!a.hasBenchmark && a.benchmark) {
    warn.push(`The export names ${escAttr(a.benchmark)} as its benchmark but carries no benchmark `
      + `columns, so only contribution is shown. Nothing here is measured against an index.`);
  }
  document.getElementById("attributionWarnings").innerHTML =
    warn.map(w => `<div class="gap-note">${w}</div>`).join("");

  /* ---- what drove the return ---- */
  const contrib = a.rows.filter(r => r.ctr !== null && r.ctr !== undefined)
                        .sort((x, y) => y.ctr - x.ctr);
  const pick = rows => (limit && rows.length > limit * 2)
    ? [...rows.slice(0, limit), ...rows.slice(-limit)] : rows;
  const shownC = pick(contrib);
  const maxC = Math.max(...shownC.map(r => Math.abs(r.ctr)), 0) || 1;
  const label = r => escAttr(r.name + (r.expiry ? ` · ${r.expiry}` : ""));
  document.querySelector("#attributionContribTable tbody").innerHTML = shownC.map(r => `
    <tr>
      <td>${label(r)}</td>
      <td class="num">${plain(r.wgt)}</td>
      <td class="num ${cls(r.ret)}">${pc(r.ret)}</td>
      <td class="num attr-strong ${cls(r.ctr)}">${pc(r.ctr, 3)}</td>
      <td class="bar-col">${attributionBar(r.ctr, maxC)}</td>
    </tr>`).join("");
  document.getElementById("attributionContribSub").textContent =
    `Weight times return, in points of the fund's ${pc(a.fundReturn)}. `
    + (limit && contrib.length > limit * 2
        ? `Top ${limit} and bottom ${limit} of ${contrib.length} holdings.`
        : `All ${contrib.length} holdings.`)
    + ` They add to ${pc(a.holdingsCtr, 3)}, and the rest is the residual above.`;

  /* ---- against the index ---- */
  const step = document.getElementById("attributionAttrStep");
  if (!a.hasBenchmark) {
    step.style.display = "none";
  } else {
    step.style.display = "";
    // The chart answers "where did the fund differ", the table "what did differing earn",
    // so each is sorted and picked on its own measure. Showing the table's selection on the
    // chart would rank positions by weight while having chosen them by return, which is the
    // kind of chart that looks fine and means nothing.
    // Equities only narrows this step alone. The step above must keep every line, because
    // its whole claim is that the contributions add up to the fund return, and a filtered
    // version of that is simply a wrong number.
    const equityOnly = document.getElementById("attributionEquityOnly").checked;
    const inScope = r => !equityOnly || attributionIsEquity(r);
    const setAside = equityOnly ? a.rows.filter(r => !attributionIsEquity(r)
      && ((r.aWgt !== null && r.aWgt !== undefined && r.aWgt !== 0)
          || (r.attr !== null && r.attr !== undefined))) : [];

    const byWeight = a.rows.filter(r => inScope(r)
                           && r.aWgt !== null && r.aWgt !== undefined && r.aWgt !== 0)
                           .sort((x, y) => y.aWgt - x.aWgt);
    const shownW = pick(byWeight).map(r => ({
      label: r.name + (r.expiry ? ` · ${r.expiry}` : ""),
      aWgt: r.aWgt, wgt: r.wgt, bWgt: r.bWgt, attr: r.attr
    }));
    renderAttributionWeightChart(shownW);
    const over = byWeight.filter(r => r.aWgt > 0).length;
    const notHeld = byWeight.filter(r => r.wgt === null || r.wgt === undefined).length;
    // Named and totalled rather than silently removed: the cash and the futures are a real
    // part of why the fund did not track the index, and someone reading an equities-only
    // chart is entitled to know how much was put to one side to get it.
    let aside = "";
    if (setAside.length) {
      const w = setAside.reduce((t, r) => t + (r.aWgt || 0), 0);
      const e = setAside.reduce((t, r) => t + (r.attr || 0), 0);
      const kinds = [...new Set(setAside.map(r => attributionKind(r).toLowerCase()))].sort();
      aside = ` Set aside: ${setAside.length} non-equity line${setAside.length > 1 ? "s" : ""} `
        + `(${kinds.join(", ")}), ${pc(w)} of active weight and ${pc(e, 3)} of effect.`;
    }
    document.getElementById("attributionWeightSub").textContent =
      `Fund weight less ${a.benchmark || "index"} weight, biggest positions either way. `
      + `${over} of ${byWeight.length} are overweights`
      + (notHeld ? `, and ${notHeld} are index members the fund did not hold at all.` : ".")
      + aside;

    const attr = a.rows.filter(r => inScope(r) && r.attr !== null && r.attr !== undefined)
                       .sort((x, y) => y.attr - x.attr);
    const shownA = pick(attr);
    const maxA = Math.max(...shownA.map(r => Math.abs(r.attr)), 0) || 1;
    document.querySelector("#attributionAttrTable tbody").innerHTML = shownA.map(r => `
      <tr>
        <td>${label(r)}</td>
        <td class="num">${plain(r.wgt)}</td>
        <td class="num">${plain(r.bWgt)}</td>
        <td class="num ${cls(r.aWgt)}">${pc(r.aWgt)}</td>
        <td class="num attr-strong ${cls(r.attr)}">${pc(r.attr, 3)}</td>
        <td class="bar-col">${attributionBar(r.attr, maxA)}</td>
      </tr>`).join("");
    document.getElementById("attributionAttrSub").textContent =
      `Against ${a.benchmark || "the index"}. A holding the fund does not own still appears, `
      + `because not owning something the index holds is itself a decision. `
      + (limit && attr.length > limit * 2
          ? `Top ${limit} and bottom ${limit} of ${attr.length}.`
          : `All ${attr.length}.`);
  }
}

/* ---------- index weights (for active share) ---------- */
async function handleIndexWeightsUpload(file) {
  try {
    const res = await importIndexWeightsFromFile(file);
    renderIndexWeightsSourceList();
    renderActiveShareSection();
    // The weights decide whether a future can be spread into its index, so the allocation
    // depends on them as much as active share does. Without this the look-through kept the
    // figures and the note it had before the upload — a fund reading 84.2% equity and
    // 13.9% cash, still asking for the weights that were by then loaded.
    renderLookThroughSection();
    renderAllocationCompare();
    showToast(`Index weights loaded — ${res.months} months, ${res.indices.join(", ")}`);
  } catch (err) {
    console.error(err);
    showToast("Could not read that file: " + err.message);
  }
}

function renderIndexWeightsSourceList() {
  const slot = document.getElementById("slot-indexweights");
  const list = document.getElementById("indexWeightsSourceList");
  const status = document.getElementById("status-indexweights");
  const months = listIndexMonths();
  if (!months.length) {
    slot.classList.remove("loaded");
    status.textContent = "";
    list.innerHTML = "";
    return;
  }
  slot.classList.add("loaded");
  status.textContent = `${months.length} month${months.length > 1 ? "s" : ""} loaded`;
  const codes = [...new Set(months.flatMap(listIndexCodes))];
  list.innerHTML = `
    <div class="source-chip">
      <span>${escAttr(indexWeightsStore.fileName || "index weights")}</span>
      <span class="n">${codes.join(", ")}</span>
      <span class="rm" title="Remove">✕</span>
    </div>`;
  list.querySelector(".rm").addEventListener("click", ev => {
    ev.stopPropagation();
    if (!confirmDestructive(
      `Remove ${indexWeightsStore.fileName || "the index weights"}, and `
      + `${months.length === 1 ? "the one month" : `all ${months.length} months`} of weights in it?`,
      true)) return;
    clearIndexWeights();
    renderIndexWeightsSourceList();
    renderActiveShareSection();
    renderLookThroughSection();   // the allocation unsizes its futures again
    renderAllocationCompare();
  });
}

function removeFundSnapshot(fundName) {
  state.holdingsSnapshots = state.holdingsSnapshots.filter(s => s.fund !== fundName);
  if (selectedFund === fundName) selectedFund = "all";
  renderHoldingsSourceList();
  renderAll();
}

function renderHoldingsSourceList() {
  const slot = document.getElementById("slot-holdings");
  const list = document.getElementById("holdingsSourceList");
  const status = document.getElementById("status-holdings");
  if (!state.holdingsSnapshots.length) {
    slot.classList.remove("loaded");
    status.textContent = "";
    list.innerHTML = "";
    return;
  }
  slot.classList.add("loaded");
  status.textContent = `${state.holdingsSnapshots.length} fund${state.holdingsSnapshots.length > 1 ? "s" : ""} loaded`;
  list.innerHTML = state.holdingsSnapshots.map(s => `
    <div class="source-chip">
      <span>${s.fund}</span>
      <span class="n">${fmtCurrency(s.total)}</span>
      <span class="rm" data-fund="${s.fund.replace(/"/g, "&quot;")}" title="Remove this fund">✕</span>
    </div>`).join("");
  list.querySelectorAll(".rm").forEach(el => {
    el.addEventListener("click", ev => {
      ev.stopPropagation();
      if (!confirmDestructive(`Remove ${el.dataset.fund} from what is loaded here?`, false)) return;
      removeFundSnapshot(el.dataset.fund);
    });
  });
}

/* ---------- column mapping modal ---------- */
const KIND_LABEL = { aum: "AUM History", allocation: "Asset Allocation", trades: "Trade Records" };

function openMappingModal(kind, headers) {
  const defs = FIELD_DEFS[kind];
  const guess = guessMapping(headers, defs);
  document.getElementById("mapTitle").textContent = "Match your columns — " + KIND_LABEL[kind];
  document.getElementById("mapHint").textContent = `${pendingUpload.fileName} · ${pendingUpload.rows.length} rows detected. Check the mapping below.`;

  const wrap = document.getElementById("mapFields");
  wrap.innerHTML = "";
  const grid = document.createElement("div");
  grid.className = "map-grid";
  defs.forEach(def => {
    const field = document.createElement("div");
    field.className = "field";
    const label = document.createElement("label");
    label.textContent = def.label + (def.optional ? " (optional)" : "");
    const select = document.createElement("select");
    select.dataset.fieldKey = def.key;
    if (def.optional) {
      const noneOpt = document.createElement("option");
      noneOpt.value = ""; noneOpt.textContent = "— none —";
      select.appendChild(noneOpt);
    }
    headers.forEach(h => {
      const opt = document.createElement("option");
      opt.value = h; opt.textContent = h;
      if (guess[def.key] === h) opt.selected = true;
      select.appendChild(opt);
    });
    field.appendChild(label);
    field.appendChild(select);
    grid.appendChild(field);
  });
  wrap.appendChild(grid);
  setupFilterSection(headers);
  document.getElementById("mapModal").style.display = "flex";
}

/* ---------- row-exclusion filter (e.g. drop non-trade rows from a mixed ledger export) ---------- */
function setupFilterSection(headers) {
  pendingExcludedValues = new Set();
  const section = document.getElementById("mapFilterSection");
  const toggle = document.getElementById("mapFilterToggle");
  const body = document.getElementById("mapFilterBody");
  const colSelect = document.getElementById("mapFilterColumn");
  const valuesWrap = document.getElementById("mapFilterValues");

  section.style.display = "block";
  body.style.display = "none";
  toggle.classList.remove("open");
  colSelect.innerHTML = '<option value="">— none —</option>' +
    headers.map(h => `<option value="${h.replace(/"/g, "&quot;")}">${h}</option>`).join("");
  valuesWrap.innerHTML = "";

  toggle.onclick = () => {
    const open = body.style.display !== "none";
    body.style.display = open ? "none" : "block";
    toggle.classList.toggle("open", !open);
  };

  colSelect.onchange = () => {
    pendingExcludedValues = new Set();
    renderFilterValues(colSelect.value);
  };
}

function renderFilterValues(column) {
  const valuesWrap = document.getElementById("mapFilterValues");
  if (!column || !pendingUpload) { valuesWrap.innerHTML = ""; return; }
  const counts = new Map();
  for (const row of pendingUpload.rows) {
    const raw = row[column];
    const val = raw == null ? "(blank)" : String(raw).trim() || "(blank)";
    counts.set(val, (counts.get(val) || 0) + 1);
  }
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  valuesWrap.innerHTML = sorted.map(([val, n]) => `
    <div class="filter-value-row">
      <input type="checkbox" data-val="${val.replace(/"/g, "&quot;")}">
      <label>${val}<span class="n">${n}</span></label>
    </div>`).join("") + `<div class="filter-hint" style="padding:6px 10px 8px;">Tick the values to exclude — everything unticked stays in.</div>`;
  valuesWrap.querySelectorAll("input[type=checkbox]").forEach(cb => {
    cb.addEventListener("change", () => {
      if (cb.checked) pendingExcludedValues.add(cb.dataset.val);
      else pendingExcludedValues.delete(cb.dataset.val);
    });
  });
}

document.getElementById("mapCancel").addEventListener("click", () => {
  document.getElementById("mapModal").style.display = "none";
  pendingUpload = null;
});

document.getElementById("mapConfirm").addEventListener("click", () => {
  if (!pendingUpload) return;
  const { kind, rows } = pendingUpload;
  const selects = document.querySelectorAll("#mapFields select");
  const mapping = {};
  selects.forEach(s => { mapping[s.dataset.fieldKey] = s.value; });

  const required = FIELD_DEFS[kind].filter(d => !d.optional);
  const missing = required.filter(d => !mapping[d.key]);
  if (missing.length) {
    showToast("Please map: " + missing.map(d => d.label).join(", "));
    return;
  }

  const filterColumn = document.getElementById("mapFilterColumn").value;
  let sourceRows = rows;
  if (filterColumn && pendingExcludedValues.size) {
    sourceRows = rows.filter(row => {
      const raw = row[filterColumn];
      const val = raw == null ? "(blank)" : String(raw).trim() || "(blank)";
      return !pendingExcludedValues.has(val);
    });
    if (!sourceRows.length) {
      showToast("That excludes every row — untick at least one value.");
      return;
    }
  }

  const records = applyMapping(kind, sourceRows, mapping);
  if (!records.length) {
    showToast("None of the rows could be read with that mapping — check the file and try again.");
    return;
  }
  document.getElementById("mapModal").style.display = "none";

  if (kind === "trades") {
    addTradeSource(pendingUpload.fileName, records);
  } else {
    state[kind] = records;
    const slot = document.getElementById("slot-" + kind);
    slot.classList.add("loaded");
    document.getElementById("status-" + kind).textContent = `${records.length} rows loaded`;
  }

  showToast(`${KIND_LABEL[kind]} loaded — ${records.length} rows`);
  pendingUpload = null;
  renderAll();
});

/* ---------- trade sources (multi-file merge) ---------- */
function addTradeSource(fileName, records) {
  records.forEach(r => { r.source = fileName; });
  // re-uploading the same file name replaces just that file's rows
  state.trades = state.trades.filter(t => t.source !== fileName).concat(records);
  const existing = state.tradeSources.find(s => s.fileName === fileName);
  if (existing) existing.count = records.length;
  else state.tradeSources.push({ fileName, count: records.length });
  renderTradeSourceChips();
}

function removeTradeSource(fileName) {
  state.trades = state.trades.filter(t => t.source !== fileName);
  state.tradeSources = state.tradeSources.filter(s => s.fileName !== fileName);
  if (tradeFilter.source === fileName) tradeFilter.source = "all";
  renderTradeSourceChips();
  renderAll();
}

function renderTradeSourceChips() {
  const slot = document.getElementById("slot-trades");
  const list = document.getElementById("tradeSourceList");
  const status = document.getElementById("status-trades");
  if (!state.tradeSources.length) {
    slot.classList.remove("loaded");
    status.textContent = "";
    list.innerHTML = "";
    return;
  }
  slot.classList.add("loaded");
  const total = state.trades.length;
  status.textContent = `${state.tradeSources.length} file${state.tradeSources.length > 1 ? "s" : ""} · ${total} rows loaded`;
  list.innerHTML = state.tradeSources.map(s => `
    <div class="source-chip">
      <span>${s.fileName}</span>
      <span class="n">${s.count}</span>
      <span class="rm" data-file="${s.fileName.replace(/"/g, "&quot;")}" title="Remove this file">✕</span>
    </div>`).join("");
  list.querySelectorAll(".rm").forEach(el => {
    el.addEventListener("click", ev => {
      ev.stopPropagation();
      if (!confirmDestructive(`Remove ${el.dataset.file} from what is loaded here?`, false)) return;
      removeTradeSource(el.dataset.file);
    });
  });
}

/* ---------- allocation helpers ---------- */
function computeAllocationSegments(records) {
  const total = records.reduce((s, r) => s + (r.value || 0), 0);
  return records
    .map(r => ({ category: r.category, value: r.value, pct: total ? (r.value / total) * 100 : 0 }))
    .sort((a, b) => b.value - a.value);
}

/* ---------- fund holdings: consolidation + the single source of truth for "active" allocation ---------- */
function computeConsolidatedFundSegments() {
  const byCategory = new Map();
  state.holdingsSnapshots.forEach(snap => {
    snap.segments.forEach(seg => byCategory.set(seg.category, (byCategory.get(seg.category) || 0) + seg.value));
  });
  const total = [...byCategory.values()].reduce((s, v) => s + v, 0);
  return [...byCategory.entries()]
    .map(([category, value]) => ({ category, value, pct: total ? (value / total) * 100 : 0 }))
    .sort((a, b) => b.value - a.value);
}

function segmentsFromSnapshot(snap) {
  const total = snap.total;
  return snap.segments
    .map(s => ({ category: s.category, value: s.value, pct: total ? (s.value / total) * 100 : 0 }))
    .sort((a, b) => b.value - a.value);
}

/** Segments feeding the Asset Allocation card — Fund Holdings takes
 *  priority over the manually-uploaded Asset Allocation file whenever any holdings are loaded.
 *  Respects both the fund selector and the period selector (live upload vs. a saved month). */
function getActiveAllocationSegments() {
  if (selectedPeriod !== "current") {
    if (selectedFund === "all") {
      const cons = getConsolidatedAtPeriod(selectedPeriod);
      if (cons.total) return { segments: cons.segments, label: `Consolidated, as of ${monthLabelFromKey(selectedPeriod)}` };
    } else {
      const snap = getFundSnapshotAtOrBefore(selectedFund, selectedPeriod);
      if (snap) return { segments: segmentsFromSnapshot(snap), label: `${snap.fund} — ${monthLabelFromKey(snap.period)}` };
    }
    return { segments: [], label: `No saved data for ${monthLabelFromKey(selectedPeriod)}` };
  }
  if (state.holdingsSnapshots.length) {
    if (selectedFund === "all") {
      return { segments: computeConsolidatedFundSegments(), label: `Consolidated across ${state.holdingsSnapshots.length} fund${state.holdingsSnapshots.length > 1 ? "s" : ""}` };
    }
    const snap = state.holdingsSnapshots.find(s => s.fund === selectedFund);
    if (snap) return { segments: segmentsFromSnapshot(snap), label: snap.fund };
  }
  return { segments: computeAllocationSegments(state.allocation), label: "Uploaded allocation file" };
}

/** Trend points (oldest -> newest) for the currently-selected fund (or consolidated across all
 *  funds with any saved history), from saved history plus today's live upload as the latest point. */
function computeFundTrendPoints() {
  const points = [];
  if (selectedFund === "all") {
    listAllPeriodMonths().slice().reverse().forEach(month => {
      const cons = getConsolidatedAtPeriod(month);
      if (cons.total) points.push({ label: monthLabelFromKey(month), value: cons.total });
    });
    if (state.holdingsSnapshots.length) {
      points.push({ label: "Current", value: state.holdingsSnapshots.reduce((s, snap) => s + snap.total, 0) });
    }
  } else {
    listPeriodsForFund(selectedFund).slice().reverse().forEach(snap => {
      points.push({ label: monthLabelFromKey(snap.period), value: snap.total });
    });
    const live = state.holdingsSnapshots.find(s => s.fund === selectedFund);
    if (live) points.push({ label: "Current", value: live.total });
  }
  return points;
}

/* ---------- KPI row ---------- */
/** The headline AUM figure, from a live upload if there is one, otherwise from the saved
 *  month being viewed — with the month-on-month move, which is the first thing anyone asks
 *  of a total. Returns null when there is nothing to total. */
function totalAumTile() {
  if (state.holdingsSnapshots.length && selectedPeriod === "current") {
    const total = state.holdingsSnapshots.reduce((s, snap) => s + snap.total, 0);
    const n = state.holdingsSnapshots.length;
    return { label: "Total AUM", value: "R " + fmtCurrency(total),
             delta: `across ${n} fund${n > 1 ? "s" : ""}`, deltaClass: "" };
  }
  const months = listAllPeriodMonths();          // newest first
  if (!months.length) return null;
  const month = selectedPeriod !== "current" && months.includes(selectedPeriod)
    ? selectedPeriod : months[0];

  if (selectedFund !== "all") {
    const snap = getFundSnapshotAtOrBefore(selectedFund, month);
    if (!snap) return null;
    return { label: "Fund AUM", value: "R " + fmtCurrency(snap.total),
             delta: `${snap.fund} — ${monthLabelFromKey(snap.period)}`, deltaClass: "" };
  }

  const cons = getConsolidatedAtPeriod(month);
  if (!cons.total) return null;
  const prevMonth = months[months.indexOf(month) + 1];
  const prev = prevMonth ? getConsolidatedAtPeriod(prevMonth) : null;
  const pct = prev && prev.total ? ((cons.total - prev.total) / prev.total) * 100 : null;
  return {
    label: "Total AUM", value: "R " + fmtCurrency(cons.total),
    delta: pct != null
      ? `${pct >= 0 ? "+" : ""}${pct.toFixed(1)}% on ${monthLabelFromKey(prevMonth)} · ${cons.funds.length} funds`
      : `${cons.funds.length} funds · ${monthLabelFromKey(month)}`,
    deltaClass: pct != null ? (pct >= 0 ? "up" : "down") : ""
  };
}

/** Opens on the newest saved month when there is no live upload.
 *
 *  This has to happen before anything reads the selected period, not as a side effect of
 *  the funds table rendering — that ran after the KPI row, so a fresh import drew its
 *  headline tiles against a period that had not been chosen yet and the allocation tile
 *  came out empty until something else triggered a redraw. */
function autoSelectPeriod(months) {
  // and only once there is something to choose from: the page renders once on load, before
  // any file is imported, and latching the flag there spent the one shot on an empty
  // history — so the month was never selected and the allocation tile stayed blank
  if (hasAutoSelectedPeriod || !months.length) return;
  hasAutoSelectedPeriod = true;
  if (!state.holdingsSnapshots.length) selectedPeriod = months[0];
}

function renderKpis() {
  const row = document.getElementById("kpiRow");
  const tiles = [];

  if (state.aum.length) {
    const sorted = state.aum.slice().sort((a, b) => a.date - b.date);
    const latest = sorted[sorted.length - 1];
    const prev = sorted.length > 1 ? sorted[sorted.length - 2] : null;
    const delta = prev ? ((latest.aum - prev.aum) / prev.aum) * 100 : null;
    tiles.push({
      label: "Latest AUM", value: "R " + fmtCurrency(latest.aum),
      delta: delta != null ? `${delta >= 0 ? "+" : ""}${delta.toFixed(1)}% vs prior period` : null,
      deltaClass: delta != null ? (delta >= 0 ? "up" : "down") : ""
    });
    const first = sorted[0];
    const totalChange = ((latest.aum - first.aum) / first.aum) * 100;
    tiles.push({
      label: "Change over period", value: `${totalChange >= 0 ? "+" : ""}${totalChange.toFixed(1)}%`,
      delta: `${sorted[0].date.toLocaleDateString()} → ${latest.date.toLocaleDateString()}`, deltaClass: ""
    });
  }

  // Total AUM used to appear only for a live upload, so the headline number vanished the
  // moment you browsed a saved month — which is the normal way this is used. Saved history
  // answers the same question, so fall back to it rather than showing nothing.
  const aumTile = totalAumTile();
  if (aumTile) tiles.push(aumTile);

  const { segments: activeSegments, label: activeLabel } = getActiveAllocationSegments();
  if (activeSegments.length) {
    const top = activeSegments[0];
    tiles.push({
      label: "Largest Allocation", value: top.category,
      delta: top.pct.toFixed(1) + "% · " + activeLabel, deltaClass: ""
    });
  }

  if (state.trades.length) {
    const buyTotal = state.trades.filter(t => t.type === "Buy").reduce((s, t) => s + (t.value || 0), 0);
    const sellTotal = state.trades.filter(t => t.type === "Sell").reduce((s, t) => s + (t.value || 0), 0);
    const net = buyTotal - sellTotal;
    tiles.push({
      label: "Trades Loaded", value: state.trades.length,
      delta: `R ${fmtCurrency(net)} net flow`, deltaClass: net >= 0 ? "up" : "down"
    });
  }

  if (!tiles.length) { row.style.display = "none"; return; }
  row.style.display = "grid";
  row.innerHTML = tiles.map(t => `
    <div class="kpi">
      <div class="label">${t.label}</div>
      <div class="value">${t.value}</div>
      ${t.delta ? `<div class="delta ${t.deltaClass}">${t.delta}</div>` : ""}
    </div>`).join("");
}

/* ---------- AUM section ---------- */
function renderAumSection() {
  const card = document.getElementById("aumCard");
  if (!state.aum.length) { card.style.display = "none"; return; }
  card.style.display = "block";
  const sorted = state.aum.slice().sort((a, b) => a.date - b.date);
  document.getElementById("aumSubtitle").textContent =
    `${sorted[0].date.toLocaleDateString()} – ${sorted[sorted.length - 1].date.toLocaleDateString()} · ${sorted.length} periods`;
  renderAumChart(state.aum);
}

/* ---------- Funds Under Management (fund holdings + saved history) ---------- */
document.getElementById("fundSelector").addEventListener("change", e => {
  selectedFund = e.target.value;
  renderFundsSection();
  renderAllocationSection();
});
document.getElementById("periodSelector").addEventListener("change", e => {
  selectedPeriod = e.target.value;
  renderFundsSection();
  renderAllocationSection();
});
document.getElementById("saveHistoryBtn").addEventListener("click", () => {
  if (!state.holdingsSnapshots.length) { showToast("Nothing loaded to save — upload Fund Holdings first."); return; }
  const saved = saveSnapshotsToHistory(state.holdingsSnapshots);
  if (!saved) { showToast("Couldn't save — check the loaded files have a valid as-of date."); return; }
  showToast(`Saved ${saved} fund${saved > 1 ? "s" : ""} to history`);
  renderFundsSection();
  renderHistorySummary();
});

function allKnownFunds() {
  return [...new Set([...state.holdingsSnapshots.map(s => s.fund), ...listAllFundsInHistory()])].sort();
}

function renderFundsSection() {
  const card = document.getElementById("fundsCard");
  const known = allKnownFunds();
  if (!known.length) { card.style.display = "none"; return; }
  card.style.display = "block";

  const fundSel = document.getElementById("fundSelector");
  fundSel.innerHTML = `<option value="all">All Funds (Consolidated)</option>` +
    known.map(f => `<option value="${f.replace(/"/g, "&quot;")}">${f}</option>`).join("");
  fundSel.value = known.includes(selectedFund) ? selectedFund : "all";
  selectedFund = fundSel.value;

  const periodSel = document.getElementById("periodSelector");
  const months = selectedFund === "all" ? listAllPeriodMonths() : listPeriodsForFund(selectedFund).map(s => s.period);
  autoSelectPeriod(months);
  periodSel.innerHTML = `<option value="current">Current Upload</option>` +
    months.map(m => `<option value="${m}">${monthLabelFromKey(m)}</option>`).join("");
  periodSel.value = months.includes(selectedPeriod) ? selectedPeriod : "current";
  selectedPeriod = periodSel.value;

  // table rows: live upload for "Current", else each fund's saved snapshot at-or-before the selected month
  let rows, total, asOfNote, cons = null;
  if (selectedPeriod === "current") {
    rows = state.holdingsSnapshots.map(s => ({ fund: s.fund, total: s.total, asOf: s.asOf }));
    total = rows.reduce((s, r) => s + r.total, 0);
    const asOfDates = rows.map(r => r.asOf).filter(Boolean);
    asOfNote = asOfDates.length ? (new Set(asOfDates.map(d => d.toDateString())).size === 1 ? "as of " + asOfDates[0].toLocaleDateString() : "as-of dates vary across funds — check before presenting") : "";
  } else {
    cons = getConsolidatedAtPeriod(selectedPeriod);
    // every row in rand: the custodian reports the global fund in dollars, and this column
    // is the one place its total used to pass as rand and come out sixteen times too small
    rows = cons.funds.map(s => {
      const rate = cons.currencyAware ? snapshotZarRate(s) : 1;
      return { fund: s.fund, total: (s.total || 0) * (rate || 0), asOf: s.asOf,
               ccy: s.baseCcy, rate, unpriced: !rate };
    });
    total = cons.total;
    asOfNote = `saved period: ${monthLabelFromKey(selectedPeriod)}`;
  }
  rows.sort((a, b) => b.total - a.total);

  document.getElementById("fundsSubtitle").textContent =
    rows.length ? `${selectedPeriod === "current" ? "Consolidated across" : "As saved for"} ${rows.length} fund${rows.length > 1 ? "s" : ""} — R ${fmtCurrency(total)} ${asOfNote}` : "No data for this selection";

  const tbody = document.querySelector("#fundsTable tbody");
  tbody.innerHTML = rows.map(s => `
    <tr>
      <td>${s.fund}${s.rate && s.rate !== 1
            ? ` <span style="color:var(--ink-muted);">· ${s.ccy} ${fmtCurrency(s.total / s.rate)} at ${s.rate.toFixed(4)}</span>`
            : s.unpriced ? ` <span style="color:var(--bad);">· no ${s.ccy} rate</span>` : ""}</td>
      <td class="num">${fmtCurrency(s.total)}</td>
      <td class="num">${total ? (s.total / total * 100).toFixed(1) : "0.0"}%</td>
      <td>${s.asOf ? s.asOf.toLocaleDateString() : "—"}</td>
    </tr>`).join("");

  // The funds do not add up to the firm, and the gap has to be on the page: six mandates
  // hold the global equity fund and the trust holds the feeder that holds it, so that money
  // is in two or three of the rows above and can only count once in the total.
  document.querySelector("#fundsTable tfoot").innerHTML = !cons || !cons.eliminated ? "" : `
    <tr>
      <td style="font-weight:400;">Less: held by one fund in another</td>
      <td class="num delta-down">−${fmtCurrency(cons.eliminated)}</td>
      <td class="num"></td><td></td>
    </tr>
    <tr>
      <td>Consolidated AUM</td>
      <td class="num">R ${fmtCurrency(total)}</td>
      <td class="num">100.0%</td><td></td>
    </tr>`;

  // A fund that stops being saved does not announce itself. It drops out of the consolidated
  // figure, the total simply comes out smaller, and the only trace is a fund count nobody
  // reads — which is indistinguishable from a month where the firm genuinely shrank. Name
  // the funds and the month each was last saved, so a file not yet loaded is told apart from
  // a mandate that has closed. Inside the step, so it travels with the table on export.
  const gapNote = document.getElementById("fundsGapNote");
  const missing = (cons && cons.missing) || [], carried = (cons && cons.carried) || [];
  if (!missing.length && !carried.length) {
    gapNote.style.display = "none";
  } else {
    const label = monthLabelFromKey(selectedPeriod);
    const lastSeen = m => {
      // its own currency where there is no rate to turn it into rand, rather than a dollar
      // figure wearing a rand sign
      const rate = m.baseCcy && m.baseCcy !== "ZAR" ? m.zarRate : 1;
      return rate ? `R ${fmtCurrency(m.total * rate)}` : `${m.baseCcy} ${fmtCurrency(m.total)}`;
    };
    const lines = [];
    if (missing.length) {
      lines.push(`<strong>${missing.length === 1 ? "One fund is" : missing.length + " funds are"} not in this total.</strong> `
        + `Nothing saved for ${missing.length === 1 ? "it" : "them"} within ${MAX_CARRY_FORWARD_MONTHS} months of ${label}: `
        + missing.map(m => `${escAttr(m.fund)} — last saved ${monthLabelFromKey(m.lastPeriod)} at ${lastSeen(m)}`).join("; ")
        + ". A closed mandate belongs here; a file not yet loaded does not.");
    }
    if (carried.length) {
      lines.push(`<strong>${carried.length === 1 ? "One fund stands" : carried.length + " funds stand"} at an older figure.</strong> `
        + carried.map(c => `${escAttr(c.fund)} at its ${monthLabelFromKey(c.period)} total`).join("; ")
        + `, carried forward for want of a ${label} file.`);
    }
    gapNote.innerHTML = lines.join("<br>");
    gapNote.className = missing.length ? "gap-note warn" : "gap-note";
    gapNote.style.display = "block";
  }

  // The trend is its own step, heading and all: one card holding a scrolling table of
  // eighteen funds with a chart pressed underneath it was a lot to take in at once, and as
  // two steps each can be copied on its own as well.
  const trendPoints = computeFundTrendPoints();
  const trendStep = document.getElementById("fundTrendStep");
  if (trendPoints.length >= 2) {
    trendStep.style.display = "block";
    document.getElementById("fundTrendSub").textContent =
      `${trendPoints[0].label} – ${trendPoints[trendPoints.length - 1].label} · every fund at its latest saved figure`;
    renderFundTrendChart(trendPoints);
  } else {
    trendStep.style.display = "none";
  }

  renderCompareSection();
}

function renderHistorySummary() {
  const el = document.getElementById("historySummary");
  const funds = listAllFundsInHistory();
  const months = listAllPeriodMonths();
  el.textContent = funds.length
    ? `${Object.keys(historyStore.periods).length} saved snapshot${Object.keys(historyStore.periods).length > 1 ? "s" : ""} · ${funds.length} fund${funds.length > 1 ? "s" : ""} · ${months.length} month${months.length > 1 ? "s" : ""} (${months.length ? monthLabelFromKey(months[months.length - 1]) + " – " + monthLabelFromKey(months[0]) : ""})`
    : "No history saved yet";
}

document.getElementById("exportHistoryBtn").addEventListener("click", () => {
  if (!Object.keys(historyStore.periods).length) { showToast("No saved history to export yet."); return; }
  exportHistoryToFile();
});
document.getElementById("importHistoryBtn").addEventListener("click", () => {
  document.getElementById("importHistoryFile").click();
});
document.getElementById("importHistoryFile").addEventListener("change", async e => {
  if (!e.target.files.length) return;
  try {
    const { snapshots, tradeMonths } = await importHistoryFromFile(e.target.files[0]);
    const parts = [`${snapshots} saved snapshot${snapshots === 1 ? "" : "s"}`];
    if (tradeMonths) parts.push(`${tradeMonths} month${tradeMonths === 1 ? "" : "s"} of trades`);
    showToast("Imported " + parts.join(" and "));
    renderAll();
  } catch (err) {
    console.error(err);
    showToast("Could not import that file: " + err.message);
  }
  e.target.value = "";
});

/* ---------- Compare Periods ---------- */
["comparePeriodA", "comparePeriodB"].forEach(id => {
  document.getElementById(id).addEventListener("change", renderCompareSection);
});

/** Pure data computation for the current Compare Periods selection, kept apart from the
 *  rendering so a figure is worked out once. Returns null if not fully configured.
 *
 *  Always the consolidated figure: a single fund is what the rest of the tab is for, and
 *  the same two months were being named three times over to say it. */
function computeCompareData() {
  const periodA = document.getElementById("comparePeriodA").value;
  const periodB = document.getElementById("comparePeriodB").value;
  if (!periodA || !periodB || periodA === periodB) return null;

  const consA = getConsolidatedAtPeriod(periodA), consB = getConsolidatedAtPeriod(periodB);
  if (!consA || !consB || !consA.total || !consB.total) return null;

  const labelA = monthLabelFromKey(periodA), labelB = monthLabelFromKey(periodB);
  const categories = [...new Set([...consA.segments.map(s => s.category), ...consB.segments.map(s => s.category)])];
  const valA = cat => (consA.segments.find(s => s.category === cat) || {}).value || 0;
  const valB = cat => (consB.segments.find(s => s.category === cat) || {}).value || 0;
  // Weights as well as rand. When the fund itself has shrunk every category falls in rand,
  // which says nothing about whether the allocation moved — a category can drop in value
  // and still be a larger share of a smaller fund. The percentage-point change is the one
  // that answers "what did we do", and the rand change is kept beside it for size.
  const rows = categories
    .map(cat => {
      const a = valA(cat), b = valB(cat);
      const pa = (a / consA.total) * 100, pb = (b / consB.total) * 100;
      return { category: cat, a, b, delta: b - a, pctA: pa, pctB: pb, pctDelta: pb - pa };
    })
    .sort((a, b) => Math.max(b.pctA, b.pctB) - Math.max(a.pctA, a.pctB));

  return { labelA, labelB, consA, consB, totalA: consA.total, totalB: consB.total,
           totalChangePct: ((consB.total - consA.total) / consA.total) * 100, rows };
}

/** What a consolidated figure had to do to get there, in a line. Worth saying on the card:
 *  the funds hold one another, so the total is smaller than the funds added up, and a
 *  figure that is quietly smaller than its parts is the kind nobody can defend. */
function consolidationBasis(cons) {
  if (!cons) return "";
  if (!cons.currencyAware) {
    return "Funds added up as saved, with no currency recorded against them — run "
         + "scripts/supabase_currency.sql, then build_history.py, to convert the dollar fund "
         + "and take out the funds' holdings of one another.";
  }
  const parts = [`${cons.funds.length} funds`];
  if (cons.eliminated) parts.push(`less R ${fmtCurrency(cons.eliminated)} held in one another`);
  cons.converted.forEach(c => parts.push(`${c.fund} at ${c.ccy}/ZAR ${c.rate.toFixed(4)}`));
  cons.unpriced.forEach(u => parts.push(`${u.fund} left out — no ${u.ccy} rate`));
  // Named in full under the funds table; here it is one part among several, so a firm with
  // four closed mandates does not get a basis line four funds long.
  const gone = cons.missing || [];
  if (gone.length === 1) parts.push(`${gone[0].fund} left out — nothing saved since ${monthLabelFromKey(gone[0].lastPeriod)}`);
  else if (gone.length) parts.push(`${gone.length} funds left out — named under the funds table`);
  return parts.join(" · ");
}

function renderCompareSection() {
  const card = document.getElementById("compareCard");
  if (!listAllFundsInHistory().length) { card.style.display = "none"; return; }
  card.style.display = "block";

  const months = listAllPeriodMonths();
  const selA = document.getElementById("comparePeriodA"), selB = document.getElementById("comparePeriodB");
  const prevA = selA.value, prevB = selB.value;
  const opts = `<option value="">— select —</option>` + months.map(m => `<option value="${m}">${monthLabelFromKey(m)}</option>`).join("");
  selA.innerHTML = opts; selB.innerHTML = opts;
  selA.value = months.includes(prevA) ? prevA : (months[1] || "");
  selB.value = months.includes(prevB) ? prevB : (months[0] || "");

  const empty = document.getElementById("compareEmpty"), body = document.getElementById("compareBody");
  const data = computeCompareData();
  document.getElementById("compareSubtitle").textContent =
    "What changed across every fund, consolidated";
  if (!data) {
    empty.textContent = !selA.value || !selB.value
      ? "Pick two saved months to compare."
      : selA.value === selB.value ? "Pick two different months to compare." : "No comparable data for that selection.";
    empty.style.display = "block"; body.style.display = "none";
    return;
  }
  empty.style.display = "none"; body.style.display = "block";

  document.getElementById("compareColA").textContent = data.labelA;
  document.getElementById("compareColB").textContent = data.labelB;
  document.getElementById("compareBasis").textContent = consolidationBasis(data.consB);

  // A fund counted in one month and not the other moves the total by its whole value, and on
  // this card that lands in the change column looking like performance. Name it instead.
  const inA = new Set(data.consA.funds.map(s => s.fund)), inB = new Set(data.consB.funds.map(s => s.fund));
  const left = [...inA].filter(f => !inB.has(f)), joined = [...inB].filter(f => !inA.has(f));
  const gapNote = document.getElementById("compareGapNote");
  if (!left.length && !joined.length) {
    gapNote.style.display = "none";
  } else {
    const named = list => list.map(escAttr).join(", ");
    const lines = [inA.size === inB.size
      ? `<strong>The two months count the same number of funds, but not the same funds.</strong>`
      : `<strong>The two months do not count the same funds</strong> — ${inA.size} in ${data.labelA}, ${inB.size} in ${data.labelB}.`];
    if (left.length) lines.push(`In ${data.labelA} and not in ${data.labelB}: ${named(left)} — ${left.length === 1 ? "that fund's whole value is" : "those funds' whole value is"} in the change below.`);
    if (joined.length) lines.push(`In ${data.labelB} and not in ${data.labelA}: ${named(joined)}.`);
    gapNote.innerHTML = lines.join(" ");
    gapNote.className = "gap-note warn";
    gapNote.style.display = "block";
  }

  document.querySelector("#compareTable tbody").innerHTML = data.rows.map(r => `
    <tr>
      <td>${r.category}</td>
      <td class="num">${r.pctA.toFixed(1)}%</td>
      <td class="num">${r.pctB.toFixed(1)}%</td>
      <td class="num ${r.pctDelta > 0.05 ? "delta-up" : r.pctDelta < -0.05 ? "delta-down" : ""}">${r.pctDelta > 0 ? "+" : ""}${r.pctDelta.toFixed(1)}</td>
      <td class="num" style="color:var(--ink-muted);">${r.delta > 0 ? "+" : ""}${fmtCurrency(r.delta)}</td>
    </tr>`).join("");

  // The fund's own size sits as the total row rather than in cards above the table: the
  // months are already named in the column heads, and this way the totals travel with a
  // table-only export instead of being left behind.
  const totalDelta = data.totalB - data.totalA;
  document.querySelector("#compareTable tfoot").innerHTML = `
    <tr>
      <td>Total AUM</td>
      <td class="num">R ${fmtCurrency(data.totalA)}</td>
      <td class="num">R ${fmtCurrency(data.totalB)}</td>
      <td class="num ${data.totalChangePct > 0.05 ? "delta-up" : data.totalChangePct < -0.05 ? "delta-down" : ""}">${data.totalChangePct > 0 ? "+" : ""}${data.totalChangePct.toFixed(1)}%</td>
      <td class="num" style="color:var(--ink-muted);">${totalDelta > 0 ? "+" : ""}${fmtCurrency(totalDelta)}</td>
    </tr>`;
}

/* ---------- Allocation section ---------- */
function renderAllocationSection() {
  const card = document.getElementById("allocationCard");
  if (!listFundsWithHoldings().length && !listAllPeriodMonths().length) { card.style.display = "none"; return; }
  const sel = syncPositionSelectors(document.getElementById("allocationFund"),
                                    document.getElementById("allocationPeriod"));
  const allocMonth = sel.month;
  if (!allocMonth) { card.style.display = "none"; return; }
  const segSnap = positionFund === ALL_FUNDS
    ? getConsolidatedAtPeriod(allocMonth)
    : getFundSnapshotAtOrBefore(positionFund, allocMonth);
  const segments = segSnap ? segmentsFromSnapshot(segSnap) : [];
  if (!segments.length) { card.style.display = "none"; return; }
  card.style.display = "block";
  document.getElementById("allocationSubtitle").textContent =
    `${positionFund === ALL_FUNDS ? "All funds" : positionFund} — ${monthLabelFromKey(allocMonth)}`;

  // Every caption names what it covers. These pies follow the selector at the top of the
  // page, which can be the whole book, while the cards below follow a single fund — so two
  // currency pies can sit on one screen showing different numbers, both correct. Saying
  // "All funds" or the fund's name on each one is what tells them apart.
  const scope = positionFund === ALL_FUNDS ? "All funds" : positionFund;
  const caption = what => `${what} · ${scope}`;

  document.getElementById("assetClassPieSub").textContent = caption("As the custodian reports it");

  const colorFor = (k, i) => themed(LOOKTHROUGH_COLORS[k] || CURRENCY_COLORS[k] || colorForCategory(k, i));

  const expandFundsEarly = document.getElementById("lookThroughExpand").value === "expand";
  const ltAll = positionFund === ALL_FUNDS
    ? computeLookThroughConsolidated(allocMonth, { expandFunds: expandFundsEarly })
    : computeLookThrough(positionFund, allocMonth, { expandFunds: expandFundsEarly });

  // 1. asset class on the listed side. This used the snapshot's raw segments while the
  // look-through card's Listed column honoured the Global Equity Fund setting, so the same
  // row read 35.0% here and 36.1% there. Both now come from the same place.
  const total = segSnap.total;
  const listedShown = ltAll ? displayBuckets(ltAll.listed, LISTED_DISPLAY) : null;
  // magnitude, not value, wherever a weight is tested against the noise floor: an overdrawn
  // balance is a real negative weight, and dropping it leaves the column reading 100.4% of a
  // fund. The pie filters negatives out on its own — a donut cannot draw one — but the table
  // and its total have to carry it, or they disagree with the fund.
  const classRows = listedShown
    ? ALLOCATION_ORDER.filter(k => Math.abs(listedShown[k] || 0) > 0.005)
        .map(k => ({ key: k, weight: listedShown[k], value: (listedShown[k] / 100) * total }))
    : segments.map(x => ({ key: x.category, weight: x.pct, value: x.value }));

  renderPie("allocationChart", "allocationLegend", classRows, colorFor);

  // One table rather than two. The asset-class table and the look-through table carried the
  // same categories in the same order, differing only in which column each one filled in, so
  // a reader had to hold two tables together to compare them. The look-through column only
  // appears once there is a revenue split to put in it.
  const counts = saIncCounts();
  const hasLT = !!(ltAll && (counts.tickers || counts.manual));
  // only consult the look-through for which rows exist when there is one; otherwise a
  // category that only appears after the split (SA Inc) would show as a row of dashes
  const ltBuckets = hasLT ? displayBuckets(ltAll.buckets) : null;
  const weightOf = (o, k) => (o && o[k]) || 0;
  const rowKeys = ALLOCATION_ORDER.filter(k =>
    Math.abs(weightOf(listedShown, k)) > 0.005 || Math.abs(weightOf(ltBuckets, k)) > 0.005);
  const keyed = Object.fromEntries(classRows.map(x => [x.key, x]));
  const cell = v => (Math.abs(v) > 0.005 ? v.toFixed(1) + "%" : "—");
  const sumOf = o => ALLOCATION_ORDER.reduce((t, k) => t + weightOf(o, k), 0);

  document.querySelector("#allocationTable thead").innerHTML = `
    <tr><th>Category</th>
      <th style="text-align:right;">Value</th>
      <th style="text-align:right;" title="As classified on the custodian statement">As reported</th>
      ${hasLT ? '<th style="text-align:right;" title="After splitting equity on where its revenue is earned">Look-through</th>' : ""}
    </tr>`;
  document.querySelector("#allocationTable tbody").innerHTML = rowKeys.map((k, i) => {
    const row = keyed[k];
    return `
    <tr>
      <td><span class="legend-swatch" style="display:inline-block;background:${colorFor(k, i)};margin-right:7px;"></span>${k}</td>
      <td class="num">${row ? fmtCurrency(row.value) : "—"}</td>
      <td class="num">${cell(weightOf(listedShown, k))}</td>
      ${hasLT ? `<td class="num">${cell(weightOf(ltBuckets, k))}</td>` : ""}
    </tr>`;
  }).join("");
  document.querySelector("#allocationTable tfoot").innerHTML = `
    <tr><th>Total</th>
      <th style="text-align:right;">${fmtCurrency(classRows.reduce((t, x) => t + x.value, 0))}</th>
      <th style="text-align:right;">${sumOf(listedShown).toFixed(1)}%</th>
      ${hasLT ? `<th style="text-align:right;">${sumOf(ltBuckets).toFixed(1)}%</th>` : ""}
    </tr>`;

  // The look-through used to repeat here as a second donut, beside the bar chart in step 2
  // and the column in the table above - three drawings of one split. The bar stayed because
  // it shows listed and looked-through side by side, which is the comparison being made.
  // Currency used to be a third pie here. It moved to Exposure Breakdown, which shows the
  // same split with cash separated out instead of folded in — two charts of one thing, one
  // of them less true, was worse than one.
}

/* ---------- Asset Allocation look-through ---------- */
["allocationFund", "allocationPeriod"].forEach(id => {
  document.getElementById(id).addEventListener("change", () => onPositionSelectionChange(
    document.getElementById("allocationFund"), document.getElementById("allocationPeriod")));
});

document.getElementById("lookThroughExpand").addEventListener("change", () => {
  // the allocation pies and the breakdown read this setting; the holdings lists have their own
  renderAllocationSection();
  renderLookThroughSection();
});
// the breakdown card reads the same in-house fund setting, so it has to follow it
document.getElementById("lookThroughExpand").addEventListener("change", renderBreakdownSection);
// and the allocation comparison, which looks through the same funds the same way
document.getElementById("lookThroughExpand").addEventListener("change", renderAllocationCompare);
// and the sector comparison, which looks through the same funds the same way
document.getElementById("lookThroughExpand").addEventListener("change", renderExposureCompare);

/** Steps 2 and 3 of the allocation card. The card itself is shown or hidden by
 *  renderAllocationSection, which owns the fund and period selectors both steps read, so
 *  this one only decides whether the look-through part of it has anything to say. */
function renderLookThroughSection() {
  const empty = document.getElementById("lookThroughEmpty");
  const body = document.getElementById("lookThroughBody");
  const hide = () => { empty.style.display = "none"; body.style.display = "none"; };
  const funds = listFundsWithHoldings();
  if (!funds.length) { hide(); return; }

  const fund = positionFund;
  const month = positionMonth;

  if (!saIncCounts().tickers && !saIncCounts().manual) {
    empty.textContent = "Load the SA Revenue Split workbook on the Data tab to build the look-through.";
    empty.style.display = "block"; body.style.display = "none";
    return;
  }
  if (!month) {
    empty.textContent = `No saved holdings for ${fund}.`;
    empty.style.display = "block"; body.style.display = "none";
    return;
  }
  empty.style.display = "none"; body.style.display = "block";

  const expandFunds = document.getElementById("lookThroughExpand").value === "expand";
  const lt = fund === ALL_FUNDS
    ? computeLookThroughConsolidated(month, { expandFunds })
    : computeLookThrough(fund, month, { expandFunds });
  if (!lt) { hide(); return; }
  const listed = lt.listed;

  // the fund and the month are named once, in the card head, so this says only what is new
  document.getElementById("lookThroughSubtitle").textContent =
    `Equity split by where the revenue is earned, not where the share is listed · `
    + `${lt.coverage.toFixed(0)}% of equity has a researched split`;

  const shownListed = displayBuckets(listed, LISTED_DISPLAY);
  const shownLT = displayBuckets(lt.buckets);
  renderLookThroughChart(
    [{ label: "Listed", buckets: shownListed }, { label: "Look-through", buckets: shownLT }],
    ALLOCATION_ORDER
  );

  const note = document.getElementById("lookThroughExpandedNote");
  const parts = [];
  if (lt.expanded.length) {
    parts.push("Looked through to underlying holdings: " +
      lt.expanded.map(e => `${e.fund} (${e.weight.toFixed(1)}%)`).join(", ") + ".");
  }
  if (lt.unresolvedFunds.length) {
    parts.push("Held as a single line — no saved holdings for " +
      lt.unresolvedFunds.map(e => `${e.name} (${e.weight.toFixed(1)}%)`).join(", ") + ".");
  }
  // the one place the two bars deliberately disagree, so it is said rather than found
  if ((lt.propertyHeld || []).length) {
    parts.push("Listed property shown separately on the listed bar: " +
      lt.propertyHeld.map(p => `${p.name} (${p.weight.toFixed(1)}%)`).join(", ") +
      ". On the look-through bar it still splits on its SA revenue share, so the equity " +
      "figures either side differ by that much.");
  }
  (lt.futuresApplied || []).forEach(f => {
    parts.push(`${f.name} ${f.contracts > 0 ? "+" : ""}${f.contracts} contracts — ` +
      `${f.weight > 0 ? "+" : ""}${f.weight.toFixed(1)}% equity at index weight, ` +
      `offset against cash.`);
  });
  // Two quite different reasons a future goes unsized, and they were saying the same thing.
  // A missing contract count is a data problem in the holdings file; missing index weights
  // are a month nobody has imported yet, and telling someone to rebuild the history for that
  // sends them to the one place that cannot fix it.
  (lt.futuresUnsized || []).forEach(f => {
    if (f.noWeights) {
      parts.push(`${f.name} tracks ${f.code}, but no index weights are loaded for ` +
        `${monthLabelFromKey(month)}, so its exposure is missing here. Import that month's ` +
        `index weights above.`);
    } else {
      parts.push(`${f.name} carries no contract count in the saved history, so its index ` +
        `exposure is missing here. If the export has one, rebuilding the history picks it up.`);
    }
  });
  // the listed bar reflects the fund look-through and any listing calls made below, so say
  // where it has moved away from what the custodian statement itself reported
  const custodian = fund === ALL_FUNDS ? null : computeCustodianAllocation(fund, month);
  // property is carved out of equity here but not on the statement, which files a REIT under
  // JSE-listed Equity like any share — so it goes back in before the two are compared, or
  // every fund holding one reports a drift that is only this split
  const ourSaListed = (listed["SA Equity"] || 0) + (listed["SA Property"] || 0);
  const drift = custodian ? ourSaListed - (custodian["SA Equity"] || 0) : 0;
  if (custodian && Math.abs(drift) > 0.005) {
    parts.push(`The custodian reports SA-listed equity at ${custodian["SA Equity"].toFixed(1)}%; ` +
      `shown here as ${ourSaListed.toFixed(1)}% (${drift > 0 ? "+" : ""}${drift.toFixed(1)})` +
      ((listed["SA Property"] || 0) > 0.005 ? ", property included for the comparison." : "."));
  }
  note.textContent = parts.join(" ");

  renderLookThroughPositions(lt.positions);
  renderCashBreakdown(lt, shownListed);
}

/** What the cash figures are made of.
 *
 *  Cash comes from the snapshot's own segments rather than from the position rows, so unlike
 *  equity there is no list to put a column on — this is that list. The rows are the cash
 *  holdings the walk passes over, and they do not always add up to the segment: an export
 *  may carry a cash total without itemising all of it, and a long future takes cash with it.
 *  Both are shown as their own lines so the table always reaches the figure on the chart
 *  rather than quietly falling short of it. */
function renderCashBreakdown(lt, shownListed) {
  const wrap = document.getElementById("cashBreakdown");
  const target = { SA: shownListed["SA Cash"] || 0, Global: shownListed["Global Cash"] || 0 };
  if (target.SA <= 0.005 && target.Global <= 0.005) { wrap.style.display = "none"; return; }
  wrap.style.display = "block";

  const rows = (lt.cashLines || []).slice().sort((a, b) => b.weight - a.weight);
  const cell = (side, row) => (row.side === side ? row.weight.toFixed(2) : "—");

  let html = rows.map(r => `<tr>
      <td>${r.name}</td>
      <td class="num">${r.ccy || "—"}</td>
      <td class="num">${cell("SA", r)}</td>
      <td class="num">${cell("Global", r)}</td>
    </tr>`).join("");

  // a long future is equity bought with cash, so the cash it took is named, not absorbed
  (lt.futuresApplied || []).forEach(f => {
    html += `<tr>
      <td style="color:var(--ink-muted);">${f.name} — cash funding the position</td>
      <td class="num">—</td>
      <td class="num">${(-f.weight).toFixed(2)}</td>
      <td class="num">—</td>
    </tr>`;
  });

  const listed = { SA: 0, Global: 0 };
  rows.forEach(r => { listed[r.side] += r.weight; });
  (lt.futuresApplied || []).forEach(f => { listed.SA -= f.weight; });
  const gap = { SA: target.SA - listed.SA, Global: target.Global - listed.Global };
  if (Math.abs(gap.SA) > 0.005 || Math.abs(gap.Global) > 0.005) {
    html += `<tr>
      <td style="color:var(--ink-muted);" title="The export reports this much cash without naming what it sits in">Not itemised in the export</td>
      <td class="num">—</td>
      <td class="num">${Math.abs(gap.SA) > 0.005 ? gap.SA.toFixed(2) : "—"}</td>
      <td class="num">${Math.abs(gap.Global) > 0.005 ? gap.Global.toFixed(2) : "—"}</td>
    </tr>`;
  }
  document.querySelector("#cashTable tbody").innerHTML = html;
  document.querySelector("#cashTable tfoot").innerHTML = `<tr>
      <th>Total</th><th></th>
      <th style="text-align:right;">${target.SA.toFixed(2)}</th>
      <th style="text-align:right;">${target.Global.toFixed(2)}</th>
    </tr>`;
  document.getElementById("cashBreakdownTitle").textContent =
    `${rows.length} cash ${rows.length === 1 ? "line" : "lines"} — adds up to the cash figures above`;
}


/** Which contribution the positions table is read by. Bound once on the static header rather
 *  than rebound on every render, so a sort survives editing a split in the table below it. */
let positionSort = { key: "saInc", dir: "desc" };
document.querySelectorAll("#positionsTable thead th[data-sort]").forEach(th => {
  th.addEventListener("click", () => {
    const key = th.dataset.sort;
    if (positionSort.key === key) positionSort.dir = positionSort.dir === "asc" ? "desc" : "asc";
    else { positionSort.key = key; positionSort.dir = "desc"; }
    renderLookThroughSection();
  });
});

/** Every equity position, with the two inputs that decide its split. A position the research
 *  workbook has no number for currently counts as 0% SA-derived — an assumption, not a
 *  neutral — so it is flagged and can be set by hand right here. */
function renderLookThroughPositions(positions) {
  const tbody = document.querySelector("#positionsTable tbody");
  // Holdings the workbook has no figure for. Once a blank cell started counting as 0% SA
  // this stopped being a list anyone needs to work through — across all eighteen funds it
  // comes to one money market line — so the filter that used to narrow the table to them
  // is gone and only the count in the heading remains, as a check that it stays at nil.
  const unset = positions.filter(p => p.origin !== "source" && p.origin !== "manual");
  // Ordered by what each line puts into whichever figure is being read, so the drivers of it
  // come first. Weight breaks the tie, which keeps a tail that is all nil — the unresearched
  // holdings under SA Inc — in size order rather than the file's.
  const POSITION_SORTS = {
    weight: p => p.weight,
    saInc:  p => p.weight * p.saInc,
    global: p => p.weight * (1 - p.saInc)
  };
  const metric = POSITION_SORTS[positionSort.key] || POSITION_SORTS.saInc;
  const sign = positionSort.dir === "asc" ? -1 : 1;
  const shown = positions.slice()
    .sort((a, b) => sign * ((metric(b) - metric(a)) || (b.weight - a.weight)));

  document.querySelectorAll("#positionsTable thead th[data-sort]").forEach(th => {
    th.style.cursor = "pointer";
    th.querySelector(".sort-ind").textContent =
      positionSort.key === th.dataset.sort ? (positionSort.dir === "asc" ? "▲" : "▼") : "";
  });

  document.getElementById("positionsTitle").textContent = unset.length
    ? `${positions.length} equity positions · ${unset.length} with no revenue split`
    : `${positions.length} equity positions`;

  const foot = document.querySelector("#positionsTable tfoot");
  if (!shown.length) {
    tbody.innerHTML = `<tr><td colspan="6" style="color:var(--ink-muted);">Nothing to show.</td></tr>`;
    foot.innerHTML = "";
    return;
  }
  const chip = (text, fg, bg) =>
    `<span class="chip" style="background:${bg};color:${fg};margin-left:6px;">${text}</span>`;

  tbody.innerHTML = shown.map(p => {
    const t = escAttr(p.ticker || p.name);
    // "blank" means the workbook lists the ticker but nobody has researched it yet — worth
    // telling apart from a holding the workbook has never heard of, which is the new purchase
    const flag =
      p.origin === "manual" ? chip("yours", "var(--accent)", "var(--accent-wash)") :
      // a fund held as a single line is not an unresearched company — say which it is
      p.isFund ? chip("held as a line", "var(--ink-muted)", "var(--surface-2)") :
      p.origin === "blank" ? chip("not researched", "var(--ink-muted)", "var(--surface-2)") :
      p.origin === null ? chip("new", "var(--bad)", "rgba(208,59,59,0.12)") : "";
    const val = (p.origin === "source" || p.origin === "manual") ? (p.saInc * 100).toFixed(0) : "";
    const sel = o => (p.listing === o ? " selected" : "");
    // What this line puts into each side. Both columns carry a figure for every holding, so
    // each adds up to its own slice on the chart — and the two together to the line's weight.
    //
    // An unresearched holding counts as 0% SA, which sends its whole weight to Global Equity.
    // That is an assumption rather than a finding, and a dash would have hidden it: these are
    // the lines doing the most to the global figure. So the numbers show and they are muted,
    // with the chip beside the name saying which assumption is doing the work.
    const researched = p.origin === "source" || p.origin === "manual";
    const dim = researched ? "" : ' style="color:var(--ink-muted);" title="Assumes 0% SA revenue — not researched"';
    const contrib = (p.weight * p.saInc).toFixed(2);
    const contribGlobal = (p.weight * (1 - p.saInc)).toFixed(2);
    return `<tr>
      <td>${p.name}${flag}</td>
      <td class="num">${p.weight.toFixed(2)}%</td>
      <td class="num"><input type="number" class="sainc-input" data-ticker="${t}"
           min="0" max="100" step="1" placeholder="0" value="${val}"></td>
      <td class="num"${dim}>${contrib}</td>
      <td class="num"${dim}>${contribGlobal}</td>
      <td class="num"><select class="listing-input${p.listingOverridden ? " overridden" : ""}" data-ticker="${t}"
           title="${p.listingOverridden ? "Overridden by you" : "From the trading currency (" + escAttr(p.ccy || "?") + ")"}">
        <option value="SA"${sel("SA")}>SA</option>
        <option value="Offshore"${sel("Offshore")}>Global</option>
      </select></td>
    </tr>`;
  }).join("");

  // the column adds up to the SA Inc slice on the chart, so it can be read off against it.
  // Index futures are spread into SA Inc too but are not positions, so the two differ by
  // that much on a fund holding one — said rather than left to be noticed.
  const contribTotal = shown.reduce((s, p) => s + p.weight * p.saInc, 0);
  const globalTotal = shown.reduce((s, p) => s + p.weight * (1 - p.saInc), 0);
  foot.innerHTML = `<tr>
      <th>Total</th>
      <th style="text-align:right;">${shown.reduce((s, p) => s + p.weight, 0).toFixed(2)}%</th>
      <th></th>
      <th style="text-align:right;">${contribTotal.toFixed(2)}</th>
      <th style="text-align:right;">${globalTotal.toFixed(2)}</th>
      <th></th>
    </tr>`;

  const refresh = () => {
    renderSaIncomeSourceList(); renderLookThroughSection(); renderAllocationCompare();
  };
  tbody.querySelectorAll(".sainc-input").forEach(input => {
    input.addEventListener("change", () => {
      const raw = input.value.trim();
      if (raw === "") clearManualSaInc(input.dataset.ticker);
      else setManualSaInc(input.dataset.ticker, parseFloat(raw) / 100);
      refresh();
    });
  });
  tbody.querySelectorAll(".listing-input").forEach(sel => {
    sel.addEventListener("change", () => { setListingOverride(sel.dataset.ticker, sel.value); refresh(); });
  });
}

/* ---------- Attribution ---------- */
["attributionPeriod", "attributionFund", "attributionCount",
 "attributionEquityOnly"].forEach(id => {
  document.getElementById(id).addEventListener("change", renderAttributionSection);
});

/* ---------- Active Share ---------- */
document.getElementById("activeShareFund").addEventListener("change", () =>
  onPositionSelectionChange(document.getElementById("activeShareFund"), null));
["activeShareIndex", "activeSharePeriod", "activeShareOffshore", "activeShareNonEquity"].forEach(id => {
  document.getElementById(id).addEventListener("change", renderActiveShareSection);
});

function renderActiveShareSection() {
  const card = document.getElementById("activeShareCard");
  const empty = document.getElementById("activeShareEmpty");
  const body = document.getElementById("activeShareBody");
  const funds = listFundsWithHoldings();
  if (!funds.length) { card.style.display = "none"; return; }
  card.style.display = "block";

  const fundSel = document.getElementById("activeShareFund");
  const { fund } = syncPositionSelectors(fundSel, null, { allowAll: false });

  const months = listIndexMonths();
  if (!months.length) {
    empty.textContent = "Load the Index Weights file on the Data tab to measure active share.";
    empty.style.display = "block"; body.style.display = "none";
    return;
  }
  const codes = [...new Set(months.flatMap(listIndexCodes))];
  const idxSel = document.getElementById("activeShareIndex");
  const prevIdx = idxSel.value;
  idxSel.innerHTML = codes.map(c => {
    const info = months.map(m => indexInfo(m, c)).find(Boolean);
    return `<option value="${c}">${escAttr(info ? info.label : c)}</option>`;
  }).join("");
  idxSel.value = codes.includes(prevIdx) ? prevIdx
    : (codes.includes(PRIMARY_INDEX) ? PRIMARY_INDEX : codes[0]);

  const includeOffshore = document.getElementById("activeShareOffshore").checked;
  const includeNonEquity = document.getElementById("activeShareNonEquity").checked;
  const series = activeShareSeries(fund, idxSel.value, { includeOffshore, includeNonEquity });
  if (!series.length) {
    empty.textContent = `No month has both holdings for ${fund} and weights for ${idxSel.value}.`;
    empty.style.display = "block"; body.style.display = "none";
    return;
  }
  empty.style.display = "none"; body.style.display = "block";

  // Which month the card is showing. It used to be the newest, full stop — so the one
  // reading nobody could look at was last month's, and a month-end pack written in the first
  // week of a new month wanted exactly that. The series is in month order, newest first in
  // the list, and the selection survives a change of fund or index where that month still
  // has a reading.
  const periodSel = document.getElementById("activeSharePeriod");
  const prevMonth = periodSel.value;
  const ordered = series.slice().reverse();
  periodSel.innerHTML = ordered.map(s =>
    `<option value="${s.month}">${monthLabelFromKey(s.month)}</option>`).join("");
  periodSel.value = ordered.some(s => s.month === prevMonth) ? prevMonth : ordered[0].month;
  const shown = series.find(s => s.month === periodSel.value) || series[series.length - 1];
  const isNewest = shown.month === series[series.length - 1].month;
  // the basis is the denominator: saying which sleeve the figure is measured on matters
  // more than which toggles are down, so it is written out rather than listed
  const basis = includeOffshore
    ? (includeNonEquity ? "whole portfolio" : "SA and global equity")
    : (includeNonEquity ? "SA equity, cash and bonds" : "SA equity only");
  document.getElementById("activeShareSubtitle").textContent =
    `${fund} — ${monthLabelFromKey(shown.month)} vs ${shown.label}, measured on ${basis}`;

  const kpi = (label, value, sub) =>
    `<div class="kpi"><div class="label">${label}</div><div class="value">${value}</div>
       <div class="delta">${sub || ""}</div></div>`;
  // the positions table below writes a true minus; a hyphen from toFixed reads short beside it
  const signed = (v, dp) => (v < 0 ? "−" : v > 0 ? "+" : "") + Math.abs(v).toFixed(dp);
  const futuresApplied = shown.futures.filter(f => f.applied);
  document.getElementById("activeShareKpis").innerHTML =
    kpi("Active share", `${shown.value.toFixed(1)}%`, monthLabelFromKey(shown.month)) +
    kpi("Global", `${shown.offshorePct.toFixed(1)}%`,
        includeOffshore ? "counted as active" : "excluded from this view") +
    kpi("Non-equity", `${shown.nonEquityPct.toFixed(1)}%`,
        includeNonEquity ? "counted as active" : "excluded from this view") +
    // The contract count alone never said whether it mattered. One contract on AMMEAY is
    // worth 0.7 points and 385 on Bravata are worth 7.9, and a short moves it the other
    // way -- so the tile carries the figure rather than the reader guessing from size.
    //
    // It also counts positions the figure could not use. Showing only the applied ones made
    // it say "none" for a month holding 244 contracts, directly under a warning naming them.
    kpi("Index futures", shown.futures.length
        ? shown.futures.map(f => f.contracts == null ? "?" : signed(f.contracts, 0)).join(", ")
        : "none",
        !shown.futures.length ? "no open position"
        : !futuresApplied.length ? "held, but not counted below"
        : shown.futuresEffect == null ? "spread at index weight"
        : `worth ${signed(shown.futuresEffect, 1)} pts, spread at index weight`);

  // anything that makes the number mean less than it appears to gets said, not hidden
  const warn = [];

  // J200 is the house benchmark, so it stays the default. But a fund whose derivative
  // tracks something else is the one case where another index is the fitting comparison,
  // and that is knowable from the position rather than something to remember.
  const offIndex = shown.futures
    .filter(f => f.applied && f.code !== idxSel.value)
    .map(f => f.code);
  const notes = [];
  if (offIndex.length) {
    const names = [...new Set(offIndex)].map(c => {
      const info = months.map(m => indexInfo(m, c)).find(Boolean);
      return info ? info.label : c;
    });
    const held = shown.futures.filter(f => f.applied && f.code !== idxSel.value)
      .map(f => f.name).join(", ");
    notes.push(`Holds ${held}, which tracks ${names.join(" / ")}, but is measured against ` +
      `${shown.label}. Switch the index if that is the fairer comparison.`);
  }

  // consolidating a dual listing is an assumption about issuer identity, so it is shown
  if ((shown.consolidated || []).length) {
    const byIssuer = {};
    shown.consolidated.forEach(c => {
      (byIssuer[c.issuer] = byIssuer[c.issuer] || []).push(c.ticker);
    });
    notes.push("Counted under one issuer: " +
      Object.entries(byIssuer).map(([iss, ts]) => `${ts.join(", ")} as ${iss}`).join("; ") +
      " — the same economic exposure listed on another exchange.");
  }

  // A contract goes uncounted for one of two reasons, and they have opposite fixes.
  const noCount = shown.futures.filter(f => !f.applied && f.notional == null);
  const noWeights = shown.futures.filter(f => !f.applied && f.notional != null);
  if (noCount.length) {
    warn.push(`${noCount.map(f => f.name).join(", ")} carries no contract count in the saved ` +
      `history, so its index exposure is not counted. Rebuild the history to pick it up.`);
  }
  if (noWeights.length) {
    const missing = [...new Set(noWeights.map(f => {
      const info = months.map(m => indexInfo(m, f.code)).find(Boolean);
      return info ? info.label : f.code;
    }))];
    warn.push(`${noWeights.map(f => f.name).join(", ")} is not counted: no ` +
      `${missing.join(" / ")} weights are saved for ${monthLabelFromKey(shown.month)}. The ` +
      `contract count is there — it is the index file that is short this month, so the ` +
      `figure below reads as if the position were not held, and is not comparable with the ` +
      `months either side of it. Load that month's Index Weights to fix it; rebuilding the ` +
      `history will not.`);
  }
  if (shown.sourceSheet && /capped top40/i.test(shown.sourceSheet) && /SWIX/i.test(shown.label)) {
    warn.push(`These ${shown.label} weights were sourced from the ${shown.sourceSheet} sheet, ` +
      `so they are not SWIX weights.`);
  }
  // red is for something being wrong; a benchmark suggestion is not, so it reads as a note
  document.getElementById("activeShareWarnings").innerHTML =
    warn.map(w => `<div class="card-subtitle" style="color:var(--bad);margin-bottom:8px;">${w}</div>`).join("") +
    notes.map(n => `<div class="card-subtitle" style="margin-bottom:8px;">${n}</div>`).join("");

  renderActiveShareChart(
    series.map(s => ({ month: s.month, value: s.value, valueExFutures: s.valueExFutures })),
    shown.month);
  const hedgedMonths = series.filter(s => s.valueExFutures != null).length;
  document.getElementById("activeShareHeadlineSub").textContent = (isNewest
    ? `Latest reading, against ${series.length} month${series.length > 1 ? "s" : ""} measured so far`
    : `${monthLabelFromKey(shown.month)}, one of ${series.length} months measured — the newest is `
      + `${monthLabelFromKey(series[series.length - 1].month)}`)
    // An index future is spread at index weight, so it is pure overlap: a long pushes the
    // figure down and a short pushes it up, by several points, without the book changing at
    // all. The dashed line is the only way to tell those two apart at a glance.
    + (hedgedMonths ? `. The dashed line leaves out the index futures overlay, which `
        + `${hedgedMonths === 1 ? "one month" : `${hedgedMonths} of these months`} carried` : "");

  // the table is capped, so say what is being left out rather than implying it is the lot
  const shownRows = shown.rows.slice(0, 14);
  document.getElementById("activeSharePositionsSub").textContent =
    shown.rows.length > shownRows.length
      ? `The ${shownRows.length} widest gaps between the fund and the index, of ${shown.rows.length}`
      : "The widest gaps between the fund and the index";

  // Not coloured. Green and red say good and bad, and an overweight is neither: it is the
  // position the fund has taken, which is the whole point of measuring active share. Every
  // row used to be one or the other, with no neutral band and a holding exactly at index
  // weight printed in red. The sign carries the direction, the sort carries the size.
  // one minus sign down the table: the fund column can go negative on a futures offset, and
  // a hyphen beside a typographic minus in the next column looks like two different things
  const weight = v => (v < 0 ? "−" : "") + Math.abs(v).toFixed(2);
  document.querySelector("#activeShareTable tbody").innerHTML = shownRows.map(r => `
    <tr>
      <td>${r.share}</td>
      <td class="num">${r.fund ? weight(r.fund) : "—"}</td>
      <td class="num">${r.bench ? weight(r.bench) : "—"}</td>
      <td class="num" title="${r.active > 0 ? "Overweight" : r.active < 0 ? "Underweight" : "At index weight"} by ${Math.abs(r.active).toFixed(2)} points">${r.active > 0 ? "+" : ""}${weight(r.active)}</td>
    </tr>`).join("");

  // the index column shows when the monthly file landed, which is information, not a fault:
  // it is that month's cut either way, so it is never coloured as a problem
  // Only a fund that has held a contract at some point gets the two overlay columns; for
  // the rest they would be an empty column and a column of dashes.
  const everHedged = series.some(s => s.valueExFutures != null);
  document.getElementById("activeShareMonthsHead").innerHTML =
    `<th>Month</th><th style="text-align:right;">Active share</th>`
    + (everHedged ? `<th style="text-align:right;">Holdings only</th>`
                  + `<th style="text-align:right;">Overlay</th>` : "")
    + `<th>Dates</th>`;

  document.querySelector("#activeShareMonths tbody").innerHTML = series.slice().reverse().map(s => `
    <tr>
      <td>${monthLabelFromKey(s.month)}</td>
      <td class="num">${s.value.toFixed(1)}%</td>
      ${everHedged ? `
      <td class="num">${(s.valueExFutures == null ? s.value : s.valueExFutures).toFixed(1)}%</td>
      <td class="num" title="${s.futuresEffect == null
          ? "No index future counted this month" : "What the futures overlay is worth"}">${
        s.futuresEffect == null ? "—" : signed(s.futuresEffect, 1)}</td>` : ""}
      <td style="font-size:11.5px;color:var(--ink-muted);"
          title="Portfolio as at ${s.fundAsOf}; index file received ${s.indexSourceDate}">
        ${s.fundAsOf}</td>
    </tr>`).join("");
}

/* ---------- Exposure Breakdown (currency / sector) ---------- */
let breakdownBy = "ccy";

document.querySelectorAll("#breakdownBySeg button").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#breakdownBySeg button").forEach(b => b.classList.toggle("active", b === btn));
    breakdownBy = btn.dataset.val;
    renderBreakdownSection();
  });
});
["breakdownFund", "breakdownPeriod"].forEach(id => {
  document.getElementById(id).addEventListener("change", () => onPositionSelectionChange(
    document.getElementById("breakdownFund"), document.getElementById("breakdownPeriod")));
});

function renderBreakdownSection() {
  const card = document.getElementById("breakdownCard");
  const funds = listFundsWithHoldings();
  if (!funds.length) { card.style.display = "none"; return; }
  card.style.display = "block";

  const fundSel = document.getElementById("breakdownFund");
  const perSel = document.getElementById("breakdownPeriod");
  const { fund, month } = syncPositionSelectors(fundSel, perSel);
  if (!month) { card.style.display = "none"; return; }

  // Sector is parked until there is a mapping to drive it — no file we receive carries GICS,
  // and an all-"Not classified" chart is just noise. Add a Sector column to the research tab
  // and the choice reappears on its own.
  const haveSectors = Object.keys(saIncStore.sectorSource).length
    + Object.keys(saIncStore.gicsSource || {}).length
    + Object.keys(saIncStore.sector).length > 0;
  document.getElementById("breakdownBySeg").style.display = haveSectors ? "" : "none";
  if (!haveSectors && breakdownBy === "sector") {
    breakdownBy = "ccy";
    document.querySelectorAll("#breakdownBySeg button")
      .forEach(b => b.classList.toggle("active", b.dataset.val === "ccy"));
  }

  // the same in-house fund treatment as the look-through, so the two cards never disagree
  const expandFunds = document.getElementById("lookThroughExpand").value === "expand";
  const bd = fund === ALL_FUNDS
    ? computeBreakdownConsolidated(month, { by: breakdownBy, expandFunds })
    : computeBreakdown(fund, month, { by: breakdownBy, expandFunds });
  if (!bd) { card.style.display = "none"; return; }

  document.getElementById("breakdownKeyCol").textContent = breakdownBy === "ccy" ? "Currency" : "Sector";
  document.getElementById("breakdownChartSub").textContent = breakdownBy === "ccy"
    ? "Cash and fixed income on the left, the equity book opened out by trading currency on the right"
    : "The equity book by GICS sector";
  document.getElementById("breakdownSubtitle").textContent =
    `${fund} — ${monthLabelFromKey(month)}, by ${breakdownBy === "ccy" ? "trading currency" : "GICS sector"}` +
    (expandFunds ? " (Global Equity Fund looked through)" : "");

  const colorFor = (k, i) => themed(BREAKDOWN_MUTED[k] ||
    (breakdownBy === "ccy" ? CURRENCY_COLORS[k] : null) || LOOKTHROUGH_COLORS[k] ||
    HOUSE_PALETTE[i % HOUSE_PALETTE.length]);
  // Currency splits cash out of its own slice, so the two charts and the table all say the
  // same thing: one share of cash, and the rest broken down by where the equity trades.
  const splitCash = breakdownBy === "ccy";
  const cashTotal = splitCash ? (bd.cash || 0) : 0;
  const bondTotal = splitCash ? (bd.bonds || 0) : 0;
  const equityRows = splitCash
    ? bd.rows.map(r => ({ key: r.key,
          weight: r.weight - ((bd.cashByKey || {})[r.key] || 0) - ((bd.bondByKey || {})[r.key] || 0) }))
        .filter(r => Math.abs(r.weight) > 0.005).sort((a, b) => b.weight - a.weight)
    : bd.rows;
  const equityTotal = equityRows.reduce((s, r) => s + r.weight, 0);

  // Three of the funds report a cash total their export never itemises, so the position rows
  // this card walks fall short of the NAV — Momentum by 5.4 points with no cash line at all.
  // Naming the shortfall keeps the card at 100% instead of quietly ending at 94.6%.
  const unitemised = splitCash ? 100 - (cashTotal + bondTotal + equityTotal) : 0;
  const lead = [];
  if (splitCash && Math.abs(cashTotal) > 0.005) lead.push({ key: "Cash", weight: cashTotal });
  if (splitCash && Math.abs(bondTotal) > 0.005) lead.push({ key: "Fixed Income", weight: bondTotal });
  if (splitCash && unitemised > 0.05) lead.push({ key: "Not itemised in the export", weight: unitemised });
  const tableRows = splitCash ? [...lead, ...equityRows] : equityRows;

  document.querySelector("#breakdownTable tbody").innerHTML = tableRows.map((r, i) => `
    <tr>
      <td><span class="legend-swatch" style="display:inline-block;background:${colorFor(r.key, i)};margin-right:7px;"></span>${r.key}</td>
      <td class="num">${r.weight.toFixed(1)}%</td>
    </tr>`).join("");
  document.querySelector("#breakdownTable tfoot").innerHTML =
    `<tr><th>Total</th><th style="text-align:right;">${tableRows.reduce((s, r) => s + r.weight, 0).toFixed(1)}%</th></tr>`;

  // currency labels are a share of the fund, so they read the same as the table; sector
  // rows are the whole chart already and size themselves
  renderBreakdownChart(equityRows, breakdownBy, splitCash ? 100 : null);
  renderBreakdownSplit(lead, equityTotal, splitCash);

  // currency is the trading currency of the line, which is not the same thing as where the
  // business earns — say so, rather than letting the chart imply more than it knows
  // A row called "Unknown" that says nothing about itself is how 18.4% of a fund went
  // unqueried for as long as this view has existed. Where it appears, it names itself.
  const unknownLines = breakdownBy === "ccy"
    ? (bd.rows.find(r => r.key === "Unknown")
        ? unknownCcyPositions(fund, month, expandFunds) : [])
    : [];
  const one = unknownLines.length === 1;
  const unknownNote = unknownLines.length
    ? ` ${one ? "One position carries" : unknownLines.length + " positions carry"}`
      + " no currency in the export and no exchange in the code, so "
      + `${one ? "it sits" : "they sit"} in Unknown: `
      + unknownLines.map(u => `${u.name} ${u.weight.toFixed(1)}%`).join(", ") + "."
    : "";
  document.getElementById("breakdownNote").textContent = breakdownBy === "ccy"
    ? "Cash first, then the currency each equity position trades in. Cash is shown whole rather than by currency — step 3 of the Allocation tab lists it line by line, which is also where to see what the revenue behind these positions is earned in."
      + unknownNote
    : (bd.unclassified.length
      ? `${bd.unclassified.length} position(s) have no sector yet — set them below.`
      : "Every equity position has a sector.");

  renderSectorAssignment(bd.unclassified);
}

function renderSectorAssignment(unclassified) {
  const wrap = document.getElementById("sectorAssignWrap");
  if (breakdownBy !== "sector") { wrap.style.display = "none"; return; }

  // once nothing is unclassified, keep the panel available for changing a call already made
  const assigned = Object.keys(saIncStore.sector);
  if (!unclassified.length && !assigned.length) { wrap.style.display = "none"; return; }
  wrap.style.display = "block";
  document.getElementById("sectorAssignTitle").textContent = unclassified.length
    ? `${unclassified.length} position${unclassified.length > 1 ? "s" : ""} with no sector`
    : "Sectors you have set";

  const rows = unclassified.length ? unclassified
    : assigned.map(t => ({ name: t, ticker: t, weight: 0 }));
  const tbody = document.querySelector("#sectorAssignTable tbody");
  tbody.innerHTML = rows.map(p => {
    const t = escAttr(p.ticker || p.name);
    const cur = lookupSector(p.ticker).sector || "";
    const opts = ["", ...GICS_SECTORS]
      .map(s => `<option value="${escAttr(s)}"${s === cur ? " selected" : ""}>${s || "— pick —"}</option>`).join("");
    return `<tr>
      <td>${p.name}</td>
      <td class="num">${p.weight ? p.weight.toFixed(2) + "%" : "—"}</td>
      <td class="num"><select class="sector-input" data-ticker="${t}">${opts}</select></td>
    </tr>`;
  }).join("");

  tbody.querySelectorAll(".sector-input").forEach(sel => {
    sel.addEventListener("change", () => {
      setManualSector(sel.dataset.ticker, sel.value);
      renderSaIncomeSourceList();
      renderBreakdownSection();
      renderExposureCompare();
    });
  });
}

/* ---------- Top 10 Holdings + Portfolio Changes ---------- */
document.getElementById("holdingsFundSelector").addEventListener("change", () =>
  onPositionSelectionChange(document.getElementById("holdingsFundSelector"), null));
["holdingsPeriodA", "holdingsPeriodB", "holdingsExcludeBonds", "holdingsLookThrough",
 "holdingsRegion", "holdingsNamesOnly"].forEach(id => {
  document.getElementById(id).addEventListener("change", renderHoldingsSections);
});

/** Same month a year earlier if we have it, else the oldest we do — matches how the
 *  deck compares against the prior year rather than the prior month. */
function defaultComparisonMonth(months, current) {
  const [y, m] = current.split("-").map(Number);
  const yearBack = `${y - 1}-${String(m).padStart(2, "0")}`;
  if (months.includes(yearBack)) return yearBack;
  const older = months.filter(x => x < current);
  return older.length ? older[older.length - 1] : current;
}

function renderHoldingsSections() {
  const card = document.getElementById("holdingsCard");
  const changesCard = document.getElementById("portfolioChangesCard");
  const funds = listFundsWithHoldings();
  if (!funds.length) { card.style.display = "none"; changesCard.style.display = "none"; return; }
  card.style.display = "block";

  const fundSel = document.getElementById("holdingsFundSelector");
  const { fund } = syncPositionSelectors(fundSel, null, { allowAll: false });

  const months = listHoldingMonthsForFund(fund).slice().sort();   // oldest first
  const selA = document.getElementById("holdingsPeriodA");
  const selB = document.getElementById("holdingsPeriodB");
  const opts = months.slice().reverse().map(m => `<option value="${m}">${monthLabelFromKey(m)}</option>`).join("");
  const prevA = selA.value, prevB = selB.value;
  selA.innerHTML = opts; selB.innerHTML = opts;
  selB.value = months.includes(prevB) ? prevB : months[months.length - 1];
  selA.value = months.includes(prevA) && prevA !== selB.value ? prevA : defaultComparisonMonth(months, selB.value);

  const current = selB.value, prior = selA.value;
  const empty = document.getElementById("holdingsEmpty");
  const body = document.getElementById("holdingsBody");
  const excludeBonds = document.getElementById("holdingsExcludeBonds").checked;
  // its own control rather than the allocation cards' — a deck often wants a looked-through
  // allocation beside a top ten as reported, and both subtitles say which basis they are on
  const expandFunds = document.getElementById("holdingsLookThrough").checked;
  const region = document.getElementById("holdingsRegion").value;
  const top = computeTopHoldings(fund, current, prior, 10, { excludeBonds, expandFunds, region });
  if (!top.length) {
    empty.textContent = `No holdings saved for ${fund} in ${monthLabelFromKey(current)}.`;
    empty.style.display = "block"; body.style.display = "none";
    changesCard.style.display = "none";
    return;
  }
  empty.style.display = "none"; body.style.display = "block";
  changesCard.style.display = "block";

  const samePeriod = current === prior;
  // the two tick boxes sit in this card's own header, so the subtitle does not repeat them
  document.getElementById("holdingsSubtitle").textContent =
    `${fund} — ${monthLabelFromKey(current)}` + (samePeriod ? "" : ` vs ${monthLabelFromKey(prior)}`)
    + (document.getElementById("holdingsNamesOnly").checked ? " · ten largest, listed A–Z" : "");
  document.getElementById("topColB").textContent = monthLabelFromKey(current);
  document.getElementById("topColA").textContent = monthLabelFromKey(prior);
  document.getElementById("topHoldingsSub").textContent =
    document.getElementById("holdingsNamesOnly").checked
      ? "Listed A to Z, weights withheld"
      : samePeriod ? "Each position's weight at that date"
                   : "Each position's weight now and at the comparison date";

  // Names only: still the ten largest, but listed A to Z with the weights off — a slide
  // that says what the fund owns without saying how much of each. Sorting by size and then
  // showing no sizes reads as an arbitrary order, so the order changes with the columns.
  const namesOnly = document.getElementById("holdingsNamesOnly").checked;
  const table = document.getElementById("topHoldingsTable");
  table.querySelectorAll("thead th").forEach((th, i) => { th.style.display = namesOnly && i > 0 ? "none" : ""; });

  const shown = namesOnly
    ? top.slice().sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }))
    : top;

  document.querySelector("#topHoldingsTable tbody").innerHTML = shown.map(h => namesOnly
    ? `<tr><td>${h.name}</td></tr>`
    : `
    <tr>
      <td>${h.name}</td>
      <td class="num">${h.current.toFixed(1)}</td>
      <td class="num">${h.prior ? h.prior.toFixed(1) : "—"}</td>
      <td class="num ${h.change > 0 ? "delta-up" : h.change < 0 ? "delta-down" : ""}">${h.change > 0 ? "+" : ""}${h.change.toFixed(1)}</td>
    </tr>`).join("");

  // sum what's displayed, not the raw values — otherwise the total doesn't tie to the
  // column above it and reads as an arithmetic error on a client slide
  const round1 = v => Math.round(v * 10) / 10;
  const sumCurrent = top.reduce((s, h) => s + round1(h.current), 0);
  const sumPrior = top.reduce((s, h) => s + round1(h.prior), 0);
  // a total of nothing is not a total, so it goes with the columns it was adding up
  document.querySelector("#topHoldingsTable tfoot").innerHTML = namesOnly ? "" : `
    <tr>
      <th>Total</th>
      <th style="text-align:right;">${sumCurrent.toFixed(1)}</th>
      <th style="text-align:right;">${sumPrior ? sumPrior.toFixed(1) : "—"}</th>
      <th></th>
    </tr>`;

  renderPortfolioChanges(fund, current, prior);
}

function renderPortfolioChanges(fund, current, prior) {
  const threshold = parseFloat(document.getElementById("changesThreshold").value) || 0;
  const excludeBonds = document.getElementById("holdingsExcludeBonds").checked;
  const expandFunds = document.getElementById("holdingsLookThrough").checked;
  const region = document.getElementById("holdingsRegion").value;
  const all = computePortfolioChanges(fund, current, prior, 0, { excludeBonds, expandFunds, region });
  const shown = {
    entries: all.entries.filter(h => Math.abs(h.change) >= threshold),
    exits: all.exits.filter(h => Math.abs(h.change) >= threshold)
  };
  const hidden = (all.entries.length - shown.entries.length) + (all.exits.length - shown.exits.length);

  // The fund, both dates and the two tick boxes are named once in the card head and apply to
  // the whole tab, so this line carries only what belongs to this step. Anything the
  // threshold removes is still said explicitly, so a filtered-out position is never
  // silently missing.
  document.getElementById("portfolioChangesSubtitle").textContent =
    "Positions opened and closed" +
    (hidden ? ` · ${hidden} below ${threshold}% hidden` : "");

  // sub-0.1% moves are the reason the cut-off exists — give them enough precision to judge,
  // rather than rounding a real position down to a meaningless "0.0" (or "-0.00")
  const fmt = v => {
    const a = Math.abs(v);
    return a >= 0.1 ? v.toFixed(1) : a >= 0.01 ? v.toFixed(2) : v.toFixed(4);
  };
  const rows = (list, cls) => list.length
    ? list.map(h => `<tr><td>${h.name}</td><td class="num ${cls}">${h.change > 0 ? "+" : ""}${fmt(h.change)}</td></tr>`).join("")
    : `<tr><td colspan="2" style="color:var(--ink-muted);">None</td></tr>`;

  document.querySelector("#entriesTable tbody").innerHTML = rows(shown.entries, "delta-up");
  document.querySelector("#exitsTable tbody").innerHTML = rows(shown.exits, "delta-down");
}

document.getElementById("changesThreshold").addEventListener("change", () => {
  const fund = document.getElementById("holdingsFundSelector").value;
  const current = document.getElementById("holdingsPeriodB").value;
  const prior = document.getElementById("holdingsPeriodA").value;
  if (fund && current && prior) renderPortfolioChanges(fund, current, prior);
});

/* ---------- what the monthly run already brought in ----------
 *
 * Three of the Data tab's slots are fed by the saved history and never by a dropped file,
 * so they sat permanently empty next to six that were full. Saying what each one holds is
 * the difference between "nothing here yet" and "last rebuilt for November".
 */

/** The note under an automatic slot, made once and reused. */
function autoNoteFor(slotId) {
  const slot = document.getElementById(slotId);
  if (!slot) return null;
  let el = slot.querySelector(".auto-note");
  if (!el) {
    el = document.createElement("div");
    el.className = "auto-note";
    slot.appendChild(el);
  }
  return el;
}

function renderMonthlyRunNotes() {
  const keys = Object.keys((historyStore && historyStore.periods) || {});
  const months = [...new Set(keys.map(k => k.split("|")[1]).filter(Boolean))].sort();
  const funds = new Set(keys.map(k => k.split("|")[0]));
  const span = months.length
    ? (months.length === 1
        ? monthLabelFromKey(months[0])
        : `${monthLabelFromKey(months[0])} – ${monthLabelFromKey(months[months.length - 1])}`)
    : "";

  const set = (slotId, text) => {
    const el = autoNoteFor(slotId);
    if (el) el.textContent = text;
  };

  if (!keys.length) {
    // Signed out, or nothing loaded yet. Saying where it comes from still beats silence:
    // the answer to an empty slot here is Load latest, not a file picker.
    ["slot-aum", "slot-allocation", "slot-holdings"].forEach(id =>
      set(id, "From the saved history — click Load latest above."));
    set("slot-trades", "");
    return;
  }

  set("slot-aum", `From the monthly run — ${keys.length} fund-months, ${span}.`);
  set("slot-allocation", `From the same snapshots as the AUM history — ${span}.`);
  set("slot-holdings", `From the monthly run — ${funds.size} fund${funds.size === 1 ? "" : "s"}, to `
    + `${monthLabelFromKey(months[months.length - 1])}.`);

  // Trades keep their own uploaded-file list; this only speaks when that list is empty.
  const tradeMonths = Object.keys((historyStore && historyStore.trades) || {});
  set("slot-trades", state.trades.length ? "" : (tradeMonths.length
    ? `From the monthly run — ${tradeMonths.length} month${tradeMonths.length === 1 ? "" : "s"} of trade activity.`
    : ""));
}

/* ---------- Compare funds ----------
 *
 * The Holdings card above compares one fund against itself at two dates. This compares
 * several funds at one date, which is the other question the book raises: most of these
 * mandates are run against the same house view, so what matters is not what each holds but
 * where they have drifted apart. Hence the sort -- widest gap first, so the thirty positions
 * they agree on sink and the handful they do not float.
 */

const FUND_CMP_MAX = 4;
const FUND_CMP_PICK_KEY = "aum-dashboard-compare-funds";

let fundCmpPick = (() => {
  try {
    const raw = JSON.parse(localStorage.getItem(FUND_CMP_PICK_KEY) || "[]");
    return Array.isArray(raw) ? raw.filter(x => typeof x === "string").slice(0, FUND_CMP_MAX) : [];
  } catch (e) { return []; }
})();

function saveFundCmpPick() {
  try { localStorage.setItem(FUND_CMP_PICK_KEY, JSON.stringify(fundCmpPick)); } catch (e) {}
}

// column 0..n-1 is a fund, "gap" the spread, "name" alphabetical
let fundCmpSort = { col: "gap", dir: "desc" };

/** Enough of the name to tell four mandates apart in a column head.
 *
 *  The full name goes in the title attribute rather than being dropped: "GTC" and
 *  "MOMENTUM" are what distinguishes these in conversation, and the house prefix and the
 *  "- AYLETT" suffix are on nearly all of them, so they distinguish nothing. */
function shortFundLabel(fund) {
  let f = String(fund || "").trim();
  f = f.replace(/\s*[-\u2013]\s*AYLETT\s*$/i, "");
  f = f.replace(/\s+co\s+Aylett\s*$/i, "");
  f = f.replace(/^Aylett\s+/i, "");
  return f.trim() || String(fund || "");
}

/** The fund chips, drawn into whichever card asked for them.
 *
 *  Both comparison cards read and write one pick, `fundCmpPick`, so choosing the funds on
 *  Holdings chooses them on Allocation too -- it is one question asked of two cuts, and
 *  picking twice would mean the two cards could disagree about what is being compared.
 *  A click therefore re-renders both; whichever is hidden costs a few microseconds.
 *
 *  Returns whether the pick is at its cap, which is the one thing each card words itself. */
function renderCmpChips(containerId, funds) {
  const atCap = fundCmpPick.length >= FUND_CMP_MAX;
  const chips = document.getElementById(containerId);
  if (!chips) return atCap;
  chips.innerHTML = funds.map(f => {
    const on = fundCmpPick.includes(f);
    return `<button type="button" class="cmp-chip${on ? " on" : ""}" data-fund="${escAttr(f)}"`
      + `${!on && atCap ? " disabled" : ""} title="${escAttr(f)}">${shortFundLabel(f)}</button>`;
  }).join("");
  chips.querySelectorAll(".cmp-chip").forEach(b => b.addEventListener("click", () => {
    const f = b.dataset.fund;
    if (fundCmpPick.includes(f)) fundCmpPick = fundCmpPick.filter(x => x !== f);
    else if (fundCmpPick.length < FUND_CMP_MAX) fundCmpPick = fundCmpPick.concat(f);
    saveFundCmpPick();
    renderFundCompare();
    renderAllocationCompare();
    renderExposureCompare();
  }));
  return atCap;
}

function renderFundCompare() {
  const card = document.getElementById("fundCmpCard");
  if (!card) return;
  const funds = listFundsWithHoldings();
  // one fund cannot be compared with anything, so the card stays out of the way entirely
  if (funds.length < 2) { card.style.display = "none"; return; }
  card.style.display = "block";

  fundCmpPick = fundCmpPick.filter(f => funds.includes(f));

  const monthSel = document.getElementById("fundCmpMonth");
  const months = [...new Set(funds.flatMap(f => listHoldingMonthsForFund(f)))].sort().reverse();
  const prev = monthSel.value;
  monthSel.innerHTML = months.map(m => `<option value="${m}">${monthLabelFromKey(m)}</option>`).join("");
  monthSel.value = months.includes(prev) ? prev : months[0];

  const atCap = renderCmpChips("fundCmpChips", funds);
  document.getElementById("fundCmpChipsSub").textContent = atCap
    ? "Four is the most that fits a readable table \u2014 unpick one to swap. Internal only; this block has no export button."
    : "Pick two to four. Internal only \u2014 this block has no export button.";

  const empty = document.getElementById("fundCmpEmpty");
  const body = document.getElementById("fundCmpBody");
  if (fundCmpPick.length < 2) {
    empty.textContent = fundCmpPick.length
      ? "Pick one more fund to compare against."
      : "Pick at least two funds to compare.";
    empty.style.display = "block";
    body.style.display = "none";
    document.getElementById("fundCmpSubtitle").textContent =
      "Where two mandates hold the same thing, and where they part";
    return;
  }

  const month = monthSel.value;
  const opts = {
    excludeBonds: document.getElementById("fundCmpExcludeBonds").checked,
    expandFunds: document.getElementById("fundCmpLookThrough").checked,
    region: document.getElementById("fundCmpRegion").value
  };
  const res = computeFundComparison(fundCmpPick, month, opts);

  // a fund with nothing saved at or before this date is dropped by the computation; say
  // which, rather than quietly showing a comparison of fewer funds than were asked for
  const dropped = fundCmpPick.filter(f => !res.columns.some(c => c.fund === f));
  if (res.columns.length < 2) {
    empty.textContent = `Nothing saved at or before ${monthLabelFromKey(month)} for `
      + `${dropped.join(" or ")}, so there is nothing to compare at that date.`;
    empty.style.display = "block";
    body.style.display = "none";
    return;
  }
  empty.style.display = "none";
  body.style.display = "block";

  renderFundCompareTable(res, month, dropped);
}

function renderFundCompareTable(res, month, dropped) {
  const { columns, rows, shared } = res;
  const n = columns.length;

  document.getElementById("fundCmpSubtitle").textContent =
    columns.map(c => shortFundLabel(c.fund)).join("  vs  ") + ` \u2014 ${monthLabelFromKey(month)}`;

  const sorted = rows.slice().sort((a, b) => {
    const dir = fundCmpSort.dir === "asc" ? 1 : -1;
    if (fundCmpSort.col === "name") return a.name.localeCompare(b.name, "en", { sensitivity: "base" }) * dir;
    if (fundCmpSort.col === "gap") return (a.spread - b.spread) * dir;
    const i = Number(fundCmpSort.col);
    return (a.cells[i].pct - b.cells[i].pct) * dir;
  });

  const limitRaw = document.getElementById("fundCmpRows").value;
  const limit = limitRaw === "all" ? sorted.length : Number(limitRaw);
  const shown = sorted.slice(0, limit);

  const ind = col => fundCmpSort.col === col
    ? `<span class="sort-ind">${fundCmpSort.dir === "asc" ? "\u25b2" : "\u25bc"}</span>`
    : `<span class="sort-ind"></span>`;

  document.querySelector("#fundCmpTable thead").innerHTML = `<tr>
    <th data-sort="name">Holding${ind("name")}</th>
    ${columns.map((c, i) => {
      // A column behind the chosen month says so in its own head rather than only in the
      // note underneath. Eight months of drift between two columns is not a difference in
      // mandate, and a reader comparing the numbers has to be told at the numbers.
      const behind = c.month !== month ? monthsBetween(c.month, month) : 0;
      const stale = behind > MAX_CARRY_FORWARD_MONTHS;
      const asOf = behind
        ? `<div class="col-asof${stale ? " stale" : ""}">${monthLabelFromKey(c.month)}</div>`
        : "";
      return `<th style="text-align:right;" data-sort="${i}" title="${escAttr(c.fund)}`
        + `${behind ? ` \u2014 compared at ${monthLabelFromKey(c.month)}, its most recent saved month` : ""}">`
        + `${shortFundLabel(c.fund)}${ind(String(i))}${asOf}</th>`;
    }).join("")}
    <th style="text-align:right;" data-sort="gap" title="The widest difference between any two of the funds on this row">Gap${ind("gap")}</th>
  </tr>`;

  document.querySelector("#fundCmpTable tbody").innerHTML = shown.map(r => `<tr>
    <td>${r.name}</td>
    ${r.cells.map(c => c.held
      ? `<td class="num">${c.pct.toFixed(1)}</td>`
      : `<td class="num absent" title="not held">\u2014</td>`).join("")}
    <td class="num gap">${r.spread.toFixed(1)}</td>
  </tr>`).join("");

  // the totals add up what is on screen, so the column ties to the rows above it; where
  // the list is cut short that is a part of each book, not all of it, and the label says so
  const shownTotals = columns.map((_, i) => shown.reduce((sum, r) => sum + r.cells[i].pct, 0));
  const allShown = shown.length === rows.length;
  document.querySelector("#fundCmpTable tfoot").innerHTML = `<tr>
    <th>${allShown ? "Total" : `These ${shown.length}`}</th>
    ${shownTotals.map(t => `<th style="text-align:right;">${t.toFixed(1)}</th>`).join("")}
    <th></th>
  </tr>`;

  document.querySelector("#fundCmpTable thead").querySelectorAll("th[data-sort]").forEach(th =>
    th.addEventListener("click", () => {
      const col = th.dataset.sort;
      // a second click on the same column turns it round; a new column starts the way that
      // column is worth reading -- biggest first for a weight, A to Z for a name
      if (fundCmpSort.col === col) fundCmpSort.dir = fundCmpSort.dir === "asc" ? "desc" : "asc";
      else fundCmpSort = { col, dir: col === "name" ? "asc" : "desc" };
      renderFundCompareTable(res, month, dropped);
    }));

  const held = n === 2 ? "both" : `all ${n}`;
  document.getElementById("fundCmpTableSub").textContent =
    `${rows.length} holding${rows.length === 1 ? "" : "s"} between them, `
    + `${allShown ? "all shown" : `${shown.length} shown`} \u00b7 `
    + `${shared.toFixed(1)}% of the book is held by ${held} at the same time`;

  // The as-of trap: a fund whose file has not arrived is compared at its own last date, and
  // nothing on the row says so unless this does. Every column that is not on the chosen
  // month is named, so a comparison of September against October is never silent.
  const behind = columns.filter(c => c.month !== month);
  const note = document.getElementById("fundCmpAsOfNote");
  const bits = [];
  if (behind.length) {
    // two months is what the consolidated figure already treats as still current, so the
    // same line is drawn here rather than a second one invented for this table
    const stale = behind.filter(c => monthsBetween(c.month, month) > MAX_CARRY_FORWARD_MONTHS);
    bits.push(`<strong>Not every column is ${monthLabelFromKey(month)}.</strong> `
      + behind.map(c => `${escAttr(c.fund)} is compared at ${monthLabelFromKey(c.month)}, `
        + "its most recent saved month").join("; ") + "."
      + (stale.length
        ? ` ${stale.length === 1 ? "That column is" : "Those columns are"} more than `
          + `${MAX_CARRY_FORWARD_MONTHS} months behind the rest, so most of what the gap `
          + `shows is time rather than a difference in mandate. Treat `
          + `${stale.length === 1 ? "it" : "them"} as a different date, not a different fund.`
        : ""));
  }
  if (dropped.length) {
    bits.push(`<strong>${dropped.length === 1 ? "One fund is" : dropped.length + " funds are"} `
      + `not in this comparison.</strong> Nothing saved at or before ${monthLabelFromKey(month)} for `
      + dropped.map(f => escAttr(f)).join(", ") + ".");
  }
  // weights are comparable across currencies and values are not, which is why there is no
  // rand column here at all -- worth saying once where a dollar fund is on screen.
  // The column total is the second thing a reader queries, so it is answered here too.
  bits.push("Weights only. The funds are not all reported in the same currency, so a column "
    + "of values would be adding rand to dollars; a weight asks the same question of each. "
    + "Cash and derivatives are left out, so a column adds to the invested book rather "
    + "than to 100.");
  note.innerHTML = bits.join("<br><br>");
  note.style.display = bits.length ? "block" : "none";
}

["fundCmpMonth", "fundCmpExcludeBonds", "fundCmpLookThrough", "fundCmpRegion", "fundCmpRows"]
  .forEach(id => {
    const el = document.getElementById(id);
    if (el) el.addEventListener("change", renderFundCompare);
  });

/* ---------- Compare allocations ----------
 *
 * The card above compares what several funds hold. This compares how they are allocated,
 * which is the same question at a coarser grain and the one a client actually asks: these
 * mandates are run against one house view, so a 9-point difference in SA equity is either
 * a deliberate difference in mandate or something nobody meant.
 *
 * Bars rather than pies because the comparison is across funds, not within one: a reader
 * can follow a band along a row of bars, and cannot follow a wedge around a row of pies.
 * Each bar stacks to its own 100%, so what is being compared is shape, not size -- these
 * funds are not all reported in the same currency and nothing here converts anything.
 */

let allocCmpBasis = "lookthrough";

function renderAllocationCompare() {
  const card = document.getElementById("allocCmpCard");
  if (!card) return;
  const funds = listFundsWithHoldings();
  // one fund cannot be compared with anything, so the card stays out of the way entirely
  if (funds.length < 2) { card.style.display = "none"; return; }
  card.style.display = "block";

  fundCmpPick = fundCmpPick.filter(f => funds.includes(f));

  const monthSel = document.getElementById("allocCmpMonth");
  const months = listAllPeriodMonths();
  const prev = monthSel.value;
  monthSel.innerHTML = months.map(m => `<option value="${m}">${monthLabelFromKey(m)}</option>`).join("");
  monthSel.value = months.includes(prev) ? prev : months[0];

  // A look-through with no researched split is not a neutral reading of the book: every
  // share counts as 0% SA, so the whole equity block lands in Global Equity and the bars
  // would show four funds agreeing about something none of them has been asked. Until the
  // revenue split is loaded the comparison is the custodian's own classification, and the
  // toggle that offers the other reading is not shown at all.
  const counts = saIncCounts();
  const haveLT = !!(counts.tickers || counts.manual);
  const seg = document.getElementById("allocCmpBasis");
  seg.style.display = haveLT ? "" : "none";
  if (!haveLT) allocCmpBasis = "listed";
  seg.querySelectorAll("button").forEach(b =>
    b.classList.toggle("active", b.dataset.basis === allocCmpBasis));

  const atCap = renderCmpChips("allocCmpChips", funds);
  document.getElementById("allocCmpChipsSub").textContent = atCap
    ? "Four is the most that fits a readable bar \u2014 unpick one to swap. The same pick as Compare funds on the Holdings tab."
    : "Pick two to four. The same pick as Compare funds on the Holdings tab.";

  const empty = document.getElementById("allocCmpEmpty");
  const body = document.getElementById("allocCmpBody");
  const subtitle = document.getElementById("allocCmpSubtitle");
  const stop = msg => {
    empty.textContent = msg;
    empty.style.display = "block";
    body.style.display = "none";
  };

  if (fundCmpPick.length < 2) {
    subtitle.textContent = "The same house view, as each mandate expresses it";
    stop(fundCmpPick.length ? "Pick one more fund to compare against."
                            : "Pick at least two funds to compare.");
    return;
  }

  const month = monthSel.value;
  // the same in-house fund treatment as the allocation and breakdown cards, so no two
  // cards on this tab can disagree about whether a fund holding is a line or its contents
  const expandFunds = document.getElementById("lookThroughExpand").value === "expand";
  const res = computeAllocationComparison(fundCmpPick, month, { expandFunds });

  if (res.columns.length < 2) {
    stop(`Nothing saved at or before ${monthLabelFromKey(month)} for `
      + `${res.dropped.join(" or ")}, so there is nothing to compare at that date.`);
    return;
  }
  empty.style.display = "none";
  body.style.display = "block";

  renderAllocationCompareChart(res, month);
}

function renderAllocationCompareChart(res, month) {
  const { columns, dropped } = res;
  const rows = allocationComparisonRows(columns, allocCmpBasis);

  document.getElementById("allocCmpSubtitle").textContent =
    columns.map(c => shortFundLabel(c.fund)).join("  vs  ")
    + ` \u2014 ${monthLabelFromKey(month)}`
    + (allocCmpBasis === "listed" ? ", as reported" : ", looked through");

  // A column behind the chosen month carries its own date in its bar label rather than
  // only in the note underneath -- eight months of drift between two bars is not a
  // difference in mandate, and a reader comparing them has to be told at the bars.
  //
  // The name is cut to what an axis tick can hold without running under its neighbour's.
  // Four bars leave about a quarter of the width each, and one of these funds is called
  // BCI BEST BLEND SPECIALIST EQUITY FUND. The table below carries the name in full.
  const axisLabel = f => {
    const s = shortFundLabel(f);
    return s.length > 24 ? s.slice(0, 23).trimEnd() + "\u2026" : s;
  };
  const staleBars = new Set();
  const label = (c, i) => {
    const behind = c.month !== month ? monthsBetween(c.month, month) : 0;
    if (behind > MAX_CARRY_FORWARD_MONTHS) staleBars.add(i);
    return behind ? [axisLabel(c.fund), monthLabelFromKey(c.month)] : axisLabel(c.fund);
  };
  const side = allocCmpBasis === "listed" ? "listed" : "lookthrough";
  const bars = columns.map((c, i) => ({ label: label(c, i), buckets: c[side] }));
  renderStackedAllocationBars("allocCmpChart", bars, ALLOCATION_ORDER, { staleBars });

  document.getElementById("allocCmpChartSub").textContent = allocCmpBasis === "listed"
    ? "As the custodian classified it \u2014 each bar stacked to its own 100%"
    : "Equity split by where the revenue is earned \u2014 each bar stacked to its own 100%";

  // ---- the table, widest disagreement first
  const colorFor = k => themed(LOOKTHROUGH_COLORS[k] || "#b7b7b9");
  // one decimal's worth, not a tenth of it: a weight that would print as "0.0%" or, worse,
  // "-0.0%" is not a figure this column can carry, so the row shows a dash there instead.
  // The Gap column and the total below still use the true value.
  const cell = v => (Math.abs(v) >= 0.05 ? v.toFixed(1) + "%" : "\u2014");
  const sorted = rows.slice().sort((a, b) => b.spread - a.spread);

  document.querySelector("#allocCmpTable thead").innerHTML = `
    <tr><th>Category</th>
      ${columns.map(c => {
        const behind = c.month !== month ? monthsBetween(c.month, month) : 0;
        const stale = behind > MAX_CARRY_FORWARD_MONTHS;
        const asOf = behind
          ? `<div class="col-asof${stale ? " stale" : ""}">${monthLabelFromKey(c.month)}</div>`
          : "";
        return `<th style="text-align:right;" title="${escAttr(c.fund)}">`
          + `${shortFundLabel(c.fund)}${asOf}</th>`;
      }).join("")}
      <th style="text-align:right;" title="The widest difference between any two funds on this row">Gap</th>
    </tr>`;

  document.querySelector("#allocCmpTable tbody").innerHTML = sorted.map(r => `
    <tr>
      <td><span class="legend-swatch" style="display:inline-block;background:${colorFor(r.bucket)};margin-right:7px;"></span>${r.bucket}</td>
      ${r.vals.map(v => `<td class="num">${cell(v)}</td>`).join("")}
      <td class="num gap">${r.spread.toFixed(1)}</td>
    </tr>`).join("");

  // Each column totals its own book. A bar that does not reach 100 is a fund whose
  // segments do not add up, which is worth seeing rather than hiding behind a scaled bar.
  const totals = columns.map((c, i) => rows.reduce((t, r) => t + r.vals[i], 0));
  document.querySelector("#allocCmpTable tfoot").innerHTML = `
    <tr><th>Total</th>
      ${totals.map(t => `<th style="text-align:right;">${t.toFixed(1)}%</th>`).join("")}
      <th></th>
    </tr>`;

  // ---- the note: only what the bars cannot say for themselves
  const bits = [];
  const behind = columns.filter(c => c.month !== month);
  if (behind.length) {
    const stale = behind.filter(c => monthsBetween(c.month, month) > MAX_CARRY_FORWARD_MONTHS);
    bits.push(`<strong>Not every bar is ${monthLabelFromKey(month)}.</strong> `
      + behind.map(c => `${escAttr(c.fund)} is compared at ${monthLabelFromKey(c.month)}, `
        + "its most recent saved month").join("; ") + "."
      + (stale.length
        ? ` ${stale.length === 1 ? "That bar is" : "Those bars are"} more than `
          + `${MAX_CARRY_FORWARD_MONTHS} months behind the rest, so most of what the gap `
          + `shows is time rather than a difference in mandate.`
        : ""));
  }
  if (dropped.length) {
    bits.push(`Nothing saved at or before this date for ${dropped.join(" or ")}, so `
      + `${dropped.length === 1 ? "it is" : "they are"} not shown.`);
  }
  if (allocCmpBasis !== "listed") {
    const worst = columns.slice().sort((a, b) => a.coverage - b.coverage)[0];
    bits.push(`Weights only, each bar to its own 100% \u2014 the funds are not all reported `
      + `in the same currency, so a bar of values would be adding rand to dollars. `
      + `Researched revenue split covers `
      + columns.map(c => `${shortFundLabel(c.fund)} ${c.coverage.toFixed(0)}%`).join(", ")
      + ` of equity; what is not researched counts as 0% SA, so `
      + `${shortFundLabel(worst.fund)} in particular reads more global than it may be.`);
  } else {
    bits.push("Weights only, each bar to its own 100% \u2014 the funds are not all reported "
      + "in the same currency, so a bar of values would be adding rand to dollars.");
  }

  const note = document.getElementById("allocCmpNote");
  note.innerHTML = bits.join(" ");
  note.style.display = bits.length ? "block" : "none";
}

document.querySelectorAll("#allocCmpBasis button").forEach(btn => {
  btn.addEventListener("click", () => {
    allocCmpBasis = btn.dataset.basis;
    renderAllocationCompare();
  });
});
document.getElementById("allocCmpMonth").addEventListener("change", renderAllocationCompare);

/* ---------- Compare exposure ----------
 *
 * The third cut of the same question. Allocation says how much equity; this says which
 * equity -- by the currency it trades in, or by its GICS sector -- which is what a client
 * asks once they have accepted the first answer. The toggle is the breakdown card's own,
 * in the same order, so the two read as one idea at two scopes.
 *
 * Grouped bars, not stacked. The allocation card stacks because each bar is one fund and
 * the question is what that fund is made of. Here the question runs the other way -- on
 * Materials, or on rand, how do these four differ -- so the category is the sector or the
 * currency and the funds are the series, read across one line rather than tracked as a
 * band through four stacks.
 *
 * The currency cut is not the engine's raw output and must not be: computeBreakdown gives
 * each currency its whole exposure, cash included, and the card above shows cash and bonds
 * whole with the currencies netted down to equity. That arithmetic lives once, in
 * computeExposureComparison, so these two cards cannot drift apart.
 */

let expCmpEquityOnly = false;
let expCmpBy = "ccy";

function renderExposureCompare() {
  const card = document.getElementById("expCmpCard");
  if (!card) return;
  const funds = listFundsWithHoldings();

  if (funds.length < 2) { card.style.display = "none"; return; }
  card.style.display = "block";

  // No sector mapping means every holding reads "Not classified", which is four columns of
  // one row. The breakdown card hides its own sector toggle on the same test, and this
  // card does the same rather than hiding itself: currency needs no mapping and is still
  // worth showing. A cut that is hidden while it is selected has to fall back, or the card
  // would go on rendering a sector comparison nobody can reach the toggle for.
  const haveSectors = Object.keys(saIncStore.gicsSource || {}).length
    + Object.keys(saIncStore.sector || {}).length > 0;
  const seg = document.getElementById("expCmpBySeg");
  seg.querySelectorAll('button[data-val="sector"]').forEach(b => {
    b.style.display = haveSectors ? "" : "none";
  });
  if (!haveSectors && expCmpBy === "sector") expCmpBy = "ccy";
  seg.querySelectorAll("button").forEach(b =>
    b.classList.toggle("active", b.dataset.val === expCmpBy));

  fundCmpPick = fundCmpPick.filter(f => funds.includes(f));

  const monthSel = document.getElementById("expCmpMonth");
  const months = listAllPeriodMonths();
  const prev = monthSel.value;
  monthSel.innerHTML = months.map(m => `<option value="${m}">${monthLabelFromKey(m)}</option>`).join("");
  monthSel.value = months.includes(prev) ? prev : months[0];

  const atCap = renderCmpChips("expCmpChips", funds);
  document.getElementById("expCmpChipsSub").textContent = atCap
    ? "Four is the most that fits a readable bar \u2014 unpick one to swap. The same pick as the other comparison cards."
    : "Pick two to four. The same pick as the other comparison cards.";

  const empty = document.getElementById("expCmpEmpty");
  const body = document.getElementById("expCmpBody");
  const stop = msg => {
    empty.textContent = msg;
    empty.style.display = "block";
    body.style.display = "none";
  };

  if (fundCmpPick.length < 2) {
    document.getElementById("expCmpSubtitle").textContent =
      "The same two cuts as above, across several funds at once";
    stop(fundCmpPick.length ? "Pick one more fund to compare against."
                            : "Pick at least two funds to compare.");
    return;
  }

  const month = monthSel.value;
  expCmpEquityOnly = document.getElementById("expCmpEquityOnly").checked;
  // the same in-house fund treatment as every other card on these two tabs
  const expandFunds = document.getElementById("lookThroughExpand").value === "expand";
  const res = computeExposureComparison(fundCmpPick, month,
    { by: expCmpBy, expandFunds, equityOnly: expCmpEquityOnly });

  if (res.columns.length < 2) {
    stop(`Nothing saved at or before ${monthLabelFromKey(month)} for `
      + `${res.dropped.join(" or ")}, so there is nothing to compare at that date.`);
    return;
  }
  empty.style.display = "none";
  body.style.display = "block";

  renderExposureCompareChart(res, month);
}

function renderExposureCompareChart(res, month) {
  const { columns, dropped } = res;
  const rows = exposureComparisonRows(columns);
  const bySector = expCmpBy === "sector";
  const what = bySector ? "sector" : "currency";

  document.getElementById("expCmpSubtitle").textContent =
    columns.map(c => shortFundLabel(c.fund)).join("  vs  ")
    + ` \u2014 ${monthLabelFromKey(month)}`
    + `, by ${bySector ? "GICS sector" : "trading currency"}`
    + (expCmpEquityOnly ? ", share of each equity book" : ", share of each fund");

  document.getElementById("expCmpChartTitle").textContent =
    bySector ? "Sector by sector" : "Currency by currency";
  document.getElementById("expCmpChartSub").textContent = expCmpEquityOnly
    ? `Each ${what} as a share of that fund's equity, widest disagreement first`
    : `Each ${what} as a share of that fund, widest disagreement first`;

  renderGroupedWeightBars("expCmpChart", rows, columns.map(c => shortFundLabel(c.fund)));

  // ---- the table
  const cell = v => (Math.abs(v) >= 0.05 ? v.toFixed(1) + "%" : "\u2014");
  // Cash, fixed income and the unitemised row keep the muted greys the breakdown card
  // gives them, so they still read as not-a-sector and not-a-currency even while they sort
  // among the rest by gap. Currencies keep the house colours they carry on every other
  // card -- rand is the same navy here as on the Allocation tab.
  const swatch = k => themed(BREAKDOWN_MUTED[k]
    || (bySector ? null : CURRENCY_COLORS[k]) || LOOKTHROUGH_COLORS[k] || "#b7b7b9");

  document.querySelector("#expCmpTable thead").innerHTML = `
    <tr><th>${bySector ? "Sector" : "Currency"}</th>
      ${columns.map((c, i) => {
        const behind = c.month !== month ? monthsBetween(c.month, month) : 0;
        const stale = behind > MAX_CARRY_FORWARD_MONTHS;
        const asOf = behind
          ? `<div class="col-asof${stale ? " stale" : ""}">${monthLabelFromKey(c.month)}</div>`
          : "";
        // the swatch ties the column to its bar, which is the only thing naming the colour
        return `<th style="text-align:right;" title="${escAttr(c.fund)}">`
          + `<span class="legend-swatch" style="display:inline-block;background:${comparisonFundColor(i)};margin-right:6px;"></span>`
          + `${shortFundLabel(c.fund)}${asOf}</th>`;
      }).join("")}
      <th style="text-align:right;" title="The widest difference between any two funds on this row">Gap</th>
    </tr>`;

  document.querySelector("#expCmpTable tbody").innerHTML = rows.map(r => `
    <tr>
      <td><span class="legend-swatch" style="display:inline-block;background:${swatch(r.key)};margin-right:7px;"></span>${r.key}</td>
      ${r.vals.map(v => `<td class="num">${cell(v)}</td>`).join("")}
      <td class="num gap">${r.spread.toFixed(1)}</td>
    </tr>`).join("");

  const totals = columns.map((_, i) => rows.reduce((t, r) => t + r.vals[i], 0));
  document.querySelector("#expCmpTable tfoot").innerHTML = `
    <tr><th>Total</th>
      ${totals.map(t => `<th style="text-align:right;">${t.toFixed(1)}%</th>`).join("")}
      <th></th>
    </tr>`;

  // ---- the note
  const bits = [];
  const behind = columns.filter(c => c.month !== month);
  if (behind.length) {
    const stale = behind.filter(c => monthsBetween(c.month, month) > MAX_CARRY_FORWARD_MONTHS);
    bits.push(`<strong>Not every column is ${monthLabelFromKey(month)}.</strong> `
      + behind.map(c => `${escAttr(c.fund)} is compared at ${monthLabelFromKey(c.month)}, `
        + "its most recent saved month").join("; ") + "."
      + (stale.length
        ? ` ${stale.length === 1 ? "That column is" : "Those columns are"} more than `
          + `${MAX_CARRY_FORWARD_MONTHS} months behind the rest, so most of what the gap `
          + `shows is time rather than a difference in mandate.`
        : ""));
  }
  if (dropped.length) {
    bits.push(`Nothing saved at or before this date for ${dropped.join(" or ")}, so `
      + `${dropped.length === 1 ? "it is" : "they are"} not shown.`);
  }

  if (expCmpEquityOnly) {
    // the denominator changed, and a reader comparing these against the card above has to
    // be told why the same fund now reads differently
    bits.push("Each column is a share of that fund's own equity book, not of the fund, so "
      + "the columns add to 100 and a balanced fund can be compared with an equity fund on "
      + "tilt. Cash and fixed income are left out of both the figures and the base. "
      + "Untick <strong>Equities only</strong> for shares of the whole fund, which is what "
      + "the Exposure Breakdown card above shows.");
    if (!bySector) {
      bits.push("So each column reads as where that fund's equity trades, not how much "
        + "equity it holds \u2014 the Allocation tab answers that.");
    }
    const short = columns.filter(c => c.unitemised > 0.05);
    if (short.length) {
      bits.push("Left out of the base entirely: "
        + short.map(c => `${shortFundLabel(c.fund)} ${c.unitemised.toFixed(1)}%`).join(", ")
        + " of NAV that those exports never itemise. Nobody knows whether it is equity, so "
        + "re-basing it would be inventing the figure.");
    }
  } else {
    const short = columns.filter(c => c.unitemised > 0.05);
    if (short.length) {
      bits.push(`<strong>Not itemised in the export</strong> is NAV these funds report as a `
        + `total without listing the positions behind it \u2014 `
        + short.map(c => `${shortFundLabel(c.fund)} ${c.unitemised.toFixed(1)}%`).join(", ")
        + ". It is shown as its own row rather than left out, so every column reaches 100 "
        + `and that fund's ${bySector ? "sectors" : "currencies"} are not quietly a share of `
        + "a smaller book than its neighbour's.");
    }
  }

  // Cash is reported whole rather than by currency, which is the one place this card and
  // the engine underneath it deliberately part company; the single-fund card says the same.
  if (!bySector) {
    bits.push("<strong>Cash</strong> and <strong>Fixed Income</strong> are shown whole "
      + "rather than split by currency, and every currency row is the equity trading in it "
      + "with that currency's cash and bonds taken out \u2014 otherwise the rand row would "
      + "count the same rand twice. Step 3 of the Allocation tab lists cash line by line. "
      + "A trading currency is not where the revenue is earned; the look-through on the "
      + "Allocation tab is what answers that.");
  }

  if (!bySector) {
    const unknown = columns.filter(c => (c.weights || {}).Unknown > 0.005);
    if (unknown.length) {
      bits.push("<strong>Unknown</strong> is positions carrying no currency in their export "
        + "and no exchange in their code \u2014 "
        + unknown.map(c => `${shortFundLabel(c.fund)} ${c.weights.Unknown.toFixed(1)}%`).join(", ")
        + ". The Exposure Breakdown card above names them.");
    }
  }

  const unplaced = bySector ? columns.filter(c => (c.unclassified || []).length) : [];
  if (unplaced.length) {
    bits.push("Positions with no GICS sector yet: "
      + unplaced.map(c => `${shortFundLabel(c.fund)} ${c.unclassified.length}`).join(", ")
      + ". They sit in <strong>Not classified</strong>; the Exposure Breakdown card above "
      + "is where to set them.");
  }

  const note = document.getElementById("expCmpNote");
  note.innerHTML = bits.join(" ");
  note.style.display = bits.length ? "block" : "none";
}

document.querySelectorAll("#expCmpBySeg button").forEach(btn => {
  btn.addEventListener("click", () => {
    expCmpBy = btn.dataset.val;
    renderExposureCompare();
  });
});
document.getElementById("expCmpMonth").addEventListener("change", renderExposureCompare);
document.getElementById("expCmpEquityOnly").addEventListener("change", renderExposureCompare);

/* ---------- Trading Activity (from saved trade history) ---------- */
// Cash and money-market flows dwarf the equity/bond trading Megan presents on, so they're
// off the chart by default rather than left out of the data.
const TRADE_FOCUS_CLASSES = ["Equity", "Bond"];

document.getElementById("tradeShowAllClasses").addEventListener("change", renderTradeActivitySection);

function tradeSeriesToPlot(showAll) {
  const classes = listTradeAssetClasses();
  const ordered = [
    ...TRADE_FOCUS_CLASSES.filter(c => classes.includes(c)),
    ...(showAll ? classes.filter(c => !TRADE_FOCUS_CLASSES.includes(c)).sort() : [])
  ];
  const series = [];
  ordered.forEach(assetClass => {
    ["Buy", "Sell", "Corporate Action"].forEach(action => {
      const used = listTradeMonths().some(m => tradeValue(m, assetClass, action) > 0);
      if (used) series.push({ assetClass, action });
    });
  });
  return series;
}

/* ---------- Trades tab ---------- */
/** The trades tab is one card of three steps, each shown or hidden on its own data: trading
 *  activity needs a built history, top buys and sells needs trade months, the blotter needs
 *  an uploaded file. The card carries the tab's data-tab, so it is what tabs.js watches —
 *  it has to be shown whenever any step is, and gone when none of them are. */
function syncTradesTabCard() {
  const shown = ["tradeActivityCard", "topTradesCard", "tradesCard"]
    .some(id => { const el = document.getElementById(id); return el && el.style.display !== "none"; });
  document.getElementById("tradesTabCard").style.display = shown ? "block" : "none";
}

function renderTradeActivitySection() {
  const card = document.getElementById("tradeActivityCard");
  const activity = listTradeActivity();
  if (!activity.length) { card.style.display = "none"; syncTradesTabCard(); return; }
  card.style.display = "block"; syncTradesTabCard();

  const showAll = document.getElementById("tradeShowAllClasses").checked;
  const series = tradeSeriesToPlot(showAll);

  const first = activity[0].label, last = activity[activity.length - 1].label;
  // Rand throughout: a month's activity is one figure for the firm, so the dollar fund's
  // trades are converted rather than added a dollar to a rand, which cost up to R381m in a
  // single month. Said on the card, because the figures moved when it was fixed.
  const anyForeign = listTradeMonths().some(m =>
    ((historyStore.trades[m] || {}).bySecurity || []).some(l => (l.ccy || "ZAR") !== "ZAR"));
  document.getElementById("tradeActivitySubtitle").textContent =
    `${first} – ${last} · buys above the line, sells below` +
    (anyForeign ? " · in rand, foreign funds at the month-end rate" : "") +
    (showAll ? "" : " · cash and money market excluded from the chart");

  renderTradeActivityChart(activity, series);

  // table always carries every class, so nothing is hidden by the chart's focus
  const allSeries = tradeSeriesToPlot(true);
  const thead = document.querySelector("#tradeActivityTable thead");
  thead.innerHTML = "<tr><th>Month</th>" +
    allSeries.map(s => `<th style="text-align:right;">${s.assetClass} ${s.action}</th>`).join("") + "</tr>";

  const tbody = document.querySelector("#tradeActivityTable tbody");
  tbody.innerHTML = activity.slice().reverse().map(a => "<tr>" +
    `<td>${a.label}</td>` +
    allSeries.map(s => {
      const v = ((a.byClass[s.assetClass] || {})[s.action] || {}).value || 0;
      return `<td class="num">${v ? fmtCurrency(v) : "—"}</td>`;
    }).join("") + "</tr>").join("");
}

/* ---------- Top Buys & Sells (per-share lines in the saved trade history) ---------- */
// The ten largest — or smallest — buys and sells over the months picked, per share. The
// lines come from build_trades.py, one per fund, share and action in a month; this sums
// them across the months and, for "All rand funds", across funds too.
const TOP_TRADES_N = 10;
let topTradesOrder = "top";

["topTradesFund", "topTradesFrom", "topTradesTo", "topTradesClass", "topTradesDerivatives"].forEach(id =>
  document.getElementById(id).addEventListener("change", renderTopTradesSection));
document.getElementById("topTradesOrder").addEventListener("click", e => {
  const btn = e.target.closest("button");
  if (!btn) return;
  document.querySelectorAll("#topTradesOrder button").forEach(b => b.classList.toggle("active", b === btn));
  topTradesOrder = btn.dataset.val;
  renderTopTradesSection();
});

/** Months whose saved trades carry per-share lines. Older builds and a Supabase without the
 *  by_security column have totals only, and those months can't be offered here. */
function listTopTradeMonths() {
  return listTradeMonths().filter(m => ((historyStore.trades[m] || {}).bySecurity || []).length);
}

/** Refill a select, keeping the current choice if it is still on offer. */
function fillSelect(sel, options, fallback) {
  const keep = sel.value;
  sel.innerHTML = options.map(o => `<option value="${escAttr(o.value)}">${escAttr(o.label)}</option>`).join("");
  sel.value = options.some(o => o.value === keep) ? keep : fallback;
}

/** What each company is called, from the holdings files: the latest name seen under each
 *  holding key, taken from the primary leg of a dual listing where one is held. Curo's trade
 *  report names a share only by its code, and the others spell names their own way, so the
 *  holdings name is the one that reads the same as the Top 10 and Portfolio Changes. */
function companyNames() {
  const names = new Map(), fromPrimary = new Set();
  Object.values(historyStore.periods)
    .sort((a, b) => (a.period < b.period ? -1 : a.period > b.period ? 1 : 0))
    .forEach(s => (s.holdings || []).forEach(h => {
      const key = holdingKey(h), name = displayName(h);
      if (!name) return;
      const primary = !isSecondaryLeg(h);
      if (primary || !fromPrimary.has(key)) names.set(key, name);
      if (primary) fromPrimary.add(key);
    }));
  return names;
}

/** "2026-07" moved by n months: shiftMonthKey("2026-01", -1) is "2025-12". */
function shiftMonthKey(key, n) {
  const [y, m] = key.split("-").map(Number);
  const d = new Date(y, m - 1 + n, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function fmtTradeValue(v, ccy) {
  return (ccy === "USD" ? "$" : ccy && ccy !== "ZAR" ? ccy + " " : "R ") + fmtCurrency(v);
}

function renderTopTradesSection() {
  const card = document.getElementById("topTradesCard");
  const months = listTopTradeMonths();
  if (!months.length) { card.style.display = "none"; syncTradesTabCard(); return; }
  card.style.display = "block"; syncTradesTabCard();

  const monthOpts = months.map(m => ({ value: m, label: monthLabelFromKey(m) }));
  const toSel = document.getElementById("topTradesTo");
  const fromSel = document.getElementById("topTradesFrom");
  fillSelect(toSel, monthOpts, months[months.length - 1]);
  // a quarter by default: the commentary packs run quarter on quarter
  const toIdx = months.indexOf(toSel.value);
  fillSelect(fromSel, monthOpts, months[Math.max(0, toIdx - 2)]);
  let from = fromSel.value, to = toSel.value;
  if (from > to) [from, to] = [to, from];

  const all = months.flatMap(m => historyStore.trades[m].bySecurity.map(l => ({ ...l, month: m })));

  const funds = [...new Set(all.map(l => l.fund).filter(Boolean))].sort();
  const fundSel = document.getElementById("topTradesFund");
  // the dashboard is read one fund at a time, so open on a fund — the one picked elsewhere
  // if it traded, else the first — with all the rand funds together as the last option
  fillSelect(fundSel, [...funds.map(f => ({ value: f, label: f })), { value: "all", label: "All funds" }],
             funds.includes(selectedFund) ? selectedFund : funds[0]);
  const fund = fundSel.value;

  const classes = [...new Set(all.map(l => l.assetClass))].filter(c => c && c !== "Unclassified").sort();
  const classSel = document.getElementById("topTradesClass");
  fillSelect(classSel, [...classes.map(c => ({ value: c, label: c })), { value: "all", label: "Every asset class" }],
             classes.includes("Equity") ? "Equity" : "all");
  const assetClass = classSel.value;
  const withDerivatives = document.getElementById("topTradesDerivatives").checked;

  // Across funds everything is read in rand: build_trades.py carries each line's rand figure
  // beside the fund's own, so the dollar fund can be ranked with the rest instead of being
  // left out of the view. One fund on its own is read in the currency it reports in.
  const inRand = fund === "all";
  const randValue = l => (l.ccy || "ZAR") === "ZAR" ? (l.value || 0)
                       : (l.valueZar != null ? l.valueZar : null);
  const lineValue = l => inRand ? randValue(l) : (l.value || 0);
  const lines = all.filter(l =>
    l.month >= from && l.month <= to &&
    (l.action === "Buy" || l.action === "Sell") &&
    (assetClass === "all" || l.assetClass === assetClass) &&
    (withDerivatives || !l.derivative) &&
    // a line with no rand figure predates the rate and can't be added to one, so it stays out
    (inRand ? randValue(l) !== null : l.fund === fund));

  // One row per company and side. Trades key exactly as holdings do — by ticker, with both
  // legs of a dual listing under the issuer — so the London and Johannesburg lines of BHP
  // are one company here, and a trade meets the position it changed. Lines built before the
  // ticker was carried fall back to the name.
  const names = companyNames();
  const bySide = { Buy: new Map(), Sell: new Map() };
  lines.forEach(l => {
    const key = holdingKey({ ticker: l.ticker, name: l.security });
    const map = bySide[l.action];
    const row = map.get(key) || { security: names.get(key) || (l.security || "").trim(), value: 0, count: 0, funds: new Set(), ccy: inRand ? "ZAR" : (l.ccy || "ZAR") };
    row.value += lineValue(l);
    row.count += l.count || 0;
    row.funds.add(l.fund);
    map.set(key, row);
  });

  // a single fund's trades read as a share of that fund: its NAV at the end of the period
  const snap = fund !== "all" ? getFundSnapshotAtOrBefore(fund, to) : null;
  const nav = snap && snap.total > 0 ? snap.total : null;
  // the snapshot knows the currency it is reported in; a trade line only knows its fund's
  const navCcy = (snap && snap.baseCcy) || (lines.length ? lines[0].ccy : "ZAR");

  // Up and down weights, as the commentary pack has them: buys less sells per share, for the
  // shares held at both ends of the period. Entries and exits are left out because Portfolio
  // Changes already tells that story. Matched against the Q3 2026 Global Fund pack: same ten
  // up weights and six down weights in the same order, each within 0.03 points.
  const netMode = topTradesOrder === "net";
  let sideRows = null, continuingKnown = false;
  if (netMode && fund !== "all") {
    const startSnap = getFundSnapshotAtOrBefore(fund, shiftMonthKey(from, -1));
    const held = sn => new Set((sn && sn.holdings || [])
      .filter(h => !/cash/i.test(h.category || "")).map(holdingKey));
    const atStart = held(startSnap), atEnd = held(snap);
    continuingKnown = atStart.size > 0 && atEnd.size > 0;
    const net = new Map();
    [...bySide.Buy.entries(), ...bySide.Sell.entries()].forEach(([key, r]) => {
      const sign = bySide.Buy.get(key) === r ? 1 : -1;
      const row = net.get(key) || { ...r, value: 0, count: 0 };
      row.value += sign * r.value;
      row.count += r.count;
      net.set(key, row);
    });
    const continuing = [...net.entries()]
      .filter(([key]) => !continuingKnown || (atStart.has(key) && atEnd.has(key))).map(([, r]) => r);
    sideRows = {
      Buy: continuing.filter(r => r.value > 0).sort((a, b) => b.value - a.value).slice(0, TOP_TRADES_N),
      Sell: continuing.filter(r => r.value < 0).sort((a, b) => a.value - b.value).slice(0, TOP_TRADES_N)
    };
  }
  document.getElementById("topBuysLabel").textContent = netMode ? "Up weights" : "Buys";
  document.getElementById("topSellsLabel").textContent = netMode ? "Down weights" : "Sells";

  const empty = document.getElementById("topTradesEmpty");
  const body = document.getElementById("topTradesBody");
  const nothing = netMode
    ? (fund === "all" ? "Pick a fund to see its up and down weights — they are measured against that fund's own holdings." : null)
    : (!bySide.Buy.size && !bySide.Sell.size ? "No buys or sells match these choices." : null);
  if (nothing) {
    empty.textContent = nothing;
    empty.style.display = "block"; body.style.display = "none";
  } else {
    empty.style.display = "none"; body.style.display = "block";
  }

  const extraHead = nav
    ? `<th style="text-align:right;" title="Traded value against the fund's NAV at the end of the period">% of NAV</th>`
    : fund === "all" ? `<th style="text-align:right;" title="How many funds traded it">Funds</th>` : "";
  const head = `<tr><th>#</th><th>Share</th><th style="text-align:right;">Value</th>${extraHead}` +
               `<th style="text-align:right;">Trades</th></tr>`;

  // the chart is drawn from the very rows the tables print, so the two cannot disagree
  const drawn = {};
  [["Buy", "topBuysTable"], ["Sell", "topSellsTable"]].forEach(([side, id]) => {
    const rows = sideRows ? sideRows[side] : [...bySide[side].values()]
      .filter(r => r.value > 0)
      .sort((a, b) => topTradesOrder === "top" ? b.value - a.value : a.value - b.value)
      .slice(0, TOP_TRADES_N);
    drawn[side] = rows;
    const table = document.getElementById(id);
    table.querySelector("thead").innerHTML = head;
    table.querySelector("tbody").innerHTML = rows.length ? rows.map((r, i) => `
      <tr>
        <td style="color:var(--ink-muted);">${i + 1}</td>
        <td>${escAttr(r.security)}</td>
        <td class="num">${r.value < 0 ? "−" : ""}${fmtTradeValue(Math.abs(r.value), r.ccy)}</td>
        ${nav ? `<td class="num">${(r.value / nav * 100).toFixed(2)}%</td>`
              : fund === "all" ? `<td class="num">${r.funds.size}</td>` : ""}
        <td class="num">${r.count}</td>
      </tr>`).join("")
      : `<tr><td colspan="5" style="color:var(--ink-muted);">${netMode ? "None" : `No ${side.toLowerCase()}s`}</td></tr>`;
  });

  // Nothing is drawn when the card is explaining why it has nothing to show. The body is
  // hidden either way, but up and down weights against "all funds" falls back to gross
  // figures, and a chart built from numbers the card is declining to show is one stale
  // render away from being believed.
  if (nothing) {
    renderTopTradesChart([], [], "ZAR", netMode);
  } else {
    // one currency per fund, so the axis carries a single unit; "all" is the rand book
    const chartCcy = fund === "all" ? "ZAR"
      : ((drawn.Buy[0] || drawn.Sell[0] || {}).ccy || "ZAR");
    renderTopTradesChart(drawn.Buy, drawn.Sell, chartCcy, netMode);
  }

  const span = from === to ? monthLabelFromKey(from) : `${monthLabelFromKey(from)} – ${monthLabelFromKey(to)}`;
  document.getElementById("topTradesSubtitle").textContent =
    `${fund === "all" ? "All rand funds" : fund} · ${span} · ` +
    (netMode ? "net traded value, continuing holdings" : `${topTradesOrder === "top" ? "largest" : "smallest"} first`);

  // The three orders answer different questions, and the difference is not guessable from
  // their names: the first two are one measure read from either end, the third is a
  // different measure entirely. So the note leads with what you are looking at.
  const notes = [];
  notes.push(netMode
    ? "Up and down weights net buys against sells for each share, so a share traded heavily both ways barely moves — unlike Largest, which would show it twice at its gross value."
    : topTradesOrder === "top"
      ? "Largest ranks every buy and every sell by value, gross: a share both bought and sold appears on both sides. Up / down weights nets the two instead."
      : "Smallest is the same gross list from the other end — the small top-ups and trims. Up / down weights nets buys against sells instead.");
  if (netMode && fund !== "all") notes.push(continuingKnown
    ? `Buys less sells for shares held at both ${monthLabelFromKey(shiftMonthKey(from, -1))} and ${monthLabelFromKey(to)}; entries and exits are under Portfolio Changes.`
    : "Holdings at one end of the period aren't saved, so entries and exits can't be told apart and every share is shown.");
  if (inRand) {
    const foreign = all.filter(l => (l.ccy || "ZAR") !== "ZAR");
    if (foreign.some(l => l.valueZar != null))
      notes.push("Funds reporting in another currency (the Global Fund, in US dollars) are converted at that month's rate so they can be ranked with the rest; pick a fund on its own to read it in its own currency.");
    if (foreign.some(l => l.valueZar == null))
      notes.push("Some foreign-currency trades have no rand figure saved and are left out — rebuild the trade history to bring them in.");
  }
  if (nav) notes.push(`% of NAV is against ${fmtTradeValue(nav, navCcy)} at ${monthLabelFromKey(snap.period)}.`);
  else if (fund !== "all") notes.push("No holdings saved for this fund at the end of the period, so % of NAV can't be shown.");
  if (!withDerivatives) notes.push("Index futures and options are left out.");
  notes.push("Corporate actions, maturities and income are not trades and never appear here.");
  document.getElementById("topTradesNote").textContent = notes.join(" ");
}

/* ---------- Trades section ---------- */
document.getElementById("tradeTypeSeg").addEventListener("click", e => {
  const btn = e.target.closest("button");
  if (!btn) return;
  document.querySelectorAll("#tradeTypeSeg button").forEach(b => b.classList.remove("active"));
  btn.classList.add("active");
  tradeFilter.type = btn.dataset.val;
  renderTradesTable();
});
document.getElementById("tradeSearch").addEventListener("input", e => { tradeFilter.search = e.target.value.toLowerCase(); renderTradesTable(); });
document.getElementById("tradeFrom").addEventListener("change", e => { tradeFilter.from = e.target.value; renderTradesTable(); });
document.getElementById("tradeTo").addEventListener("change", e => { tradeFilter.to = e.target.value; renderTradesTable(); });
document.getElementById("tradeSourceFilter").addEventListener("change", e => { tradeFilter.source = e.target.value; renderTradesTable(); });
document.getElementById("tradeExcludeDerivatives").addEventListener("change", renderTradesTable);
document.getElementById("tradeOnlyTrades").addEventListener("change", renderTradesTable);

function renderTradeSourceFilterOptions() {
  const sel = document.getElementById("tradeSourceFilter");
  if (state.tradeSources.length < 2) { sel.style.display = "none"; tradeFilter.source = "all"; return; }
  sel.style.display = "";
  const current = tradeFilter.source;
  sel.innerHTML = `<option value="all">All sources</option>` +
    state.tradeSources.map(s => `<option value="${s.fileName.replace(/"/g, "&quot;")}">${s.fileName}</option>`).join("");
  sel.value = state.tradeSources.some(s => s.fileName === current) ? current : "all";
  tradeFilter.source = sel.value;
}

function getTradeColumns() {
  const cols = [{ key: "date", label: "Date" }, { key: "security", label: "Security" }, { key: "type", label: "Type" }];
  if (state.trades.some(t => t.quantity != null)) cols.push({ key: "quantity", label: "Quantity" });
  if (state.trades.some(t => t.price != null)) cols.push({ key: "price", label: "Price" });
  cols.push({ key: "value", label: "Value" });
  if (state.tradeSources.length > 1) cols.push({ key: "source", label: "Source" });
  return cols;
}

function renderTradesSection() {
  const card = document.getElementById("tradesCard");
  if (!state.trades.length) { card.style.display = "none"; syncTradesTabCard(); return; }
  card.style.display = "block"; syncTradesTabCard();
  document.getElementById("tradesSubtitle").textContent = state.tradeSources.length > 1
    ? `All buy and sell activity — merged from ${state.tradeSources.length} files`
    : "All buy and sell activity";

  renderTradeSourceFilterOptions();
  const thead = document.querySelector("#tradesTable thead");
  const cols = getTradeColumns();
  thead.innerHTML = "<tr>" + cols.map(c =>
    `<th data-key="${c.key}">${c.label}<span class="sort-ind">${tradeSort.key === c.key ? (tradeSort.dir === "asc" ? "▲" : "▼") : ""}</span></th>`
  ).join("") + "</tr>";
  thead.querySelectorAll("th").forEach(th => {
    th.addEventListener("click", () => {
      const key = th.dataset.key;
      if (tradeSort.key === key) tradeSort.dir = tradeSort.dir === "asc" ? "desc" : "asc";
      else { tradeSort.key = key; tradeSort.dir = "desc"; }
      renderTradesTable();
    });
  });
  renderTradesTable();
}

function renderTradesTable() {
  if (!state.trades.length) return;
  const cols = getTradeColumns();
  let rows = state.trades.slice();

  // on by default: a futures roll or a margin call is not a trade in a business, and it
  // crowds the blotter. The count line below says how many rows the filters took out, so
  // nothing disappears without a number attached.
  if (document.getElementById("tradeOnlyTrades").checked)
    rows = rows.filter(isTradeRow);
  if (document.getElementById("tradeExcludeDerivatives").checked)
    rows = rows.filter(t => !isDerivativeTrade(t));

  if (tradeFilter.type !== "all") rows = rows.filter(t => t.type.toLowerCase() === tradeFilter.type);
  if (tradeFilter.search) rows = rows.filter(t => t.security.toLowerCase().includes(tradeFilter.search));
  if (tradeFilter.from) { const from = new Date(tradeFilter.from); rows = rows.filter(t => t.date >= from); }
  if (tradeFilter.to) { const to = new Date(tradeFilter.to); to.setHours(23, 59, 59, 999); rows = rows.filter(t => t.date <= to); }
  if (tradeFilter.source && tradeFilter.source !== "all") rows = rows.filter(t => t.source === tradeFilter.source);

  rows.sort((a, b) => {
    let av = a[tradeSort.key], bv = b[tradeSort.key];
    if (av instanceof Date) { av = av.getTime(); bv = bv.getTime(); }
    if (typeof av === "string") { av = av.toLowerCase(); bv = bv.toLowerCase(); }
    if (av < bv) return tradeSort.dir === "asc" ? -1 : 1;
    if (av > bv) return tradeSort.dir === "asc" ? 1 : -1;
    return 0;
  });

  document.getElementById("tradeCount").textContent = `${rows.length} of ${state.trades.length} trades`;

  const tbody = document.querySelector("#tradesTable tbody");
  tbody.innerHTML = rows.map(t => {
    return "<tr>" + cols.map(c => {
      if (c.key === "date") return `<td>${t.date ? t.date.toLocaleDateString() : ""}</td>`;
      if (c.key === "type") return `<td><span class="chip ${t.type.toLowerCase()}">${t.type}</span></td>`;
      if (c.key === "security") return `<td>${t.security}</td>`;
      if (c.key === "source") return `<td>${t.source || ""}</td>`;
      return `<td class="num">${t[c.key] != null ? fmtCurrency(t[c.key]) : ""}</td>`;
    }).join("") + "</tr>";
  }).join("");

  thead_sync_indicators();
}
function thead_sync_indicators() {
  document.querySelectorAll("#tradesTable thead th").forEach(th => {
    const ind = th.querySelector(".sort-ind");
    if (!ind) return;
    ind.textContent = tradeSort.key === th.dataset.key ? (tradeSort.dir === "asc" ? "▲" : "▼") : "";
  });
}

/* ---------- overall render ---------- */
function renderAll() {
  autoSelectPeriod(selectedFund === "all" ? listAllPeriodMonths()
                                          : listPeriodsForFund(selectedFund).map(s => s.period));
  renderHistorySummary();
  renderMonthlyRunNotes();
  renderKpis();
  renderAumSection();
  renderFundsSection();
  renderAllocationSection();
  renderSaIncomeSourceList();
  renderGicsSourceList();
  renderIndexWeightsSourceList();
  renderAttributionSourceList();
  renderLookThroughSection();
  renderAllocationCompare();
  renderActiveShareSection();
  renderAttributionSection();
  renderBreakdownSection();
  renderExposureCompare();
  renderHoldingsSections();
  renderFundCompare();
  renderTradeActivitySection();
  renderTopTradesSection();
  renderTradesSection();
  const anyData = state.aum.length || state.allocation.length || state.trades.length || state.holdingsSnapshots.length ||
    Object.keys(historyStore.periods).length || Object.keys(historyStore.trades || {}).length;
  document.getElementById("emptyHint").style.display = anyData ? "none" : "block";
}

renderAll();

// The saved history is read out of IndexedDB, which is asynchronous: this first paint is of
// whatever was already in memory (nothing, on a normal load), and the store arrives a moment
// later. Only render again if it actually brought something, so a browser with no saved
// history does not draw itself twice for nothing.
hydrateHistoryFromDb()
  .then(hydrated => {
    if (!hydrated) return;
    renderAll();
    // the out-of-date banner compares the newest snapshot here against the newest centrally,
    // and until this point there was nothing here to compare — it would have read as a
    // browser with no history at all
    if (typeof checkCloudHistoryFresh === "function") checkCloudHistoryFresh();
  })
  .catch(e => console.error("Could not restore the saved history", e));

/* ---------- saved history, read from Supabase ---------- */

/** The newest snapshot in this browser's copy, which is what the dashboard is drawing from. */
function localHistorySavedAt() {
  let newest = null;
  Object.values(historyStore.periods || {}).forEach(s => {
    if (s.savedAt instanceof Date && !isNaN(s.savedAt) && (!newest || s.savedAt > newest)) newest = s.savedAt;
  });
  return newest;
}

/** Say so when the central history has moved on since this copy was taken.
 *
 *  Asked rather than done: Save this period writes only to this browser, and loading replaces
 *  the whole store, so a silent auto-load would throw away a period saved here and not yet
 *  built centrally. The banner carries the button instead, and sits above the tabs where it
 *  is seen whichever tab is open — the Data tab is where the Load button lives, and that is
 *  precisely the tab nobody is looking at.
 */
async function checkCloudHistoryFresh() {
  const bar = document.getElementById("staleHistoryBar");
  if (!bar || typeof cloudAvailable !== "function" || !cloudAvailable()) return;
  bar.style.display = "none";
  try {
    if (!(await cloudSession())) return;                 // signed out: nothing to compare against
    const parts = [];

    const remote = await cloudHistoryUpdatedAt();
    const local = localHistorySavedAt();
    // a minute of slack, so the clock skew between this machine and the server is not news
    if (remote && !(local && remote - local < 60000)) {
      const when = remote.toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
      parts.push(local
        ? `The saved history was rebuilt on ${when}. What is on screen is this browser's older copy.`
        : `There is a saved history, rebuilt on ${when}. Nothing is loaded in this browser yet.`);
    }

    // The shared uploads move whenever anybody else saves one, and a sign-in that persists
    // means this browser can go weeks without re-reading them. Saving is safe either way
    // now, but reading figures off a copy that is quietly out of date is still worth being
    // told about — and this is the one bar that shows whichever tab is open.
    const seen = typeof loadCloudSeen === "function" ? loadCloudSeen() : {};
    const central = typeof cloudStateUpdatedAt === "function" ? await cloudStateUpdatedAt() : {};
    const moved = Object.keys(central)
      .filter(k => seen[k] && new Date(central[k]) - new Date(seen[k]) > 60000)
      .map(cloudStateLabel);
    if (moved.length) {
      const names = moved.length > 1
        ? `${moved.slice(0, -1).join(", ")} and ${moved[moved.length - 1]}`
        : moved[0];
      parts.push(`${names.charAt(0).toUpperCase()}${names.slice(1)} changed centrally since `
        + `this browser last read ${moved.length > 1 ? "them" : "it"}.`);
    }

    if (!parts.length) return;
    document.getElementById("staleHistoryText").textContent = parts.join(" ");
    bar.style.display = "flex";
  } catch (e) {
    // a failed check is not worth a word on screen: the figures that are there are still the
    // figures that were there, and the Data tab says what is and is not loaded
    console.error("Could not check whether the saved history has moved on:", e.message);
  }
}

/** The panel reflects one of three states and nothing else: the library did not load, you
 *  are signed out, you are signed in. Everything in it is additive — Import history still
 *  works, and a browser that never signs in behaves exactly as it did before. */
async function renderCloudPanel(message) {
  const panel = document.getElementById("cloudPanel");
  if (!panel) return;
  if (typeof cloudAvailable !== "function" || !cloudAvailable()) { panel.style.display = "none"; return; }
  panel.style.display = "block";

  const status = document.getElementById("cloudStatus");
  const hint = document.getElementById("cloudHint");
  const out = document.getElementById("cloudSignedOut");
  const inn = document.getElementById("cloudSignedIn");

  let session = null;
  try { session = await cloudSession(); } catch (e) { /* treated as signed out */ }

  out.style.display = session ? "none" : "flex";
  inn.style.display = session ? "flex" : "none";
  status.textContent = session ? `Signed in as ${session.user.email}` : "Sign in to load it";
  if (message !== undefined) hint.textContent = message;
  else if (!session) hint.textContent = "Nobody can read this without signing in. The file route still works if you would rather use it.";
}

async function cloudLoadIntoDashboard() {
  const hint = document.getElementById("cloudHint");
  const btn = document.getElementById("cloudLoadBtn");
  btn.disabled = true;
  hint.textContent = "Loading…";
  try {
    const res = await cloudLoadHistory();
    // the reference uploads are a separate, optional thing: if that table is missing or
    // fails, 380 snapshots have still arrived and saying "could not load" would be a lie
    let extras = { saIncome: false, indexWeights: false };
    try { extras = await cloudLoadState(); } catch (e) { console.error("app_state:", e.message); }
    renderHistorySummary();
    renderSaIncomeSourceList();
    renderIndexWeightsSourceList();
    renderAll();
    // naming what did not come down, so an empty look-through is not a mystery
    const missing = [];
    if (!extras.saIncome) missing.push("the SA revenue split");
    if (!extras.indexWeights) missing.push("the index weights");
    hint.textContent = `Loaded ${res.snapshots} snapshots and ${res.tradeMonths} months of trade activity`
      + (missing.length ? ` — still to upload here: ${missing.join(" and ")}.` : ", with the revenue split and index weights.");
    showToast(`Loaded ${res.snapshots} snapshots from the saved history`);
    const bar = document.getElementById("staleHistoryBar");
    if (bar) bar.style.display = "none";
  } catch (e) {
    console.error(e);
    hint.textContent = `Could not load: ${e.message}. The .json file is still there to import.`;
  } finally {
    btn.disabled = false;
  }
}

if (document.getElementById("cloudPanel")) {
  document.getElementById("cloudSignInBtn").addEventListener("click", async () => {
    const hint = document.getElementById("cloudHint");
    const email = document.getElementById("cloudEmail").value.trim();
    const password = document.getElementById("cloudPassword").value;
    if (!email || !password) { hint.textContent = "Both an email and a password are needed."; return; }
    hint.textContent = "Signing in…";
    try {
      await cloudSignIn(email, password);
      document.getElementById("cloudPassword").value = "";
      await renderCloudPanel("Signed in. Load latest brings down the saved history.");
      await cloudLoadIntoDashboard();     // signing in to then click again is a step too many
    } catch (e) {
      await renderCloudPanel(`Could not sign in: ${e.message}`);
    }
  });

  // Enter in either field signs in, rather than silently doing nothing
  ["cloudEmail", "cloudPassword"].forEach(id =>
    document.getElementById(id).addEventListener("keydown", e => {
      if (e.key === "Enter") document.getElementById("cloudSignInBtn").click();
    }));

  document.getElementById("cloudLoadBtn").addEventListener("click", cloudLoadIntoDashboard);

  document.getElementById("staleHistoryLoadBtn").addEventListener("click", async () => {
    document.getElementById("staleHistoryBar").style.display = "none";
    await cloudLoadIntoDashboard();
    await checkCloudHistoryFresh();      // back if the load failed, gone if it worked
  });

  document.getElementById("cloudSignOutBtn").addEventListener("click", async () => {
    await cloudSignOut();
    await renderCloudPanel("Signed out. What is already loaded stays until you reload the page.");
  });

  if (document.getElementById("versionsModal")) {
    document.getElementById("cloudVersionsBtn").addEventListener("click", async () => {
      document.getElementById("versionsModal").style.display = "flex";
      await renderVersionsList();
    });
    document.getElementById("versionsKey").addEventListener("change", renderVersionsList);
    document.getElementById("versionsClose").addEventListener("click", closeVersionsModal);
    document.getElementById("versionsModal").addEventListener("click", ev => {
      if (ev.target.id === "versionsModal") closeVersionsModal();
    });
  }

  renderCloudPanel();
  checkCloudHistoryFresh();
}

/* ---------- earlier versions of the shared uploads ---------- */

const VERSION_LABEL = {
  attribution: "the attribution",
  index_weights: "the index weights",
  sa_income: "the revenue split and GICS"
};

/** What a stored value holds, in the terms the dashboard uses for it.
 *
 *  A column of dates and byte counts only tells you which version is which if you already
 *  knew; this is the part that makes "the one from before somebody emptied it" findable. */
function describeStateValue(key, value) {
  if (!value || typeof value !== "object") return "nothing";
  if (key === "attribution") {
    // through the migration on a copy, so a version saved before the store held several
    // windows is still counted rather than read as empty
    const v = typeof migrateAttributionStore === "function"
      ? migrateAttributionStore(JSON.parse(JSON.stringify(value))) : value;
    const periods = v.periods || {};
    const windows = Object.keys(periods).length;
    if (!windows) return "nothing";
    const funds = Object.values(periods)
      .reduce((n, p) => n + Object.keys(p.funds || {}).length, 0);
    return `${funds} fund${funds === 1 ? "" : "s"} across `
      + `${windows} window${windows === 1 ? "" : "s"}`;
  }
  if (key === "index_weights") {
    const months = Object.keys(value.months || {}).length;
    return months ? `${months} month${months === 1 ? "" : "s"} of weights` : "nothing";
  }
  if (key === "sa_income") {
    const bits = [];
    const n = o => Object.keys(o || {}).length;
    if (n(value.source)) bits.push(`${n(value.source)} researched tickers`);
    if (n(value.manual)) bits.push(`${n(value.manual)} manual split${n(value.manual) === 1 ? "" : "s"}`);
    if (n(value.listing)) bits.push(`${n(value.listing)} listing call${n(value.listing) === 1 ? "" : "s"}`);
    if (n(value.gicsSource)) bits.push(`${n(value.gicsSource)} GICS keys`);
    return bits.length ? bits.join(", ") : "nothing";
  }
  return "";
}

function currentStateValue(key) {
  if (key === "attribution") return typeof attributionStore !== "undefined" ? attributionStore : null;
  if (key === "index_weights") return typeof indexWeightsStore !== "undefined" ? indexWeightsStore : null;
  if (key === "sa_income") return typeof saIncStore !== "undefined" ? saIncStore : null;
  return null;
}

function fmtVersionSize(n) {
  if (n === null || n === undefined) return "—";
  return n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
}

function fmtVersionWhen(iso) {
  const d = new Date(iso);
  return isNaN(d) ? "—"
    : d.toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

function closeVersionsModal() {
  document.getElementById("versionsModal").style.display = "none";
}

async function renderVersionsList() {
  const key = document.getElementById("versionsKey").value;
  const body = document.getElementById("versionsBody");
  body.innerHTML = `<div class="card-subtitle">Reading…</div>`;

  const live = currentStateValue(key);
  const liveSize = live ? JSON.stringify(live).length : 0;
  const liveSince = (typeof cloudStateMeta !== "undefined" && cloudStateMeta[key])
    ? cloudStateMeta[key].updatedAt : null;
  const now = `<div class="version-now">
      <strong>In use now</strong> &mdash; ${escAttr(describeStateValue(key, live))},
      ${fmtVersionSize(liveSize)}${liveSince ? `, since ${escAttr(fmtVersionWhen(liveSince))}` : ""}
    </div>`;

  let rows;
  try {
    rows = await cloudStateVersions(key);
  } catch (e) {
    // the likeliest cause by far is that the script has not been run on this project yet,
    // and "something went wrong" would send somebody looking in the wrong place
    body.innerHTML = now + `<div class="gap-note">Could not read the earlier versions:
      ${escAttr(e.message)}. If <code>scripts/supabase_app_state_history.sql</code> has not
      been run on this project, that is why &mdash; and nothing is being kept until it is.</div>`;
    return;
  }

  if (!rows.length) {
    body.innerHTML = now + `<div class="card-subtitle" style="margin-top:10px;">
      Nothing has replaced this one yet, so there is no earlier version to go back to.</div>`;
    return;
  }

  body.innerHTML = now + `<div class="table-scroll" style="margin-top:12px;">
    <table>
      <thead><tr>
        <th>In use from</th><th>Until</th><th class="num">Size</th><th>Replaced by</th><th></th>
      </tr></thead>
      <tbody>${rows.map(r => `<tr>
        <td>${escAttr(fmtVersionWhen(r.live_from))}</td>
        <td>${escAttr(fmtVersionWhen(r.replaced_at))}</td>
        <td class="num">${fmtVersionSize(r.bytes)}</td>
        <td>${escAttr(r.replaced_by_email || "a script")}</td>
        <td><button class="btn sm" data-restore="${r.id}">Restore</button></td>
      </tr>`).join("")}</tbody>
    </table></div>`;

  body.querySelectorAll("[data-restore]").forEach(b =>
    b.addEventListener("click", () => restoreStateVersion(key, Number(b.dataset.restore), b)));
}

/** Restoring is an ordinary save of a value read from the history, so it takes the same
 *  conditional write as anything else and merges the same way if somebody has moved in the
 *  meantime. It is also itself undoable, because replacing the current value keeps it —
 *  which is why this asks in plainer terms than a deletion does. */
async function restoreStateVersion(key, id, btn) {
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Reading…";
  try {
    const value = await cloudStateVersionValue(id);
    const was = describeStateValue(key, currentStateValue(key));
    const will = describeStateValue(key, value);
    btn.disabled = false;
    btn.textContent = label;
    if (!window.confirm(
      `Restore ${VERSION_LABEL[key]} to this version?\n\n`
      + `In use now:    ${was}\n`
      + `This version:  ${will}\n\n`
      + `It is saved back for everyone signed in. What it replaces is kept too, so this `
      + `can be undone the same way.`)) return;

    if (!adoptStateValue(key, value, { save: true })) {
      throw new Error("nothing in this page reads that upload");
    }
    closeVersionsModal();
    showToast(`Restored ${VERSION_LABEL[key]} — ${will}.`);
  } catch (e) {
    btn.disabled = false;
    btn.textContent = label;
    showToast(`Could not restore that version: ${e.message}`);
  }
}

/* ---------- GICS sectors ---------- */
async function handleGicsUpload(file) {
  try {
    const res = await importGicsFromFile(file);
    renderGicsSourceList();
    renderBreakdownSection();
    renderExposureCompare();
    showToast(`GICS sectors loaded — ${res.securities} securities`);
    // a row without a sector is a security the sector split cannot place, and it will show
    // up as "Not classified" on the chart. Better to hear it now than wonder later.
    if (res.noSector.length) {
      setTimeout(() => showToast(
        `${res.noSector.length} row(s) had no sector: ${res.noSector.slice(0, 4).join(", ")}`), 2800);
    }
  } catch (err) {
    console.error(err);
    showToast("Could not read that file: " + err.message);
  }
}

function renderGicsSourceList() {
  const slot = document.getElementById("slot-gics");
  const list = document.getElementById("gicsSourceList");
  const status = document.getElementById("status-gics");
  if (!slot) return;
  const map = saIncStore.gicsSource || {};
  const securities = new Set(Object.values(map)).size ? Object.keys(map).length : 0;
  if (!securities) {
    slot.classList.remove("loaded");
    status.textContent = "";
    list.innerHTML = "";
    return;
  }
  slot.classList.add("loaded");
  // keys outnumber securities several times over — each is indexed under every spelling —
  // so the count shown is of sectors, which is the thing that means something here
  status.textContent = `${new Set(Object.values(map)).size} sectors`;
  list.innerHTML = `
    <div class="source-chip">
      <span>${escAttr(saIncStore.gicsFileName || "GICS")}</span>
      <span class="n">${Object.keys(map).length} keys</span>
      <span class="rm" title="Remove">✕</span>
    </div>`;
  list.querySelector(".rm").addEventListener("click", ev => {
    ev.stopPropagation();
    if (!confirmDestructive(
      `Remove ${saIncStore.gicsFileName || "the GICS file"}, and the `
      + `${Object.keys(map).length} sector keys it carries?`, true)) return;
    clearGicsSource();
    renderGicsSourceList();
    renderBreakdownSection();
    renderExposureCompare();
  });
}
