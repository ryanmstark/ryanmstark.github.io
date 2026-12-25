'use strict';
// A sample busy day for when no tennis is on: the US Open's fourth round, with three real
// matches replayed to their real set scores through made-up points.
window.tennisDemo = (event, draw) => {
  const MIN = 60000; const now = Date.now();
  const LABEL = ['0', '15', '30', '40'];
  const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  const mix = (a, b) => shuffle([...Array(a).fill(0), ...Array(b).fill(1)]);

  // Who wins each game of a set that ends x-y.
  function gamesOf(x, y) {
    const w = x > y ? 0 : 1; const lo = Math.min(x, y); const hi = Math.max(x, y);
    if (hi === 7) return [...mix(5, 5), ...(lo === 5 ? [w, w] : shuffle([w, 1 - w]))];
    return [...(w ? mix(lo, 5) : mix(5, lo)), w];
  }
  // Every score of the match, one frame per point.
  function script(m) {
    const frames = []; const sets = []; let srv = 0;
    m.p[0].sets.forEach((a, n) => {
      const b = m.p[1].sets[n]; const g = [0, 0];
      sets.push(g);
      const add = (pt) => frames.push({ srv, pt, sets: sets.map((s) => [...s]) });
      for (const w of gamesOf(a.g, b.g)) {
        let points;
        do { points = [0, 0]; points.log = []; while (Math.max(...points) < 4 || Math.abs(points[0] - points[1]) < 2) { const p = Math.random() < 0.6 ? w : 1 - w; points[p]++; points.log.push(p); } } while (points[w] < points[1 - w]);
        const s = [0, 0];
        add(['0', '0']);
        for (const p of points.log.slice(0, -1)) {
          s[p]++;
          add(s[0] >= 3 && s[1] >= 3 ? s.map((v, i) => (v > s[1 - i] ? 'AD' : '40')) : s.map((v) => LABEL[v]));
        }
        g[w]++; srv = 1 - srv;
      }
      if (Math.max(a.g, b.g) === 7 && Math.min(a.g, b.g) === 6) {
        const w = a.g > b.g ? 0 : 1; const lose = Math.min(a.tb ?? 5, b.tb ?? 5);
        const s = [0, 0];
        add(['0', '0']);
        const log = lose < 6 ? (w ? mix(lose, 6) : mix(6, lose)) : [...mix(6, 6), ...Array(lose - 6).fill([0, 1]).flat(), w];
        for (const p of log) { s[p]++; add(s.map(String)); }
        g[w]++;
      }
    });
    return frames;
  }

  const sizes = event.matches.filter((m) => m.r === 4 && m.p[0].sets.length && !m.how).sort((a, b) => a.id - b.id);
  const replays = sizes.slice(2, 5).map((m, i) => ({ m, final: structuredClone(m), frames: script(m), at: 0, i }));
  const later = new Set(sizes.slice(5).map((m) => m.id));
  const live = new Set(replays.map((x) => x.m.id));
  const show = (x) => {
    const f = x.frames[x.at];
    x.m.p.forEach((p, i) => { p.srv = f.srv === i; p.pt = f.pt[i]; p.win = false; p.sets = f.sets.map((s, n) => ({ g: s[i], w: n < f.sets.length - 1 && s[i] > s[1 - i], tb: n < f.sets.length - 1 ? x.final.p[i].sets[n].tb : undefined })); });
  };
  const tbd = () => ({ id: null, n: 'TBD', c: '', seed: null, win: false, srv: false, pt: null, sets: [] });
  const over = new Set(event.matches.filter((m) => m.r === 4 && !live.has(m.id) && !later.has(m.id)).flatMap((m) => m.p.filter((p) => p.win).map((p) => p.id)));
  const start = Math.max(...event.matches.filter((m) => m.r === 4).map((m) => m.t));
  let soon = 0;
  for (const m of event.matches) {
    m.t += now - start; // move the tournament to today
    if (m.r === 4 && live.has(m.id)) { m.st = 'in'; m.t = now - 100 * MIN; }
    else if (m.r === 4 && later.has(m.id)) { m.st = 'pre'; m.t = now + ++soon * 75 * MIN; m.p.forEach((p) => Object.assign(p, { win: false, sets: [] })); }
    else if (m.r === 4) m.t = now - 5 * 60 * MIN;
    else if (m.r >= 5 && m.r <= 7) {
      m.st = 'pre'; m.how = ''; m.timed = false; m.t = now + (m.r - 3) * 864e5;
      m.p = m.p.map((p) => (m.r === 5 && over.has(p.id) ? { ...p, win: false, sets: [] } : tbd()));
    } else m.t = Math.min(m.t, now - 864e5);
  }
  event.start = now - 9 * 864e5; event.end = now + 6 * 864e5;
  replays.forEach((x) => { x.at = Math.floor(x.frames.length * (0.35 + 0.22 * x.i)); show(x); });
  const timer = setInterval(() => {
    const x = replays[Math.floor(Math.random() * replays.length)];
    if (!x || document.hidden) return;
    if (++x.at < x.frames.length) show(x);
    else { Object.assign(x.m, { st: 'post', p: x.final.p }); replays.splice(replays.indexOf(x), 1); }
    draw();
  }, 1500);
  return { event, now, stop: () => clearInterval(timer) };
};
