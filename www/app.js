// Marine Monitor — coast-watch receiver display. Receive-only.
import { gridToLatLon, gridBounds, latLonToGrid, bearing, distanceNm, destination, cpa, compass, fmtLat, fmtLon } from './lib/geo.js';
import { AisDecoder, mmsiKind, mmsiCountry, mmsiDecode } from './lib/ais.js';
import { parseDsc, parseNavtex, parseBeaconHex, buildDscCall, dscArea } from './lib/gmdss.js';
import { Radar } from './lib/radar.js';

const $ = (s) => document.querySelector(s);
const el = (tag, props = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) { if (v == null || v === false) continue; if (k === 'text') e.textContent = v; else if (k === 'class') e.className = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v === true ? '' : v); }
  e.append(...kids.flat().filter((x) => x != null && x !== false));
  return e;
};
const store = { get: (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } }, set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* fine */ } } };
function toast(m, ms = 3500) { const t = $('#toast'); t.textContent = m; t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, ms); }
const n1 = (v, d = 1) => (v == null || Number.isNaN(v) ? '–' : (+v).toFixed(d));
const ago = (s) => (s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.round(s / 3600)} h`);
const localTime = (iso) => { const d = new Date(/Z$|[+-]\d\d:?\d\d$/.test(iso) ? iso : `${iso}Z`); return Number.isNaN(+d) ? iso : d.toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }); };

// ---------------------------------------------------------------- settings
const hosted = /^https?:$/.test(location.protocol) && !['localhost', ''].includes(location.hostname);
const DEFAULTS = { call: '8PFX', name: 'Ocean City', grid: 'GK03ec', grid2: 'GK03ff', origin: 'sw', mmsi: '', aisSrc: 'both', dscSrc: 'both', lat: null, lon: null, relay: hosted ? '' : 'https://marine-monitor-16qf.onrender.com', rx: '', buoy: '41040', metar: 'TBPB', alarm: true, demo: false, face: 'day', range: 24 };
const S = { ...DEFAULTS, ...store.get('mm-settings', {}) };
const save = () => store.set('mm-settings', S);
/** Station reference point and watch area from the SW and NE grid squares (default GK03ec Bridgetown → GK03ff Bathsheba). */
function area() {
  try {
    const a = gridBounds(S.grid), b = S.grid2 ? gridBounds(S.grid2) : a;
    return { s: Math.min(a.s, b.s), w: Math.min(a.w, b.w), n: Math.max(a.n, b.n), e: Math.max(a.e, b.e) };
  } catch { return null; }
}
function computeStation() {
  try {
    const sw = gridToLatLon(S.grid), ne = S.grid2 ? gridToLatLon(S.grid2) : sw;
    const p = S.origin === 'ne' ? ne : S.origin === 'centre' ? { lat: (sw.lat + ne.lat) / 2, lon: (sw.lon + ne.lon) / 2 } : sw;
    S.lat = p.lat; S.lon = p.lon;
  } catch { /* typed location (internet) kept */ }
}
if (S.lat == null && S.grid) computeStation();
const station = () => (S.lat != null ? { lat: S.lat, lon: S.lon } : null);
const api = (p) => `${(S.relay || '').replace(/\/$/, '')}${p}`;

function applyFace() {
  document.body.classList.toggle('night', S.face === 'night'); document.body.classList.toggle('day', S.face !== 'night');
  $('#face-day').classList.toggle('on', S.face !== 'night'); $('#face-night').classList.toggle('on', S.face === 'night');
  document.querySelector('meta[name=theme-color]').setAttribute('content', document.body.classList.contains('red-alert') ? '#c4122a' : S.face === 'night' ? '#000000' : '#06141f');
}
$('#face-day').addEventListener('click', () => { S.face = 'day'; save(); applyFace(); });
$('#face-night').addEventListener('click', () => { S.face = 'night'; save(); applyFace(); });

function stationLine() {
  const s = station();
  const g = S.grid ? `${S.grid}${S.grid2 && S.grid2 !== S.grid ? `–${S.grid2}` : ''}` : latLonToGrid(s?.lat || 0, s?.lon || 0);
  $('#station-line').textContent = s ? `${S.call} ${S.name} · ${g} · ${fmtLat(s.lat)} ${fmtLon(s.lon)}` : `${S.call} ${S.name} · set the grid square in Settings`;
}

// ---------------------------------------------------------------- tabs
let map = null;
for (const b of document.querySelectorAll('.tabs button')) b.addEventListener('click', () => showTab(b.dataset.tab));
function showTab(id) {
  for (const b of document.querySelectorAll('.tabs button')) b.classList.toggle('on', b.dataset.tab === id);
  for (const t of document.querySelectorAll('.tab')) t.classList.toggle('on', t.id === `tab-${id}`);
  if (id === 'map') { initMap(); setTimeout(() => map?.invalidateSize(), 50); }
  if (id === 'wx') drawTide();
  if (location.hash !== `#${id}`) history.replaceState(null, '', `#${id}`);
}

// ---------------------------------------------------------------- ships (internet AIS + direct RF)
const ships = new Map();      // mmsi → ship (merged)
const localRf = new Map();    // ships heard on the LAN receiver
const decoder = new AisDecoder();
let alerts = [], localAlerts = [], aisState = null, rfFeedAt = null;
let selected = null;

function merged() {
  const out = new Map();
  for (const s of ships.values()) out.set(s.mmsi, { ...s, sources: [...(s.sources || [])] });
  for (const s of localRf.values()) {
    const o = out.get(s.mmsi) || { mmsi: s.mmsi, kind: mmsiKind(s.mmsi), country: mmsiCountry(s.mmsi), sources: [] };
    for (const [k, v] of Object.entries(s)) if (v != null && v !== '') o[k] = v;
    if (!o.sources.includes('rf')) o.sources.push('rf');
    out.set(s.mmsi, o);
  }
  if (S.demo) for (const d of demoTargets()) out.set(d.mmsi, d);
  const st = station();
  const want = S.aisSrc === 'internet' ? ['internet'] : S.aisSrc === 'rf' ? ['rf'] : ['internet', 'rf'];
  const list = [...out.values()].map((s) => ({ ...s, sources: s.sources.filter((x) => want.includes(x)) })).filter((s) => s.lat != null && s.sources.length);
  for (const s of list) {
    s.alarm = ['AIS-SART', 'MOB device', 'EPIRB-AIS'].includes(s.kind);
    if (st) { s.brg = bearing(st, s); s.rng = distanceNm(st, s); const c = cpa(st, s); s.cpa = c && c.tcpaMin > 0 ? c.cpaNm : null; s.tcpa = c && c.tcpaMin > 0 ? c.tcpaMin : null; }
  }
  return list.sort((a, b) => (b.alarm - a.alarm) || (a.rng ?? 1e9) - (b.rng ?? 1e9));
}

let demoT0 = Date.now();
function demoTargets() {
  const st = station(); if (!st) return [];
  const mins = (Date.now() - demoT0) / 60000;
  const mk = (mmsi, name, brg, nm, cog, sog, extra = {}) => ({ mmsi, name: `DEMO ${name}`, ...destination(destination(st, brg, nm), cog, (sog * mins) / 60), cog, sog, heading: cog, sources: ['internet'], demo: true, kind: mmsiKind(mmsi), ...extra });
  return [mk(900000001, 'CARGO', 250, 14, 120, 12.5, { shipType: 'Cargo' }), mk(900000002, 'FISHING', 200, 5, 30, 4, { sources: ['rf'], shipType: 'Fishing' }),
    mk(900000003, 'CRUISE', 300, 9, 135, 15, { sources: ['internet', 'rf'], shipType: 'Passenger' }), mk(970000009, 'SART', 160, 7, 0, 0, { kind: 'AIS-SART' })];
}

async function loadShips() {
  try {
    const r = await fetch(api('/api/ships'), { cache: 'no-store' });
    const j = await r.json();
    ships.clear(); for (const s of j.ships) ships.set(s.mmsi, s);
    aisState = j.ais; rfFeedAt = j.rfFeed;
    if (!rxWs && j.rfStatus) { rxStatus = j.rfStatus; renderRx(); }
  } catch { aisState = { error: 'Can’t reach the Marine Monitor relay' }; }
  refreshTargets();
}

