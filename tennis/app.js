'use strict';
// Live scores, draws and rankings come straight from ESPN's public feed. Past
// results are the files in data/, built by _scripts/tennis/build_history.py.
//
// Addresses: #m, #w                       today's scores
//            #m/rankings                  the tour's rankings
//            #m/189-2026[/bracket|/points] one tournament
//            ...?p=2375                    a player's sheet on top of either

const API = 'https://site.web.api.espn.com/apis/site/v2/sports/tennis';
const LEAGUE = { m: 'atp', w: 'wta' };
const SLUG = { m: 'mens-singles', w: 'womens-singles' };
const DAY = 864e5;
const LIVE_POLL = 5000;   // ESPN refreshes its feed about every 10 seconds
const IDLE_POLL = 60000;
const LEVELS = {          // biggest first; this is the order on the page
  slam: 'Grand Slam', finals: 'Tour Finals', 1000: '1000', 500: '500', 250: '250', 125: '125', none: 'No points',
};
const LEVEL_ORDER = ['slam', 'finals', '1000', '500', '250', '125', 'none'];

// Points for losing in each round: [champion, final, semi, quarter, R16, R32, R64, R128].
// `big` is the 96-draw 1000 or 48-draw 500/250. `q` is the bonus for coming through qualifying.
const POINTS = {
  m: {
    slam: { p: [2000, 1300, 800, 400, 200, 100, 50, 10], q: 30 },
    1000: { p: [1000, 650, 400, 200, 100, 50, 10], q: 30, big: { p: [1000, 650, 400, 200, 100, 50, 30, 10], q: 20 } },
    500: { p: [500, 330, 200, 100, 50, 0], q: 25, big: { p: [500, 330, 200, 100, 50, 25, 0], q: 16 } },
    250: { p: [250, 165, 100, 50, 25, 0], q: 13, big: { p: [250, 165, 100, 50, 25, 13, 0], q: 8 } },
  },
  w: {
    slam: { p: [2000, 1300, 780, 430, 240, 130, 70, 10], q: 40 },
    1000: { p: [1000, 650, 390, 215, 120, 65, 10], q: 30, big: { p: [1000, 650, 390, 215, 120, 65, 35, 10], q: 30 } },
    500: { p: [500, 325, 195, 108, 60, 1], q: 25, big: { p: [500, 325, 195, 108, 60, 32, 1], q: 25 } },
    250: { p: [250, 163, 98, 54, 30, 1], q: 18 },
    125: { p: [125, 81, 49, 27, 15, 1], q: 6 },
  },
};
const FINALS_WIN = { 15: 200, 6: 400, 7: 500 }; // round robin, semifinal, final

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const store = {
  get(key, fallback) { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } },
  set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode */ } },
};

const state = {
  tour: 'm', event: null, tab: 'scores', rankings: false, player: null,
  today: { m: null, w: null },   // events on now
  soon: { m: null, w: null },    // events in the next four weeks
  opened: {},                    // events opened by address, by "m/189-2026"
  ranks: {},
  favs: store.get('tennis-favorites', []),
  expanded: new Set(), round: {}, // the round picked by hand, by "m/189-2026"
  sort: 'rank', who: 'all',
  loadedAt: 0, failed: false, demo: null,
};

/* ---------- Loading ---------- */

