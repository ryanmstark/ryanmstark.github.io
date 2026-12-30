'use strict';
// Events ESPN doesn't carry. The schedule is written here by hand; scores come from
// SportScore's free feed, whose terms ask for a visible link on every page that shows them.
//
// from: which match feeds each side, "w" for its winner and "l" for its loser.
// res:  a final score kept here, so the feed is no longer asked for it:
//       { sets: [[7, 6, 4], [6, 3]], win: 0, how: '' }  (the third number is the tiebreak loser's points)

const SPORTSCORE = 'https://sportscore.com/api';
const THIRD = 8; // the match for third place; its own round number, outside the draw

const KINGS = {
  alcaraz: { id: '3782', n: 'Carlos Alcaraz', c: 'esp' },
  djokovic: { id: '296', n: 'Novak Djokovic', c: 'ser' },
  medvedev: { id: '2383', n: 'Daniil Medvedev', c: 'rus' },
  musetti: { id: '3764', n: 'Lorenzo Musetti', c: 'ita' },
  ruud: { id: '2989', n: 'Casper Ruud', c: 'nor' },
  zverev: { id: '2375', n: 'Alexander Zverev', c: 'ger' },
};
const EXTRAS = [{
  id: '990001-2026', tour: 'm', name: 'Six Kings Slam', venue: 'Riyadh, Saudi Arabia', level: 'none',
  start: '2026-12-27T00:00Z', end: '2026-12-31T00:00Z', people: KINGS,
  matches: [
    { id: 'sk1', r: 5, at: '2026-12-27T16:30Z', who: ['medvedev', 'musetti'], res: { sets: [[5, 7], [3, 6]], win: 1 } },
    { id: 'sk2', r: 5, at: '2026-12-27T18:00Z', who: ['zverev', 'ruud'], res: { sets: [[7, 6, 5], [6, 3]], win: 0 } },
    { id: 'sk3', r: 6, at: '2026-12-28T16:30Z', who: ['alcaraz', 'musetti'], from: [null, 'w sk1'], res: { sets: [[4, 6], [5, 7]], win: 1 } },
    { id: 'sk4', r: 6, at: '2026-12-28T18:00Z', who: ['djokovic', 'zverev'], from: [null, 'w sk2'], res: { sets: [[6, 3], [6, 4]], win: 0 } },
    { id: 'sk5', r: THIRD, at: '2026-12-30T16:30Z', who: ['alcaraz', 'zverev'], from: ['l sk3', 'l sk4'], res: { sets: [[6, 3], [6, 1]], win: 0 } },
    { id: 'sk6', r: 7, at: '2026-12-30T18:00Z', who: ['musetti', 'djokovic'], from: ['w sk3', 'w sk4'], res: { sets: [[6, 2], [5, 7], [7, 6, 4]], win: 0 } },
  ],
}];

const extraEvents = EXTRAS.map((x) => ({
  id: x.id, tid: x.id.split('-')[0], year: +x.id.split('-')[1], tour: x.tour, name: x.name, venue: x.venue, level: x.level,
  start: Date.parse(x.start), end: Date.parse(x.end), extra: x, stale: false, last: null,
  matches: x.matches.map((m) => ({
    id: m.id, r: m.r, t: Date.parse(m.at), timed: true, st: m.res ? 'post' : 'pre', how: m.res?.how || '', court: '',
    from: m.from, fixed: Boolean(m.res),
    p: m.who.map((key, i) => ({
      ...(x.people[key] || { id: null, n: 'TBD', c: '' }), seed: null, srv: false, pt: null, win: m.res?.win === i,
      sets: (m.res?.sets || []).map((s) => ({ g: s[i], w: s[i] > s[1 - i], tb: s[i] < s[1 - i] ? s[2] : undefined })),
    })),
  })),
}));
extraEvents.forEach(advance);
const extraEvent = (tour, id) => extraEvents.find((e) => e.tour === tour && e.id === id) || null;
const extrasNow = (tour) => extraEvents.filter((e) => e.tour === tour && Date.now() > e.start - DAY && Date.now() < e.end + DAY / 2);

// Puts winners and losers into the matches that wait for them.
function advance(e) {
  for (const m of e.matches) {
    m.from?.forEach((from, i) => {
      if (!from || m.p[i].id) return;
      const [want, id] = from.split(' ');
      const f = e.matches.find((x) => x.id === id);
      const won = f.st === 'post' ? f.p.findIndex((p) => p.win) : -1;
      if (won < 0) return;
      const { id: pid, n, c } = f.p[want === 'w' ? won : 1 - won];
      Object.assign(m.p[i], { id: pid, n, c });
    });
  }
}

const findPlayer = (e, name) => Object.entries(e.extra.people).find(([key]) => String(name).toLowerCase().split(/[\s-]+/).includes(key))?.[1];

// The feed's listing for a match: same day, with every player already known in it.
function listingFor(e, m, listings) {
  const known = m.p.filter((p) => p.id).map((p) => p.id);
  return listings.map((x) => ({ x, ids: [findPlayer(e, x.home)?.id, findPlayer(e, x.away)?.id] }))
    .find(({ x, ids }) => ids[0] && ids[1] && x.status !== 'cancelled' && known.length && known.every((id) => ids.includes(id)));
}

