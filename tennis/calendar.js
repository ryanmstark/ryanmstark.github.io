'use strict';

// ATP tournaments on now and coming up, drawn into <a id="atp"> on the Sports tab. Dates only: the tile opens the scores.
// After changing this file, raise its ?v= number in sports/index.html and sw.js.
(() => {
  const API = 'https://site.web.api.espn.com/apis/site/v2/sports/tennis/atp/scoreboard';
  const SAVE_KEY = 'atp-calendar-v1';
  const MAX_AGE = 3 * 3600e3;
  const DAY = 864e5;
  const AHEAD = 45 * DAY; // long enough to reach January from the end of a season

  // ESPN doesn't list the United Cup, so its dates are added by hand each season (unitedcup.com).
  const EXTRA = [{ id: 'united-cup-2027', name: 'United Cup', from: '2027-01-01', to: '2027-01-10' }];

  // Short names by ESPN id, where the full one is mostly sponsors or too long for a phone.
  const NAMES = {
    970: 'Brisbane Open', 611: 'Adelaide Open', 971: 'Hong Kong Open', 836: 'Dallas Open', 4: 'Rotterdam Open', 299: 'Argentina Open',
    25: 'Dubai Championships', 119: 'Qatar Open', 375: 'Rio Open', 620: 'Chile Open', 711: 'Mexican Open', 411: 'Indian Wells',
    713: 'Miami Open', 145: 'US Clay Court', 42: 'Monte-Carlo Masters', 12: 'Munich Open', 338: 'Barcelona Open',
    413: 'Madrid Open', 414: 'Italian Open', 396: 'Geneva Open', 172: 'French Open', 49: 'Stuttgart Open', 27: 'Halle Open',
    129: 'Queen’s Club', 637: 'Mallorca Open', 444: 'Eastbourne Open', 7: 'Swiss Open Gstaad', 22: 'Croatia Open',
    941: 'Swedish Open', 304: 'Austrian Open', 400: 'Estoril Open', 424: 'Los Cabos Open', 888: 'Washington Open',
    421: 'Canadian Open', 5: 'Japan Open', 315: 'Shanghai Masters', 110: 'Lyon Open', 148: 'Stockholm Open',
    23: 'Swiss Indoors Basel', 10: 'Vienna Open', 13: 'Paris Masters', 440: 'European Open', 339: 'ATP Finals',
  };

  const root = document.getElementById('atp');
  if (!root) return;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const iso = (t) => new Date(t).toISOString().slice(0, 10);

  // The men's singles main draw sets the dates: ESPN's own cover qualifying and, where both tours play, the women's week.
  function slim(e) {
    const draw = (e.groupings ?? []).find((g) => g.grouping?.slug === 'mens-singles')?.competitions ?? [];
    const main = draw.filter((c) => +c.round?.id <= 7 || +c.round?.id === 15);
    const days = main.map((c) => Date.parse(c.date)).filter(Boolean);
    const last = Date.parse(e.endDate) - DAY / 2; // an event ends just past midnight after its last day
    return {
      id: e.id,
      name: NAMES[e.id.split('-')[0]] ?? String(e.name).replace(/\s+(presented|presentado) (by|por) .*/i, ''),
      from: iso(days.length ? Math.min(...days) : Date.parse(e.date)),
      to: iso(days.length ? Math.min(Math.max(...days), last) : last),
      // Not "state": ESPN's placeholder finals can say canceled weeks ahead.
      done: main.some((c) => +c.round.id === 7 && c.status?.type?.completed === true),
    };
  }

  // ESPN sometimes has a tournament twice, one of them without a draw.
  const tidy = (events) => events.filter((e) => e.groupings?.some((g) => g.competitions?.length)
    || !events.some((o) => o !== e && o.name === e.name)).map(slim);

  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(SAVE_KEY)); } catch { /* storage is off: load fresh */ }
  let failed = false;

  const format = (day, options) => new Date(day).toLocaleDateString('en-US', { timeZone: 'UTC', ...options });
  const dates = ({ from, to }) => `${format(from, { month: 'short', day: 'numeric' })}–${
    format(to, from.slice(0, 7) === to.slice(0, 7) ? { day: 'numeric' } : { month: 'short', day: 'numeric' })}`;

  function draw() {
    const now = Date.now();
    const list = [...EXTRA, ...(saved?.list ?? [])]
      // Dates are the tournament's own. Its last day can run past midnight UTC in the Americas.
      .filter((t) => !t.done && now < Date.parse(t.to) + DAY * 1.25)
      .sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
    const on = list.filter((t) => Date.parse(t.from) <= now);
    const next = list.filter((t) => Date.parse(t.from) > now);
    // Three lines at most, one of them for what is next. "+1" stands for active ones that don't fit.
    const line = (label, t, cls = '', more = 0) => `<span class="atp-line ${cls}"><b>${label}</b><span>${esc(t.name)}${
      more ? ` <small>+${more}</small>` : ''}</span><time>${esc(dates(t))}</time></span>`;
    const active = on.slice(0, next.length ? 2 : 3);
    const upcoming = next.slice(0, (saved ? 3 : 2) - active.length);
    const note = saved ? '' : `<span class="atp-line"><span>${failed ? 'ESPN’s list didn’t load' : 'Loading…'}</span></span>`;
    root.querySelector('.atp-list').innerHTML = [
      ...active.map((t, i) => line(i ? '' : 'Active', t, 'atp-on', i === active.length - 1 ? on.length - active.length : 0)),
      ...upcoming.map((t, i) => line(i ? '' : 'Upcoming', t)),
    ].join('') + note
      || '<span class="atp-line"><span>None scheduled</span></span>';
  }

  async function refresh() {
    if (document.hidden) return;
    if (!saved || Date.now() - saved.at > MAX_AGE) {
      try {
        const ymd = (t) => iso(t).replaceAll('-', '');
        const res = await fetch(`${API}?dates=${ymd(Date.now() - DAY)}-${ymd(Date.now() + AHEAD)}&limit=500`);
        if (!res.ok) throw new Error(`${res.status} from ESPN`);
        saved = { at: Date.now(), list: tidy((await res.json()).events ?? []) };
        try { localStorage.setItem(SAVE_KEY, JSON.stringify(saved)); } catch { /* fine without it */ }
      } catch (err) { failed = true; console.warn(err); }
    }
    draw();
  }

  document.addEventListener('visibilitychange', refresh);
  draw();
  refresh();
})();