const files = new Map(); // address -> promise, for things that don't change during a visit
function once(url) {
  if (!files.has(url)) {
    files.set(url, getJson(url).catch((err) => { files.delete(url); throw err; }));
  }
  return files.get(url);
}
async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} from ${url}`);
  return res.json();
}
let index = null;
const history_ = (tid) => (extraEvents.some((e) => e.tid === tid) ? Promise.resolve({ y: {}, p: {} }) : once(`data/t/${tid}.json?v=${index.built}`).catch(() => ({ y: {}, p: {} })));

const ymd = (t) => new Date(t).toISOString().slice(0, 10).replaceAll('-', '');
const board = (tour, from, to) => getJson(`${API}/${LEAGUE[tour]}/scoreboard?dates=${ymd(from)}-${ymd(to)}&limit=500`)
  .then((d) => (d.events || []).map((e) => readEvent(e, tour)).filter((e) => e.matches.length));

function levelOf(tour, tid, year) {
  if (tour === 'w' && tid === '1055' && year < 2027) return '125'; // Manila moved up in 2027
  return index.levels[tour][tid] || (tour === 'm' ? '250' : '125');
}

function readEvent(e, tour) {
  const [tid, year] = e.id.split('-');
  const group = (e.groupings || []).find((g) => g.grouping.slug === SLUG[tour]);
  return {
    id: e.id, tid, year: +year, tour, name: e.name, venue: e.venue?.displayName || '',
    start: +new Date(e.date), end: +new Date(e.endDate), level: levelOf(tour, tid, +year),
    matches: (group?.competitions || []).filter((c) => c.round && c.competitors?.length === 2).map(readMatch),
  };
}

function readMatch(c) {
  const type = c.status.type;
  const sides = [...c.competitors].sort((a, b) => (a.order || 0) - (b.order || 0));
  return {
    id: c.id, r: +c.round.id, t: +new Date(c.date), timed: c.timeValid !== false,
    st: type.state === 'in' || type.state === 'post' ? type.state : 'pre',
    how: { STATUS_RETIRED: 'Retired', STATUS_WALKOVER: 'Walkover', STATUS_CANCELED: 'Canceled', STATUS_POSTPONED: 'Postponed',
      STATUS_SUSPENDED: 'Suspended', STATUS_RAIN_DELAY: 'Rain delay', STATUS_DELAYED: 'Delayed' }[type.name] || '',
    court: c.venue?.court || '',
    p: sides.map((s) => ({
      id: +s.id > 0 ? String(s.id) : null,
      n: s.athlete?.displayName || 'TBD',
      c: (/\/500\/([a-z]+)\.png/.exec(s.athlete?.flag?.href) || [])[1] || '',
      seed: s.curatedRank?.current || null,
      win: !!s.winner, srv: s.possession === true, pt: null,
      sets: (s.linescores || []).map((l) => ({ g: l.value ?? 0, tb: l.tiebreak, w: !!l.winner })),
    })),
  };
}

// The same shape from a file in data/t/.
function pastEvent(file, tid, year, tour) {
  const y = file.y[year];
  if (!y?.[tour]) return null;
  return {
    id: `${tid}-${year}`, tid, year: +year, tour, name: y.n, venue: '', level: levelOf(tour, tid, +year),
    start: +new Date(y.s), end: +new Date(y.e), qualified: y[tour].q.map(String),
    matches: y[tour].m.map(([r, a, b, w, text, how, date], i) => {
      const sets = text.split(' ').filter(Boolean).map((s) => /^(\d+)-(\d+)(?:\((\d+)\))?$/.exec(s)).filter(Boolean);
      return {
        id: `p${i}`, r, t: +new Date(`${date}T12:00:00`), timed: false, st: 'post', court: '',
        how: { r: 'Retired', w: 'Walkover' }[how] || '',
        p: [a, b].map((id, side) => ({
          id: String(id), n: file.p[id]?.[0] || 'Unknown', c: file.p[id]?.[1] || '', seed: null, win: w === side + 1,
          sets: sets.map((s) => {
            const mine = +s[1 + side]; const theirs = +s[2 - side];
            return { g: mine, w: mine > theirs, tb: s[3] !== undefined && mine < theirs ? +s[3] : undefined };
          }),
        })),
      };
    }),
  };
}

async function loadRanks(tour) {
  if (state.ranks[tour]) return state.ranks[tour];
  const list = (await once(`${API}/${LEAGUE[tour]}/rankings`)).rankings?.[0] || { ranks: [] };
  state.ranks[tour] = {
    updated: (list.update || '').slice(0, 10),
    rows: list.ranks.map((r) => ({
      id: String(r.athlete.id), n: r.athlete.displayName, rank: r.current, was: r.previous, pts: r.points,
      c: (/\/500\/([a-z]+)\.png/.exec(r.athlete.flag) || [])[1] || '',
    })),
  };
  return state.ranks[tour];
}
const rankOf = (tour, id) => state.ranks[tour]?.rows.find((r) => r.id === id)?.rank;

/* ---------- Tournament maths ---------- */

const real = (m) => m.p.some((p) => p.id) || Boolean(m.from);
const isDraw = (m) => m.r <= 7;      // the rest is qualifying and round robin
const lastNumbered = (e) => Math.max(1, ...e.matches.filter((m) => m.r < 5).map((m) => m.r));
// How many players are left when a round starts: 2 for the final, 4 for the semis...
const sizeOf = (e, r) => ({ 7: 2, 6: 4, 5: 8 }[r] || 16 * 2 ** (lastNumbered(e) - r));

function roundName(e, r, short) {
  if (r === THIRD) return short ? '3rd' : 'Third-place match';
  if (r === 15) return short ? 'RR' : 'Round robin';
  if (r === 14) return short ? 'Q last' : 'Last qualifying round';
  if (r > 7) return short ? `Q${r - 10}` : `Qualifying round ${r - 10}`;
  if (r === 7) return short ? 'F' : 'Final';
  if (r === 6) return short ? 'SF' : 'Semifinal';
  if (r === 5) return short ? 'QF' : 'Quarterfinal';
  const n = sizeOf(e, r);
  return short ? `R${n}` : `Round of ${n}`;
}

const matchesOf = (e, id) => e.matches.filter((m) => m.how !== 'Canceled' && m.p.some((p) => p.id === id))
  .sort((a, b) => order(a.r) - order(b.r) || a.t - b.t);
// Qualifying and round robin come before round 1, the third-place match just before the final.
const order = (r) => (r === THIRD ? 6.5 : r > 7 ? r - 20 : r);

// Points a player is guaranteed at this tournament so far. null: not in the main draw.
function earned(e, id) {
  const all = matchesOf(e, id);
  if (e.level === 'none') return null;
  if (e.level === 'finals') {
    if (!all.length) return null;
    return all.reduce((sum, m) => sum + (m.st === 'post' && m.p.find((p) => p.id === id).win ? FINALS_WIN[m.r] || 0 : 0), 0);
  }
  const main = all.filter(isDraw);
  if (!main.length) return null;
  const table = POINTS[e.tour][e.level];
  const { p, q } = table.big && sizeOf(e, 1) === 2 ** (table.big.p.length - 1) ? table.big : table;
  const last = main.at(-1);
  const won = last.st === 'post' && last.p.find((s) => s.id === id).win;
  let place = Math.log2(sizeOf(e, last.r));
  if (won) place -= 1;
  // After a first-round bye, losing the first match still pays first-round points.
  else if (main.length === 1 && last.r === 2) place += 1;
  const through = e.qualified ? e.qualified.includes(id)
    : all.some((m) => m.r === 14 && m.st === 'post' && m.p.find((s) => s.id === id).win);
  return (p[place] ?? p.at(-1)) + (through ? q : 0);
}

const alive = (e, id) => {
  const last = matchesOf(e, id).filter((m) => m.r <= 7 || m.r === 15).at(-1);
  if (!last || eventDone(e)) return false;
  return last.r === 15 || last.st !== 'post' || last.p.find((p) => p.id === id).win;
};
const eventDone = (e) => e.matches.some((m) => m.r === 7 && m.st === 'post');
const champion = (e) => e.matches.find((m) => m.r === 7 && m.st === 'post')?.p.find((p) => p.win);

function pointsTable(e, ranks, last) {
  const iso = (t) => new Date(t).toISOString().slice(0, 10);
  // Rankings come out on Mondays: they already hold this event's points once it is over,
  // and last year's drop off 52 weeks after they were added.
  const counted = !state.demo && eventDone(e) && ranks.updated >= iso(e.end);
  const dropped = Boolean(last) && !state.demo && ranks.updated >= iso(last.end + 364 * DAY);
  const rows = new Map(ranks.rows.map((r) => [r.id, { ...r, def: 0, won: null }]));
  const row = (id, n, c) => rows.get(id) || rows.set(id, { id, n, c, rank: null, pts: null, def: 0, won: null }).get(id);
  const field = new Set();
  for (const m of e.matches.filter((m) => m.r <= 7 || m.r === 15)) {
    for (const p of m.p) if (p.id) { field.add(p.id); row(p.id, p.n, p.c); }
  }
  const before = new Set();
  for (const m of last?.matches || []) for (const p of m.p) { before.add(p.id); row(p.id, p.n, p.c); }
  for (const r of rows.values()) {
    if (field.has(r.id)) r.won = earned(e, r.id);
    if (before.has(r.id)) r.def = earned(last, r.id) || 0;
    r.next = r.pts === null ? null : r.pts - (dropped ? 0 : r.def) + (counted ? 0 : r.won || 0);
    r.alive = field.has(r.id) && alive(e, r.id);
    r.absent = !field.has(r.id);
  }
  const ranked = [...rows.values()].filter((r) => r.next !== null).sort((a, b) => b.next - a.next || a.rank - b.rank);
  ranked.forEach((r, i) => { r.nextRank = i + 1; });
  return { counted, dropped, rows: [...rows.values()].filter((r) => field.has(r.id) || (r.def && !counted)) };
}

/* ---------- Favorites ---------- */

const isFav = (id) => id !== null && state.favs.some((f) => f.id === id);
function toggleFav(p, tour) {
  state.favs = isFav(p.id) ? state.favs.filter((f) => f.id !== p.id) : [...state.favs, { id: p.id, n: p.n, c: p.c, g: tour }];
  store.set('tennis-favorites', state.favs);
}

/* ---------- Pieces of the page ---------- */

const flag = (c) => (/^[a-z]+$/.test(c || '')
  ? `<img class="flag" alt="${esc(c.toUpperCase())}" loading="lazy" src="https://a.espncdn.com/combiner/i?img=/i/teamlogos/countries/500/${c}.png&amp;w=40&amp;h=40">` : '<span class="flag"></span>');
// ESPN writes Chinese names family name first.
const parts = (n, c) => { const [first, ...rest] = n.split(' '); return c === 'chn' ? [rest.join(' '), first] : [first, rest.join(' ')]; };
const shortName = (n, c) => { const [given, family] = parts(n, c); return given && family ? `${given[0]}. ${family}` : n; };
const lastName = (n, c) => parts(n, c)[1] || n;

const clock = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();
const dayName = (t) => {
  if (sameDay(t, Date.now())) return 'Today';
  if (sameDay(t, Date.now() + DAY)) return 'Tomorrow';
  if (sameDay(t, Date.now() - DAY)) return 'Yesterday';
  return new Date(t).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
};
const dateRange = (a, b) => {
  const f = (t, o) => new Date(t).toLocaleDateString([], { timeZone: 'UTC', ...o });
  // An event's end is stored as just past midnight after its last day.
  return `${f(a, { month: 'short', day: 'numeric' })} – ${f(b - DAY / 2, { month: 'short', day: 'numeric' })}`;
};

const seen = new Map(); // last value shown per score cell, so changes can flash
function cell(key, value) {
  const changed = seen.has(key) && seen.get(key) !== value;
  seen.set(key, value);
  return changed ? ' flash' : '';
}

function side(m, i, name) {
  const p = m.p[i]; const other = m.p[1 - i];
  const done = m.st === 'post' && (p.win || other.win);
  const sets = p.sets.map((s, n) => {
    const live = m.st === 'in' && n === p.sets.length - 1;
    const tb = s.tb !== undefined && (live || !s.w) ? `<sup>${esc(s.tb)}</sup>` : '';
    return `<span class="set${s.w ? ' w' : ''}${live ? cell(`${m.id}.${i}.${n}`, s.g) : ''}">${esc(s.g)}${tb}</span>`;
  }).join('');
  const who = `${flag(p.c)}<span>${esc(name(p.n, p.c))}</span>${p.seed ? `<small class="seed">${esc(p.seed)}</small>` : ''}`;
  return `<div class="side${done ? (p.win ? ' won' : ' lost') : ''}${isFav(p.id) ? ' fav' : ''}">
    ${p.id ? `<button class="who" data-player="${esc(p.id)}" data-key="${esc(m.id)}-${i}">${who}</button>` : '<span class="who"><span class="muted">To be decided</span></span>'}
    ${p.srv && m.st === 'in' ? '<span class="serve" role="img" aria-label="Serving"></span>' : ''}${sets}
    ${m.st === 'in' && p.pt !== null ? `<span class="pt${cell(`${m.id}.${i}.pt`, p.pt)}">${esc(p.pt)}</span>` : ''}</div>`;
}

function matchCard(e, m, showEvent) {
  let right = [m.how || (m.st === 'post' ? 'Final' : ''), m.st === 'post' && !sameDay(m.t, Date.now()) && dayName(m.t)].filter(Boolean).join(' · ');
  if (m.st === 'pre' && !m.how) right = m.timed ? `${sameDay(m.t, Date.now()) ? '' : `${dayName(m.t)}, `}${clock(m.t)}` : `${dayName(m.t)}, time TBD`;
  if (m.st === 'in') right = `<b>${esc(m.how || `Set ${Math.max(1, m.p[0].sets.length)}`)}</b>`; else right = esc(right);
  const left = (showEvent ? [e.name, roundName(e, m.r)] : [m.court || roundName(e, m.r)]).filter(Boolean).join(' · ');
  return `<div class="match ${m.st}"><div class="info"><span>${esc(left)}</span><span>${right}</span></div>${side(m, 0, String)}${side(m, 1, String)}</div>`;
}

const cards = (list, showEvent) => `<div class="matches">${list.map(([e, m]) => matchCard(e, m, showEvent)).join('')}</div>`;
const badge = (level) => `<span class="level${level === 'slam' ? ' slam' : level === '1000' || level === 'finals' ? ' k' : ''}">${LEVELS[level]}</span>`;

// Favorites first, then the later round, then the earlier start.
const byWeight = (a, b) => b[1].p.some((p) => isFav(p.id)) - a[1].p.some((p) => isFav(p.id)) || order(b[1].r) - order(a[1].r) || a[1].t - b[1].t;

// "Today" runs a little past midnight both ways, because Melbourne's or Tokyo's day
// session crosses midnight in the Americas.
function todays(e) {
  const now = state.demo ? state.demo.now : Date.now();
  const list = e.matches.filter(real).map((m) => [e, m]);
  const is = (m, back, ahead) => sameDay(m.t, now) || (m.t > now - back && m.t < now + ahead);
  return {
    live: list.filter(([, m]) => m.st === 'in').sort(byWeight),
    next: list.filter(([, m]) => m.st === 'pre' && m.how !== 'Canceled' && is(m, 0, DAY)).sort((a, b) => a[1].t - b[1].t),
    done: list.filter(([, m]) => m.st === 'post' && is(m, DAY * 0.6, 0)).sort((a, b) => byWeight(a, b)),
  };
}

function groups(key, { live, next, done }, most) {
  const show = (id, title, list, cap, cls = '') => {
    if (!list.length) return '';
    const open = state.expanded.has(id);
    const shown = open ? list : list.slice(0, cap);
    return `<h3 class="${cls}">${title}</h3>${cards(shown)}${list.length > cap
      ? `<button class="more" data-expand="${esc(id)}">${open ? 'Show fewer' : `Show all ${list.length}`}</button>` : ''}`;
  };
  return show(`${key}.l`, 'Live', live, 99, 'live') + show(`${key}.n`, 'Up next', next, most) + show(`${key}.d`, 'Completed', done, most);
}

const link = (e, tab) => `#${e.tour}/${e.id}${tab ? `/${tab}` : ''}`;
const go = (hash, text, cls = 'pill') => `<button class="${cls}" data-go="${esc(hash)}">${text}</button>`;

