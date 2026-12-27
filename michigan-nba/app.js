'use strict';

// After changing this file, raise the ?v= number in index.html so phones don't
// pair a new page with an old copy of this script.

// Use site.web.api, not site.api: browsers are refused by the second one.
const ESPN = 'https://site.web.api.espn.com/apis';
const API = `${ESPN}/site/v2/sports/basketball/nba`;
const GAMELOG = `${ESPN}/common/v3/sports/basketball/nba/athletes`;
const ROSTER_KEY = 'michigan-nba-rosters-v3';
const SCHOOL_KEY = 'michigan-nba-school';
const DRAWN_KEY = 'michigan-nba-last-'; // plus the school
const DRAWN_MAX_AGE = 3 * 24 * 60 * 60 * 1000;
const ROSTER_MAX_AGE = 6 * 60 * 60 * 1000;
const LOG_MAX_AGE = 10 * 60 * 1000;
const LIVE_REFRESH = 30 * 1000;
const TEAM_IDS = Array.from({ length: 30 }, (_, i) => i + 1); // ESPN numbers the NBA teams 1 to 30
const IDLE_REFRESH = 5 * 60 * 1000;

// ESPN lists one college per player, usually the last one. Players whose listed
// college matches are found automatically; "extra" names the ones who also
// played there but finished somewhere else.
const SCHOOLS = {
  michigan: { name: 'Michigan', color: '#00274C', extra: ['Colin Castleton', 'Tre Donaldson', 'Tarris Reed Jr.'] },
  illinois: { name: 'Illinois', color: '#13294B', extra: ['Brandin Podziemski', 'Morez Johnson Jr.'] },
};

// Logos come from ESPN's image server, shrunk to the size the page needs.
const logoUrl = (path, size) => (
  `https://a.espncdn.com/combiner/i?img=/i/teamlogos/${path}.png&w=${size}&h=${size}`);
const teamLogo = (abbr) => logoUrl(`nba/500-dark/${encodeURIComponent(abbr.toLowerCase())}`, 344);