let radar = null;
function refreshTargets() {
  const list = merged();
  radar?.setTargets(list);
  $('#tcount').textContent = `(${list.length})`;
  const net = list.filter((s) => s.sources.includes('internet')).length, rf = list.filter((s) => s.sources.includes('rf')).length;
  $('#ais-status').textContent = `Showing: ${{ internet: 'internet AIS only', rf: 'direct RF only', both: 'internet + RF' }[S.aisSrc]} · Internet AIS: ${aisState?.connected ? `live · ${net} ships` : aisState?.error || 'connecting…'} · Direct RF: ${rf ? `${rf} ships` : rfFeedAt || rxWs ? 'no ships heard yet' : 'no receiver connected'}${S.demo ? ' · DEMO targets shown' : ''}`;
  $('#tlist tbody').replaceChildren(...list.slice(0, 200).map((s) => el('tr', { class: `${s.mmsi === selected ? 'sel' : ''} ${s.alarm ? 'alarm' : ''}`, onclick: () => pick(s.mmsi) },
    el('td', {}, (s.name || String(s.mmsi)) + (s.demo ? ' ' : ''), s.demo ? el('span', { class: 'demo-tag', text: 'DEMO' }) : null),
    el('td', { class: 'num', text: n1(s.brg, 0) }), el('td', { class: 'num', text: n1(s.rng) }), el('td', { class: 'num', text: n1(s.sog) }), el('td', { class: 'num', text: n1(s.cog, 0) }),
    el('td', { class: 'num', text: s.cpa != null ? `${n1(s.cpa)} / ${Math.round(s.tcpa)}m` : '–' }), el('td', { text: s.sources.map((x) => (x === 'rf' ? 'RF' : 'Net')).join('+') }))));
  showTarget(list.find((s) => s.mmsi === selected) || null);
  updateMap(list);
}

function pick(mmsi) { selected = mmsi; radar?.select(mmsi); refreshTargets(); }
function showTarget(s) {
  const box = $('#target');
  if (!s) { box.replaceChildren(el('p', { class: 'muted', text: 'Tap a target for bearing and range from the station.' })); return; }
  const rows = [
    ['Bearing from ' + S.call, s.brg != null ? `${n1(s.brg, 0)}° T (${compass(s.brg)})` : 'set station'], ['Range', s.rng != null ? `${n1(s.rng)} NM` : '–'],
    ['MMSI', `${s.mmsi} · ${s.kind}${s.country ? ` · ${s.country}` : ''}`], ['Call sign', s.callsign], ['Type', s.shipType], ['Status', s.status],
    ['SOG / COG', `${n1(s.sog)} kn / ${n1(s.cog, 0)}°`], ['Heading', s.heading != null ? `${s.heading}°` : null],
    ['CPA to station', s.cpa != null ? `${n1(s.cpa)} NM in ${Math.round(s.tcpa)} min` : 'opening / stationary'], ['Destination', s.destination], ['Length', s.length ? `${s.length} m` : null],
    ['Position', `${fmtLat(s.lat)} ${fmtLon(s.lon)}`], ['Heard by', s.sources.map((x) => (x === 'rf' ? 'direct RF' : 'internet AIS')).join(' + ')], ['Last report', s.age != null ? `${ago(s.age)} ago` : null],
  ].filter(([, v]) => v);
  box.replaceChildren(...[el('div', { class: 'big', text: `${s.name || s.mmsi}${s.demo ? ' (demo)' : ''}` }), s.alarm ? el('p', { class: 'lv', text: `⚠ ${s.kind} ACTIVE — distress device` }) : null,
    el('dl', {}, rows.flatMap(([k, v]) => [el('dt', { text: k }), el('dd', { text: v })]))].filter(Boolean));
}

// ---------------------------------------------------------------- map
let shipLayer = null, stationLayer = null, lineLayer = null;
function initMap() {
  if (map || !window.L) return;
  const st = station() || { lat: 13.1, lon: -59.6 };
  map = L.map('map').setView([st.lat, st.lon], 9);
  // OpenStreetMap's servers require the website's address (Referer) with every map image. The website sends it;
  // the installed apps have no web address, so they use Esri's Ocean basemap (no key needed).
  if (hosted) L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 18, referrerPolicy: 'strict-origin-when-cross-origin', attribution: '© OpenStreetMap contributors' }).addTo(map);
  else {
    // Esri Ocean basemap: free to view without a key, made for marine use (depths, coastlines, place names).
    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Ocean/World_Ocean_Base/MapServer/tile/{z}/{y}/{x}', { maxZoom: 16, attribution: 'Tiles © Esri — GEBCO, NOAA, Garmin, HERE, and other contributors' }).addTo(map);
    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Ocean/World_Ocean_Reference/MapServer/tile/{z}/{y}/{x}', { maxZoom: 16 }).addTo(map);
  }
  L.tileLayer('https://tiles.openseamap.org/seamark/{z}/{x}/{y}.png', { maxZoom: 18, attribution: 'Seamarks © OpenSeaMap' }).addTo(map);
  shipLayer = L.layerGroup().addTo(map); stationLayer = L.layerGroup().addTo(map); lineLayer = L.layerGroup().addTo(map);
  refreshTargets();
}
function shipIcon(s) {
  const col = s.alarm ? 'var(--t-alarm)' : s.aton ? 'var(--t-aton)' : s.sources.includes('rf') && s.sources.includes('internet') ? 'var(--t-both)' : s.sources.includes('rf') ? 'var(--t-rf)' : 'var(--t-net)';
  const rot = s.heading ?? s.cog ?? 0;
  return L.divIcon({ className: '', iconSize: [18, 18], iconAnchor: [9, 9], html: `<svg class="ship-icon" viewBox="0 0 18 18" style="transform:rotate(${Number(rot) || 0}deg)"><path d="M9 1 L15 16 L9 12 L3 16 Z" style="fill:${col}" stroke="#000" stroke-width="1"/></svg>` });
}
function updateMap(list) {
  if (!map) return;
  shipLayer.clearLayers(); stationLayer.clearLayers(); lineLayer.clearLayers();
  const st = station();
  if (st) {
    L.circleMarker([st.lat, st.lon], { radius: 6, color: '#000', fillColor: '#ffe066', fillOpacity: 1 }).bindTooltip(`${S.call} ${S.name}`).addTo(stationLayer);
    const ar = area();
    if (ar) L.rectangle([[ar.s, ar.w], [ar.n, ar.e]], { color: '#ffe066', weight: 1.5, fill: false }).bindTooltip(`Watch area ${S.grid}${S.grid2 ? `–${S.grid2}` : ''}`).addTo(stationLayer);
    for (const nm of [S.range / 2, S.range]) L.circle([st.lat, st.lon], { radius: nm * 1852, color: '#46e0b4', weight: 1, fill: false, dashArray: '4 6' }).addTo(stationLayer);
  }
  for (const s of list) {
    // Names come from radio and internet data: tooltips are built as text, never HTML.
    const tip = document.createElement('div');
    tip.textContent = `${s.name || s.mmsi}${s.demo ? ' (demo)' : ''} · ${s.brg != null ? `${Math.round(s.brg)}° ${n1(s.rng)} NM` : ''} · ${n1(s.sog)} kn`;
    L.marker([s.lat, s.lon], { icon: shipIcon(s), keyboard: false }).bindTooltip(tip).on('click', () => pick(s.mmsi)).addTo(shipLayer);
    if (st && s.mmsi === selected) L.polyline([[st.lat, st.lon], [s.lat, s.lon]], { color: '#ffe066', weight: 2, dashArray: '6 6' }).addTo(lineLayer);
  }
}

// ---------------------------------------------------------------- Windows app: run the station helper on this PC
const LOCAL_RX = 'ws://127.0.0.1:8765';
async function pcStation() {
  const box = $('#pc-station'); if (!window.mmStation || !box) return;
  box.hidden = false;
  let st; try { st = await window.mmStation.status(); } catch { return; }
  $('#pc-run').checked = !!st.wantRun;
  $('#pc-status').textContent = !st.available ? 'The station helper is not included in this copy of the app.'
    : st.running ? `Station running on this PC since ${new Date(st.started).toLocaleTimeString()}${st.relaySharing ? ' · sharing with the relay' : ''}${rxWs ? ' · app connected' : ' · connecting…'}`
    : st.wantRun ? `Station starting${st.restarts ? ` (restart ${st.restarts})` : ''}…${st.error ? ` ${st.error}` : ''}` : 'Station not running on this PC.';
  const log = $('#pc-log'); log.hidden = !st.log?.length; log.textContent = (st.log || []).join('\n');
  if (st.running && S.rx !== LOCAL_RX && !S.rx) { S.rx = LOCAL_RX; save(); fillForms(); }
  if (st.running && S.rx === LOCAL_RX && !rxWs && !pcStation.tried) { pcStation.tried = true; setTimeout(() => { pcStation.tried = false; if (!rxWs) connectRx(); }, 4000); }
}
if (window.mmStation) {
  $('#pc-run').addEventListener('change', async (e) => {
    if (e.target.checked) { await window.mmStation.start({ relay: S.relay }); if (!S.rx) { S.rx = LOCAL_RX; save(); fillForms(); } toast('Starting the station on this PC'); setTimeout(connectRx, 5000); }
    else { await window.mmStation.stop(); toast('Station stopped on this PC'); }
    pcStation();
  });
  $('#pc-key-save').addEventListener('click', async () => {
    const k = $('#pc-key').value.trim();
    if (k && k.length < 16) return toast('The feed key is at least 16 characters');
    await window.mmStation.start({ relay: S.relay, feedKey: k }); $('#pc-key').value = ''; $('#pc-run').checked = true;
    toast(k ? 'Feed key saved on this PC - station restarting' : 'Relay sharing off - station restarting'); setTimeout(connectRx, 6000);
  });
  pcStation(); setInterval(pcStation, 5000);
}