function nowPlaying() {
  if (state.demo) return [state.demo.event];
  return [...(state.today[state.tour] || []), ...extrasNow(state.tour)].sort((a, b) => LEVEL_ORDER.indexOf(a.level) - LEVEL_ORDER.indexOf(b.level) || a.start - b.start);
}

function retryTile(title) {
  return `<section class="tile"><div class="head"><div><h2>${title}</h2>
    <p class="muted">ESPN isn’t answering.</p></div><button class="pill" data-retry>Try again</button></div></section>`;
}

function viewHome() {
  const events = nowPlaying();
  const tiles = [];
  const mine = state.favs.filter((f) => f.g === state.tour);
  const games = events.flatMap((e) => { const t = todays(e); return [...t.live, ...t.next, ...t.done]; })
    .filter(([, m]) => m.p.some((p) => isFav(p.id)));
  tiles.push(`<section class="tile"><div class="head"><div><h2>Your players</h2>
    ${mine.length ? '' : '<p class="muted">Pick favorites to pin their matches here and highlight them everywhere.</p>'}</div>
    <button class="pill" data-favs>${mine.length ? 'Edit' : 'Choose'}</button></div>
    ${games.length ? `<h3></h3>${cards(games, true)}` : ''}
    ${mine.length ? `<div class="links chips">${mine.map((f) => `<button class="pill" style="flex:none" data-player="${esc(f.id)}">${esc(lastName(f.n, f.c))}</button>`).join('')}</div>` : ''}
    ${mine.length && !games.length ? '<p class="muted" style="padding:10px 4px 4px">None of them play today.</p>' : ''}</section>`);

  let quiet = true;
  for (const e of events) {
    const t = todays(e);
    // Also keep a tournament on a rest day between rounds.
    const between = e.start < Date.now() && !eventDone(e) && e.end > Date.now() && e.matches.some(real);
    if (!t.live.length && !t.next.length && !t.done.length && !between) continue;
    quiet = false;
    tiles.push(`<section class="tile"><div class="head"><div><h2>${esc(e.name)}</h2><p class="muted">${esc(e.venue)}</p></div>${badge(e.level)}</div>
      <div class="links">${go(link(e, 'bracket'), 'Bracket')}${go(link(e, 'points'), 'Points')}${go(link(e), 'All matches')}</div>${viewRound(e, 6)}${credit(e)}</section>`);
  }
  if (state.demo) return tiles.join('');
  if (quiet && !state.today[state.tour] && state.failed) {
    tiles.push(retryTile('Couldn’t load today’s matches'));
  } else if (quiet) {
    tiles.push(`<section class="tile"><div class="head"><div><h2>${state.today[state.tour] ? 'No matches today' : 'Loading today’s matches…'}</h2>
      ${state.today[state.tour] ? '<p class="muted">Want to see how a busy day looks? Replay one from the US Open.</p>' : ''}</div>
      ${state.today[state.tour] ? '<button class="pill" data-demo>Sample day</button>' : ''}</div></section>`);
  }
  const row = (e, small) => `<li>${go(link(e), `<span>${esc(e.name)}<small>${small}</small></span>${badge(e.level)}`, 'row')}</li>`;
  const upcoming = (state.soon[state.tour] || []).filter((e) => e.start > Date.now())
    .sort((a, b) => a.start - b.start || LEVEL_ORDER.indexOf(a.level) - LEVEL_ORDER.indexOf(b.level));
  if (upcoming.length) {
    tiles.push(`<section class="tile"><div class="head"><div><h2>Coming up</h2></div></div><ul class="rows">${upcoming.slice(0, 8)
      .map((e) => row(e, esc([dateRange(e.start, e.end), e.venue].filter(Boolean).join(' · ')))).join('')}</ul></section>`);
  }
  const gone = extraEvents.filter((e) => Date.now() > e.end)
    .map((e) => ({ id: e.id, n: e.name, s: new Date(e.start).toISOString(), e: new Date(e.end).toISOString(), v: e.venue, g: [e.tour] }));
  const past = [...index.season, ...gone].sort((a, b) => b.s.localeCompare(a.s)).filter((s) => s.g.includes(state.tour) && +new Date(s.e) > Date.now() - 366 * DAY).map((s) => ({
    ...s, tour: state.tour, name: s.n, level: extraEvent(state.tour, s.id)?.level || levelOf(state.tour, s.id.split('-')[0], +s.id.split('-')[1]) }));
  const open = state.expanded.has('past');
  tiles.push(`<section class="tile"><div class="head"><div><h2>Past tournaments</h2><p class="muted">Open one for its bracket, results and points.</p></div></div>
    <ul class="rows">${(open ? past : past.filter((e) => LEVEL_ORDER.indexOf(e.level) < 3).slice(0, 6))
    .map((e) => row(e, esc(`${dateRange(+new Date(e.s), +new Date(e.e))}, ${e.s.slice(0, 4)} · ${e.v}`))).join('')}</ul>
    <button class="more" data-expand="past">${open ? 'Show fewer' : `Show all ${past.length} from the last year`}</button></section>`);
  return tiles.join('');
}