// ESPN's box score label, then the column heading. Season averages use the same
// headings; ESPN's have no +/-.
const STATS = [['PTS', 'pts'], ['MIN', 'min'], ['+/-', '+/-'], ['AST', 'ast'], ['REB', 'reb']];

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z]/g, '');

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} from ${url}`);
  return res.json();
}

/* ---------- Who is on a roster ---------- */

let checking = null;
let unchecked = null; // players shown from an old or published copy
const rosterKey = (players) => players.map((p) => `${p.id}@${p.teamId}`).sort().join();

async function loadRosters() {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(ROSTER_KEY));
  } catch { /* storage blocked or damaged: load it fresh */ }
  if (saved && Date.now() - saved.at < ROSTER_MAX_AGE) return saved.players;
  // A first visit starts from the copy published with the site. The 30 team rosters
  // are checked once the tiles are up, so they don't slow the stats down.
  const start = saved?.players ?? await getJson('rosters.json').catch(() => null);
  if (!start) return fetchRosters();
  unchecked = start;
  return start;
}

function checkRosters() {
  if (!unchecked) return;
  const start = unchecked;
  unchecked = null;
  checking ??= fetchRosters()
    .then((players) => { if (rosterKey(players) !== rosterKey(start)) refresh(); })
    .catch(() => {}) // a slightly old roster beats no page
    .finally(() => { checking = null; });
}

async function fetchRosters() {
  const schoolsOf = (a) => Object.keys(SCHOOLS).filter((key) => norm(a.college?.name) === key
    || SCHOOLS[key].extra.some((name) => norm(name) === norm(a.displayName)));
  const rosters = await Promise.all(TEAM_IDS.map(async (id) => {
    const { team, athletes } = await getJson(`${API}/teams/${id}/roster`);
    return athletes
      .map((a) => ({
        id: a.id, name: a.displayName, teamId: team.id, team: team.abbreviation, schools: schoolsOf(a),
      }))
      .filter((p) => p.schools.length);
  }));
  const players = rosters.flat();
  try {
    localStorage.setItem(ROSTER_KEY, JSON.stringify({ at: Date.now(), players }));
  } catch { /* fine without a cache */ }
  return players;
}

/* ---------- Games ---------- */

// Summaries of completed games never change, so they are kept between visits.
const FINISHED_KEY = 'nba-finished-games';
const FINISHED_MAX = 60;
const finished = new Map();
try {
  for (const g of JSON.parse(localStorage.getItem(FINISHED_KEY)) ?? []) finished.set(g.id, { ...g, lines: new Map(g.lines) });
} catch { finished.clear(); }

function keepFinished(game) {
  finished.set(game.id, game);
  try {
    localStorage.setItem(FINISHED_KEY, JSON.stringify([...finished.values()].slice(-FINISHED_MAX)
      .map((g) => ({ ...g, lines: [...g.lines] }))));
  } catch { /* storage is full or off: this visit still has them */ }
}

async function loadGame(id) {
  if (finished.has(id)) return finished.get(id);
  const data = await getJson(`${API}/summary?event=${encodeURIComponent(id)}`);
  const comp = data.header.competitions[0];
  const game = {
    id,
    date: comp.date,
    state: comp.status.type.state, // pre, in or post
    detail: comp.status.type.shortDetail,
    sides: comp.competitors.map((c) => ({
      id: c.team.id, abbr: c.team.abbreviation, home: c.homeAway === 'home', score: c.score, winner: c.winner,
    })),
    lines: new Map(),
  };
  for (const side of data.boxscore?.players ?? []) {
    const table = side.statistics?.[0];
    if (!table) continue;
    const labels = table.labels ?? table.names;
    for (const row of table.athletes ?? []) {
      const played = !row.didNotPlay && row.stats?.length > 0;
      game.lines.set(row.athlete.id, {
        teamId: side.team.id,
        reason: row.reason,
        stats: played ? Object.fromEntries(labels.map((l, i) => [l, row.stats[i]])) : null,
      });
    }
  }
  if (game.state === 'post') keepFinished(game);
  return game;
}

const CALLED_OFF = /POSTPONED|CANCELED|CANCELLED/;

async function loadTeam(teamId) {
  const data = await getJson(`${API}/teams/${encodeURIComponent(teamId)}/schedule`);
  const events = (data.events ?? [])
    .filter((e) => !CALLED_OFF.test(e.competitions[0].status?.type?.name ?? ''))
    .sort((a, b) => new Date(a.date) - new Date(b.date));
  const started = events.filter((e) => new Date(e.date) <= Date.now());
  let upcoming = events.filter((e) => new Date(e.date) > Date.now());

  let latest = null;
  while (started.length) {
    const event = started.pop();
    const game = await loadGame(event.id);
    if (game.state !== 'pre') { latest = game; break; }
    upcoming = [event, ...upcoming]; // tip-off is running late
  }
  return { latest, next: upcoming[0] ?? null, season: data.season?.displayName };
}

const logs = new Map();

async function loadLog(playerId) {
  const saved = logs.get(playerId);
  if (saved && Date.now() - saved.at < LOG_MAX_AGE) return saved.log;
  try {
    const log = await getJson(`${GAMELOG}/${encodeURIComponent(playerId)}/gamelog`);
    logs.set(playerId, { at: Date.now(), log });
    return log;
  } catch (err) {
    if (saved) return saved.log;
    throw err;
  }
}

// Regular-season averages, or null without a game this season: ESPN then sends
// last season's log instead.
function seasonAverages(log, season) {
  const current = (log.seasonTypes ?? []).find((t) => t.displayName === `${season} Regular Season`);
  const row = current?.summary?.stats?.find((r) => r.type === 'avg');
  if (!row) return null;
  const pick = (name) => row.stats[log.names.indexOf(name)];
  return {
    pts: pick('points'), min: pick('minutes'), ast: pick('assists'), reb: pick('totalRebounds'),
  };
}

async function loadLastPlayed(playerId, log) {
  const ids = Object.values(log.events ?? {})
    .sort((a, b) => new Date(b.gameDate) - new Date(a.gameDate))
    .map((e) => e.id);
  for (const id of ids.slice(0, 3)) {
    const game = await loadGame(id);
    if (game.lines.get(playerId)?.stats) return game;
  }
  return null;
}

/* ---------- Drawing ---------- */

const weekdayFmt = new Intl.DateTimeFormat('en-US', { weekday: 'short' });
const dayFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' });
const oldDayFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const timeFmt = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' });

// Calendar days from today in the visitor's time zone: -1 is yesterday.
const daysAway = (iso) => Math.round(
  (new Date(iso).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 864e5);

function when(iso) {
  const d = new Date(iso);
  const days = daysAway(iso);
  if (days < -90) return oldDayFmt.format(d);
  if (days < -1 || days > 6) return dayFmt.format(d);
  return { '-1': 'Yesterday', 0: 'Today' }[days] ?? weekdayFmt.format(d);
}

const isLive = (p) => p.latest?.state === 'in';
const playsLaterToday = (p) => Boolean(p.next) && daysAway(p.next.date) === 0;
const isToday = (p) => isLive(p) || playsLaterToday(p)
  || (Boolean(p.latest) && daysAway(p.latest.date) === 0);

function resultText(game, teamId) {
  const us = game.sides.find((s) => s.id === teamId);
  const them = game.sides.find((s) => s.id !== teamId);
  if (!us || !them) return '';
  const against = `${us.score}–${them.score} ${us.home ? 'vs' : '@'} ${them.abbr}`;
  if (game.state === 'in') return `<b class="live">Live ${esc(game.detail)}</b> ${esc(against)}`;
  return esc(`${when(game.date)}, ${us.winner ? 'W' : 'L'} ${against}`);
}

// The game and the season in two rows under shared headings.
function statTable(player, game) {
  const stats = game?.lines.get(player.id)?.stats;
  let label = 'Last game';
  if (isLive(player)) label = 'This game';
  else if (game && daysAway(game.date) === 0) label = 'Stats today';
  const cells = (values) => values.map((v) => `<td>${esc(v ?? '–')}</td>`).join('');
  const gameRow = stats ? `<tr class="now"><th scope="row">${label}</th>${
    cells(STATS.map(([key]) => stats[key]))}</tr>` : '';
  const seasonRow = player.avg
    ? `<tr><th scope="row">Season</th>${cells(STATS.map(([, name]) => player.avg[name]))}</tr>`
    : `<tr><th scope="row">Season</th><td colspan="5">${player.failed ? 'Didn’t load' : 'No games yet'}</td></tr>`;
  return `<table><thead><tr><td></td>${STATS.map(([, name]) => `<th scope="col">${name}</th>`).join('')}</tr></thead>
        <tbody>${gameRow}${seasonRow}</tbody></table>`;
}

function nextText(player) {
  const event = player.next;
  if (!event) return player.failed ? 'Schedule didn’t load' : 'No next game set';
  const comp = event.competitions[0];
  const us = comp.competitors.find((c) => c.team.id === player.teamId);
  const them = comp.competitors.find((c) => c.team.id !== player.teamId);
  const tbd = event.timeValid === false || comp.timeValid === false;
  const text = `${when(event.date)} ${tbd ? 'time TBD' : timeFmt.format(new Date(event.date))} ${
    us?.homeAway === 'home' ? 'vs' : '@'} ${them?.team.abbreviation ?? 'TBD'}`;
  return playsLaterToday(player) ? `<b class="soon">${esc(text)}</b>` : `Next: ${esc(text)}`;
}

function tile(player) {
  const { latest, lastPlayed } = player;
  const line = latest?.lines.get(player.id);
  // ESPN fills in "coach's decision" for everyone until they check in.
  const reason = String(line?.reason ?? '').toLowerCase().replace('g league', 'G League');
  const waiting = isLive(player) && !line?.stats && (!reason || reason.startsWith('coach'));
  // Old numbers next to a live score would look live, so leave them out.
  const game = line?.stats || waiting ? latest : lastPlayed;
  const shown = game?.lines.get(player.id);

  let absent = '';
  if (waiting) absent = 'Hasn’t played yet';
  else if (latest && !line?.stats) {
    const day = when(latest.date).replace('Today', 'today').replace('Yesterday', 'yesterday');
    absent = `Didn’t play ${esc(day)}${reason ? ` (${esc(reason)})` : ''}${game ? ' · last played:' : ''}`;
  }

  let result = player.failed ? 'Stats didn’t load' : 'No NBA minutes yet';
  if (game) result = resultText(game, shown?.teamId ?? player.teamId);

  return `
    <li class="player t${esc(player.teamId)}">
      <img class="logo" src="${esc(teamLogo(player.team))}" alt="${esc(player.team)}" onerror="this.remove()">
      <h3>${esc(player.name)}</h3>
      ${absent ? `<p class="small">${absent}</p>` : ''}
      ${statTable(player, game)}
      <div class="row small">
        <p>${result}</p>
        <p>${nextText(player)}</p>
      </div>
    </li>`;
}

function draw(players) {
  // Today: live, then upcoming, then completed, each by start time. Ties and past
  // games go by points per game this season.
  const ppg = (p) => Number.parseFloat(p.avg?.pts ?? -1);
  const status = (p) => (isLive(p) ? 0 : playsLaterToday(p) ? 1 : 2);
  const start = (p) => new Date(status(p) === 1 ? p.next.date : p.latest.date);
  players.sort((a, b) => ppg(b) - ppg(a) || a.name.localeCompare(b.name));
  const today = players.filter(isToday).sort((a, b) => status(a) - status(b) || start(a) - start(b));
  const past = players.filter((p) => !isToday(p));
  const list = (group) => `<ul>${group.map(tile).join('')}</ul>`;
  document.getElementById('players').innerHTML = `
    <section class="today"><h2>Today</h2>${today.length ? list(today) : '<p class="none">No games today</p>'}</section>
    ${past.length ? `<section class="past"><h2>Past games</h2>${list(past)}</section>` : ''}`;
}

/* ---------- Refreshing ---------- */

// The last stats shown are kept in the browser, so the next visit starts with
// them while the new ones load. Live games are left out: old live scores mislead.
function saveDrawn(key, players) {
  if (players.some(isLive)) return;
  const slim = (game, id) => game && { ...game, lines: [...game.lines].filter(([who]) => who === id) };
  try {
    localStorage.setItem(DRAWN_KEY + key, JSON.stringify({
      at: Date.now(),
      players: players.map((p) => ({ ...p, latest: slim(p.latest, p.id), lastPlayed: slim(p.lastPlayed, p.id) })),
    }));
  } catch { /* fine without it */ }
}
function readDrawn(key) {
  try {
    const saved = JSON.parse(localStorage.getItem(DRAWN_KEY + key));
    if (!saved || Date.now() - saved.at > DRAWN_MAX_AGE) return null;
    const full = (game) => game && { ...game, lines: new Map(game.lines) };
    return { at: saved.at, players: saved.players.map((p) => ({ ...p, latest: full(p.latest), lastPlayed: full(p.lastPlayed) })) };
  } catch { return null; }
}

const statusEl = document.getElementById('status');
const drawn = {}; // { at, players } last shown for each school, so switching back is instant
let school = 'michigan';
let timer;
let run = 0;

async function refresh() {
  const thisRun = ++run; // a newer refresh, such as a school switch, replaces this one
  clearTimeout(timer);
  let live = false;
  try {
    const roster = (await loadRosters()).filter((p) => p.schools.includes(school));
    // Each player's season log loads alongside the team's games, not after them.
    const teams = new Map([...new Set(roster.map((p) => p.teamId))].map(
      (id) => [id, loadTeam(id).catch(() => null)]));
    const players = await Promise.all(roster.map(async (p) => {
      const loading = loadLog(p.id);
      loading.catch(() => {}); // handled below
      const team = await teams.get(p.teamId);
      const player = { ...p, ...team, failed: !team, avg: null };
      const needsLastPlayed = !player.latest?.lines.get(p.id)?.stats;
      try {
        const log = await loading;
        player.avg = seasonAverages(log, player.season);
        if (needsLastPlayed) player.lastPlayed = await loadLastPlayed(p.id, log);
      } catch {
        if (needsLastPlayed) player.failed = true;
      }
      return player;
    }));
    if (roster.length && !(await Promise.all(teams.values())).some(Boolean)) throw new Error('No team could be loaded');
    if (thisRun !== run) return;
    drawn[school] = { at: Date.now(), players };
    draw(players);
    saveDrawn(school, players);
    checkRosters();
    live = players.some(isLive);
    statusEl.textContent = `Updated ${timeFmt.format(new Date())} · ESPN`;
  } catch (err) {
    if (thisRun !== run) return;
    console.error(err);
    const old = drawn[school];
    statusEl.innerHTML = `${old ? `ESPN isn’t answering. Showing ${esc(when(new Date(old.at)))}, ${timeFmt.format(old.at)}.` : 'ESPN isn’t answering.'} <button type="button">Try again</button>`;
    statusEl.querySelector('button').addEventListener('click', () => { statusEl.textContent = 'Loading games…'; refresh(); });
    if (!old) message('Couldn’t load the stats. Check your connection or try again in a minute.');
  }
  if (!document.hidden) timer = setTimeout(refresh, live ? LIVE_REFRESH : IDLE_REFRESH);
}

function message(text) {
  document.getElementById('players').innerHTML = `<p class="wait">${esc(text)}</p>`;
}

function pickSchool(key) {
  school = key;
  const title = `${SCHOOLS[key].name} in the NBA`;
  document.title = `NBA Alumni Stats: ${SCHOOLS[key].name}`;
  document.body.dataset.school = key; // colors and background logo, set in index.html
  document.querySelector('meta[name="theme-color"]').content = SCHOOLS[key].color;
  document.getElementById('title').textContent = title;
  document.querySelectorAll('#schools button').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.dataset.school === key));
  });
  drawn[key] ??= readDrawn(key);
  if (drawn[key]) draw(drawn[key].players);
  else message('Loading every player’s latest game…');
  statusEl.textContent = 'Loading games…';
  refresh();
}

document.getElementById('schools').addEventListener('click', (e) => {
  const key = e.target.dataset.school;
  if (!key || key === school) return;
  try { localStorage.setItem(SCHOOL_KEY, key); } catch { /* fine without it */ }
  history.replaceState(null, '', `#${key}`);
  pickSchool(key);
});

document.addEventListener('visibilitychange', () => {
  clearTimeout(timer);
  if (!document.hidden) refresh();
});

// #illinois or #michigan in the address wins, then the last school picked here.
let first = location.hash.slice(1);
if (!Object.hasOwn(SCHOOLS, first)) {
  try { first = localStorage.getItem(SCHOOL_KEY); } catch { first = null; }
}
pickSchool(first && Object.hasOwn(SCHOOLS, first) ? first : 'michigan');