// ---------------------------------------------------------------- pictures (COFDMTV) heard by the station's radios
let pictures = [];
const PIC_MIME = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', avif: 'image/avif' };
function addPictures(list) {
  for (const p of list || []) if (p && PIC_MIME[p.ext] && typeof p.data === 'string' && !pictures.some((x) => x.data === p.data)) pictures.push(p);
  pictures.sort((a, b) => (b.t || 0) - (a.t || 0)); pictures = pictures.slice(0, 12); renderPictures();
}
function renderPictures() {
  const box = $('#pictures'); if (!box) return;
  box.replaceChildren();
  if (!pictures.length) { const q = document.createElement('p'); q.className = 'muted small'; q.textContent = 'No pictures received yet.'; box.append(q); return; }
  for (const p of pictures) {
    const f = document.createElement('figure'), img = document.createElement('img'), cap = document.createElement('figcaption');
    img.src = `data:${PIC_MIME[p.ext]};base64,${p.data}`; img.alt = `Picture from ${p.call}`; img.loading = 'lazy';
    cap.textContent = `${p.call || '?'} · mode ${p.mode ?? '?'}${p.snr != null ? ` · SNR ${p.snr} dB` : ''}${p.t ? ` · ${new Date(p.t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}` : ''}`;
    f.append(img, cap); box.append(f);
  }
}
async function loadPictures() {
  try { addPictures((await (await fetch(api('/api/pictures'), { cache: 'no-store' })).json()).pictures); } catch { /* keep */ }
}

// ---------------------------------------------------------------- GMDSS alerts
const LEVEL = { distress: 'DISTRESS', urgency: 'URGENCY', safety: 'SÉCURITÉ', routine: 'Routine' };
async function loadAlerts() {
  try { alerts = (await (await fetch(api('/api/alerts'), { cache: 'no-store' })).json()).alerts || []; } catch { /* keep */ }
  renderAlerts();
}
function alertTitle(a) {
  if (a.kind === 'dsc') return `DSC ${a.format || ''} · ${a.category}${a.nature ? ` · ${a.nature}` : ''}`;
  if (a.kind === 'ais') return `${a.device || 'AIS'} · ${a.text || ''}`;
  if (a.kind === 'navtex') return `NAVTEX ${a.code || a.station + a.number} · ${a.subject}`;
  if (a.kind === 'epirb') return `406 MHz beacon · ${a.type} · ${a.countryName}`;
  if (a.kind === 'egc') return `Inmarsat-C SafetyNET (EGC)`;
  return a.kind;
}
let alarmedIds = new Set(store.get('mm-alarmed', []));
const acked = new Set(store.get('mm-acked', []));
const alertKey = (a) => a.id || `${a.kind}|${a.mmsi || a.hex || ''}|${a.at}`;
/** Every field of a DSC call, classified (ITU-R M.493). Returns [label, value, highlight]. */
function dscRows(a, st) {
  const pos = a.position;
  const where = pos ? `${fmtLat(pos.lat)} ${fmtLon(pos.lon)}${st ? ` · ${Math.round(bearing(st, pos))}° T ${n1(distanceNm(st, pos))} NM from ${S.call}` : ''}` : 'not given';
  const who = (m) => (m ? `${m}${dirName(m) ? ` (${dirName(m)})` : ''}${m === S.mmsi ? ` (${S.call}, this station)` : ''}` : '');
  const area = a.area ? dscArea(a.area) : null;
  const to = a.formatCode === '02' ? (area ? `All ships in the area ${area.text}` : 'All ships in a geographic area')
    : a.formatCode === '14' ? `Group ${who(a.to) || '(group MMSI not given)'}`
    : a.formatCode === '20' || a.formatCode === '23' ? `Individual: ${who(a.to) || 'this receiver'}`
    : 'All ships / all stations';
  const isDistress = a.level === 'distress';
  const voice = a.channel ? `${a.channel} (switch after the DSC call)` : isDistress ? (a.commType && /SSB/.test(a.commType) ? 'SSB voice on the associated distress frequency' : 'Ch 16 (distress traffic, VHF)') : 'not given';
  const rows = [
    ['Call type', a.format || '', isDistress],
    ['Addressed to', to],
    ['Category', a.category, isDistress || a.level === 'urgency'],
  ];
  if (isDistress) rows.push(['Nature of distress', a.undesignated ? 'Undesignated' : `${a.nature || 'not given'} (designated)`, true]);
  if (a.relay || a.distressAck) rows.push([a.relay ? 'Relayed by' : 'Acknowledged by', who(a.relayBy)], ['Vessel in distress', who(a.distressMmsi), true]);
  else rows.push(['From', `${who(a.mmsi)}${a.country ? ` · ${a.country}` : ''}`]);
  rows.push(['Position', where], ['Time', a.time || 'not given'], ['Voice channel', voice, isDistress]);
  if (a.commType) rows.push(['Subsequent communication', a.commType]);
  if (a.telecommand && !a.relay && !a.distressAck) rows.push(['Telecommand', a.telecommand]);
  if (a.ack) rows.push(['Acknowledgement', a.ack]);
  rows.push(['Heard', `${a.src === 'rf' ? 'direct RF' : 'via relay'}${a.at ? ` · ${new Date(a.at).toLocaleString()}` : ''}${a.count > 1 ? ` · ×${a.count}` : ''}`]);
  return rows;
}
function renderAlerts() {
  const dscOk = (a, local) => a.kind !== 'dsc' || S.dscSrc === 'both' || (S.dscSrc === 'rf') === local;
  const all = [...localAlerts.filter((a) => dscOk(a, true)), ...alerts.filter((a) => dscOk(a, false))].sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 150);
  watchCalls([...localAlerts, ...alerts]);
  const st = station();
  $('#alerts').replaceChildren(...(all.length ? all.map((a) => {
    const pos = a.position || (a.lat != null ? { lat: a.lat, lon: a.lon } : null);
    const where = pos ? `${fmtLat(pos.lat)} ${fmtLon(pos.lon)}${st ? ` · ${Math.round(bearing(st, pos))}° T ${n1(distanceNm(st, pos))} NM from ${S.call}` : ''}` : '';
    if (a.kind === 'dsc') return el('li', { class: a.level },
      el('div', {}, el('span', { class: 'lv', text: `${LEVEL[a.level] || a.level} ` }), document.createTextNode(alertTitle(a))),
      forMe(a) ? el('div', { class: 'forme', text: `▶ Call for ${forMe(a)}` }) : null,
      el('dl', { class: 'dsc' }, dscRows(a, st).flatMap(([k, v, hot]) => [el('dt', { text: k }), el('dd', { class: hot ? 'hot' : '', text: v })])));
    return el('li', { class: a.level },
      el('div', {}, el('span', { class: 'lv', text: `${LEVEL[a.level] || a.level} ` }), document.createTextNode(alertTitle(a))),
      forMe(a) ? el('div', { class: 'forme', text: `▶ Call for ${forMe(a)}` }) : null,
      el('div', { class: 'meta', text: [a.mmsi ? `From MMSI ${a.mmsi}${a.country ? ` (${a.country})` : ''}` : '', a.to ? `to ${a.to}${dirName(a.to) ? ` (${dirName(a.to)})` : ''}` : '', a.channel || '', a.telecommand || '', a.ack || '', a.hex ? `Beacon ${a.hex}` : '', where, a.time || '', a.src === 'rf' ? 'direct RF' : a.src === 'internet' ? 'internet AIS' : '', a.at ? new Date(a.at).toLocaleString() : '', a.count > 1 ? `×${a.count}` : ''].filter(Boolean).join(' · ') }),
      a.body ? el('pre', { text: a.body }) : null);
  }) : [el('li', { class: 'muted', text: 'No alerts heard. Distress, urgency and safety calls from DSC, AIS-SART/MOB/EPIRB, NAVTEX, 406 MHz beacons and SafetyNET appear here.' })]));
  const recent = (a) => Date.now() - (a.last || a.at || 0) < 2 * 3600e3;
  const live = all.filter((a) => a.level === 'distress' && recent(a));
  const badge = $('#alert-count'); badge.hidden = !live.length; badge.textContent = String(live.length);
  // Red faceplate: DSC distress / urgency, and DSC calls for this station's MMSI or its groups, until acknowledged.
  const red = all.filter((a) => a.kind === 'dsc' && recent(a) && (a.level === 'distress' || a.level === 'urgency' || forMe(a)) && !acked.has(alertKey(a)));
  const loud = [...red, ...live.filter((a) => !acked.has(alertKey(a)) && !red.includes(a))];
  document.body.classList.toggle('red-alert', red.length > 0); applyFace();
  const banner = $('#distress');
  banner.hidden = !loud.length;
  if (loud.length) {
    const a = loud[0];
    $('#distress-text').textContent = `⚠ ${forMe(a) && a.level !== 'distress' ? `DSC CALL FOR ${forMe(a).toUpperCase()}` : LEVEL[a.level] || 'ALERT'}: ${alertTitle(a)}${a.mmsi ? ` · MMSI ${a.mmsi}` : ''}${loud.length > 1 ? ` (+${loud.length - 1} more)` : ''} — see GMDSS tab`;
    banner.dataset.ids = JSON.stringify(loud.map(alertKey));
  }
  const fresh = live.filter((a) => a.id && !alarmedIds.has(a.id));
  if (fresh.length && S.alarm) alarm();
  for (const a of fresh) alarmedIds.add(a.id);
  store.set('mm-alarmed', [...alarmedIds].slice(-300));
}
$('#distress-text').addEventListener('click', () => showTab('alerts'));
$('#distress-ack').addEventListener('click', (e) => {
  e.stopPropagation();
  for (const id of JSON.parse($('#distress').dataset.ids || '[]')) acked.add(id);
  store.set('mm-acked', [...acked].slice(-500)); renderAlerts(); toast('Acknowledged: the call stays listed in the GMDSS tab');
});
function alarm() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    for (let i = 0; i < 6; i++) { const o = ctx.createOscillator(), g = ctx.createGain(); o.frequency.value = i % 2 ? 1300 : 2200; g.gain.value = 0.15; o.connect(g).connect(ctx.destination); o.start(ctx.currentTime + i * 0.25); o.stop(ctx.currentTime + i * 0.25 + 0.22); }
  } catch { /* audio blocked until the page is tapped */ }
}
async function loadMsi() {
  try {
    const j = await (await fetch(api('/api/msi'))).json();
    if (j.error) throw new Error(j.error);
    $('#msi').replaceChildren(...(j.warnings.length ? j.warnings.map((w) => el('li', { class: w.level }, el('div', {}, el('span', { class: 'lv', text: `${w.id} ` }), document.createTextNode(w.issued || '')), el('pre', { text: w.text }))) : [el('li', { class: 'muted', text: 'No active NAVAREA IV warnings.' })]));
  } catch (e) { $('#msi').replaceChildren(el('li', { class: 'muted', text: `NAVAREA IV warnings unavailable (${e.message}).` })); }
}