const homeSwitch = () => `<div class="switch small" role="group" aria-label="View">
  ${[['', 'Scores'], ['/rankings', 'Rankings']].map(([to, name]) => `<button data-go="#${state.tour}${to}" data-replace aria-pressed="${state.rankings === (to !== '')}">${name}</button>`).join('')}</div>`;

function viewRankings() {
  const ranks = state.ranks[state.tour];
  if (!ranks) {
    loadRanks(state.tour).then(render, (err) => { console.warn(err); if ($('ranks-note')) $('ranks-note').parentElement.outerHTML = retryTile('The rankings couldn’t be loaded'); });
    return '<section class="tile"><p class="muted" id="ranks-note">Loading rankings…</p></section>';
  }
  const favs = state.who === 'fav';
  const rows = ranks.rows.filter((r) => !favs || isFav(r.id));
  const move = (r) => {
    const d = (r.was || r.rank) - r.rank;
    return d ? `<span class="${d > 0 ? 'up' : 'down'}">${d > 0 ? '▲' : '▼'}${Math.abs(d)}</span>` : '<span class="muted">–</span>';
  };
  const updated = ranks.updated && new Date(`${ranks.updated}T12:00`).toLocaleDateString([], { month: 'long', day: 'numeric', year: 'numeric' });
  return `<div class="chips">${[['all', 'Top 150'], ['fav', 'Favorites']].map(([id, name]) => `<button class="pill" data-who="${id}" aria-pressed="${favs === (id === 'fav')}">${name}</button>`).join('')}</div>
    <section class="tile"><p class="muted" style="padding:0 4px 6px">${state.tour === 'm' ? 'ATP' : 'WTA'} singles rankings${updated ? `, updated ${esc(updated)}` : ''}.</p>
    <table class="ranks"><thead><tr><th>Player</th><th>Change</th><th>Points</th></tr></thead><tbody>${rows.map((r) => `<tr class="${isFav(r.id) ? 'fav' : ''}">
      <td><button class="who" data-player="${esc(r.id)}" data-key="r${esc(r.id)}"><small>${r.rank}</small>${flag(r.c)}<span>${esc(r.n)}</span></button></td>
      <td>${move(r)}</td><td>${Math.round(r.pts).toLocaleString('en-US')}</td></tr>`).join('')
      || '<tr><td colspan="3" style="max-width:none;text-align:left" class="muted">None of your favorites are in the top 150.</td></tr>'}</tbody></table></section>`;
}

function currentEvent() {
  if (!state.event) return null;
  if (state.demo?.event.id === state.event) return state.demo.event;
  return extraEvent(state.tour, state.event) || state.opened[`${state.tour}/${state.event}`]
    || [...(state.today[state.tour] || []), ...(state.soon[state.tour] || [])].find((e) => e.id === state.event) || null;
}

function viewEvent() {
  const e = currentEvent();
  if (!e) return state.failed ? retryTile('This tournament couldn’t be loaded') : '<section class="tile"><p class="muted">Loading…</p></section>';
  const tabs = [['scores', 'Matches'], ['bracket', 'Bracket'], ['points', 'Points']];
  const won = champion(e);
  return `<div class="head"><div><h2>${esc(e.name)} ${e.year}</h2><p class="muted">${esc([won ? `Won by ${won.n}` : state.demo ? 'Fourth round' : dateRange(e.start, e.end), e.venue].filter(Boolean).join(' · '))}</p></div>${badge(e.level)}</div>
    <div class="switch small" role="group" aria-label="View">${tabs.map(([id, name]) => `<button data-go="${esc(link(e, id === 'scores' ? '' : id))}" data-replace aria-pressed="${state.tab === id}">${name}</button>`).join('')}</div>
    ${{ scores: (x) => `<section class="tile">${viewRound(x, 16)}</section>`, bracket: viewBracket, points: viewPoints }[state.tab](e)}${credit(e)}`;
}

// The round being played: the one with the most live matches, else the one with the next
// match to start, else the last one finished.
function roundNow(e) {
  const known = e.matches.filter((m) => real(m) && m.how !== 'Canceled');
  const live = known.filter((m) => m.st === 'in').map((m) => m.r);
  if (live.length) return live.sort((a, b) => live.filter((r) => r === b).length - live.filter((r) => r === a).length || order(b) - order(a))[0];
  const next = known.filter((m) => m.st === 'pre').sort((a, b) => a.t - b.t)[0];
  return (next || known.sort((a, b) => order(b.r) - order(a.r))[0])?.r;
}

function viewRound(e, cap) {
  const rounds = [...new Set(e.matches.filter(real).map((m) => m.r))].sort((a, b) => order(a) - order(b));
  if (!rounds.length) return '<p class="muted" style="padding:10px 4px 4px">The draw isn’t out yet. Matches appear here once ESPN has it.</p>';
  const key = `${e.tour}/${e.id}`;
  const now = roundNow(e);
  const r = rounds.includes(state.round[key]) ? state.round[key] : now;
  if (r === now) delete state.round[key]; // follow the tournament again from here
  const at = rounds.indexOf(r);
  const step = (i, label, arrow) => (rounds[i] === undefined ? `<button class="step" disabled aria-label="${label}">${arrow}</button>`
    : `<button class="step" data-round="${esc(key)}|${rounds[i]}" data-key="${esc(key)}${arrow}" aria-label="${label}: ${roundName(e, rounds[i])}">${arrow}</button>`);
  const list = e.matches.filter((m) => m.r === r && real(m)).map((m) => [e, m]);
  const fav = ([, m]) => m.p.some((p) => isFav(p.id));
  const by = (dir) => (a, b) => fav(b) - fav(a) || dir * (a[1].t - b[1].t);
  const all = e.matches.filter((m) => m.r === r && m.how !== 'Canceled'); // with the ones still waiting for players
  const done = all.filter((m) => m.st === 'post').length;
  return `<div class="stepper">${step(at - 1, 'Previous round', '‹')}<div aria-live="polite"><strong>${roundName(e, r)}${r === 5 || r === 6 ? 's' : ''}</strong>
      <small>${done < all.length ? `${done} of ${all.length} finished` : 'Finished'}</small></div>${step(at + 1, 'Next round', '›')}</div>
    ${groups(`${key}.${r}`, {
    live: list.filter(([, m]) => m.st === 'in').sort(by(1)),
    next: list.filter(([, m]) => m.st === 'pre').sort(by(1)),
    done: list.filter(([, m]) => m.st === 'post').sort(by(-1)),
  }, cap)}`;
}

/* ---------- Bracket ---------- */

const W = 228, H = 60, GAP_X = 44, GAP_Y = 14, TOP = 40;
const view = { key: '', from: 0, x: 0, y: 0, k: 1 }; // what part of the bracket is on screen

