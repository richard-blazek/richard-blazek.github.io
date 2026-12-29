/* Remittances 2024 — linked choropleth map + butterfly flow diagram (d3 v7). */
"use strict";

// ------------------------------------------------------------------ encodings
const THRESH = [-20, -10, -5, -2, -0.5, 0.5, 2, 5, 10, 20];       // % of GDP class breaks
const NET_COLORS = [...d3.schemePuOr[11]].reverse();                              // orange = net sender, purple = net receiver (value-neutral hues)
const netColor = d3.scaleThreshold(THRESH, NET_COLORS);
const NODATA = "#c3c3c3";

// Region hues avoid the map's orange and purple so partner outlines stay distinct on any fill
const REGIONS = [
  ["North America", "#4e79a7"],
  ["Latin America & Caribbean", "#e15759"],
  ["Europe & Central Asia", "#9c755f"],
  ["Middle East & North Africa", "#5fb3ad"],
  ["Sub-Saharan Africa", "#e3bf1e"],
  ["South Asia", "#59a14f"],
  ["East Asia & Pacific", "#ff8fa3"],
];
const REGION_COLOR = Object.fromEntries(REGIONS);
const OTHER_COLOR = "#b4b4b4";
const FOCUS_COLOR = "#3d4450";
const regionColor = r => REGION_COLOR[r] || OTHER_COLOR;

const DUR = 600;  // transition length (ms)

// ------------------------------------------------------------------ formatting
function fmtUSD(v) {
  if (v == null) return "—";
  const a = Math.abs(v);
  if (a >= 1e9) return "$" + (v / 1e9).toFixed(a >= 1e11 ? 0 : 1) + " bn";
  if (a >= 1e6) return "$" + (v / 1e6).toFixed(a >= 1e8 ? 0 : 1) + " m";
  if (a >= 1e3) return "$" + Math.round(v / 1e3) + " k";
  return "$" + Math.round(v);
}
function fmtPct(v, signed = false) {
  if (v == null || !isFinite(v)) return "n/a";
  const a = Math.abs(v);
  const s = a === 0 ? "0" : a < 0.1 ? "<0.1" : a < 10 ? a.toFixed(1) : a.toFixed(0);
  const sign = v < 0 ? "−" : signed && v > 0 ? "+" : "";
  return sign + s + "%";
}
// inflow text: null = not reported (NOT zero); inAlloc=false = total known, senders unknown
const inNote = d => d.in == null ? "not reported" : !d.inAlloc && d.in ? "senders not broken down" : "";
const netMissing = d => d.in == null ? "inflow not reported" : d.gdp ? "n/a" : "GDP n/a";
const share = (part, whole) => (whole > 0 ? (part / whole) * 100 : null);
const truncate = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

// ------------------------------------------------------------------ tooltip
const tip = d3.select("#tooltip");
function showTip(html, ev) { tip.html(html).style("opacity", 1); moveTip(ev); }
function moveTip(ev) {
  const node = tip.node(), pad = 14;
  let x = ev.clientX + pad, y = ev.clientY + pad;
  if (x + node.offsetWidth > innerWidth - 4) x = ev.clientX - node.offsetWidth - pad;
  if (y + node.offsetHeight > innerHeight - 4) y = ev.clientY - node.offsetHeight - pad;
  tip.style("left", x + "px").style("top", y + "px");
}
function hideTip() { tip.style("opacity", 0); }
const row = (k, v) => `<div class="row"><span>${k}</span><span>${v}</span></div>`;

// ------------------------------------------------------------------ state
let C = {};            // country records keyed by ISO3
let MARKERS = {};      // small-state marker positions
let WORLD = null;
let focus = null;

// Data is loaded by <script> tags in index.html (works from file:// and http://)
// (deferred to DOMContentLoaded so every top-level declaration below exists first)
window.addEventListener("DOMContentLoaded", () => {
  if (window.REMIT_DATA && window.WORLD_GEO) init(window.REMIT_DATA, window.WORLD_GEO);
  else document.body.insertAdjacentHTML("afterbegin", `<p style="color:red;padding:8px">Failed to load data files in site/data/ (run scripts/build_data.py).</p>`);
});