// ---------------------------------------------------------------- weather
let wx = null;
async function loadWx() {
  const st = station(); if (!st) { $('#wx-where').textContent = 'Set the station grid square in Settings to see local marine weather.'; return; }
  try {
    wx = await (await fetch(api(`/api/wx?lat=${st.lat.toFixed(3)}&lon=${st.lon.toFixed(3)}&buoy=${encodeURIComponent(S.buoy)}&metar=${encodeURIComponent(S.metar)}`))).json();
    renderWx();
  } catch { $('#wx-where').textContent = 'Weather unavailable: can’t reach the Marine Monitor relay.'; }
}
function tile(k, big, sub) { return el('div', { class: 'tile' }, el('div', { class: 'k', text: k }), el('b', { text: big }), sub ? el('span', { text: sub }) : null); }
function renderWx() {
  if (!wx) return;
  $('#wx-where').textContent = `Marine weather at ${S.call} ${S.name} (${fmtLat(wx.lat)} ${fmtLon(wx.lon)}) · updated ${new Date(wx.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  const w = wx.wind || {}, p = wx.pressure || {}, v = wx.visibility || {}, wv = wx.waves || {}, c = wx.current || {}, t = wx.tide || {};
  const trend = p.trend3h == null ? '' : p.trend3h > 0.5 ? `rising ${p.trend3h} hPa / 3 h` : p.trend3h < -0.5 ? `falling ${p.trend3h} hPa / 3 h` : 'steady';
  $('#wx-tiles').replaceChildren(
    tile('Wind', w.kt != null ? `${n1(w.kt, 0)} kn` : '–', w.dir != null ? `from ${Math.round(w.dir)}° (${compass(w.dir)})${w.gustKt != null ? ` · gusts ${n1(w.gustKt, 0)} kn` : ''}` : ''),
    tile('Pressure', p.hpa != null ? `${n1(p.hpa, 1)} hPa` : '–', trend),
    tile('Visibility', v.nm != null ? `${n1(v.nm)} NM` : wx.metar?.vis ? `${wx.metar.vis} SM` : '–', wx.metar?.vis ? `METAR ${wx.metar.station}: ${wx.metar.vis} SM` : ''),
    tile('Waves', wv.m != null ? `${n1(wv.m)} m` : '–', wv.periodS != null ? `period ${n1(wv.periodS)} s · from ${Math.round(wv.dir ?? 0)}°` : ''),
    tile('Swell', wv.swellM != null ? `${n1(wv.swellM)} m` : '–', wv.swellPeriodS != null ? `${n1(wv.swellPeriodS)} s from ${Math.round(wv.swellDir ?? 0)}°` : ''),
    tile('Tidal / current drift', c.kt != null ? `${n1(c.kt, 2)} kn` : '–', c.setDeg != null ? `set towards ${Math.round(c.setDeg)}° (${compass(c.setDeg)})` : ''),
    tile('Sea level now', t.nowM != null ? `${t.nowM >= 0 ? '+' : ''}${n1(t.nowM, 2)} m` : '–', t.turns?.[0] ? `next ${t.turns[0].type.toLowerCase()} ${localTime(t.turns[0].time)}` : ''),
    tile('Sea / air', wx.seaC != null ? `${n1(wx.seaC)} °C` : '–', wx.airC != null ? `air ${n1(wx.airC)} °C` : ''));
  $('#tide-turns').textContent = (t.turns || []).map((x) => `${x.type} ${localTime(x.time)} (${x.m >= 0 ? '+' : ''}${n1(x.m, 2)} m)`).join(' · ') || '';
  const b = wx.buoy, m = wx.metar;
  $('#obs').replaceChildren(
    m ? el('div', {}, el('h3', { text: `${m.station} METAR — Barbados Meteorological Services` }), el('pre', { text: m.raw || '' }), el('p', { class: 'small', text: `Wind ${m.windDir ?? '–'}° ${m.windKt ?? '–'} kn${m.gustKt ? ` gusting ${m.gustKt}` : ''} · visibility ${m.vis ?? '–'} SM · ${m.pressureHpa ?? '–'} hPa` })) : el('p', { class: 'muted', text: 'METAR unavailable.' }),
    b ? el('div', {}, el('h3', { text: `NOAA NDBC buoy ${b.id}` }), el('p', { class: 'small', text: `${b.time} · wind ${b.windDir ?? '–'}° ${b.windKt ?? '–'} kn (gust ${b.gustKt ?? '–'}) · waves ${b.waveM ?? '–'} m, ${b.wavePeriodS ?? '–'} s · ${b.pressureHpa ?? '–'} hPa${b.pressureTendency != null ? ` (${b.pressureTendency > 0 ? '+' : ''}${b.pressureTendency})` : ''} · sea ${b.seaC ?? '–'} °C${b.visNm != null ? ` · vis ${b.visNm} NM` : ''}` })) : el('p', { class: 'muted', text: `Buoy ${S.buoy} unavailable.` }));
  $('#wx-src').textContent = `Sources: ${(wx.sources || []).join(' · ')}`;
  drawTide();
}
function drawTide() {
  const cv = $('#tide'), series = wx?.tide?.series?.filter((x) => x.m != null) || [];
  if (!cv.clientWidth) return;
  const dpr = devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight; cv.width = w * dpr; cv.height = h * dpr;
  const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
  if (series.length < 2) return;
  const cs = getComputedStyle(document.body), fg = cs.getPropertyValue('--accent').trim(), mu = cs.getPropertyValue('--muted').trim();
  const lo = Math.min(...series.map((x) => x.m)), hi = Math.max(...series.map((x) => x.m)), pad = 20;
  const X = (i) => pad + (i / (series.length - 1)) * (w - pad * 2), Y = (m) => h - pad - ((m - lo) / ((hi - lo) || 1)) * (h - pad * 2);
  g.strokeStyle = mu; g.globalAlpha = 0.4; g.beginPath(); g.moveTo(pad, Y(0)); g.lineTo(w - pad, Y(0)); g.stroke(); g.globalAlpha = 1;
  g.strokeStyle = fg; g.lineWidth = 2; g.beginPath(); series.forEach((x, i) => (i ? g.lineTo(X(i), Y(x.m)) : g.moveTo(X(i), Y(x.m)))); g.stroke();
  const nowIso = new Date().toISOString().slice(0, 13); const ni = series.findIndex((x) => x.t.slice(0, 13) >= nowIso);
  if (ni >= 0) { g.fillStyle = fg; g.beginPath(); g.arc(X(ni), Y(series[ni].m), 4, 0, Math.PI * 2); g.fill(); g.fillStyle = mu; g.font = '11px system-ui'; g.fillText('now', X(ni) + 6, Y(series[ni].m) - 6); }
}
addEventListener('resize', () => drawTide());

// ---------------------------------------------------------------- receiver (dual band)
const BAND_A = [['DSC Ch 70 (UM435)', '156.525 MHz · constant DSC watch'], ['Ch 16 distress (listen on the UM435)', '156.800 MHz']];
const BAND_B = [['AIS 1 (Ch 87B)', '161.975 MHz · FM'], ['AIS 2 (Ch 88B)', '162.025 MHz · FM'], ['DSC Ch 70 (IC-9100)', '156.525 MHz · FM (backup to the UM435)'],
  ...[2187.5, 4207.5, 6312, 8414.5, 12577, 16804.5].map((k) => [`HF DSC ${k} kHz`, `USB, dial ${(k - 1.7).toFixed(1)} kHz`])];
const BAND_C = [['NAVTEX (international)', '518 kHz'], ['NAVTEX (national)', '490 kHz'], ['EPIRB / PLB (COSPAS-SARSAT)', '406.0–406.1 MHz'], ['Homing', '121.5 MHz'], ['Inmarsat-C EGC SafetyNET', '1537–1545 MHz (L-band)']];
const RX_MODES = [['ais-scan', 'AIS scan', 'Alternate AIS 1 (87B) and AIS 2 (88B)'], ['ais-a', 'AIS 1', 'Ch 87B only'], ['ais-b', 'AIS 2', 'Ch 88B only'], ['dsc70', 'DSC 70', 'VHF DSC Ch 70 only'], ['ais-dsc', 'AIS + DSC', 'AIS 1 → AIS 2 → DSC 70 in turn'], ['hf-dsc', 'HF DSC', 'MF/HF DSC distress frequencies in turn'], ['pic', 'Pictures', 'COFDMTV pictures: IC-9100 14.233 USB, TH-D74 145.500 FM']];
let rxWs = null, rxStatus = null;
const RIGS = [['ic9100', 'IC-9100'], ['thd74', 'TH-D74']];
function rigChans(label) { return BAND_B.map(([n, f]) => (n.startsWith('DSC Ch 70') ? [`DSC Ch 70 (${label})`, '156.525 MHz · FM (backup to the UM435)'] : [n, f])); }
function renderRx() {
  const heard = (k) => rxStatus?.bands?.[k];
  const rigs = rxStatus?.rigs || (rxStatus?.rx ? { [rxStatus.rx.rig || 'ic9100']: rxStatus.rx } : {});
  const li = (cur) => ([n, f]) => { const h = heard(n), on = cur?.channel === n; return el('li', { class: on ? 'tuned' : '' }, el('div', {}, el('div', { text: `${on ? '▶ ' : ''}${n}` }), el('div', { class: 'f', text: f })), el('span', { class: `st ${h?.live ? 'live' : ''}`, text: h?.live ? `live${h.count ? ` · ${h.count}` : ''}` : rxWs || rfFeedAt ? 'idle' : 'no receiver' })); };
  const dm = dscModel();
  $('#band-a').replaceChildren(...BAND_A.map(li(null)).map((x) => { x.querySelectorAll('div').forEach((d) => { if (!d.children.length) d.textContent = d.textContent.replace('UM435', dm.short); }); return x; }));
  $('#band-a-title').textContent = `Band A · ${dm.name} · DSC watch`; $('#band-c').replaceChildren(...BAND_C.map(li(null)));
  for (const [key, label] of RIGS) {
    const cur = rigs[key], box = $(`#rig-${key}`);
    const dwell = el('input', { type: 'number', min: '2', max: '300', step: '1', value: String(cur?.dwell || S.radios[key].dwell || 20), title: 'Seconds on each channel while scanning', onchange: (e) => tune(key, cur?.mode || S.radios[key].mode, +e.target.value) });
    box.replaceChildren(
      el('div', { class: 'seg', role: 'group', 'aria-label': `${label} receive mode` }, RX_MODES.map(([v, name, tip]) => el('button', { type: 'button', class: (cur?.mode || S.radios[key].mode) === v ? 'on' : '', text: name, title: `${tip}${rxWs ? '' : ' (saved here; sent to the station when it is connected)'}`, onclick: () => tune(key, v, +dwell.value || 20) }))),
      el('label', { class: 'dwell' }, 'Scan dwell ', dwell, ' s'),
      el('p', { class: 'small rig-now', text: cur ? `${label}: ${cur.modeName} · now on ${cur.channel}${cur.freq ? ` (${(cur.freq / 1e6).toFixed(cur.freq < 30e6 ? 4 : 3)} MHz)` : ''}` : `${label} not reporting.` }),
      el('ul', { class: 'chans' }, rigChans(label).map(li(cur))));
  }
  const net = rxStatus?.net;
  $('#netcheck').replaceChildren(...(net?.checks?.length ? net.checks.map((c) => el('li', { class: c.ok ? 'safety' : 'distress' },
    el('div', {}, el('span', { class: 'lv', text: c.ok ? '✓ ' : '✗ ' }), document.createTextNode(`${c.name} · ${c.target}`)),
    el('div', { class: 'meta', text: `${c.ok ? 'OK' : 'BLOCKED'}${c.ms != null ? ` · ${c.ms} ms` : ''}${c.detail ? ` · ${c.detail}` : ''}` }),
    !c.ok && c.fix ? el('div', { class: 'small', text: `Fix: ${c.fix}` }) : null)).concat(net.at ? [el('li', { class: 'muted small', text: `Last checked ${new Date(net.at).toLocaleString()}` })] : [])
    : [el('li', { class: 'muted', text: 'No result yet: the check runs on the station PC (station helper).' })]));
  $('#netcheck-run').disabled = !rxWs;
  const fw = rxStatus?.forwards || [];
  $('#forwards').replaceChildren(...(fw.length ? fw.map((f) => el('li', { class: f.error ? 'distress' : f.sent ? 'safety' : 'routine' },
    el('div', {}, el('span', { class: 'lv', text: `${f.name} ` }), document.createTextNode(`${f.host}:${f.port} UDP`)),
    el('div', { class: 'meta', text: f.error ? `Error: ${f.error}` : `${f.sent} AIS messages shared${f.last ? ` · last ${new Date(f.last).toLocaleTimeString()}` : ''}` })))
    : [el('li', { class: 'muted', text: 'Not sharing yet. Add --forward NAME=HOST:PORT to the station helper.' })]));
  $('#rx-status').textContent = rxWs ? `Connected to the station receiver at ${S.rx}.` : rfFeedAt ? `Station receiver reporting through the relay (last ${new Date(rfFeedAt).toLocaleTimeString()}). Scan control works on the station's local network.` : 'No station receiver connected yet: internet AIS and weather work now; direct RF needs the station helper (see below).';
}
$('#netcheck-run').addEventListener('click', () => { if (rxWs) { rxWs.send(JSON.stringify({ type: 'netcheck' })); toast('Checking the station network…'); } });
function tune(rig, mode, dwell = 20) {
  Object.assign(S.radios[rig], { mode, dwell: dwell || S.radios[rig].dwell }); save(); renderRadios();
  if (!$('#radios-cmdline').hidden) showCmd();
  if (rxWs) rxWs.send(JSON.stringify({ type: 'tune', rig, mode, dwell }));
  else toast('Saved. It is sent to the station when the app is connected to it.');
  renderRx();
}