// ESPN lists matches without their place in the draw. Each later match names its players, top
// one first, so the draw is rebuilt from the final backwards. A match whose winner isn't in the
// next round yet can't be placed for certain: it takes a free spot and gets a dashed line.
function layOut(e) {
  const rounds = [...new Set(e.matches.filter(isDraw).map((m) => m.r))].sort((a, b) => a - b);
  const byRound = rounds.map((r) => e.matches.filter((m) => m.r === r && real(m) && m.how !== 'Canceled'));
  const n = rounds.length;
  // A few matches come labelled one round too late; their winner then shows up twice in it.
  for (let k = n - 1; k > 0; k--) {
    const room = 2 ** (n - 1 - k);
    for (const m of [...byRound[k]].sort((a, b) => a.t - b.t)) {
      const w = m.p.find((p) => p.win)?.id;
      if (byRound[k].length > room && w && byRound[k].some((o) => o !== m && o.t > m.t && o.p.some((p) => p.id === w))) {
        byRound[k].splice(byRound[k].indexOf(m), 1); byRound[k - 1].push(m);
      }
    }
  }
  const slots = rounds.map((_, k) => Array(2 ** (n - 1 - k)).fill(null));
  const feeders = (m, k) => m.p.map((p, s) => (k && m.from?.[s] ? byRound[k - 1].find((f) => m.from[s] === `w ${f.id}`)
    : k && p.id ? byRound[k - 1].find((f) => f.p.some((q) => q.id === p.id)) : null));
  const fed = new Set(byRound.flatMap((list, k) => list.flatMap((m) => feeders(m, k))).filter(Boolean));
  const free = (k, i) => !slots[k][i] && (k === 0 || (free(k - 1, 2 * i) && free(k - 1, 2 * i + 1)));
  // A spot that leads to a player already named in the next round belongs to that player's bye.
  const taken = (k, i) => Boolean(slots[k + 1]?.[i >> 1]?.m.p[i % 2].id);
  const place = (m, k, i) => {
    if (!m || slots[k][i]) return;
    const kids = feeders(m, k);
    slots[k][i] = { m, bye: m.p.map((p, s) => k === 1 && p.id && !kids[s]) };
    kids.forEach((kid, s) => kid && place(kid, k - 1, 2 * i + s));
  };
  for (let k = n - 1; k >= 0; k--) {
    for (const m of byRound[k]) {
      if (fed.has(m)) continue;
      let i = slots[k].findIndex((_, j) => free(k, j) && !taken(k, j));
      if (i < 0) i = slots[k].findIndex((_, j) => free(k, j));
      if (i < 0) continue;
      place(m, k, i);
    }
  }
  return { rounds, slots };
}

function viewBracket(e) {
  const { rounds, slots } = layOut(e);
  if (!rounds.length || !slots.some((s) => s.some(Boolean))) return '<section class="tile"><p class="muted">The draw isn’t out yet. The bracket appears here once ESPN has it.</p></section>';
  if (view.key !== `${state.tour}/${e.id}`) {
    // Start at the round being played, or at the quarterfinals when it's all over.
    const now = slots.findIndex((s) => s.some((x) => x && x.m.st !== 'post') || !s.some(Boolean));
    Object.assign(view, { key: `${state.tour}/${e.id}`, from: Math.max(0, Math.min(now < 0 ? 99 : now, rounds.length - 3)), k: 0 });
  }
  const f = Math.min(view.from, rounds.length - 1);
  const mid = (k, i) => TOP + (i + 0.5) * 2 ** (k - f) * (H + GAP_Y);
  const left = (k) => (k - f) * (W + GAP_X);
  let nodes = ''; let lines = ''; let gold = ''; let guesses = '';
  for (let k = f; k < rounds.length; k++) {
    nodes += `<h3 style="left:${left(k)}px">${roundName(e, rounds[k], k >= rounds.length - 3 ? false : true).replace(/^R(\d+)$/, 'Round of $1')}</h3>`;
    slots[k].forEach((slot, i) => {
      const y = mid(k, i);
      const at = `left:${left(k)}px;top:${y - H / 2}px`;
      if (slot) nodes += `<div class="node ${slot.m.st}" style="${at}">${side(slot.m, 0, shortName)}${side(slot.m, 1, shortName)}</div>`;
      else if (k > f || !slots[k + 1]?.[i >> 1]?.bye[i % 2]) nodes += `<div class="node tbd" style="${at}"></div>`;
      if (k === f) return;
      for (const s of [0, 1]) {
        const from = slots[k - 1][2 * i + s];
        const p = slot?.m.p[s];
        if (!from && slot?.bye[s]) continue;
        const d = `M${left(k) - GAP_X} ${mid(k - 1, 2 * i + s)}h${GAP_X / 2}V${y + (s ? 15 : -15)}h${GAP_X / 2}`;
        const known = from && (slot?.m.from?.[s] === `w ${from.m.id}` || (p?.id && from.m.p.some((q) => q.id === p.id)));
        if (known && isFav(p.id)) gold += d;
        else if (known || !from) lines += d;
        else if (!p?.id) guesses += d; // which match leads here isn't known yet
      }
    });
  }
  const width = left(rounds.length) - GAP_X; const height = TOP + slots[f].length * (H + GAP_Y);
  const third = e.matches.filter((m) => m.r === THIRD).map((m) => [e, m]);
  const groupStage = e.matches.filter((m) => m.r === 15).map((m) => [e, m]);
  return `<div class="bracket"><div class="tools"><div class="chips" data-keep="rounds" role="group" aria-label="Start from">
      ${rounds.map((r, k) => `<button class="pill" data-from="${k}" aria-pressed="${k === f}">${roundName(e, r, true)}</button>`).join('')}</div>
      <div class="zoom"><button data-zoom="out" aria-label="Zoom out">−</button><button data-zoom="in" aria-label="Zoom in">+</button><button data-zoom="all" aria-label="Show the whole bracket">⤢</button></div></div>
    <div class="board" data-w="${width}" data-h="${height}"><div class="canvas" style="width:${width}px;height:${height}px"><svg width="${width}" height="${height}" aria-hidden="true"><path d="${lines}"/><path class="guess" d="${guesses}"/><path class="f" d="${gold}"/></svg>${nodes}</div></div>
    ${guesses ? '<p class="muted" style="padding:0 6px">Dashed lines are a guess. ESPN hasn’t said yet who those winners play next, so these matches may move.</p>' : ''}</div>
    ${groupStage.length ? `<section class="tile"><h2 style="padding:0 4px 10px">Round robin</h2>${cards(groupStage)}</section>` : ''}
    ${third.length ? `<section class="tile"><h2 style="padding:0 4px 10px">Third-place match</h2>${cards(third)}</section>` : ''}`;
}

const fitScale = (b) => Math.min(b.clientWidth / (+b.dataset.w + 24), b.clientHeight / (+b.dataset.h + 24), 1);
function applyView(b) {
  const w = b.dataset.w * view.k; const h = b.dataset.h * view.k;
  const clamp = (v, size, room) => (size + 24 <= room ? (room - size) / 2 : Math.min(12, Math.max(room - size - 12, v)));
  view.x = clamp(view.x, w, b.clientWidth); view.y = clamp(view.y, h, b.clientHeight);
  b.firstElementChild.style.transform = `translate(${view.x}px,${view.y}px) scale(${view.k})`;
  b.classList.toggle('far', view.k < 0.5);
  b.style.setProperty('--line', `${Math.min(14, Math.max(2, 1.2 / view.k))}px`); // stays visible zoomed out
}
function zoomTo(b, k, cx = b.clientWidth / 2, cy = b.clientHeight / 2) {
  const next = Math.min(1.6, Math.max(fitScale(b), k));
  view.x = cx - (cx - view.x) * next / view.k; view.y = cy - (cy - view.y) * next / view.k; view.k = next;
  applyView(b);
}