function init(data, world) {
  C = data.countries; MARKERS = data.markers; WORLD = world;

  // search list
  const names = Object.entries(C).map(([c, d]) => ({ c, n: d.name })).sort((a, b) => a.n.localeCompare(b.n));
  d3.select("#country-list").selectAll("option").data(names).join("option").attr("value", d => d.n);
  const input = d3.select("#search");
  const lookup = () => {
    const q = input.property("value").trim().toLowerCase();
    if (!q) return;
    const hit = names.find(d => d.n.toLowerCase() === q) || names.find(d => d.n.toLowerCase().startsWith(q))
      || names.find(d => d.n.toLowerCase().includes(q) || d.c.toLowerCase() === q);
    if (hit) select(hit.c);
  };
  input.on("change", lookup).on("keydown", ev => { if (ev.key === "Enter") lookup(); });
  d3.select("#clear").on("click", () => select(null));
  d3.select(window).on("keydown", ev => { if (ev.key === "Escape") select(null); });
  window.addEventListener("popstate", () => select(codeFromHash(), false));

  drawRegionLegend();
  drawMap();
  drawMapLegend();
  focus = codeFromHash();
  applyFocus(false);

  // re-render the diagram whenever its container changes size (header/legend reflow, window resize)
  let lastSize = "";
  new ResizeObserver(() => {
    const w = document.getElementById("flow-wrap"), sz = w.clientWidth + "x" + w.clientHeight;
    if (sz !== lastSize) { lastSize = sz; renderFlow(false); }
  }).observe(document.getElementById("flow-wrap"));

  let t;
  window.addEventListener("resize", () => { clearTimeout(t); t = setTimeout(() => { drawMap(); drawMapLegend(); applyFocus(false); }, 150); });
}

function codeFromHash() {
  const h = decodeURIComponent(location.hash.slice(1)).toUpperCase();
  return C[h] ? h : null;
}

function select(code, push = true) {
  if (code === focus) return;
  focus = code;
  if (push) {
    try { history.pushState(null, "", code ? "#" + code : location.pathname + location.search); }
    catch (e) { /* some browsers restrict history on file:// — selection still works */ }
  }
  d3.select("#search").property("value", code ? C[code].name : "");
  hideTip();
  applyFocus(true);
}

function applyFocus(animate) {
  updateMapFocus();
  renderHeader();
  renderFlow(animate);
}

// ================================================================== MAP
let mapG, countryPaths, markerDots, projection, zoomK = 1;
const MARKER_R = 3.2;

function drawMap() {
  const wrap = document.getElementById("map-wrap");
  const W = wrap.clientWidth, H = wrap.clientHeight;
  const svg = d3.select("#map").attr("viewBox", `0 0 ${W} ${H}`);
  svg.selectAll("*").remove();

  projection = d3.geoEqualEarth().fitExtent([[6, 6], [W - 6, H - 6]], { type: "Sphere" });
  const path = d3.geoPath(projection);
  mapG = svg.append("g");

  mapG.append("path").datum({ type: "Sphere" }).attr("class", "sphere").attr("d", path)
    .on("click", () => select(null));
  mapG.append("path").datum(d3.geoGraticule10()).attr("class", "graticule").attr("d", path);

  countryPaths = mapG.append("g").selectAll("path")
    .data(WORLD.features).join("path")
    .attr("class", d => "country" + (C[d.id] ? "" : " nodata"))
    .attr("d", path)
    .attr("fill", d => fillFor(d.id))
    .on("mouseenter", (ev, d) => showTip(countryTip(d.id), ev))
    .on("mousemove", moveTip).on("mouseleave", hideTip)
    .on("click", (ev, d) => { if (C[d.id]) select(d.id); });

  markerDots = mapG.append("g").selectAll("circle")
    .data(Object.keys(MARKERS).filter(c => C[c]).map(c => ({ id: c, p: projection(MARKERS[c]) })))
    .join("circle")
    .attr("class", "marker")
    .attr("cx", d => d.p[0]).attr("cy", d => d.p[1]).attr("r", MARKER_R)
    .attr("fill", d => fillFor(d.id))
    .on("mouseenter", (ev, d) => showTip(countryTip(d.id), ev))
    .on("mousemove", moveTip).on("mouseleave", hideTip)
    .on("click", (ev, d) => select(d.id));


  const zoom = d3.zoom().scaleExtent([1, 10]).translateExtent([[0, 0], [W, H]])
    .on("zoom", ev => {
      zoomK = ev.transform.k;
      mapG.attr("transform", ev.transform);
      markerDots.attr("r", MARKER_R / Math.sqrt(zoomK));
    });
  svg.call(zoom).on("dblclick.zoom", null)
    .on("dblclick", () => svg.transition().duration(500).call(zoom.transform, d3.zoomIdentity));
  zoomK = 1;
}

