'use strict';

// Use site.web.api, not site.api: browsers are refused by the second one.
const ESPN = 'https://site.web.api.espn.com/apis';
const API = `${ESPN}/site/v2/sports/basketball/nba`;
const GAMELOG = `${ESPN}/common/v3/sports/basketball/nba/athletes`;
const ROSTER_KEY = 'michigan-nba-rosters-v1';
const ROSTER_MAX_AGE = 6 * 60 * 60 * 1000;
const LOG_MAX_AGE = 10 * 60 * 1000;
const LIVE_REFRESH = 30 * 1000;
const TEAM_IDS = Array.from({ length: 30 }, (_, i) => i + 1); // ESPN numbers the NBA teams 1 to 30
const IDLE_REFRESH = 5 * 60 * 1000;

// ESPN lists one college per player, usually the last one. Players whose listed
// college is Michigan are found automatically; these also played at Michigan
// but finished somewhere else.
const TRANSFERRED_OUT = ['Colin Castleton', 'Tre Donaldson', 'Tarris Reed Jr.'];

const STATS = [['PTS', 'Pts'], ['MIN', 'Min'], ['+/-', '+/-'], ['AST', 'Ast'], ['REB', 'Reb']];

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z]/g, '');

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} from ${url}`);
  return res.json();
}

/* ---------- Who is on a roster ---------- */

async function loadRosters() {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(ROSTER_KEY));
  } catch { /* storage blocked or damaged: load it fresh */ }
  if (saved && Date.now() - saved.at < ROSTER_MAX_AGE) return saved.players;
  try {
    return await fetchRosters();
  } catch (err) {
    if (saved) return saved.players; // a slightly old roster beats no page
    throw err;
  }
}

async function fetchRosters() {
  const extra = new Set(TRANSFERRED_OUT.map(norm));
  const rosters = await Promise.all(TEAM_IDS.map(async (id) => {
    const { team, athletes } = await getJson(`${API}/teams/${id}/roster`);
    return athletes
      .filter((a) => norm(a.college?.name) === 'michigan' || extra.has(norm(a.displayName)))
      .map((a) => ({ id: a.id, name: a.displayName, teamId: team.id, team: team.displayName }));
  }));
  const players = rosters.flat();
  try {
    localStorage.setItem(ROSTER_KEY, JSON.stringify({ at: Date.now(), players }));
  } catch { /* fine without a cache */ }
  return players;
}

/* ---------- Games ---------- */

const finished = new Map(); // summaries of completed games never change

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
      id: c.team.id, abbr: c.team.abbreviation, score: c.score, winner: c.winner,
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
  if (game.state === 'post') finished.set(id, game);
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

// Regular-season points per game. Players without a game this season get -1,
// because ESPN then sends last season's log instead.
function pointsPerGame(log, season) {
  const current = (log.seasonTypes ?? []).find((t) => t.displayName === `${season} Regular Season`);
  const averages = current?.summary?.stats?.find((row) => row.type === 'avg');
  const ppg = Number.parseFloat(averages?.stats[log.names.indexOf('points')]);
  return Number.isNaN(ppg) ? -1 : ppg;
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

const dayFmt = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
const oldDayFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const timeFmt = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' });

function when(iso) {
  const d = new Date(iso);
  const days = Math.round((new Date(d).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 864e5);
  if (days < -90) return oldDayFmt.format(d);
  return { '-1': 'Yesterday', 0: 'Today', 1: 'Tomorrow' }[days] ?? dayFmt.format(d);
}

function scoreLine(game, teamId) {
  const us = game.sides.find((s) => s.id === teamId);
  const them = game.sides.find((s) => s.id !== teamId);
  if (!us || !them) return '';
  const score = `${us.abbr} ${us.score}, ${them.abbr} ${them.score}`;
  if (game.state === 'in') return `<span class="live">Live, ${esc(game.detail)}</span> · ${esc(score)}`;
  return `${esc(when(game.date))} · ${us.winner ? 'Won' : 'Lost'} · ${esc(score)}`;
}

function statGrid(stats) {
  return `<dl class="stats">${STATS.map(([key, label]) => (
    `<div><dt>${label}</dt><dd>${esc(stats[key] ?? '–')}</dd></div>`)).join('')}</dl>`;
}

function gameBlock(player) {
  const { latest, lastPlayed } = player;
  const line = latest?.lines.get(player.id);
  let html = '';
  if (latest) {
    html += `<p class="game">${scoreLine(latest, player.teamId)}</p>`;
    if (line?.stats) return html + statGrid(line.stats);
    // ESPN fills in "coach's decision" for everyone until they check in.
    const reason = String(line?.reason ?? '').toLowerCase().replace('g league', 'G League');
    const waiting = latest.state === 'in' && (!reason || reason.startsWith('coach'));
    html += `<p class="game">${waiting
      ? 'Hasn’t played yet in this game'
      : `Didn’t play${reason ? ` (${esc(reason)})` : ''}`}</p>`;
  }
  if (lastPlayed) {
    const teamId = lastPlayed.lines.get(player.id).teamId;
    return `${html}<p class="game">Last played: ${scoreLine(lastPlayed, teamId)}</p>${
      statGrid(lastPlayed.lines.get(player.id).stats)}`;
  }
  return `${html}<p class="game">${player.failed ? 'Stats didn’t load' : 'No NBA minutes yet this season'}</p>`;
}

function nextBlock(player) {
  const event = player.next;
  if (!event) return `<p class="next"><span>${player.failed ? 'Schedule didn’t load' : 'No upcoming game scheduled'}</span></p>`;
  const comp = event.competitions[0];
  const us = comp.competitors.find((c) => c.team.id === player.teamId);
  const them = comp.competitors.find((c) => c.team.id !== player.teamId);
  const time = event.timeValid === false || comp.timeValid === false ? 'time TBD' : timeFmt.format(new Date(event.date));
  return `<p class="next"><span>Next:</span> ${comp.neutralSite || us?.homeAway === 'home' ? 'vs' : 'at'} ${
    esc(them?.team.displayName ?? 'TBD')} <span>· ${esc(when(event.date))}, ${esc(time)}</span></p>`;
}

function draw(players) {
  // Live games first, then by points per game this season.
  const live = (p) => (p.latest?.state === 'in' ? 1 : 0);
  players.sort((a, b) => live(b) - live(a) || b.ppg - a.ppg || a.name.localeCompare(b.name));
  document.getElementById('players').innerHTML = players.map((p) => `
    <li class="player">
      <div class="top"><h2>${esc(p.name)}</h2><p class="team">${esc(p.team)}</p></div>
      ${gameBlock(p)}
      ${nextBlock(p)}
    </li>`).join('');
}

/* ---------- Refreshing ---------- */

const statusEl = document.getElementById('status');
let timer;
let busy = false;

async function refresh() {
  if (busy) return;
  busy = true;
  clearTimeout(timer);
  let live = false;
  try {
    const roster = await loadRosters();
    const teams = new Map(await Promise.all([...new Set(roster.map((p) => p.teamId))].map(
      async (id) => [id, await loadTeam(id).catch(() => null)])));
    const players = await Promise.all(roster.map(async (p) => {
      const team = teams.get(p.teamId);
      const player = { ...p, ...team, failed: !team, ppg: -1 };
      const needsLastPlayed = !player.latest?.lines.get(p.id)?.stats;
      try {
        const log = await loadLog(p.id);
        player.ppg = pointsPerGame(log, player.season);
        if (needsLastPlayed) player.lastPlayed = await loadLastPlayed(p.id, log);
      } catch {
        if (needsLastPlayed) player.failed = true;
      }
      return player;
    }));
    draw(players);
    live = players.some((p) => p.latest?.state === 'in');
    statusEl.textContent = `Updated ${timeFmt.format(new Date())}. ${
      live ? 'Refreshes every 30 seconds during games.' : 'Stats from ESPN.'}`;
  } catch (err) {
    console.error(err);
    statusEl.innerHTML = 'Couldn’t load the stats from ESPN. <button type="button">Try again</button>';
    statusEl.querySelector('button').addEventListener('click', refresh);
  }
  busy = false;
  if (!document.hidden) timer = setTimeout(refresh, live ? LIVE_REFRESH : IDLE_REFRESH);
}

document.addEventListener('visibilitychange', () => {
  clearTimeout(timer);
  if (!document.hidden) refresh();
});
refresh();