// ---------------------------------------------------------------- radio connections (CAT control, ports, audio)
const RADIO_DEFAULTS = {
  um435: { enabled: false, port: '', baud: 4800, model: 'UM435' },
  ic9100: { enabled: false, port: '', baud: 19200, addr: '0x7C', audio: '', channel: 0, mode: 'ais-a', dwell: 20 },
  thd74: { enabled: false, port: '', baud: 9600, band: 'B', audio: '', channel: 0, mode: 'ais-b', dwell: 20 },
};
S.radios = Object.fromEntries(Object.entries(RADIO_DEFAULTS).map(([k, v]) => [k, { ...v, ...(S.radios?.[k] || {}) }]));
// Band A can be any DSC radio with NMEA 0183 out. Wire colours are from each radio's owner's manual: check yours.
const DSC_MODELS = {
  UM435: { name: 'Uniden UM435', short: 'UM435', wiring: 'NMEA OUT wires → USB-NMEA (RS-422) adapter. Usually 4800 baud.' },
  UM415: { name: 'Uniden UM415', short: 'UM415', wiring: 'White (NMEA OUT +) → adapter RX+ (A) · Brown (NMEA OUT −) → RX− (B) · Black + bare → GND · 4800 baud. Insulate the rest one by one: Yellow/Green are NMEA IN (GPS), Red/Blue the external speaker, Orange unused.' },
  UM380: { name: 'Uniden UM380', short: 'UM380', wiring: 'NMEA OUT + and − → adapter RX+ / RX−, ground → GND, 4800 baud. Check the wire colours in the owner\'s manual.' },
  OTHER: { name: 'DSC radio (NMEA 0183 out)', short: 'DSC radio', wiring: 'Any make: NMEA OUT + → adapter RX+ (A), NMEA OUT − → RX− (B), ground → GND. 4800 baud is standard (38400 on some newer radios).' },
};
const dscModel = () => DSC_MODELS[S.radios?.um435?.model] || DSC_MODELS.UM435;
const RADIO_INFO = {
  get um435() { const m = dscModel(); return [`${m.name} · Band A · DSC watch`, m.wiring]; },
  ic9100: ['Icom IC-9100 · Band B · CI-V (CAT) + USB audio', 'One USB cable. Menu: CI-V USB Echo Back OFF, CI-V baud 19200, address 7C.'],
  thd74: ['Kenwood TH-D74 · Band C · USB COM (CAT) + USB audio', 'Micro-USB. Menu 980 = COM+AF/IF Output, Menu 102 = Detect, 9600 baud.'],
};
let radiosDirty = false, stationInfo = null;
function renderRadios() {
  const r = S.radios;
  const field = (key, name, label, input, tip) => el('label', { title: tip }, label, input);
  const bind = (key, name, conv = (v) => v) => (e) => { r[key][name] = e.target.type === 'checkbox' ? e.target.checked : conv(e.target.value); radiosDirty = true; save(); if (!$('#radios-cmdline').hidden) showCmd(); if (name === 'model') { renderRadios(); renderRx(); renderUsb(); } };
  const sel = (key, name, opts) => el('select', { onchange: bind(key, name, (v) => (/^\d+(\.\d+)?$/.test(v) ? +v : v)) }, opts.map(([v, t]) => { const o = el('option', { value: String(v), text: t }); if (String(r[key][name]) === String(v)) o.selected = true; return o; }));
  const txt = (key, name, list, ph) => el('input', { value: String(r[key][name] ?? ''), list, placeholder: ph, oninput: bind(key, name) });
  const bauds = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200].map((b) => [b, String(b)]);
  const modes = RX_MODES.map(([v, n, t]) => [v, `${n} — ${t}`]);
  $('#radios').replaceChildren(...Object.keys(RADIO_DEFAULTS).map((key) => {
    const c = r[key], [title, hint] = RADIO_INFO[key];
    const on = el('input', { type: 'checkbox', onchange: bind(key, 'enabled') }); on.checked = !!c.enabled;
    const cols = [field(key, 'port', key === 'um435' ? 'Serial port' : 'Control (CAT) port', txt(key, 'port', 'port-list', key === 'thd74' ? 'COM5 or /dev/ttyACM0' : key === 'ic9100' ? 'COM4 or /dev/ttyUSB1' : 'COM3 or /dev/ttyUSB0'), 'The serial / USB COM port of this radio on the station PC or Pi'),
      field(key, 'baud', 'Baud rate', sel(key, 'baud', bauds), 'Must match the radio\'s setting')];
    if (key === 'um435') cols.unshift(field(key, 'model', 'Radio', sel(key, 'model', Object.entries(DSC_MODELS).map(([v, m]) => [v, m.name])), 'Which DSC radio is on Band A (sets the wiring guide)'));
    if (key === 'ic9100') cols.push(field(key, 'addr', 'CI-V address', txt(key, 'addr', null, '0x7C'), 'IC-9100 default 0x7C'));
    if (key === 'thd74') cols.push(field(key, 'band', 'Band', sel(key, 'band', [['B', 'B (0.1–524 MHz, HF too)'], ['A', 'A (VHF/UHF)']]), 'TH-D74 band Marine Monitor tunes'));
    if (key !== 'um435') cols.push(
      field(key, 'audio', 'Audio input (sound card)', txt(key, 'audio', 'audio-list', key === 'thd74' ? 'TH-D74 or USB Audio Device' : 'USB Audio CODEC'), 'The radio\'s USB audio, or the Plugable adapter'),
      field(key, 'channel', 'Audio channel', sel(key, 'channel', [[0, 'Left / main'], [1, 'Right / sub']]), 'Which channel of the sound card carries the receiver'),
      field(key, 'mode', 'Receive mode', sel(key, 'mode', modes), 'What this radio listens to'),
      field(key, 'dwell', 'Scan dwell (s)', el('input', { type: 'number', min: '2', max: '300', value: String(c.dwell), oninput: bind(key, 'dwell', Number) }), 'Seconds on each channel when scanning'));
    return el('fieldset', { class: 'radio' }, el('legend', { text: title }), el('label', { class: 'check', title: 'Use this radio' }, on, ' Connected and in use'), el('div', { class: 'cols' }, cols), el('p', { class: 'muted small', text: hint }));
  }));
  $('#radios-apply').disabled = !rxWs; $('#radios-rescan').disabled = !rxWs;
  $('#port-list').replaceChildren(...(stationInfo?.ports || []).map((p) => el('option', { value: p.device, text: p.description })));
  $('#audio-list').replaceChildren(...(stationInfo?.audio || []).map((d) => el('option', { value: d.name, text: `${d.inputs} input${d.inputs > 1 ? 's' : ''}` })));
}
function stationCommand(r) {
  const q = (v) => (/[\s"']/.test(String(v)) ? `"${String(v).replace(/"/g, '\\"')}"` : String(v));
  const a = ['python', 'helper/marine_helper.py'];
  if (r.um435.enabled && r.um435.port) a.push('--serial', q(r.um435.port), '--baud', r.um435.baud);
  const i = r.ic9100;
  if (i.enabled) a.push('--rig', 'ic9100', ...(i.port ? ['--civ-port', q(i.port), '--civ-baud', i.baud, '--civ-addr', i.addr] : []), ...(i.audio ? ['--audio', q(i.audio)] : []), '--audio-channel', i.channel, '--mode', i.mode, '--dwell', i.dwell);
  const d = r.thd74;
  if (d.enabled && (d.port || d.audio)) a.push(...(d.port ? ['--d74-port', q(d.port), '--d74-baud', d.baud] : []), ...(d.audio ? ['--d74-audio', q(d.audio)] : []), '--d74-audio-channel', d.channel, '--d74-band', d.band, '--d74-mode', d.mode, '--d74-dwell', d.dwell);
  a.push('--relay', location.origin.startsWith('http') && hosted ? location.origin : 'https://marine-monitor-16qf.onrender.com', '--feed-key', 'YOUR-FEED-KEY');
  return a.join(' ');
}
function showCmd() { const p = $('#radios-cmdline'); p.textContent = stationCommand(S.radios); p.hidden = false; }
$('#radios-cmd').addEventListener('click', showCmd);
$('#radios-rescan').addEventListener('click', () => { if (rxWs) { rxWs.send(JSON.stringify({ type: 'rescan' })); toast('Looking for ports and sound cards…'); } });
$('#radios-form').addEventListener('submit', (e) => {
  e.preventDefault();
  if (!rxWs) { toast('Not connected to the station: use "Show command line", or set Settings → Station receiver'); return; }
  rxWs.send(JSON.stringify({ type: 'config', radios: S.radios })); radiosDirty = false;
  $('#radios-msg').textContent = 'Sent to the station: it reconnects the radios and saves the settings.'; toast('Radio settings sent to the station');
});
renderRadios();
/** One NMEA line heard by radio (station helper or this device's USB port): AIS targets, DSC calls, AIS distress devices. */
function handleNmea(line, extra = {}) {
  const a = decoder.push(line);
  if (a?.mmsi && a.lat != null) { localRf.set(a.mmsi, { ...(localRf.get(a.mmsi) || {}), ...a, age: 0 }); refreshTargets(); }
  else if (a?.mmsi) { const o = localRf.get(a.mmsi); if (o) Object.assign(o, a); }
  const d = parseDsc(line); if (d) { localAlerts.unshift({ ...d, to: extra.to || null, area: extra.area || null, at: Date.now(), id: `l${Date.now()}${Math.random()}`, src: 'rf' }); renderAlerts(); }
  if (a?.distress) { localAlerts.unshift({ kind: 'ais', level: 'distress', mmsi: String(a.mmsi), device: a.kind, text: a.safetyText || `${a.kind} active`, lat: a.lat, lon: a.lon, at: Date.now(), id: `l${a.mmsi}`, src: 'rf' }); renderAlerts(); }
  return d;
}

// ---------------------------------------------------------------- direct USB capture (no station helper)
// The DSC radio's NMEA OUT → USB RS-422 adapter → this computer. Web Serial: Chrome / Edge on a computer, and the
// Windows app. Listen only: nothing is ever written to the port.
const usb = { port: null, reader: null, lines: 0, dsc: 0, bad: 0, last: '', on: false };
const nmeaOk = (l) => { const m = /^[$!]([^*]*)\*([0-9A-Fa-f]{2})\s*$/.exec(l); if (!m) return !/\*/.test(l); let c = 0; for (const ch of m[1]) c ^= ch.charCodeAt(0); return c === parseInt(m[2], 16); };
function renderUsb() {
  const box = $('#usb-card'); if (!box) return;
  const can = 'serial' in navigator;
  $('#usb-wiring').textContent = dscModel().wiring;
  $('#usb-connect').disabled = !can || usb.on; $('#usb-stop').disabled = !usb.on;
  $('#usb-status').textContent = !can ? 'Direct USB capture needs Chrome or Edge on a computer, or the Marine Monitor Windows app. On phones, use the station helper instead.'
    : usb.on ? `Listening at ${$('#usb-baud').value} baud · ${usb.lines} sentences · ${usb.dsc} DSC calls${usb.bad ? ` · ${usb.bad} checksum errors` : ''}${usb.last ? ` · last: ${usb.last.slice(0, 60)}` : ''}`
    : 'Not connected. Plug in the USB RS-422 adapter, then press Connect and choose its port.';
}
async function usbConnect() {
  try {
    const port = await navigator.serial.requestPort();
    await port.open({ baudRate: +$('#usb-baud').value || 4800 });
    Object.assign(usb, { port, on: true, lines: 0, dsc: 0, bad: 0, last: '' }); renderUsb(); toast('USB NMEA connected');
    const reader = port.readable.pipeThrough(new TextDecoderStream()).getReader(); usb.reader = reader;
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      buf += value; const parts = buf.split(/\r?\n/); buf = parts.pop().slice(-1000);
      for (const raw of parts) {
        const line = raw.trim(); if (!/^[$!]/.test(line)) continue;
        usb.lines += 1; usb.last = line;
        if (!nmeaOk(line)) { usb.bad += 1; continue; }
        rfFeedAt = Date.now();
        if (handleNmea(line)) usb.dsc += 1;
      }
      renderUsb();
    }
  } catch (e) { if (e?.name !== 'NotFoundError') toast(`USB: ${e.message}`); }
  await usbStop(true);
}
async function usbStop(quiet) {
  const { reader, port } = usb; usb.reader = null; usb.port = null; usb.on = false;
  try { await reader?.cancel(); } catch { /* closed */ }
  try { await port?.close(); } catch { /* closed */ }
  renderUsb(); if (!quiet) toast('USB NMEA disconnected');
}
$('#usb-connect').addEventListener('click', usbConnect);
$('#usb-stop').addEventListener('click', () => usbStop(false));
renderUsb();

function connectRx() {
  try { rxWs?.close(); } catch { /* ignore */ }
  rxWs = null; renderRx();
  if (!/^wss?:\/\//.test(S.rx || '')) return;
  let ws; try { ws = new WebSocket(S.rx); } catch { toast('Receiver address isn’t valid'); return; }
  ws.onopen = () => { rxWs = ws; renderRx(); renderRadios(); toast('Station receiver connected'); };
  ws.onclose = () => { if (rxWs === ws) { rxWs = null; renderRx(); renderRadios(); setTimeout(connectRx, 10e3); } };
  ws.onmessage = (e) => {
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (m.type === 'status') {
      rxStatus = m;
      if (m.station) { stationInfo = m.station; if (!radiosDirty && m.station.config) { for (const k of Object.keys(RADIO_DEFAULTS)) S.radios[k] = { ...RADIO_DEFAULTS[k], ...m.station.config[k] }; save(); } renderRadios(); }
      renderRx(); return;
    }
    if (m.type === 'nmea') handleNmea(m.line, m);
    if (m.type === 'picture') { addPictures([m]); toast(`Picture received from ${m.call || '?'}`); return; }
    if (m.type === 'alert') {
      const p = m.kind === 'navtex' ? parseNavtex(m.text || '') : m.kind === 'epirb' ? parseBeaconHex(m.hex || '') : m.kind === 'egc' ? { kind: 'egc', level: 'safety', body: m.text } : null;
      if (p) { localAlerts.unshift({ ...p, at: Date.now(), id: `l${Date.now()}`, src: 'rf' }); renderAlerts(); }
    }
  };
}

// ---------------------------------------------------------------- settings forms
function fillForms() {
  $('#st-call').value = S.call; $('#st-name').value = S.name; $('#st-grid').value = S.grid || ''; $('#st-grid2').value = S.grid2 || ''; $('#st-origin').value = S.origin || 'sw'; $('#st-mmsi').value = S.mmsi || '';
  $('#cfg-relay').value = S.relay; $('#cfg-rx').value = S.rx; $('#cfg-buoy').value = S.buoy; $('#cfg-metar').value = S.metar; $('#cfg-alarm').checked = S.alarm; $('#cfg-demo').checked = S.demo;
}
$('#st-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const msg = $('#st-msg');
  try {
    const norm = (g) => g.slice(0, 4).toUpperCase() + g.slice(4).toLowerCase();
    const grid = $('#st-grid').value.trim(), grid2 = $('#st-grid2').value.trim(), mmsi = $('#st-mmsi').value.replace(/\s/g, '');
    gridToLatLon(grid); if (grid2) gridToLatLon(grid2);
    if (mmsi && !/^\d{9}$/.test(mmsi)) throw new Error('The station MMSI is 9 digits');
    Object.assign(S, { call: $('#st-call').value.trim().toUpperCase() || '8PFX', name: $('#st-name').value.trim() || 'Ocean City', grid: norm(grid), grid2: grid2 ? norm(grid2) : '', origin: $('#st-origin').value, mmsi });
    computeStation(); save(); stationChanged();
    msg.textContent = `Saved: bearings from ${{ sw: 'the south-west square', ne: 'the north-east square', centre: 'the centre of the area' }[S.origin]}, ${fmtLat(S.lat)} ${fmtLon(S.lon)}${S.grid2 ? ` · watch area ${S.grid}–${S.grid2}` : ''}.`;
  } catch (err) { msg.textContent = err.message; }
});
$('#st-ip').addEventListener('click', async () => {
  const msg = $('#st-msg'); msg.textContent = 'Looking up your approximate location…';
  try {
    const j = await (await fetch(api('/api/where'))).json();
    if (j.error) throw new Error(j.error);
    Object.assign(S, { lat: j.lat, lon: j.lon, grid: latLonToGrid(j.lat, j.lon), grid2: '', origin: 'sw' });
    save(); fillForms(); stationChanged();
    msg.textContent = `Approximate location from your internet address: ${j.city ? `${j.city}, ` : ''}${j.country} (${S.grid}). This is only city-level: type the exact grid square for accurate bearings.`;
  } catch (err) { msg.textContent = err.message; }
});
$('#cfg-form').addEventListener('submit', (e) => {
  e.preventDefault();
  Object.assign(S, { relay: $('#cfg-relay').value.trim(), rx: $('#cfg-rx').value.trim(), buoy: $('#cfg-buoy').value.trim() || '41040', metar: $('#cfg-metar').value.trim().toUpperCase() || 'TBPB', alarm: $('#cfg-alarm').checked, demo: $('#cfg-demo').checked });
  save(); toast('Saved'); connectRx(); loadAll();
});
function stationChanged() { stationLine(); radar?.setStation(station()); refreshTargets(); loadWx(); if (map && station()) map.setView([S.lat, S.lon], map.getZoom()); }

// ---------------------------------------------------------------- source switches (AIS / DSC: internet, RF, both)
function segment(box, key, opts, after) {
  const draw = () => $(box).replaceChildren(...opts.map(([v, label, tip]) => el('button', { type: 'button', class: S[key] === v ? 'on' : '', text: label, title: tip, onclick: () => { S[key] = v; save(); draw(); after(); } })));
  draw();
}
segment('#ais-src', 'aisSrc', [['internet', 'Internet', 'Ships from internet AIS (AISStream) only'], ['rf', 'RF', 'Ships heard directly by the station receivers only'], ['both', 'Both', 'Merge internet AIS and direct RF']], refreshTargets);
segment('#dsc-src', 'dscSrc', [['internet', 'Internet', 'DSC calls reported through the relay (from the station, over the internet)'], ['rf', 'RF', 'DSC calls from the station receiver on this local network (UM435 / IC-9100)'], ['both', 'Both', 'All DSC calls']], renderAlerts);

// ---------------------------------------------------------------- MMSI: decoder, directory, individual / group calls
let dir = store.get('mm-dir', []);
let calls = store.get('mm-calls', []);
const dirName = (m) => dir.find((d) => d.mmsi === m)?.name || '';
const forMe = (a) => (a.kind !== 'dsc' || !a.to ? '' : a.to === S.mmsi ? `${S.call} (this station)` : dir.some((d) => d.mmsi === a.to && d.mmsi.startsWith('0') && !d.mmsi.startsWith('00')) ? `your group ${dirName(a.to)}` : '');
const notified = new Set(store.get('mm-notified', []));
function watchCalls(list) {
  let changed = false;
  for (const a of list) {
    if (a.kind !== 'dsc') continue;
    const id = a.id || `${a.mmsi}|${a.at}`;
    // acknowledgement of one of our logged calls
    const c = calls.find((x) => !x.ackAt && x.to === a.mmsi && /Acknowledgement$/.test(a.ack || '') && (a.at || 0) >= x.at - 60e3 && (a.at || 0) - x.at < 15 * 60e3);
    if (c) { c.ackAt = a.at || Date.now(); changed = true; toast(`✓ ${dirName(c.to) || c.to} acknowledged your call`); }
    if (forMe(a) && !notified.has(id)) { notified.add(id); toast(`DSC call for ${forMe(a)} from ${a.mmsi}${dirName(a.mmsi) ? ` (${dirName(a.mmsi)})` : ''}${a.channel ? ` · ${a.channel}` : ''}`, 8000); if (S.alarm && (Date.now() - (a.at || 0)) < 10 * 60e3) alarm(); }
  }
  store.set('mm-notified', [...notified].slice(-300));
  if (changed) { store.set('mm-calls', calls); renderCalls(); }
}
function decodeMmsi(v) {
  const d = mmsiDecode(v), out = $('#mmsi-out');
  if (!d.valid) { out.replaceChildren(el('p', { class: 'small', text: d.error })); return; }
  const live = merged().find((x) => String(x.mmsi) === d.mmsi);
  const heard = [...localAlerts, ...alerts].find((a) => a.mmsi === d.mmsi || a.to === d.mmsi);
  const rows = [['Type', d.kind], ['Format', d.format], ['Country (MID)', d.mid ? `${d.country} · ${d.mid}` : '–'], ['DSC address', d.dscAddress], ['In directory', dirName(d.mmsi) || 'no'],
    ['On AIS now', live ? `${live.name || 'yes'} · ${Math.round(live.brg)}° T ${n1(live.rng)} NM from ${S.call}` : 'not seen'], ['Last DSC', heard ? `${heard.format || heard.kind} ${heard.category || ''} · ${new Date(heard.at).toLocaleString()}` : 'none heard']];
  out.replaceChildren(el('dl', { class: 'facts' }, rows.flatMap(([k, val]) => [el('dt', { text: k }), el('dd', { text: val })])), ...d.notes.map((t) => el('p', { class: 'small', text: t })),
    el('div', { class: 'row' }, el('button', { type: 'button', class: 'btn', text: 'Call this MMSI', title: 'Prepare an individual (or group) DSC call to this MMSI', onclick: () => { setCallType(d.kind === 'Group' ? 'group' : 'individual'); $('#call-to').value = d.mmsi; $('#call-form').scrollIntoView({ behavior: 'smooth' }); } }),
      el('a', { class: 'btn', href: `https://www.itu.int/mmsapp/ShipStation/list?mmsi=${d.mmsi}`, target: '_blank', rel: 'noopener', text: 'ITU MARS lookup', title: 'Look up the registered ship or station in the ITU database' })));
}
$('#mmsi-form').addEventListener('submit', (e) => { e.preventDefault(); decodeMmsi($('#mmsi-in').value); });
let callType = 'individual';
function setCallType(t) { callType = t; for (const b of $('#call-type').children) b.classList.toggle('on', b.dataset.v === t); renderDir(); }
for (const b of $('#call-type').children) b.addEventListener('click', () => setCallType(b.dataset.v));
const CHANNELS = [['06', 'Ch 06 · ship-to-ship safety'], ['08', 'Ch 08 · ship-to-ship'], ['09', 'Ch 09 · calling'], ['10', 'Ch 10'], ['12', 'Ch 12 · port operations'], ['13', 'Ch 13 · bridge-to-bridge'], ['14', 'Ch 14 · port operations'], ['16', 'Ch 16 · distress, safety, calling'], ['67', 'Ch 67'], ['68', 'Ch 68'], ['69', 'Ch 69'], ['72', 'Ch 72 · ship-to-ship'], ['73', 'Ch 73'], ['77', 'Ch 77 · ship-to-ship']];
$('#call-ch').replaceChildren(...CHANNELS.map(([v, t]) => el('option', { value: v, text: t })));
$('#call-ch').value = '72';
$('#call-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const out = $('#call-out'), to = $('#call-to').value.replace(/\s/g, ''), cat = $('#call-cat').value, ch = $('#call-ch').value;
  try {
    if (!/^\d{9}$/.test(S.mmsi || '')) throw new Error('First enter the station MMSI in Settings (the MMSI programmed in the UM435).');
    const c = buildDscCall({ type: callType, to, from: S.mmsi, category: cat, channel: +ch });
    const name = dirName(to), d = mmsiDecode(to);
    const steps = [`On the UM435 open the DSC menu and choose ${callType === 'group' ? 'GROUP CALL' : 'INDIVIDUAL CALL'}.`, `Enter ${callType === 'group' ? 'group ' : ''}MMSI ${to}${name ? ` (${name})` : ''}.`, `Choose ${cat === 'routine' ? 'Routine' : cat === 'safety' ? 'Safety' : 'Urgency'} and working channel ${ch}.`, 'Send. Then press "Log as sent" so Marine Monitor watches for the acknowledgement.'];
    out.replaceChildren(el('div', { class: 'callcard' },
      el('div', { class: 'big', text: `${callType === 'group' ? 'Group' : 'Individual'} call → ${name || to}` }),
      el('p', { class: 'small', text: `${d.kind}${d.country ? ` · ${d.country}` : ''} · ${cat} · working channel ${ch} · from ${S.call} (${S.mmsi})` }),
      el('p', { class: 'small', text: 'DSC sequence (ITU-R M.493):' }), el('pre', { text: c.text }),
      el('ol', { class: 'small' }, steps.map((t) => el('li', { text: t }))),
      el('div', { class: 'row' }, el('button', { type: 'button', class: 'btn primary', text: 'Log as sent', title: 'Record the call; Marine Monitor marks it when the acknowledgement is received', onclick: () => { calls.unshift({ at: Date.now(), type: callType, to, cat, ch, name }); calls = calls.slice(0, 200); store.set('mm-calls', calls); renderCalls(); toast('Call logged: watching for the acknowledgement'); out.replaceChildren(); } }))));
  } catch (err) { out.replaceChildren(el('p', { class: 'small', text: err.message })); }
});
function renderCalls() {
  $('#call-log').replaceChildren(...(calls.length ? calls.slice(0, 50).map((c) => el('li', { class: c.ackAt ? 'safety' : c.type === 'group' ? 'routine' : 'urgency' },
    el('div', {}, el('span', { class: 'lv', text: `${c.type === 'group' ? 'Group' : 'Individual'} ` }), document.createTextNode(`→ ${c.name || dirName(c.to) || c.to} (${c.to}) · ${c.cat} · Ch ${c.ch}`)),
    el('div', { class: 'meta', text: `${new Date(c.at).toLocaleString()} · ${c.type === 'group' ? 'group calls are not acknowledged' : c.ackAt ? `acknowledged ✓ ${new Date(c.ackAt).toLocaleTimeString()}` : Date.now() - c.at < 15 * 60e3 ? 'waiting for acknowledgement…' : 'no acknowledgement heard'}` }))) : [el('li', { class: 'muted', text: 'No calls logged yet.' })]));
}
function renderDir() {
  $('#dir-list').replaceChildren(...dir.filter((d) => (callType === 'group') === (d.mmsi.startsWith('0') && !d.mmsi.startsWith('00'))).map((d) => el('option', { value: d.mmsi, text: d.name })));
  $('#dir').replaceChildren(...(dir.length ? dir.map((d) => { const k = mmsiDecode(d.mmsi); return el('li', { class: 'routine' },
    el('div', {}, el('span', { class: 'lv', text: `${d.name} ` }), document.createTextNode(`${d.mmsi} · ${k.kind}${k.country ? ` · ${k.country}` : ''}`)),
    d.members?.length ? el('div', { class: 'meta', text: `Members: ${d.members.map((m) => dirName(m) || m).join(', ')}` }) : null,
    el('div', { class: 'row' }, el('button', { type: 'button', class: 'btn', text: 'Call', title: `Prepare a DSC call to ${d.name}`, onclick: () => { setCallType(k.kind === 'Group' ? 'group' : 'individual'); $('#call-to').value = d.mmsi; $('#call-form').scrollIntoView({ behavior: 'smooth' }); } }),
      el('button', { type: 'button', class: 'btn', text: 'Remove', title: `Remove ${d.name} from the directory`, onclick: () => { dir = dir.filter((x) => x !== d); store.set('mm-dir', dir); renderDir(); } }))); }) : [el('li', { class: 'muted', text: 'Add the ships, coast stations and groups you call often.' })]));
}
$('#dir-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const name = $('#dir-name').value.trim(), mmsi = $('#dir-mmsi').value.replace(/\s/g, '');
  const members = $('#dir-members').value.split(/[,\s]+/).filter((m) => /^\d{9}$/.test(m));
  if (!name || !/^\d{9}$/.test(mmsi)) { toast('Enter a name and a 9-digit MMSI'); return; }
  dir = [...dir.filter((d) => d.mmsi !== mmsi), { name, mmsi, members }].sort((a, b) => a.name.localeCompare(b.name));
  store.set('mm-dir', dir); renderDir(); e.target.reset(); toast(`${name} saved`);
});
renderCalls(); renderDir();

// ---------------------------------------------------------------- start
const RANGES = [3, 6, 12, 24, 48, 96];
$('#ranges').replaceChildren(...RANGES.map((r) => el('button', { type: 'button', class: r === S.range ? 'on' : '', text: `${r}`, title: `${r} nautical miles`, onclick: (e) => { S.range = r; save(); radar.setRange(r); for (const b of $('#ranges').children) b.classList.toggle('on', b === e.currentTarget); } })));
radar = new Radar($('#radar'), { onPick: (s) => pick(s?.mmsi ?? null) });
radar.setRange(S.range); radar.setStation(station());
applyFace(); stationLine(); fillForms(); renderRx(); connectRx();
function loadAll() { loadShips(); loadAlerts(); loadWx(); loadMsi(); }
loadAll();
loadPictures(); setInterval(loadPictures, 60e3);
setInterval(loadShips, 10e3); setInterval(loadAlerts, 15e3); setInterval(loadWx, 10 * 60e3); setInterval(loadMsi, 30 * 60e3);
setInterval(() => { if (S.demo) refreshTargets(); renderAlerts(); }, 5e3);
showTab(['radar', 'map', 'alerts', 'mmsi', 'wx', 'rx', 'settings'].includes(location.hash.slice(1)) ? location.hash.slice(1) : station() ? 'radar' : 'settings');