function fillFor(code) {
  const d = C[code];
  return d && d.net != null ? netColor(d.net) : NODATA;
}

function countryTip(code) {
  const d = C[code];
  if (!d) return "<b>No data</b><div class='hint'>Not covered by the remittance matrix</div>";
  let h = `<b>${d.name}</b> <span style="color:#5b6470">· ${d.region || ""}</span>`;
  h += row("Net (received − sent)", d.net != null ? `<b>${fmtPct(d.net, true)} of GDP</b>` : netMissing(d));
  h += row("Received", d.in == null ? "not reported" : `${fmtUSD(d.in)} (${fmtPct(d.inPct)} of GDP)`);
  h += row("Sent, modelled", `${fmtUSD(d.out)} (${fmtPct(d.outPct)} of GDP)`);
  h += row("Sent, reported (WB)", fmtUSD(d.obsOut));
  if (d.in == null) h += `<div class="hint">No inflow figure exists, so net/GDP is undefined (grey)</div>`;
  else if (!d.inAlloc && d.in) h += `<div class="hint">Inflow is the WB total; its senders are not modelled</div>`;
  if (d.gdp && d.gdpYear !== 2024) h += `<div class="hint">GDP from ${d.gdpYear} (2024 not available)</div>`;
  h += `<div class="hint">${code === focus ? "Selected" : "Click to show its corridors"}</div>`;
  return h;
}

// Selecting a country only outlines that country; the rest of the map keeps its colours.
function updateMapFocus() {
  countryPaths.classed("focus", d => d.id === focus);
  markerDots.classed("focus", d => d.id === focus);
  countryPaths.filter(d => d.id === focus).raise();
  hotPartner(null);
}

// A partner is shown on the map only while its band/node/label is hovered in the flow
// diagram: everything except the focus and that partner fades, the partner gets an outline
// in its region colour (tiny states: their marker circle gets that outline instead).
function hotPartner(code) {
  const on = !!(code && focus);
  mapG.classed("dim", on);
  const col = on ? regionColor(C[code] && C[code].region) : null;
  countryPaths.classed("partner", d => on && d.id === code).style("stroke", d => (on && d.id === code ? col : null));
  markerDots.classed("partner", d => on && d.id === code).style("stroke", d => (on && d.id === code ? col : null));
  if (on) { countryPaths.filter(d => d.id === code).raise(); markerDots.filter(d => d.id === code).raise(); }
  countryPaths.filter(d => d.id === focus).raise();
}