function wireBoard() {
  const b = document.querySelector('.board');
  if (!b) return;
  if (!view.k) Object.assign(view, { k: Math.max(fitScale(b), Math.min(1, b.clientWidth / (W * 1.65 + GAP_X))), x: 12, y: 12 });
  view.k = Math.max(view.k, fitScale(b));
  applyView(b);
  const fingers = new Map(); let moved = 0;
  const spot = (ev) => { const r = b.getBoundingClientRect(); return [ev.clientX - r.left, ev.clientY - r.top]; };
  b.onpointerdown = (ev) => { if (!fingers.size) moved = 0; fingers.set(ev.pointerId, spot(ev)); };
  b.onpointermove = (ev) => {
    const was = fingers.get(ev.pointerId);
    if (!was) return;
    const now = spot(ev);
    const other = [...fingers].find(([id]) => id !== ev.pointerId)?.[1];
    moved += Math.hypot(now[0] - was[0], now[1] - was[1]);
    // Capture only once it's a drag, so a tap still reaches the player's button.
    if (moved > 6 && !b.hasPointerCapture(ev.pointerId)) b.setPointerCapture(ev.pointerId);
    fingers.set(ev.pointerId, now);
    b.classList.add('drag');
    if (other) {
      const gap = (p) => Math.hypot(p[0] - other[0], p[1] - other[1]) || 1;
      view.x += (now[0] - was[0]) / 2; view.y += (now[1] - was[1]) / 2;
      zoomTo(b, view.k * gap(now) / gap(was), (now[0] + other[0]) / 2, (now[1] + other[1]) / 2);
    } else { view.x += now[0] - was[0]; view.y += now[1] - was[1]; applyView(b); }
  };
  b.onpointerup = b.onpointercancel = b.onpointerleave = (ev) => {
    if (ev.type === 'pointerleave' && b.hasPointerCapture(ev.pointerId)) return;
    fingers.delete(ev.pointerId); b.classList.remove('drag');
  };
  b.addEventListener('click', (ev) => {
    if (moved > 6) { ev.stopPropagation(); ev.preventDefault(); moved = 0; return; }
    if (view.k < 0.5) { ev.stopPropagation(); zoomTo(b, 1, ...spot(ev)); centerOn(b, ev); } // from the overview, a tap zooms in
  }, true);
  b.onwheel = (ev) => { ev.preventDefault(); zoomTo(b, view.k * Math.exp(-ev.deltaY * (ev.ctrlKey ? 0.01 : 0.0016)), ...spot(ev)); };
}
function centerOn(b, ev) {
  const r = b.getBoundingClientRect();
  view.x += r.width / 2 - (ev.clientX - r.left); view.y += r.height / 2 - (ev.clientY - r.top);
  applyView(b);
}

/* ---------- Points ---------- */

