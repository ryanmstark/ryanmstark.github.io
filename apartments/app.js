// Apartment Summary page: renders apartments/listings.json.
// The JSON is fetched fresh on every load (no cache), and a GitHub Action
// re-checks each posting link on a schedule and marks removed ones.

const DAY = 24 * 60 * 60 * 1000;

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = n => '$' + esc(Number(n).toLocaleString('en-US'));
const safeUrl = u => /^https?:\/\//i.test(u || '') ? esc(u) : '#';

// Notes may contain a little formatting. Keep only <b>, <i>, <span class="flag">
// and http(s) links; everything else becomes plain text.
function cleanHtml(html) {
  const doc = new DOMParser().parseFromString(String(html ?? ''), 'text/html');
  const walk = node => [...node.childNodes].map(n => {
    if (n.nodeType === Node.TEXT_NODE) return esc(n.textContent);
    if (n.nodeType !== Node.ELEMENT_NODE || /^(SCRIPT|STYLE)$/.test(n.tagName)) return '';
    const inner = walk(n);
    if (n.tagName === 'B' || n.tagName === 'I') return `<${n.tagName.toLowerCase()}>${inner}</${n.tagName.toLowerCase()}>`;
    if (n.tagName === 'SPAN' && n.className === 'flag') return `<span class="flag">${inner}</span>`;
    if (n.tagName === 'A') return `<a href="${safeUrl(n.getAttribute('href'))}" target="_blank" rel="noopener">${inner}</a>`;
    return inner;
  }).join('');
  return walk(doc.body);
}

// Date-only strings ("2026-10-31") are treated as noon Pacific that day.
function parseDate(d) {
  if (!d) return null;
  const t = new Date(d.length === 10 ? d + 'T12:00:00-08:00' : d);
  return isNaN(t) ? null : t;
}

function sortKey(l) {
  const t = parseDate(l.posted) || parseDate(l.updated);
  return t ? t.getTime() : 0;
}

function isNew(l) {
  if (!l.posted || l.posted_approx || l.posted.length === 10) return false;
  const t = parseDate(l.posted);
  return t && (Date.now() - t.getTime()) < DAY && t.getTime() <= Date.now() + 60000;
}

function ago(t) {
  const ms = Date.now() - t.getTime();
  const h = Math.round(ms / 3600000);
  if (h < 1) return 'just now';
  if (h < 24) return `${h} hr${h === 1 ? '' : 's'} ago`;
  const d = Math.round(ms / DAY);
  return `${d} day${d === 1 ? '' : 's'} ago`;
}

const short = t => t.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/Los_Angeles' });

function dateLine(l) {
  const p = parseDate(l.posted), u = parseDate(l.updated);
  if (p) return `<b>Posted ${l.posted_approx ? '~' : ''}${short(p)}</b> (${ago(p)})${u && u > p ? ` · updated ${short(u)}` : ''}`;
  if (u) return `Post date not shown · <b>updated ${short(u)}</b> (${ago(u)})`;
  return 'Post date not shown';
}

const MARKS = { yes: ['✓', 'good'], maybe: ['?', 'to check'], no: ['✕', 'against'] };

function card(l, i) {
  const tags = l.tags.map(([t, k]) => `<li class="${esc(k)}"><span aria-label="${MARKS[k]?.[1] ?? ''}">${MARKS[k]?.[0] ?? '·'}</span><span>${esc(t)}</span></li>`).join('');
  const checks = Object.entries(MARKS).map(([k, [mark, word]]) => {
    const n = l.tags.filter(t => t[1] === k).length;
    return n ? `<span class="${k}">${mark} ${n} ${word}</span>` : '';
  }).join('');
  const notes = l.notes.map(n => `<p>${cleanHtml(n)}</p>`).join('');
  const url = safeUrl(l.url);
  // "140 Dolores St #105 (1BR with large patio)" becomes a title and a line under it.
  const [, name, about] = l.name.match(/^(.*?)\s*\((.*)\)$/) || [null, l.name, ''];
  return `
    <article class="tile card">
      ${isNew(l) ? '<span class="new-chip">New in the last 24 hours</span>' : ''}
      <h3>${esc(name)}</h3>
      ${about ? `<p class="about">${esc(about)}</p>` : ''}
      <p class="hood">${esc(l.hood)}</p>
      <p class="price">${fmt(l.rent)}/mo</p>
      <p class="allin">${esc(l.allin)}</p>
      <p class="date">${dateLine(l)}</p>
      <p class="checks">${checks}<span>Scam check: ${esc(l.scam[0].toLowerCase())}</span></p>
      <details class="more" data-map="${i}">
        <summary>Map, notes and scam check</summary>
        <div class="mini-map" id="map-${i}" role="img" aria-label="Map of ${esc(name)}"></div>
        ${l.approx ? '<p class="hood">The pin is approximate: exact address not confirmed.</p>' : ''}
        <ul class="tags">${tags}</ul>
        ${notes}
        <p class="scam"><b>Scam check: ${esc(l.scam[0])}.</b> ${esc(l.scam[1])}</p>
        <p class="hood">${esc(l.who)}</p>
      </details>
      <a class="btn" href="${url}" target="_blank" rel="noopener" aria-label="Open on ${esc(l.src)} ↗ ${esc(name)}">Open on ${esc(l.src)} ↗</a>
    </article>`;
}