// ------------------------------------------------------------------ map legend
function drawMapLegend() {
  const host = d3.select("#map-legend");
  host.selectAll("*").remove();
  const W = Math.min(host.node().clientWidth - 24, 760);
  const sw = Math.min(40, (W - 190) / NET_COLORS.length), h = 12;
  const svg = host.append("svg").attr("width", W).attr("height", 62);
  const g = svg.append("g").attr("transform", "translate(2,18)");
  svg.append("text").attr("class", "legend-title").attr("x", 2).attr("y", 11)
    .text("Net remittances (received − sent), % of GDP");
  g.selectAll("rect").data(NET_COLORS).join("rect")
    .attr("x", (d, i) => i * sw).attr("width", sw - 1).attr("height", h).attr("fill", d => d);
  g.selectAll("text.tick").data(THRESH).join("text").attr("class", "legend-label")
    .attr("x", (d, i) => (i + 1) * sw - 0.5).attr("y", h + 12).attr("text-anchor", "middle")
    .text(d => (d > 0 ? "+" : d < 0 ? "−" : "") + Math.abs(d));
  g.append("text").attr("class", "legend-label").attr("x", 0).attr("y", h + 26).text("◀ net sender");
  g.append("text").attr("class", "legend-label").attr("x", NET_COLORS.length * sw).attr("y", h + 26)
    .attr("text-anchor", "end").text("net receiver ▶");
  const x0 = NET_COLORS.length * sw + 18;
  g.append("rect").attr("x", x0).attr("width", 16).attr("height", h).attr("fill", NODATA);
  g.append("text").attr("class", "legend-label").attr("x", x0 + 21).attr("y", h - 2).text("no data (inflow or GDP unreported)");
  g.append("circle").attr("cx", x0 + 8).attr("cy", h + 16).attr("r", MARKER_R).attr("fill", netColor(3)).attr("stroke", "#555").attr("stroke-width", 0.6);
  g.append("text").attr("class", "legend-label").attr("x", x0 + 21).attr("y", h + 20).text("small state (marker)");
}

function drawRegionLegend() {
  const host = d3.select("#region-legend");
  host.append("span").attr("class", "lt").text("Partner region:");
  for (const [name, col] of [...REGIONS, ["Other partners (aggregated)", OTHER_COLOR]]) {
    host.append("span").attr("class", "item")
      .html(`<span class="swatch" style="background:${col}"></span>${name}`);
  }
}

// ================================================================== FLOW HEADER
function renderHeader() {
  const host = d3.select("#flow-header");
  if (!focus) {
    host.html(`<h2>Corridors</h2><div class="stat"><span class="s">No country selected.</span></div>`);
    return;
  }
  const d = C[focus];
  const chip = d.region ? `<span class="region-chip" style="background:${regionColor(d.region)}">${d.region}</span>` : "";
  const net = d.net != null ? `<span class="swatch" style="background:${netColor(d.net)}"></span>${fmtPct(d.net, true)}` : "n/a";
  const gdpNote = d.gdp ? (d.gdpYear !== 2024 ? `of GDP (${d.gdpYear})` : "of GDP") : "GDP not available";
  host.html(`<h2>${d.name}${chip}</h2>
    <div class="stats">
      <div class="stat"><div class="k">Received</div><div class="v">${d.in == null ? "n/a" : fmtUSD(d.in)}</div><div class="s">${d.in == null ? "not reported" : `${fmtPct(d.inPct)} ${gdpNote}`}${!d.inAlloc && d.in ? " · senders unknown" : ""}</div></div>
      <div class="stat"><div class="k">Sent (modelled)</div><div class="v">${fmtUSD(d.out)}</div><div class="s">${fmtPct(d.outPct)} ${gdpNote} · reported ${(d.obsOut == null ? "n/a" : fmtUSD(d.obsOut))}</div></div>
      <div class="stat"><div class="k">Net, % of GDP</div><div class="v">${net}</div><div class="s">${d.net == null ? (d.in == null ? "inflow unknown" : "") : d.net >= 0 ? "net receiver" : "net sender"}</div></div>
    </div>`);
}

// ================================================================== FLOW DIAGRAM
function ribbon(x0, y0a, y0b, x1, y1a, y1b) {
  const xm = (x0 + x1) / 2;
  return `M${x0},${y0a}C${xm},${y0a} ${xm},${y1a} ${x1},${y1a}L${x1},${y1b}C${xm},${y1b} ${xm},${y0b} ${x0},${y0b}Z`;
}

/** Spread label centres so they are at least `gap` apart, staying inside [lo, hi]. */
function spread(items, gap, lo, hi) {
  items.sort((a, b) => a.want - b.want);
  let prev = -Infinity;
  for (const it of items) { it.ly = Math.max(it.want, prev + gap, lo); prev = it.ly; }
  let next = Infinity;
  for (let i = items.length - 1; i >= 0; i--) { items[i].ly = Math.min(items[i].ly, next - gap, hi); next = items[i].ly; }
}