function viewPoints(e) {
  if (e.level === 'none') return '<section class="tile"><p class="muted">This event doesn’t award ranking points.</p></section>';
  const ranks = state.ranks[e.tour];
  if (!ranks || e.last === undefined) {
    loadPoints(e);
    return state.failed ? retryTile('The rankings couldn’t be loaded') : '<section class="tile"><p class="muted">Loading rankings…</p></section>';
  }
  const { rows, counted, dropped } = pointsTable(e, ranks, e.last);
  const anyone = rows.some((r) => !r.absent);
  const shown = rows.filter((r) => state.who === 'all' || (state.who === 'alive' ? r.alive : isFav(r.id)));
  const by = {
    rank: (r) => r.rank ?? 1e4, now: (r) => -(r.pts ?? -1), def: (r) => -r.def, won: (r) => -(r.won ?? -1), next: (r) => r.nextRank ?? 1e4,
  }[state.sort];
  shown.sort((a, b) => by(a) - by(b) || (a.rank ?? 1e4) - (b.rank ?? 1e4) || a.n.localeCompare(b.n));
  const th = (id, text) => `<th${state.sort === id ? ` aria-sort="${id === 'rank' || id === 'next' ? 'ascending' : 'descending'}"` : ''}><button data-sort="${id}">${text}</button></th>`;
  const num = (v) => (v === null ? '–' : Math.round(v).toLocaleString('en-US'));
  const move = (r) => {
    if (r.next === null) return '–';
    const d = r.rank - r.nextRank;
    return `${r.nextRank}${d ? ` <span class="${d > 0 ? 'up' : 'down'}">${d > 0 ? '▲' : '▼'}${Math.abs(d)}</span>` : ''}<small>${num(r.next)}</small>`;
  };
  const year = e.year - 1;
  const note = counted
    ? `This tournament is over and its points are already in the current rankings (${ranks.updated ? new Date(`${String(ranks.updated).slice(0, 10)}T12:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : 'latest'}).`
    : `Projection if the tournament ended now: current points, ${dropped ? '' : `minus ${year} points, `}plus points earned here. ${dropped ? `The ${year} points have already dropped off. ` : ''}It’s an estimate, because it leaves out other events and each tour’s limit on how many results count.`;
  return `<div class="chips">${[['all', 'Everyone'], ['alive', 'Still in'], ['fav', 'Favorites']].filter(([id]) => id !== 'alive' || !counted)
    .map(([id, name]) => `<button class="pill" data-who="${id}" aria-pressed="${state.who === id}">${name}</button>`).join('')}</div>
    <section class="tile"><p class="muted" style="padding:0 4px 6px">${note}${anyone ? '' : ' The draw isn’t out yet, so this shows who has points to defend.'}</p>
    <div class="scroll"><table><thead><tr>${th('rank', 'Player')}${th('now', 'Points now')}${th('def', `${counted ? 'Won' : 'Defending'} ${year}`)}${th('won', counted ? `Won ${e.year}` : 'Earned so far')}${counted ? '' : th('next', 'New rank')}</tr></thead>
    <tbody>${shown.map((r) => `<tr class="${isFav(r.id) ? 'fav' : ''}${anyone && (r.absent || (!r.alive && !counted)) ? ' out' : ''}">
      <td><button class="who" data-player="${esc(r.id)}" data-key="r${esc(r.id)}"><small>${r.rank ?? '–'}</small>${flag(r.c)}<span>${esc(shortName(r.n, r.c))}</span></button></td>
      <td>${num(r.pts)}</td><td>${num(r.def)}</td><td>${r.absent && anyone ? '<span class="muted">not in</span>' : num(r.won)}</td>${counted ? '' : `<td>${move(r)}</td>`}</tr>`).join('')
      || `<tr><td colspan="5" style="max-width:none;text-align:left" class="muted">${state.who === 'fav' ? 'None of your players are in this one.' : 'Nobody yet.'}</td></tr>`}</tbody></table></div>
    <p class="muted" style="padding:10px 4px 2px">A dash means the player is outside the top 150, the most ESPN lists.</p></section>`;
}

async function loadPoints(e) {
  if (e.loadingPoints) return;
  e.loadingPoints = true;
  try {
    const [, file] = await Promise.all([loadRanks(e.tour), history_(e.tid)]);
    lastYear.set(`${e.tour}/${e.id}`, pastEvent(file, e.tid, e.year - 1, e.tour));
    e.last = lastYear.get(`${e.tour}/${e.id}`);
    render();
  } catch (err) { console.warn(err); fail(); e.loadingPoints = false; }
}
const lastYear = new Map(); // survives refreshes, which replace the event objects

/* ---------- Player sheet ---------- */

function resultRow(e, m, id) {
  const me = m.p.find((p) => p.id === id); const them = m.p.find((p) => p !== me);
  const wl = m.st !== 'post' ? '' : me.win ? 'W' : them.win ? 'L' : '';
  const sets = me.sets.map((s, i) => {
    const o = them.sets[i] || {};
    const tb = s.tb !== undefined || o.tb !== undefined ? `(${Math.min(s.tb ?? 1e3, o.tb ?? 1e3)})` : '';
    return `<span>${esc(`${s.g}-${o.g ?? 0}${tb}`)}</span>`;
  }).join(' ');
  const when = m.st === 'pre' ? `${dayName(m.t)}${m.timed ? `, ${clock(m.t)}` : ''}` : '';
  return `<div class="result"><span class="wl ${wl}">${wl || (m.st === 'in' ? '●' : '–')}</span>${flag(them.c)}
    <div>${them.id ? esc(them.n) : 'To be decided'}<small>${esc(roundName(e, m.r))}${m.st === 'in' ? ' · Live' : ''}</small></div><b>${[sets, esc(m.how), esc(when)].filter(Boolean).join(' · ')}</b></div>`;
}
function finish(e, id) {
  const main = matchesOf(e, id).filter((m) => m.r <= THIRD || m.r === 15);
  const last = main.at(-1);
  if (!last) return 'Lost in qualifying';
  if (last.st !== 'post') return `In the ${roundName(e, last.r).toLowerCase()}`;
  if (last.r === THIRD) return last.p.find((p) => p.id === id).win ? 'Third place' : 'Fourth place';
  if (last.p.find((p) => p.id === id).win && last.r !== 15) return last.r === 7 ? 'Champion' : `Won the ${roundName(e, last.r).toLowerCase()}`;
  return last.r === 7 ? 'Runner-up' : last.r === 15 ? 'Out in the round robin' : `Lost in the ${roundName(e, last.r).toLowerCase()}`;
}
const results = (e, id) => matchesOf(e, id).reverse().map((m) => resultRow(e, m, id)).join('');

let sheetFor = '';
async function openPlayer(id) {
  const { tour } = state;
  const sheet = $('sheet');
  // Opened from the home page, the tournament is whichever one the player is in now.
  const e = currentEvent() || nowPlaying().find((x) => matchesOf(x, id).length) || null;
  sheetFor = `${id}|${e?.id}`;
  const find = () => state.ranks[tour]?.rows.find((r) => r.id === id) || state.favs.find((f) => f.id === id)
    || e?.matches.flatMap((m) => m.p).find((p) => p.id === id);
  const head = () => {
    const p = find() || { id, n: 'Player', c: '' };
    const rank = rankOf(tour, id); const pts = state.ranks[tour]?.rows.find((r) => r.id === id)?.pts;
    return `<div class="bar"><img class="face" alt="" src="https://a.espncdn.com/i/headshots/tennis/players/full/${esc(id)}.png">
      <h2>${esc(p.n)}<small>${rank ? `No. ${rank} · ${Math.round(pts).toLocaleString('en-US')} points` : 'Outside the top 150'}</small></h2>
      <button class="icon star" data-star="${esc(id)}" aria-pressed="${isFav(id)}" aria-label="Favorite">${isFav(id) ? '★' : '☆'}</button>
      <button class="icon" data-close aria-label="Close">✕</button></div>`;
  };
  const now = () => {
    const live = e && currentVersion(e);
    return live && matchesOf(live, id).length
      ? `<div class="year"><strong>${esc(live.name)} ${live.year}</strong><span>${esc(finish(live, id))}</span></div>${results(live, id)}` : '';
  };
  const paint = (rest) => { sheet.innerHTML = `<div class="sheet"><div id="p-head">${head()}</div><div id="p-now">${now()}</div>${rest}</div>`; hideBrokenFace(); };
  paint('<p class="muted" style="margin-top:16px">Loading past results…</p>');
  sheet.refresh = () => { $('p-now').innerHTML = now(); };
  sheet.repaintHead = () => { $('p-head').innerHTML = head(); hideBrokenFace(); };
  if (!sheet.open) sheet.showModal();
  sheet.scrollTop = 0;

  const mine = sheetFor;
  const [file, recent] = await Promise.all([e ? history_(e.tid) : null, once(`data/recent.json?v=${index.built}`).catch(() => ({})),
    loadRanks(tour).catch(() => null)]);
  if (sheetFor !== mine) return; // another player was opened meanwhile
  let rest = '';
  if (e) {
    const years = Object.keys(file.y).filter((y) => +y < e.year).sort().reverse()
      .map((y) => pastEvent(file, e.tid, y, tour)).filter((x) => x && matchesOf(x, id).length);
    rest += `<h3 style="margin-top:24px">Past years at ${esc(e.name)}</h3>${years.map((x) => `<div class="year"><strong>${x.year}</strong><span>${esc(finish(x, id))}</span></div>${results(x, id)}`).join('')
      || '<p class="muted">No other main draw matches here in the last 24 months.</p>'}`;
  }
  const others = (recent[id] || []).filter((x) => x.split('-')[0] !== e?.tid) // this tournament's other years are above
    .map((x) => index.season.find((s) => s.id === x)).filter(Boolean).sort((a, b) => b.s.localeCompare(a.s));
  if (others.length) {
    rest += `<h3 style="margin-top:24px">${e ? 'Other tournaments' : 'Results'}, 24 months to ${esc(new Date(`${index.built}T12:00`).toLocaleDateString([], { month: 'long', day: 'numeric', year: 'numeric' }))}</h3><div id="p-more">
      <button class="pill" data-more="${esc(others.map((o) => o.id).join(','))}">Show ${others.length} tournament${others.length === 1 ? '' : 's'}</button></div>`;
  }
  paint(rest);
}
function hideBrokenFace() {
  const face = $('sheet').querySelector('.face');
  if (face) face.onerror = () => face.remove();
}
async function moreResults(ids) {
  const id = state.player; const { tour } = state; const mine = sheetFor;
  $('p-more').innerHTML = '<p class="muted">Loading…</p>';
  const list = await Promise.all(ids.map(async (eid) => {
    const [tid, year] = eid.split('-');
    return pastEvent(await history_(tid), tid, year, tour);
  }));
  if (sheetFor !== mine) return;
  $('p-more').innerHTML = list.filter(Boolean).map((x) => `<div class="year"><strong>${esc(x.name)} ${x.year}</strong><span>${esc(finish(x, id))}</span></div>${results(x, id)}`).join('');
}
function currentVersion(e) {
  if (state.demo) return state.demo.event;
  return currentEvent() || nowPlaying().find((x) => x.id === e.id) || e;
}

/* ---------- Choosing favorites ---------- */

async function openFavorites() {
  sheetFor = 'favorites';
  const sheet = $('sheet');
  sheet.refresh = sheet.repaintHead = null;
  sheet.innerHTML = `<div class="sheet"><div class="bar"><h2>Your players</h2><button class="icon" data-close aria-label="Close">✕</button></div>
    <input type="search" id="find" placeholder="Search the top 150 ${state.tour === 'm' ? 'men' : 'women'}" aria-label="Search players" autocomplete="off"><ul class="rows" id="found"><li class="muted">Loading…</li></ul></div>`;
  sheet.showModal();
  await loadRanks(state.tour).catch(() => null);
  if (sheetFor !== 'favorites') return;
  $('find').oninput = listFavorites;
  listFavorites();
}
function listFavorites() {
  const plain = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const q = plain($('find').value.trim());
  const rows = state.ranks[state.tour]?.rows || [];
  const unranked = state.favs.filter((f) => f.g === state.tour && !rows.some((r) => r.id === f.id));
  const all = [...rows, ...unranked].filter((r) => plain(r.n).includes(q)).sort((a, b) => isFav(b.id) - isFav(a.id));
  $('found').innerHTML = all.map((r) => `<li><button class="row" data-star="${esc(r.id)}" aria-pressed="${isFav(r.id)}">
    <span>${esc(r.n)}<small>${r.rank ? `No. ${r.rank}` : 'Outside the top 150'}</small></span><span class="icon star" style="display:grid;place-items:center" aria-pressed="${isFav(r.id)}">${isFav(r.id) ? '★' : '☆'}</span></button></li>`).join('')
    || `<li class="muted" style="padding:14px 4px">${rows.length ? 'No player by that name.' : 'The rankings couldn’t be loaded.'}</li>`;
}

/* ---------- Drawing and updating ---------- */

function render() {
  const main = $('main');
  // The pressed button is drawn again below, so remember which one had the focus.
  const active = main.contains(document.activeElement) ? document.activeElement.dataset : {};
  const attr = 'key' in active ? 'key' : Object.keys(active)[0];
  const focus = attr && [`[data-${attr}="${CSS.escape(active[attr])}"]`, `.step[data-${attr}]:not(:disabled)`, `[data-${attr}]`];
  const scrolled = Object.fromEntries([...main.querySelectorAll('[data-keep]')].map((el) => [el.dataset.keep, el.scrollLeft]));
  const e = currentEvent();
  if (e && e.last === undefined && lastYear.has(`${e.tour}/${e.id}`)) e.last = lastYear.get(`${e.tour}/${e.id}`);

  const sample = state.demo ? '<div class="sample"><span>Sample: a US Open 2026 day replayed. The points are made up.</span><button data-demo>End sample</button></div>' : '';
  main.innerHTML = sample + (state.event ? viewEvent() : homeSwitch() + (state.rankings ? viewRankings() : viewHome()));
  document.querySelectorAll('.switch [data-tour]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.tour === state.tour));
  $('back').querySelector('span').textContent = state.event ? 'All tournaments' : 'Sports';
  $('back').href = state.event ? `#${state.tour}` : '/sports/';
  for (const el of main.querySelectorAll('[data-keep]')) {
    if (el.dataset.keep in scrolled) el.scrollLeft = scrolled[el.dataset.keep];
    else { const on = el.querySelector('[aria-pressed="true"]'); if (on) el.scrollLeft = on.offsetLeft - el.clientWidth / 2; }
  }
  if (focus) focus.map((s) => main.querySelector(s)).find((b) => b && !b.disabled)?.focus({ preventScroll: true });
  wireBoard();
  if ($('sheet').open) $('sheet').refresh?.();
  showStatus();
}

