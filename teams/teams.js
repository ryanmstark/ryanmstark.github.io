'use strict';

// Scores for the favorite teams, drawn into <section id="teams"> on the home page's Sports tab.
// After changing this file or teams.css, raise its ?v= number where it is loaded and in sw.js.
(() => {
  // Use site.web.api, not site.api: browsers are refused by the second one.
  const API = 'https://site.web.api.espn.com/apis/site/v2/sports';
  const SAVE_KEY = 'favorite-teams-v1';
  const SCHEDULE_AGE = 15 * 60 * 1000;
  const LIVE_REFRESH = 20 * 1000;
  const IDLE_REFRESH = 5 * 60 * 1000;
  const DAY = 864e5;
  const QUIET = 30 * DAY; // no game this close either way puts a team at the end

  // name, ESPN's league path, ESPN's team id, logo
  const TEAMS = [
    ['Lions', 'football/nfl', '8', 'nfl/500-dark/det'],
    ['Pistons', 'basketball/nba', '8', 'nba/500-dark/det'],
    ['Tigers', 'baseball/mlb', '6', 'mlb/500-dark/det'],
    ['Michigan Football', 'football/college-football', '130', 'ncaa/500-dark/130'],
    ['Illinois Football', 'football/college-football', '356', 'ncaa/500-dark/356'],
    ['Michigan Basketball', 'basketball/mens-college-basketball', '130', 'ncaa/500-dark/130'],
    ['Illinois Basketball', 'basketball/mens-college-basketball', '356', 'ncaa/500-dark/356'],
    ['49ers', 'football/nfl', '25', 'nfl/500-dark/sf'],
    ['Warriors', 'basketball/nba', '9', 'nba/500-dark/gs'],
    ['UCLA Basketball', 'basketball/mens-college-basketball', '26', 'ncaa/500-dark/26'],
    ['UCLA Football', 'football/college-football', '26', 'ncaa/500-dark/26'],
  ].map(([name, league, id, logo]) => ({ name, league, id, logo, key: `${league}/${id}` }));

  const root = document.getElementById('teams');
  if (!root) return;

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const time = (iso) => new Date(iso).getTime();

  async function getJson(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${res.status} from ${url}`);
    return res.json();
  }

  /* ---------- Games ---------- */

  // The few facts a row needs, from a schedule entry or a single game: both have the same shape.
  function slim(event, teamId) {
    const comp = event.competitions?.[0];
    const us = comp?.competitors?.find((c) => String(c.team?.id) === teamId);
    const them = comp?.competitors?.find((c) => String(c.team?.id) !== teamId);
    if (!us || !them) return null;
    const type = (comp.status ?? event.status)?.type ?? {};
    const score = (c) => c.score?.displayValue ?? c.score ?? '';
    return {
      id: String(event.id),
      date: event.date,
      timed: event.timeValid !== false && comp.timeValid !== false,
      state: type.state, // pre, in or post
      off: /POSTPONED|CANCELED|CANCELLED/.test(type.name ?? ''),
      detail: type.shortDetail,
      us: score(us),
      them: score(them),
      won: us.winner === true,
      lost: them.winner === true,
      opponent: them.team.abbreviation ?? them.team.shortDisplayName ?? 'TBD',
      at: comp.neutralSite || us.homeAway === 'home' ? 'vs' : '@',
    };
  }

  // ESPN's schedule holds one part of one season, so the last game can be in the part or year
  // before it, and the next one in the playoffs.
  async function loadTeam(team, before) {
    const base = `${API}/${team.league}/teams/${team.id}/schedule`;
    const first = await getJson(base);
    const year = first.requestedSeason?.year ?? first.season?.year;
    const games = new Map();
    const add = (data) => (data.events ?? []).forEach((e) => {
      const game = slim(e, team.id);
      if (game && !game.off) games.set(game.id, game);
    });
    const more = async (season, part) => add(await getJson(`${base}?season=${season}&seasontype=${part}`));
    const has = (state) => [...games.values()].some((g) => g.state === state);

    add(first);
    if (!has('pre')) await more(year, 3);
    // Nothing has been played since the last look, so its result still stands.
    const known = before?.last && before.next.every((g) => time(g.date) > Date.now()) ? before.last : null;
    if (known && !has('post')) games.set(known.id, known);
    if (!has('post')) await more(year, 2);
    if (!has('post')) await more(year - 1, 3);
    if (!has('post')) await more(year - 1, 2);

    const sorted = [...games.values()].sort((a, b) => time(a.date) - time(b.date));
    return {
      at: Date.now(),
      record: first.team?.recordSummary ?? '',
      standing: first.team?.standingSummary ?? '',
      last: sorted.filter((g) => g.state === 'post').pop() ?? null,
      // Entries that never got a result stay "scheduled", so ignore old ones.
      next: sorted.filter((g) => g.state !== 'post' && time(g.date) > Date.now() - DAY).slice(0, 2),
    };
  }

  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(SAVE_KEY)) ?? {}; } catch { /* storage is off: load fresh */ }
  const live = new Map(); // team key: the game being played, never saved, because old live scores mislead

  // Loads a team's schedule when it is due, and the score itself while a game is on.
  async function update(team) {
    let data = saved[team.key];
    if (!data || Date.now() - data.at > SCHEDULE_AGE) data = saved[team.key] = await loadTeam(team, data);
    const due = data.next.find((g) => time(g.date) <= Date.now());
    if (!due) { live.delete(team.key); return; }
    const game = slim(await getJson(`${API}/${team.league}/scoreboard/${due.id}`), team.id);
    if (game?.state === 'in') { live.set(team.key, game); return; }
    live.delete(team.key);
    if (game?.off) data.next = data.next.filter((g) => g !== due);
    if (game?.state === 'post' && !game.off) {
      data.last = game;
      data.next = data.next.filter((g) => g !== due);
      data.at = 0; // the record has changed too: ask for the schedule at the next refresh
    }
  }

  /* ---------- Drawing ---------- */

  const format = (options) => new Intl.DateTimeFormat('en-US', options);
  const clock = format({ hour: 'numeric', minute: '2-digit' });
  const midnight = (d) => new Date(d).setHours(0, 0, 0, 0);
  // Calendar days from today in the visitor's time zone: -1 is yesterday.
  const daysAway = (iso) => Math.round((midnight(iso) - midnight(Date.now())) / DAY);

  function day(game) {
    // A game with no time yet is listed at midnight Eastern, which is the evening before out west.
    const zone = game.timed ? {} : { timeZone: 'America/New_York' };
    const d = new Date(game.date);
    const days = daysAway(game.date);
    if (game.timed && (days === 0 || days === -1)) return days ? 'Yesterday' : 'Today';
    if (days > 0 && days < 6) return format({ weekday: 'short', ...zone }).format(d);
    return format({ month: 'short', day: 'numeric', ...zone }).format(d);
  }
  const rival = (g) => `${g.at} ${g.opponent}`;

  const line = (label, value, detail, name = '') => `<p class="${name}"><b>${label}</b> <span class="tm-score">${
    value}</span> <span class="tm-when">${esc(detail)}</span></p>`;

  function previous(game) {
    if (!game) return '';
    const mark = game.won ? 'W' : game.lost ? 'L' : 'T';
    return line('Previous', `<b class="tm-${mark}">${mark}</b> ${esc(game.us)}–${esc(game.them)} <span>${
      esc(rival(game))}</span>`, day(game));
  }

  function upcoming(game) {
    if (!game) return line('Upcoming', '<span>None scheduled</span>', '');
    const today = game.timed && daysAway(game.date) === 0;
    return line('Upcoming', `<span>${esc(rival(game))}</span>`,
      `${day(game)}${game.timed ? ` ${clock.format(new Date(game.date))}` : ''}`, today ? 'tm-today' : '');
  }

  function row(team) {
    const data = saved[team.key];
    const now = live.get(team.key);
    let games = `<p class="tm-small">${failed.has(team.key) ? 'Didn’t load' : 'Loading…'}</p>`;
    if (data) {
      games = (now
        ? line('Live', `${esc(now.us)}–${esc(now.them)} <span>${esc(rival(now))}</span>`, now.detail, 'tm-on')
        : upcoming(data.next[0])) + previous(data.last);
    }
    const [name, sport] = team.name.split(' ');
    return `<li class="${now ? 'tm-live' : ''}">
      <img src="https://a.espncdn.com/combiner/i?img=/i/teamlogos/${team.logo}.png&amp;w=96&amp;h=96" width="40" height="40" alt="" loading="lazy">
      <div class="tm-body">
        <h3>${esc(name)} <small>${esc([sport, data?.record].filter(Boolean).join(' · '))}</small></h3>
        <div class="tm-games">${games}</div>
      </div>
    </li>`;
  }

  // Live, then later today, then finished today, then the order above, then teams out of season.
  function rank(team) {
    const data = saved[team.key];
    if (live.has(team.key)) return 0;
    if (!data) return 3;
    const [next] = data.next;
    if (next && daysAway(next.date) === 0) return 1;
    if (data.last && daysAway(data.last.date) === 0) return 2;
    const near = (g) => g && Math.abs(time(g.date) - Date.now()) < QUIET;
    return near(next) || near(data.last) ? 3 : 4;
  }

  const failed = new Set();
  let drawn = '';
  function draw() {
    const html = `<ul class="tm-list">${[...TEAMS].sort((a, b) => rank(a) - rank(b)).map(row).join('')}</ul>${
      failed.size ? '<p class="tm-note">Some scores didn’t load. <button type="button">Try again</button></p>' : ''}`;
    if (html === drawn) return;
    root.innerHTML = drawn = html;
  }

  /* ---------- Refreshing ---------- */

  let showing = false;
  let busy = false;
  let timer;

  async function refresh() {
    clearTimeout(timer);
    if (busy || !showing || document.hidden) return;
    busy = true;
    await Promise.all(TEAMS.map((team) => update(team)
      .then(() => failed.delete(team.key), () => failed.add(team.key))));
    busy = false;
    draw();
    try { localStorage.setItem(SAVE_KEY, JSON.stringify(saved)); } catch { /* fine without it */ }
    // Wake up when the next game starts, if that is sooner.
    const starts = TEAMS.flatMap((t) => saved[t.key]?.next ?? []).map((g) => time(g.date) - Date.now());
    const soon = Math.min(IDLE_REFRESH, ...starts.map((ms) => Math.max(ms, LIVE_REFRESH)));
    timer = setTimeout(refresh, live.size ? LIVE_REFRESH : soon);
  }

  root.addEventListener('click', (e) => { if (e.target.closest('.tm-note button')) refresh(); });
  document.addEventListener('visibilitychange', refresh);
  // Nothing loads until the Sports tab is open.
  new IntersectionObserver(([entry]) => {
    showing = entry.isIntersecting;
    refresh();
  }, { rootMargin: '200px' }).observe(root);
  draw();
})();