function renderFlow(animate) {
  const wrap = document.getElementById("flow-wrap");
  const W = wrap.clientWidth, H = wrap.clientHeight;
  const svg = d3.select("#flow").attr("viewBox", `0 0 ${W} ${H}`).attr("preserveAspectRatio", "xMidYMin meet");
  const t = svg.transition().duration(animate ? DUR : 0).ease(d3.easeCubicInOut);

  if (!focus) { renderEmpty(svg, W, H); return; }
  svg.selectAll(".empty-g").remove();

  const c = C[focus];
  const node = (p, side) => ({ key: side + p.c, code: p.c, v: p.v, side, other: false,
    name: C[p.c] ? C[p.c].name : p.c, color: regionColor(C[p.c] && C[p.c].region) });
  const left = c.senders.map(p => node(p, "L"));
  if (c.sendersOther) left.push({ key: "Lother", side: "L", other: true, v: c.sendersOther.v, n: c.sendersOther.n, next: c.sendersOther.next || [], name: "Other", color: OTHER_COLOR });
  const right = c.recipients.map(p => node(p, "R"));
  if (c.recipientsOther) right.push({ key: "Rother", side: "R", other: true, v: c.recipientsOther.v, n: c.recipientsOther.n, next: c.recipientsOther.next || [], name: "Other", color: OTHER_COLOR });

  // ---- geometry: ONE scale (px per US$) shared by both sides
  const top = 44, bottom = H - 34, avail = bottom - top;
  const gap = 4, nodeW = 11;
  const nMax = Math.max(left.length, right.length, 1);
  const k = (avail - gap * (nMax - 1)) / Math.max(c.in || 0, c.out, 1);
  const labelSpace = Math.min(165, W * 0.29);
  const xL = labelSpace, xR = W - labelSpace - nodeW;
  const xCin = W / 2 - nodeW - 4, xCout = W / 2 + 4;

  function stack(nodes, x) {
    let y = top;
    for (const n of nodes) { n.x = x; n.y0 = y; n.y1 = y + n.v * k; y = n.y1 + gap; }
  }
  stack(left, xL); stack(right, xR);
  let yc = top;
  for (const n of left) { n.c0 = yc; n.c1 = yc + n.v * k; yc = n.c1; }
  yc = top;
  for (const n of right) { n.c0 = yc; n.c1 = yc + n.v * k; yc = n.c1; }
  const inH = (c.in || 0) * k, outH = c.out * k;

  for (const n of left) n.path = ribbon(xL + nodeW, n.y0, n.y1, xCin, n.c0, n.c1);
  for (const n of right) n.path = ribbon(xCout + nodeW, n.c0, n.c1, xR, n.y0, n.y1);
  const all = [...left, ...right];

  // labels: two lines, collision-free
  for (const n of all) n.want = (n.y0 + n.y1) / 2;
  // two-line labels need ~25 px each; if a side has too many partners for that,
  // fall back to one-line labels (name + US$; the share is in the tooltip)
  for (const side of [left, right]) {
    const room = bottom - top - 12, compact = side.length * 25 > room;
    for (const n of side) n.compact = compact;
    spread(side, compact ? Math.min(14, room / Math.max(1, side.length - 1)) : 25, top + 6, bottom - 6);
  }

  // ---- layers (created once)
  let g = svg.select("g.flow-root");
  if (g.empty()) {
    g = svg.append("g").attr("class", "flow-root");
    for (const cls of ["bands", "nodes", "centre", "leaders", "labels", "titles"]) g.append("g").attr("class", cls);
  }

  // column titles
  const titles = [
    { k: "l", x: 8, a: "start", t: "Received from" },
    { k: "r", x: W - 8, a: "end", t: "Sent to" },
  ];
  g.select(".titles").selectAll("text.col-title").data(titles, d => d.k).join("text")
    .attr("class", "col-title").attr("x", d => d.x).attr("y", 18).attr("text-anchor", d => d.a).text(d => d.t);
  const notes = [];
  if (c.in == null) notes.push({ k: "nin", x: xCin - 8, a: "end", t: "Inflow not reported" });
  else if (!c.inAlloc && c.in) notes.push({ k: "nin", x: xCin - 8, a: "end", t: "Senders unknown (WB total only)" });
  else if (!c.in) notes.push({ k: "nin", x: xCin - 8, a: "end", t: "No inflows" });
  if (!c.out) notes.push({ k: "nout", x: xCout + nodeW + 8, a: "start", t: "No modelled outflows" });
  g.select(".titles").selectAll("text.note").data(notes, d => d.k).join("text")
    .attr("class", "note").attr("x", d => d.x).attr("y", top + 12).attr("text-anchor", d => d.a).text(d => d.t);
  g.select(".titles").selectAll("text.scale-note").data([0]).join("text").attr("class", "note scale-note")
    .attr("x", W / 2).attr("y", H - 8).attr("text-anchor", "middle")
    .text(`Band thickness ∝ US$; same scale on both sides (${fmtUSD(Math.round(1 / k * 10))} per 10 px)`);

  // ---- bands
  g.select(".bands").selectAll("path.band").data(all, d => d.key).join(
    enter => enter.append("path").attr("class", d => "band" + (d.other ? " other" : ""))
      .attr("d", d => d.path).attr("fill", d => d.color).attr("fill-opacity", 0)
      .call(e => e.transition(t).attr("fill-opacity", 0.55)),
    update => update.call(u => u.transition(t).attr("d", d => d.path).attr("fill", d => d.color).attr("fill-opacity", 0.55)),
    exit => exit.call(x => x.transition(t).attr("fill-opacity", 0).remove()))
    .attr("class", d => "band" + (d.other ? " other" : ""))
    .call(hoverable);

  // ---- partner nodes
  g.select(".nodes").selectAll("rect.node").data(all, d => d.key).join(
    enter => enter.append("rect").attr("class", d => "node" + (d.other ? " other" : ""))
      .attr("x", d => d.x).attr("y", d => d.y0).attr("width", nodeW).attr("height", d => Math.max(0.5, d.y1 - d.y0))
      .attr("fill", d => d.color).attr("opacity", 0).call(e => e.transition(t).attr("opacity", 1)),
    update => update.call(u => u.transition(t).attr("x", d => d.x).attr("y", d => d.y0)
      .attr("height", d => Math.max(0.5, d.y1 - d.y0)).attr("fill", d => d.color).attr("opacity", 1)),
    exit => exit.call(x => x.transition(t).attr("opacity", 0).remove()))
    .call(hoverable);

  // ---- centre: the focus country, inflow bar | gap | outflow bar
  const centre = [
    { k: "in", x: xCin, h: inH, v: c.in, lab: `in ${c.in == null ? "n/a" : fmtUSD(c.in)}`, a: "end", lx: xCin + nodeW },
    { k: "out", x: xCout, h: outH, v: c.out, lab: `out ${fmtUSD(c.out)}`, a: "start", lx: xCout },
  ];
  const cg = g.select(".centre");
  cg.selectAll("rect").data(centre, d => d.k).join("rect")
    .attr("fill", FOCUS_COLOR).attr("width", nodeW).attr("x", d => d.x).attr("y", top)
    .transition(t).attr("height", d => Math.max(0.5, d.h));
  cg.selectAll("text.centre-label").data(centre, d => d.k).join("text").attr("class", "centre-label")
    .attr("text-anchor", d => d.a).attr("x", d => d.lx)
    .transition(t).attr("y", top + Math.max(inH, outH) + 14).text(d => d.lab);
  cg.selectAll("text.centre-name").data([c.name]).join("text").attr("class", "centre-label centre-name")
    .attr("text-anchor", "middle").attr("x", W / 2).attr("y", top - 8).text(d => truncate(d, 26));

  // ---- leader lines + labels
  const lx = d => (d.side === "L" ? xL - 6 : xR + nodeW + 6);
  g.select(".leaders").selectAll("path").data(all, d => d.key).join("path").attr("class", "leader")
    .transition(t).attr("d", d => {
      const x0 = d.side === "L" ? xL - 1 : xR + nodeW + 1, x1 = lx(d) + (d.side === "L" ? -2 : 2) * 0;
      return `M${x0},${d.want}L${(x0 + x1) / 2},${d.want}L${x1},${d.ly}`;
    });

  const totalFor = d => (d.side === "L" ? c.in : c.out);
  const labels = g.select(".labels").selectAll("text.node-label").data(all, d => d.key).join(
    enter => enter.append("text").attr("opacity", 0).attr("x", lx).attr("y", d => d.ly)
      .call(e => e.transition(t).attr("opacity", 1)),
    update => update.call(u => u.transition(t).attr("opacity", 1).attr("x", lx).attr("y", d => d.ly)),
    exit => exit.call(x => x.transition(t).attr("opacity", 0).remove()))
    .attr("class", d => "node-label" + (d.other ? " other" : ""))
    .attr("text-anchor", d => (d.side === "L" ? "end" : "start"));
  labels.each(function (d) {
    const sel = d3.select(this);
    sel.selectAll("tspan").remove();
    if (d.compact) {
      sel.append("tspan").attr("x", lx(d)).attr("dy", "0.35em").text((d.other ? "Other" : truncate(d.name, 12)) + " ");
      sel.append("tspan").attr("class", "val").text(fmtUSD(d.v));
      return;
    }
    sel.append("tspan").attr("x", lx(d)).attr("dy", "-0.15em").text(truncate(d.name, 24));
    sel.append("tspan").attr("class", "val").attr("x", lx(d)).attr("dy", "1.15em")
      .text(`${fmtUSD(d.v)} · ${fmtPct(share(d.v, totalFor(d)))}`);
  });
  labels.call(hoverable);
}