const anyLive = () => [...nowPlaying(), currentEvent()].some((e) => e?.matches.some((m) => m.st === 'in'));
function showStatus() {
  const el = $('status');
  el.classList.toggle('bad', state.failed);
  if (state.demo) el.textContent = 'Sample';
  else if (state.failed) el.textContent = 'Can’t reach ESPN, trying again';
  else if (!state.loadedAt) el.textContent = '';
  else if (anyLive()) { const s = Math.round((Date.now() - state.loadedAt) / 1000); el.textContent = `Checked ${s < 2 ? 'just now' : `${s}s ago`}`; }
  else el.textContent = `Checked ${clock(state.loadedAt)}`;
}
function fail() { state.failed = true; render(); }

let timer = 0; let loading = 0; let lastDrawn = '';
async function refresh() {
  clearTimeout(timer);
  if (state.demo || document.hidden) return;
  const run = ++loading; const { tour, event } = state;
  try {
    const now = Date.now();
    const jobs = [board(tour, now - DAY, now + DAY).then((list) => { state.today[tour] = list; })];
    jobs.push(refreshExtras(tour)); // handles its own failures
    if (!state.soon[tour]) jobs.push(board(tour, now, now + 28 * DAY).then((list) => { state.soon[tour] = list; }).catch(() => {}));
    await Promise.all(jobs);
    if (event && !extraEvent(tour, event)) {
      const on = state.today[tour].find((e) => e.id === event);
      const key = `${tour}/${event}`;
      // A tournament that isn't on now won't change, so one download is enough.
      if (on) state.opened[key] = on;
      else if (!state.opened[key]) state.opened[key] = readEvent(await getJson(`${API}/${LEAGUE[tour]}/scoreboard/${encodeURIComponent(event)}`), tour);
    }
    if (run !== loading) return;
    state.failed = false; state.loadedAt = Date.now();
  } catch (err) {
    console.warn(err);
    if (run !== loading) return;
    state.failed = true;
  }
  // Redraw only when something changed, so reading and scrolling aren't disturbed.
  const now = JSON.stringify([tour, event, state.failed, state.today[tour]?.map((e) => e.matches), extrasNow(tour).map((e) => [e.stale, e.matches]), Boolean(currentEvent()), new Date().getHours()]);
  if (now !== lastDrawn) { lastDrawn = now; render(); } else showStatus();
  timer = setTimeout(refresh, anyLive() ? LIVE_POLL : IDLE_POLL);
}

function route() {
  const [path, query] = location.hash.slice(1).split('?');
  const [tour, event, tab] = path.split('/');
  const place = () => [state.tour, state.event, state.tab, state.rankings].join('/');
  const was = place();
  state.tour = tour === 'w' || tour === 'm' ? tour : store.get('tennis-tour', 'm');
  store.set('tennis-tour', state.tour);
  state.event = /^\d+-\d{4}$/.test(event || '') ? event : null;
  state.rankings = event === 'rankings';
  state.tab = ['bracket', 'points'].includes(tab) ? tab : 'scores';
  const player = new URLSearchParams(query).get('p');
  state.player = /^\d+$/.test(player || '') ? player : null;
  if (was !== place() || !lastDrawn) {
    if (state.demo && state.demo.event.tour !== state.tour) { startDemo(); return; }
    lastDrawn = ''; 
    render(); scrollTo(0, 0); refresh();
  }
  const sheet = $('sheet');
  if (state.player) openPlayer(state.player);
  else if (sheet.open && sheetFor !== 'favorites') sheet.close();
}
const hashNow = (player) => `#${state.tour}${state.rankings ? '/rankings' : ''}${state.event ? `/${state.event}` : ''}${state.tab !== 'scores' ? `/${state.tab}` : ''}${player ? `?p=${player}` : ''}`;

async function startDemo() {
  const { tour } = state;
  if (!window.tennisDemo) await new Promise((ok, no) => { const s = document.createElement('script'); s.src = 'demo.js?v=1'; s.onload = ok; s.onerror = no; document.head.append(s); });
  const event = readEvent(await getJson(`${API}/${LEAGUE[tour]}/scoreboard/189-2026`), tour);
  state.demo?.stop();
  state.demo = window.tennisDemo(event, render);
  state.event = null; state.tab = 'scores'; state.rankings = false; view.key = ''; seen.clear();
  history.replaceState(null, '', `#${tour}`);
  render(); scrollTo(0, 0);
}
function stopDemo() {
  state.demo.stop(); state.demo = null; view.key = ''; lastDrawn = '';
  history.replaceState(null, '', `#${state.tour}`); state.event = null; state.tab = 'scores'; state.rankings = false;
  render(); refresh();
}

document.addEventListener('click', (ev) => {
  if (ev.target.closest('[data-retry]')) { render(); refresh(); return; }
  const hit = (name) => ev.target.closest(`[data-${name}]`)?.dataset[name];
  let v;
  if ((v = hit('player')) !== undefined) location.hash = hashNow(v);
  else if ((v = hit('go')) !== undefined) {
    if (ev.target.closest('[data-replace]')) { history.replaceState(null, '', v); route(); } else location.hash = v;
  } else if ((v = hit('tour')) !== undefined) {
    // Stay in the tournament when both tours play it.
    const both = state.event && (state.demo || index.season.some((s) => s.id.split('-')[0] === state.event.split('-')[0] && s.g.length > 1));
    location.hash = state.rankings || (both && !state.demo) ? hashNow().replace(/^#./, `#${v}`) : `#${v}`;
  } else if ((v = hit('expand')) !== undefined) { if (!state.expanded.delete(v)) state.expanded.add(v); render(); }
  else if ((v = hit('round')) !== undefined) {
    const [key, round] = v.split('|');
    state.round[key] = +round;
    render();
  }
  else if ((v = hit('sort')) !== undefined) { state.sort = v; render(); }
  else if ((v = hit('who')) !== undefined) { state.who = v; render(); }
  else if ((v = hit('from')) !== undefined) { view.from = +v; view.k = 0; render(); }
  else if ((v = hit('zoom')) !== undefined) {
    if (v === 'all') { view.from = 0; view.k = 1e-6; render(); } else zoomTo(document.querySelector('.board'), view.k * (v === 'in' ? 1.4 : 1 / 1.4));
  } else if ((v = hit('more')) !== undefined) moreResults(v.split(','));
  else if ((v = hit('star')) !== undefined) {
    const sheet = $('sheet');
    const p = state.ranks[state.tour]?.rows.find((r) => r.id === v) || state.favs.find((f) => f.id === v)
      || currentVersion({}).matches?.flatMap((m) => m.p).find((q) => q.id === v) || { id: v, n: sheet.querySelector('h2').firstChild.textContent, c: '' };
    toggleFav(p, state.tour);
    if (sheetFor === 'favorites') { const at = sheet.scrollTop; listFavorites(); sheet.scrollTop = at; } else sheet.repaintHead();
    render();
  } else if (hit('favs') !== undefined) openFavorites();
  else if (hit('demo') !== undefined) { if (state.demo) stopDemo(); else startDemo().catch((err) => { console.warn(err); fail(); }); }
  else if (hit('close') !== undefined || ev.target === $('sheet')) $('sheet').close();
});
$('sheet').addEventListener('close', () => {
  sheetFor = '';
  if (state.player) { state.player = null; history.replaceState(null, '', hashNow()); }
});
addEventListener('hashchange', route);
addEventListener('resize', () => { const b = document.querySelector('.board'); if (b) zoomTo(b, view.k); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
setInterval(showStatus, 1000);

getJson('data/index.json').then((data) => { index = data; route(); })
  .catch((err) => { console.warn(err); $('main').innerHTML = '<section class="tile"><div class="head"><div><h2>Couldn’t load the page</h2><p class="muted">Check your connection.</p></div><button class="pill" onclick="location.reload()">Try again</button></div></section>'; });