function readDetail(e, m, d) {
  const home = findPlayer(e, d.home); const away = findPlayer(e, d.away);
  if (!home || !away) return;
  if (m.p.some((p) => p.id && p.id !== home.id && p.id !== away.id)) return;
  // An empty side is whoever the feed names besides the player already there.
  m.p.forEach((p, i) => { if (!p.id) { const q = m.p[1 - i].id === home.id ? away : home; Object.assign(p, { id: q.id, n: q.n, c: q.c }); } });
  const flip = m.p[0].id !== home.id;
  const pair = (h, a) => (flip ? [a, h] : [h, a]);

  m.st = d.status === 'live' || d.status === 'interrupted' ? 'in' : d.status === 'finished' || d.status === 'abandoned' ? 'post' : 'pre';
  m.how = { cancelled: 'Canceled', postponed: 'Postponed', interrupted: 'Suspended', abandoned: 'Abandoned' }[d.status]
    || { Interrupted: 'Suspended', Retired: 'Retired', Walkover: 'Walkover' }[d.status_text] || '';
  if (m.st === 'pre' && Date.parse(d.time)) m.t = Date.parse(d.time);

  const periods = (d.periods || []).filter((s) => Number.isFinite(+s.home) && Number.isFinite(+s.away));
  const log = d.point_by_point || [];
  const tally = pair(+d.home_score || 0, +d.away_score || 0);
  m.p.forEach((p, i) => {
    p.sets = periods.map((s, n) => {
      const g = pair(+s.home, +s.away);
      const over = m.st === 'post' ? !(m.how && n === periods.length - 1 && Math.max(...g) < 6) : n < periods.length - 1;
      const tie = log.find((x) => x.set === n + 1)?.games?.at(-1);
      const loser = over && tie?.tiebreak && Math.max(...g) === 7 && tie.points?.length && g[i] < g[1 - i];
      return { g: g[i], w: over && g[i] > g[1 - i], tb: loser ? pair(...tie.points.at(-1))[i] : undefined };
    });
    // After a retirement the leader isn't always the winner: that comes from the next match.
    p.win = m.st === 'post' && !m.how && tally[i] > tally[1 - i];
    p.srv = false; p.pt = null;
  });

  // The game being played. A game already counted in the set score is over, so the next one is at 0-0.
  const set = log.at(-1); const game = set?.games?.at(-1);
  if (m.st !== 'in' || !game || !periods.length) return;
  const now = periods.at(-1);
  const playing = set.set === periods.length && (game.tiebreak || game.game > +now.home + +now.away);
  if (set.set < periods.length - 1 || (!playing && set.set === periods.length && game.game < +now.home + +now.away)) return; // the log is behind the score
  const points = playing ? pair(...(game.points?.at(-1) || ['0', '0'])) : ['0', '0'];
  const server = (game.server === 'a') === playing ? home.id : away.id;
  m.p.forEach((p, i) => { p.pt = String(points[i]); p.srv = p.id === server; });
}

const listed = new Map(); // match id -> its address in the feed
async function refreshMatch(e, m, listings) {
  if (!listed.has(m.id)) {
    const slug = /\/match\/([^/]+)\//.exec(listingFor(e, m, listings)?.x.url)?.[1];
    if (!slug) return;
    listed.set(m.id, { slug });
  }
  const at = listed.get(m.id);
  const { match } = await getJson(`${SPORTSCORE}/widget/match/?sport=tennis&${at.id ? `id=${encodeURIComponent(at.id)}` : `slug=${encodeURIComponent(at.slug)}`}`);
  // The same two players can meet again within days, so check the date before trusting the address.
  if (!match || Math.abs(Date.parse(match.time) - m.t) > DAY * 0.75) return;
  if (match.id) at.id = match.id;
  readDetail(e, m, match);
  m.fixed = m.st === 'post'; // a finished match is asked for once
}

// A match that ended early has no winner of its own: it's whoever turns up in the next round.
function settle(e) {
  for (const m of e.matches.filter((x) => x.st === 'post' && !x.p.some((p) => p.win))) {
    const next = e.matches.find((x) => x.from?.includes(`w ${m.id}`));
    const through = m.p.find((p) => next?.p.some((q) => q.id && q.id === p.id));
    if (through) through.win = true;
  }
  advance(e);
}

async function refreshExtras(tour) {
  const open = extraEvents.filter((e) => e.tour === tour && e.id === state.event);
  await Promise.all([...new Set([...extrasNow(tour), ...open])].map(async (e) => {
    const due = e.matches.filter((m) => !m.fixed && Date.now() > m.t - 36e5);
    if (!due.length) return;
    try {
      // Day by day, because a day's results decide who plays the next.
      const dayOf = (m) => new Date(m.t).toISOString().slice(0, 10);
      for (const day of [...new Set(due.map(dayOf))].sort()) {
        const today = due.filter((m) => dayOf(m) === day);
        const listings = today.every((m) => listed.has(m.id)) ? []
          : (await getJson(`${SPORTSCORE}/v1/fixtures/?sport=tennis&date=${day}&limit=200`)).matches || [];
        await Promise.all(today.map((m) => refreshMatch(e, m, listings)));
        settle(e);
      }
      e.stale = false;
    } catch (err) { console.warn(err); e.stale = true; }
  }));
}

const credit = (e) => (e.extra ? `<p class="muted" style="padding:10px 4px 2px">Scores: <a href="https://sportscore.com/" target="_blank" rel="noopener">Powered by SportScore</a>${e.matches.every((m) => m.fixed) ? '' : e.stale ? '. It isn’t answering, trying again.' : '. Games and sets only while live, a minute or two behind.'}</p>` : '');