const stamp = t => t.toLocaleString('en-US', {
  weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  timeZone: 'America/Los_Angeles', timeZoneName: 'short'
});

// "Page updated" banner. search_at is written only by the listing search;
// checked_at is also bumped by the 3-hourly link-check Action, so it's shown separately.
function updatedBanner(data) {
  const el = document.getElementById('updated');
  const s = parseDate(data.search_at) || parseDate(data.asof);
  const c = parseDate(data.checked_at);
  if (!s) { el.innerHTML = '<b>Page updated: unknown</b>'; return; }
  const hrs = (Date.now() - s.getTime()) / 3600000;
  el.className = 'updated' + (hrs > 48 ? ' old' : hrs > 26 ? ' stale' : '');
  const status = hrs > 26 ? ' · the daily search may have missed a run' : '';
  el.innerHTML = `<b>Page updated ${esc(stamp(s))}</b><span>(${ago(s)}${status})</span>` +
    (c ? `<span class="sub2">Posting links last checked ${ago(c)}</span>` : '');
}

function render(data) {
  const live = x => x.status !== 'removed' && x.status !== 'excluded';
  const unique = data.unique.filter(live).sort((a, b) => sortKey(b) - sortKey(a));
  const complexes = data.complexes.filter(live).sort((a, b) => sortKey(b) - sortKey(a));

  updatedBanner(data);
  document.getElementById('count-unique').textContent = unique.length;
  document.getElementById('count-complexes').textContent = complexes.length;

  document.getElementById('unique').innerHTML = unique.length
    ? unique.map(card).join('')
    : '<p class="section-note">No active listings right now.</p>';

  let n = 0;
  complexes.forEach(c => { c.num = c.lat != null ? ++n : null; });
  document.getElementById('complexes').innerHTML = complexes.map(c => {
    const p = parseDate(c.posted);
    return `
      <tr>
        <td class="num">${c.num ?? '–'}</td>
        <td class="name"><a href="${safeUrl(c.url)}" target="_blank" rel="noopener"><b>${esc(c.name)}</b> ↗</a>${isNew(c) ? '<span class="new-chip">New</span>' : ''}</td>
        <td>${esc(c.addr)}</td>
        <td data-label="Area">${esc(c.area)}</td>
        <td data-label="Posted">${p ? `${short(p)} <small>${ago(p)}</small>` : 'not shown'}</td>
        <td data-label="1BR price">${esc(c.price)}</td>
        <td data-label="Parking">${esc(c.parking)}</td>
        <td class="stands-out"><details><summary>What stands out</summary>${cleanHtml(c.notes)}</details></td>
        <td data-label="Seen">${esc(c.seen)}</td>
      </tr>`;
  }).join('');

  drawMaps(unique, complexes);
}

function drawMaps(unique, complexes) {
  if (!window.L) {
    document.querySelectorAll('.mini-map, #complex-map').forEach(el => el.style.display = 'none');
    return;
  }
  const tiles = () => L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors', maxZoom: 19
  });
  const pin = (label, cls) => L.divIcon({ className: 'pin ' + (cls || ''), html: label, iconSize: null, iconAnchor: cls === 'dot' ? [9, 9] : [14, 14] });

  // A card's map is drawn the first time the card is opened.
  document.querySelectorAll('details[data-map]').forEach(d => d.addEventListener('toggle', () => {
    const l = unique[d.dataset.map];
    const m = L.map('map-' + d.dataset.map, {
      zoomControl: false, attributionControl: false, scrollWheelZoom: false, dragging: false,
      doubleClickZoom: false, boxZoom: false, keyboard: false, touchZoom: false
    }).setView([l.lat, l.lng], 15);
    tiles().addTo(m);
    L.marker([l.lat, l.lng], { icon: pin('', 'dot'), interactive: false, keyboard: false }).addTo(m);
  }, { once: true }));

  const pts = complexes.filter(c => c.lat != null);
  if (!pts.length) return;
  const big = L.map('complex-map', { scrollWheelZoom: false });
  pts.forEach(c => {
    L.marker([c.lat, c.lng], { icon: pin(c.num), title: c.name, alt: `${c.num}, ${c.name}` })
      .bindPopup(`<b>${esc(c.name)}</b><br>${esc(c.addr)}<br>${esc(c.price)}<br><a href="${safeUrl(c.url)}" target="_blank" rel="noopener">Open posting ↗</a>`)
      .addTo(big);
  });
  // The map pictures load when the map comes near the screen.
  new IntersectionObserver((seen, o) => {
    if (seen.some(e => e.isIntersecting)) { o.disconnect(); tiles().addTo(big); }
  }, { rootMargin: '600px' }).observe(document.getElementById('complex-map'));
  big.fitBounds(L.latLngBounds(pts.map(c => [c.lat, c.lng])), { padding: [24, 24] });
}

fetch('listings.json?t=' + Date.now(), { cache: 'no-store' })
  .then(r => { if (!r.ok) throw new Error(r.status); return r.json(); })
  .then(render)
  .catch(() => {
    document.getElementById('updated').innerHTML = '<b>Couldn\'t load the listings</b>';
    document.getElementById('updated').className = 'updated old';
    document.getElementById('unique').innerHTML = '<div class="state" role="alert"><p>Check your connection.</p><button class="btn" onclick="location.reload()">Try again</button></div>';
  });