function hoverable(sel) {
  sel.on("mouseenter", (ev, d) => {
    d3.select("#flow").classed("flow-dim", true);
    d3.select("#flow").selectAll(".band").classed("hot", b => b.key === d.key);
    if (!d.other) hotPartner(d.code);
    showTip(bandTip(d), ev);
  })
    .on("mousemove", moveTip)
    .on("mouseleave", () => {
      d3.select("#flow").classed("flow-dim", false).selectAll(".band").classed("hot", false);
      hotPartner(null); hideTip();
    })
    .on("click", (ev, d) => { if (!d.other) select(d.code); });
}

function bandTip(d) {
  const c = C[focus];
  if (d.other) {
    const tot = d.side === "L" ? c.in : c.out;
    return `<b>${d.name}</b>` + row(d.side === "L" ? "Sent to " + c.name : "Received from " + c.name, fmtUSD(d.v))
      + row("Share", fmtPct(share(d.v, tot)))
      + `<div class="hint">${d.next.map(p => `${C[p.c] ? C[p.c].name : p.c} (${fmtPct(share(p.v, tot))})`).join(", ")}${d.n > d.next.length ? "…" : ""}</div>`;
  }
  const p = C[d.code] || {};
  if (d.side === "L") {
    return `<b>${d.name} → ${c.name}</b>` + row("Modelled flow", fmtUSD(d.v))
      + row(`Share of ${c.name}'s inflow`, fmtPct(share(d.v, c.in)))
      + row(`Share of ${d.name}'s outflow`, fmtPct(share(d.v, p.out)))
      + `<div class="hint">Click to focus on ${d.name}</div>`;
  }
  return `<b>${c.name} → ${d.name}</b>` + row("Modelled flow", fmtUSD(d.v))
    + row(`Share of ${c.name}'s outflow`, fmtPct(share(d.v, c.out)))
    + row(`Share of ${d.name}'s inflow`, fmtPct(share(d.v, p.in)))
    + `<div class="hint">Click to focus on ${d.name}</div>`;
}

function renderEmpty(svg, W, H) {
  svg.selectAll("g.flow-root").remove();
  svg.selectAll(".empty-g").remove();
  const g = svg.append("g").attr("class", "empty-g").attr("transform", `translate(${W / 2},${H * 0.3})`);
  g.append("text").attr("class", "empty-title").attr("text-anchor", "middle").text("Click a country on the map");
  const lines = [
    "Its remittance corridors will appear here",
    "",
    "Try: Philippines, Mexico, Saudi Arabia, United States",
  ];
  g.selectAll("text.empty").data(lines).join("text").attr("class", "empty")
    .attr("text-anchor", "middle").attr("y", (d, i) => 30 + i * 19).text(d => d);
}
