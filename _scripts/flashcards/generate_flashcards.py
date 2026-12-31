"""
Daily flashcard generator.

Each day's cards are saved to flashcards/YYYY-MM-DD.json. Files older than
7 days are deleted. flashcards/index.html is rebuilt each run as a JS app
shell with the available date list embedded for week-history navigation.

If flashcards/favorites.json exists (committed by the user after exporting
from the browser UI), its titles are passed to Groq as style/depth examples.
"""

import html
import json
import os
import re
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlsplit

from groq import Groq

OUTPUT_DIR = Path(__file__).parent.parent.parent / "flashcards"
FAVORITES_PATH = OUTPUT_DIR / "favorites.json"
HISTORY_DAYS = 7

# llama-3.3-70b-versatile was retired by Groq on 2026-08-16.
MODEL = "openai/gpt-oss-120b"
# Groq allows 8,000 tokens a minute for this model, so requests are spaced out.
MAX_REPLY_TOKENS = 6000
SECONDS_BETWEEN_REQUESTS = 60

TOPICS = [
    {
        "id": "ee_comms",
        "label": "EE · Comms & Space",
        "color": "#8DB4F5",
        "rss": ["https://spacenews.com/feed/"],
        "prompt": (
            "You are an expert electrical engineer specializing in communications systems "
            "and space technology. Write a flashcard about a recent or notable development "
            "in RF communications, satellite systems, phased arrays, link budgets, orbital "
            "mechanics, or space missions. Use any provided headlines for inspiration. "
            "Assume the reader has an MS in EE with a communications focus."
        ),
    },
    {
        "id": "ee_core",
        "label": "EE · Core Concepts",
        "color": "#7FC8EE",
        "rss": [],
        "prompt": (
            "You are an expert electrical engineer. Write a flashcard on a specific, "
            "non-trivial concept from signal processing, analog/RF circuit design, control "
            "systems, power electronics, or electromagnetics. Rotate across subdisciplines "
            "and avoid repeating obvious fundamentals. Include equations or quantitative "
            "reasoning where helpful. Assume the reader has an MS in EE."
        ),
    },
    {
        "id": "news",
        "label": "News",
        "color": "#FF9A91",
        "rss": [
            "https://feeds.bbci.co.uk/news/world/rss.xml",
            "https://rss.nytimes.com/services/xml/rss/nyt/HomePage.xml",
        ],
        "prompt": (
            "You are a clear-eyed journalist. Write a flashcard summarizing one important "
            "current event or geopolitical development. Present facts neutrally. "
            "Use the provided headlines as your source material — pick the most substantive "
            "story. Avoid opinion. Explain what happened and why it matters."
        ),
    },
    {
        "id": "history",
        "label": "History",
        "color": "#F2A65A",
        "rss": [],
        "prompt": (
            "You are a historian specializing in US and world history from WW1 to the present. "
            "Write a flashcard on a specific, illuminating historical event, decision, or figure. "
            "Choose topics that reveal how the modern world was shaped. "
            "Name dates, people, and consequences. Rotate through different eras and regions."
        ),
    },
    {
        "id": "ai",
        "label": "AI & Tools",
        "color": "#7FDDC4",
        "rss": [],
        "prompt": (
            "You are an AI researcher and practitioner. Write a flashcard about a specific "
            "AI technique, recent model development, research result, or practical tool. "
            "Topics can include transformer architectures, training methods, inference "
            "optimization, agent frameworks, or evaluation approaches. "
            "Be technically precise. Assume the reader can read Python and understands ML basics."
        ),
    },
]

_CSS = """main { --page: 720px; }
.page-head { --page: 720px; }
#week-nav { margin-bottom: 8px; }

.deck-nav { display: flex; justify-content: center; min-height: 44px; }
/* Room for a card while it loads, so the buttons below don't jump */
#cards-container:has([role="status"]) { min-height: 100vh; }
/* A small dot inside a finger-sized button */
.dot { width: 44px; height: 44px; border: none; background: none; }
.dot::before { content: ""; display: block; width: 12px; height: 12px; margin: auto; border-radius: 50%; background: #4A5260; }
.dot[aria-current="true"]::before { background: var(--cc); box-shadow: 0 0 0 4px var(--surface-2); }

.card { display: none; border-top: 4px solid var(--cc); scroll-margin-top: 12px; }
.card.visible { display: block; }
.card:focus { outline: none; }
.card-top { display: flex; justify-content: space-between; align-items: center; }
.card-label, .why-label, .saved-topic { font-size: 13px; font-weight: 600; color: var(--cc); }
.save-btn { width: 44px; height: 44px; margin: -8px -10px -4px 0; border: none; background: none; font-size: 24px; line-height: 1; color: var(--muted); flex-shrink: 0; }
.save-btn[aria-pressed="true"] { color: var(--accent); }
.card h2 { font-size: 20px; margin: 4px 0 14px; overflow-wrap: anywhere; }
.card-body p { margin-bottom: 12px; line-height: 1.6; overflow-wrap: anywhere; }
.card-body p:last-child { margin-bottom: 0; }
.why-section { margin-top: 18px; padding: 12px 16px; background: var(--surface-2); border-radius: 14px; }
.why-label { margin-bottom: 4px; }
.why-section p { font-size: 15px; line-height: 1.6; }
.card sup, .card sub, .saved-item sup, .saved-item sub { font-size: 0.72em; line-height: 0; }
.frac { display: inline-flex; flex-direction: column; vertical-align: middle; text-align: center; font-size: 0.85em; line-height: 1.3; }
.frac > span + span { border-top: 1px solid currentColor; }
code { font-size: 0.9em; overflow-wrap: anywhere; }

/* Graphics: a flow, a timeline, bars or a curve */
.fig { margin: 18px 0; padding: 14px 16px 16px; background: #12161C; border: 1px solid var(--border); border-radius: 16px; }
.fig figcaption { font-family: var(--display); font-size: 15px; font-weight: 700; margin-bottom: 12px; }
.fig ol { list-style: none; }
.fig small { display: block; font-size: 13px; line-height: 1.4; color: var(--muted); }
.flow li { position: relative; padding: 9px 14px; border-radius: 12px; font-size: 15px; font-weight: 600; text-align: center;
  background: color-mix(in srgb, var(--cc) 16%, #12161C); border: 1px solid color-mix(in srgb, var(--cc) 45%, #12161C); }
.flow small { font-weight: 400; color: #C3C9D3; }
.flow li + li { margin-top: 26px; }
.flow li + li::before { content: ""; position: absolute; left: 50%; top: -24px; width: 2px; height: 15px; margin-left: -1px; background: var(--cc); }
.flow li + li::after { content: ""; position: absolute; left: 50%; top: -11px; margin-left: -6px; border: 6px solid transparent; border-top: 8px solid var(--cc); border-bottom: 0; }
@media (min-width: 640px) {
  .flow ol { display: flex; gap: 28px; }
  .flow li { flex: 1; display: flex; flex-direction: column; justify-content: center; padding: 10px 8px; font-size: 14px; }
  .flow li + li { margin-top: 0; }
  .flow li + li::before { left: -25px; top: 50%; width: 15px; height: 2px; margin: -1px 0 0; }
  .flow li + li::after { left: -11px; top: 50%; margin: -6px 0 0; border: 6px solid transparent; border-left: 8px solid var(--cc); border-right: 0; }
}
.timeline li { position: relative; padding: 0 0 14px 24px; font-size: 15px; line-height: 1.4; }
.timeline li:last-child { padding-bottom: 0; }
.timeline li::before { content: ""; position: absolute; left: 0; top: 5px; width: 12px; height: 12px; border-radius: 50%; background: var(--cc); }
.timeline li:not(:last-child)::after { content: ""; position: absolute; left: 5px; top: 20px; bottom: -3px; width: 2px; background: color-mix(in srgb, var(--cc) 40%, #12161C); }
.timeline b { display: block; color: var(--cc); font-size: 14px; }
.bars li { font-size: 14px; }
.bars li + li { margin-top: 12px; }
.bars p { display: flex; justify-content: space-between; gap: 12px; margin-bottom: 4px; }
.bars b { white-space: nowrap; }
.bars i { display: block; height: 14px; min-width: 3px; border-radius: 4px; background: var(--cc); }
.curve svg { display: block; width: 100%; height: auto; }
.curve .key { display: flex; flex-wrap: wrap; gap: 4px 16px; margin-bottom: 8px; font-size: 13px; }
.curve .key span::before { content: ""; display: inline-block; width: 18px; height: 3px; margin-right: 7px; vertical-align: middle; border-radius: 2px; background: var(--line); }

.card-sources { margin-top: 16px; padding-top: 12px; border-top: 1px solid var(--border); font-size: 14px; color: var(--muted); }
.card-sources a { display: block; width: fit-content; max-width: 100%; padding: 6px 0; overflow-wrap: anywhere; }

.prev-next { display: flex; gap: 12px; margin-top: 14px; }
.prev-next .btn { flex: 1; min-height: 52px; font-size: 16px; }

.saved-panel { margin-top: 28px; padding: 0; overflow: hidden; }
#saved-toggle { width: 100%; min-height: 52px; padding: 0 18px; text-align: left; font-size: 15px; font-weight: 600; background: none; border: none; }
#saved-content { border-top: 1px solid var(--border); padding: 6px 18px 18px; }
.saved-item { border-bottom: 1px solid var(--border); }
.saved-item > summary { padding: 12px 0; font-size: 15px; }
.saved-topic { margin: 0 8px 0 4px; }
.saved-title { display: block; margin: 2px 0 0 18px; overflow-wrap: anywhere; }
.saved-item .btn { margin: 14px 0 16px; }
.saved-date, .no-saved, .export-note { font-size: 13px; color: var(--muted); }
.no-saved { padding: 10px 0; }
#export-btn { margin: 14px 0 8px; }"""

_JS = r"""
let currentDate = AVAILABLE_DATES[0] || null;
let currentDeck = null;
let currentCard = 0;

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function(c) { return '&#' + c.charCodeAt(0) + ';'; });
}
function safeUrl(u) { return /^https?:\/\//i.test(u || '') ? esc(u) : '#'; }

// Card text can hold simple LaTeX, `code` and **bold**. This turns the common cases into HTML.
const SYMBOLS = { in: ' ∈ ', Delta: 'Δ', Omega: 'Ω', Sigma: 'Σ', Phi: 'Φ', alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε',
  zeta: 'ζ', eta: 'η', theta: 'θ', kappa: 'κ', lambda: 'λ', mu: 'µ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ', phi: 'φ', varphi: 'φ',
  psi: 'ψ', omega: 'ω', propto: '∝', cdot: '·', times: '×', approx: '≈', leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ll: '≪', gg: '≫', pm: '±',
  infty: '∞', partial: '∂', nabla: '∇', sum: '∑', int: '∫', rightarrow: '→', to: '→', circ: '°', ldots: '…', dots: '…' };
function mathHtml(s) {
  s = s.replace(/\t(ext|imes|au|heta)/g, '\\t$1') // a tab where a \\t command was
    .replace(/\\[()\[\]]/g, '')
    .replace(/\\[,;!: ]/g, ' ').replace(/\\([%$#])/g, '$1')
    .replace(/\\(left|right|[bB]igg?[lr]?|displaystyle)(?![a-zA-Z])/g, '')
    .replace(/(\\[a-zA-Z]+)(?=\\[a-zA-Z])/g, '$1 ') // keep neighbouring commands apart
    .replace(/\\(text|mathrm|mathbf|mathit|mathbb|mathcal|operatorname)\{([^{}]*)\}/g, '$2')
    .replace(/\\([a-zA-Z]+)/g, function(m, name) { return SYMBOLS[name] || (/^(frac|sqrt)$/.test(name) ? m : name); });
  for (let before = ''; before !== s;) { // inside out, for nested braces
    before = s;
    s = s.replace(/_\{([^{}]*)\}/g, '<sub>$1</sub>')
      .replace(/\^\{([^{}]*)\}/g, '<sup>$1</sup>')
      .replace(/\\sqrt\{([^{}]*)\}/g, '√($1)')
      .replace(/\\frac\{([^{}]*)\}\{([^{}]*)\}/g, '<span class="frac"><span>$1</span><span>$2</span></span>');
  }
  return s
    .replace(/([\u0370-\u03ff])_([A-Za-z0-9]{1,5})(?![A-Za-z0-9_])/g, '$1<sub>$2</sub>')
    .replace(/(^|[^A-Za-z_])([A-Za-z\u0370-\u03ff]{1,4})_([A-Za-z0-9\u0370-\u03ff]{1,5})(?![A-Za-z0-9_])/g, '$1$2<sub>$3</sub>')
    .replace(/([A-Za-z0-9)\u0370-\u03ff>])\^([0-9A-Za-z])/g, '$1<sup>$2</sup>');
}
function rich(s) {
  return esc(s).split(/(`[^`]*`)/).map(function(part) {
    return part[0] === '`' ? '<code>' + part.slice(1, -1) + '</code>' : mathHtml(part).replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
      .replace(/(^|[\s(])\*([^*\s](?:[^*]*[^*\s])?)\*(?![\w*])/g, '$1<i>$2</i>');
  }).join('');
}

// A graphic from its description: { type: flow | timeline | bars | curve, title, ... }
function figureHtml(f) {
  const wrap = function(inner) {
    return '<figure class="fig ' + f.type + '"><figcaption>' + rich(f.title) + '</figcaption>' + inner + '</figure>';
  };
  if (f.type === 'flow') {
    return wrap('<ol>' + f.steps.map(function(s) {
      return '<li><span>' + rich(s.label) + '</span>' + (s.note ? '<small>' + rich(s.note) + '</small>' : '') + '</li>';
    }).join('') + '</ol>');
  }
  if (f.type === 'timeline') {
    return wrap('<ol>' + f.events.map(function(e) { return '<li><b>' + esc(e.when) + '</b>' + rich(e.what) + '</li>'; }).join('') + '</ol>');
  }
  if (f.type === 'bars') {
    const max = Math.max.apply(null, f.items.map(function(b) { return b.value; }));
    return wrap('<ol>' + f.items.map(function(b) {
      return '<li><p><span>' + rich(b.label) + '</span><b>' + esc(b.text) + '</b></p><i style="width:' + (100 * b.value / max).toFixed(1) + '%"></i></li>';
    }).join('') + '</ol>');
  }
  if (f.type === 'curve') return wrap(curveHtml(f));
  return '';
}
function curveHtml(f) {
  const W = 320, H = 170, colors = ['var(--cc)', '#F2A65A', '#9AA3B2'];
  const all = [].concat.apply([], f.series.map(function(s) { return s.points; }));
  const xs = all.map(function(p) { return p[0]; }), ys = all.map(function(p) { return p[1]; });
  const x0 = Math.min.apply(null, xs), x1 = Math.max.apply(null, xs), y0 = Math.min.apply(null, ys), y1 = Math.max.apply(null, ys);
  const X = function(x) { return 12 + (W - 24) * (x - x0) / (x1 - x0 || 1); };
  const Y = function(y) { return H - 12 - (H - 32) * (y - y0) / (y1 - y0 || 1); };
  const lines = f.series.map(function(s, i) {
    const pts = s.points.map(function(p) { return [X(p[0]), Y(p[1])]; });
    const slope = pts.slice(1).map(function(p, k) { return (p[1] - pts[k][1]) / (p[0] - pts[k][0] || 1); });
    // Harmonic-mean slopes give a smooth curve through every point that never overshoots.
    const tan = pts.map(function(p, k) {
      const l = slope[k - 1], r = slope[k];
      return l === undefined ? r || 0 : r === undefined ? l : l * r > 0 ? 2 * l * r / (l + r) : 0;
    });
    const d = pts.map(function(p, k) {
      if (!k) return 'M' + p[0].toFixed(1) + ' ' + p[1].toFixed(1);
      const q = pts[k - 1], h = (p[0] - q[0]) / 3;
      return 'C' + [q[0] + h, q[1] + h * tan[k - 1], p[0] - h, p[1] - h * tan[k], p[0], p[1]].map(function(v) { return v.toFixed(1); }).join(' ');
    }).join('');
    return '<path d="' + d + '" fill="none" stroke="' + colors[i] + '" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>';
  }).join('');
  const key = f.series.length > 1 || f.series[0].name
    ? '<div class="key">' + f.series.map(function(s, i) { return '<span style="--line:' + colors[i] + '">' + rich(s.name) + '</span>'; }).join('') + '</div>' : '';
  return key + '<small>↑ ' + rich(f.y) + '</small>' +
    '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + esc('Curve of ' + f.y + ' against ' + f.x) + '">' +
    '<path d="M2 4V' + (H - 2) + 'H' + (W - 2) + '" fill="none" stroke="#4A5260" stroke-width="2"/>' + lines + '</svg>' +
    '<small style="text-align:right">' + rich(f.x) + ' →</small><small>A sketch of the shape, not to scale.</small>';
}

// The text of a card with its graphics: the first after the first paragraph, the second after the next.
function bodyHtml(card) {
  const figures = (card.figures || []).slice(0, 2).map(figureHtml);
  const paras = [].concat.apply([], (card.body || []).map(function(p) { return String(p).split(/\n{2,}/); }));
  const srcLinks = (card.sources || [])
    .map(function(s) { return '<a href="' + safeUrl(s.url) + '" target="_blank" rel="noopener">' + esc(s.name) + '</a>'; }).join('');
  return '<div class="card-body">' + paras.map(function(p, i) {
      return '<p>' + rich(p) + '</p>' + (i === paras.length - 1 ? figures.slice(i).join('') : figures[i] || '');
    }).join('') + '</div>' +
    (card.why ? '<div class="why-section"><h3 class="why-label">Why it matters</h3><p>' + rich(card.why) + '</p></div>' : '') +
    (srcLinks ? '<div class="card-sources"><strong>Sources</strong>' + srcLinks + '</div>' : '');
}

function formatDateLabel(dateStr) {
  // The visitor's own date: the UTC date is already tomorrow on a Pacific evening.
  const local = function(d) { return d.toLocaleDateString('en-CA'); };
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const todayStr = local(new Date());
  const yesterdayStr = local(yesterday);
  if (dateStr === todayStr) return 'Today';
  if (dateStr === yesterdayStr) return 'Yesterday';
  const d = new Date(dateStr + 'T12:00:00Z');
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function buildWeekNav() {
  const nav = document.getElementById('week-nav');
  nav.innerHTML = '';
  AVAILABLE_DATES.forEach(function(dateStr) {
    const btn = document.createElement('button');
    btn.className = 'pill';
    btn.setAttribute('aria-pressed', dateStr === currentDate);
    btn.textContent = formatDateLabel(dateStr);
    btn.onclick = function() {
      loadDeck(dateStr);
      document.querySelector('#week-nav [aria-pressed="true"]').focus({ preventScroll: true });
    };
    nav.appendChild(btn);
  });
}

async function loadDeck(dateStr) {
  currentDate = dateStr;
  buildWeekNav();
  document.getElementById('cards-container').innerHTML = '<p class="state" role="status">Loading…</p>';
  document.getElementById('dot-nav').innerHTML = '';
  document.getElementById('prev-btn').disabled = true;
  document.getElementById('next-btn').disabled = true;
  try {
    const resp = await fetch(dateStr + '.json');
    if (!resp.ok) throw new Error('not found');
    const deck = await resp.json();
    if (dateStr !== currentDate) return; // another day was picked meanwhile
    currentDeck = deck;
    currentCard = 0;
    renderDeck();
  } catch(e) {
    if (dateStr !== currentDate) return;
    currentDeck = null;
    document.getElementById('cards-container').innerHTML =
      '<div class="state" role="alert"><p>Couldn’t load these cards. Check your connection.</p><button class="btn" id="retry-btn">Try again</button></div>';
    document.getElementById('retry-btn').onclick = function() { loadDeck(dateStr); };
  }
}

function renderDeck() {
  if (!currentDeck) return;
  const cards = currentDeck.cards || [];

  const dotNav = document.getElementById('dot-nav');
  dotNav.innerHTML = '';
  cards.forEach(function(card, i) {
    const dot = document.createElement('button');
    dot.className = 'dot';
    dot.setAttribute('aria-current', i === 0);
    const meta = TOPICS_CONFIG[card.id] || {};
    dot.setAttribute('aria-label', 'Card ' + (i + 1) + ': ' + (meta.label || card.id));
    dot.style.setProperty('--cc', meta.color || '#9AA3B2');
    dot.onclick = function() { showCard(i); };
    dotNav.appendChild(dot);
  });

  const container = document.getElementById('cards-container');
  container.innerHTML = '';
  cards.forEach(function(card, i) { container.appendChild(makeCardEl(card, i)); });
  updateNavBtns();
}

function makeCardEl(card, idx) {
  const meta = TOPICS_CONFIG[card.id] || { label: esc(card.id), color: '#9AA3B2' };
  const saved = isSaved(currentDate, card.id);

  const div = document.createElement('div');
  div.className = 'tile card' + (idx === currentCard ? ' visible' : '');
  div.tabIndex = -1;
  div.style.setProperty('--cc', meta.color);

  div.innerHTML =
    '<div class="card-top">' +
      '<div class="card-label">' + meta.label + '</div>' +
      '<button class="save-btn" aria-label="Save this card" aria-pressed="' + saved + '">' +
        (saved ? '★' : '☆') +
      '</button>' +
    '</div>' +
    '<h2>' + rich(card.title) + '</h2>' +
    bodyHtml(card);

  div.querySelector('.save-btn').onclick = function(e) {
    const btn = e.currentTarget;
    const nowSaved = toggleSave(card);
    btn.textContent = nowSaved ? '★' : '☆';
    btn.setAttribute('aria-pressed', nowSaved);
    updateSavedPanel();
  };

  return div;
}

function showCard(idx) {
  currentCard = idx;
  document.querySelectorAll('.card').forEach(function(c, i) { c.classList.toggle('visible', i === idx); });
  document.querySelectorAll('.dot').forEach(function(d, i) { d.setAttribute('aria-current', i === idx); });
  updateNavBtns();
  // Start the new card at its top. Prev and Next sit below the card, often a full screen down.
  const card = document.querySelector('.card.visible');
  card.focus({ preventScroll: true });
  if (card.getBoundingClientRect().top < 0) card.scrollIntoView();
}

function updateNavBtns() {
  const total = currentDeck ? (currentDeck.cards || []).length : 0;
  document.getElementById('prev-btn').disabled = currentCard === 0;
  document.getElementById('next-btn').disabled = currentCard >= total - 1;
}

function getFavorites() {
  try { return JSON.parse(localStorage.getItem('flashcard-favorites') || '[]'); }
  catch(e) { return []; }
}

function isSaved(dateStr, topicId) {
  return getFavorites().some(function(f) { return f.date === dateStr && f.topic === topicId; });
}

function toggleSave(card) {
  var favs = getFavorites();
  var match = function(f) { return f.date === currentDate && f.topic === card.id; };
  if (favs.some(match)) {
    favs = favs.filter(function(f) { return !match(f); });
    localStorage.setItem('flashcard-favorites', JSON.stringify(favs));
    return false;
  }
  favs.push({
    saved_at: new Date().toLocaleDateString('en-CA'),
    date: currentDate,
    topic: card.id,
    title: card.title,
    body: card.body || [],
    why: card.why || '',
    sources: card.sources || [],
    figures: card.figures || [],
  });
  localStorage.setItem('flashcard-favorites', JSON.stringify(favs));
  return true;
}

function updateSavedPanel() {
  var favs = getFavorites();
  var n = favs.length;
  document.getElementById('saved-toggle').textContent =
    (n > 0 ? '★' : '☆') + ' Saved cards (' + n + ')';

  var list = document.getElementById('saved-list');
  if (n === 0) {
    list.innerHTML = '<p class="no-saved">No saved cards yet. Tap ☆ on any card to save it.</p>';
    return;
  }
  list.innerHTML = favs.slice().reverse().map(function(f) {
    var meta = TOPICS_CONFIG[f.topic] || { label: esc(f.topic), color: '#9AA3B2' };
    return '<details class="saved-item" style="--cc:' + meta.color + '">' +
      '<summary><span class="saved-topic">' + meta.label + '</span><span class="saved-date">' + esc(formatDateLabel(f.date)) + '</span>' +
      '<span class="saved-title">' + rich(f.title) + '</span></summary>' + bodyHtml(f) +
      '<button class="btn" data-remove="' + esc(f.date + ' ' + f.topic) + '">Remove from saved</button></details>';
  }).join('');
}

function exportFavorites() {
  var favs = getFavorites();
  var blob = new Blob([JSON.stringify(favs, null, 2)], { type: 'application/json' });
  var url = URL.createObjectURL(blob);
  var a = document.createElement('a');
  a.href = url;
  a.download = 'favorites.json';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

document.getElementById('prev-btn').onclick = function() {
  if (currentCard > 0) showCard(currentCard - 1);
};
document.getElementById('next-btn').onclick = function() {
  if (currentDeck && currentCard < (currentDeck.cards || []).length - 1) showCard(currentCard + 1);
};
document.getElementById('saved-toggle').onclick = function() {
  var content = document.getElementById('saved-content');
  var willShow = content.hidden;
  content.hidden = !willShow;
  this.setAttribute('aria-expanded', willShow);
  if (willShow) updateSavedPanel();
};
document.getElementById('saved-list').onclick = function(e) {
  const key = e.target.dataset.remove;
  if (!key) return;
  localStorage.setItem('flashcard-favorites', JSON.stringify(getFavorites().filter(function(f) { return f.date + ' ' + f.topic !== key; })));
  updateSavedPanel();
  document.getElementById('saved-toggle').focus();
  // The same card may be on screen with its star filled in.
  document.querySelectorAll('.card').forEach(function(div, i) {
    const saved = isSaved(currentDate, currentDeck.cards[i].id), star = div.querySelector('.save-btn');
    star.textContent = saved ? '★' : '☆';
    star.setAttribute('aria-pressed', saved);
  });
};
document.getElementById('export-btn').onclick = exportFavorites;

buildWeekNav();
updateSavedPanel();
if (AVAILABLE_DATES.length > 0) loadDeck(AVAILABLE_DATES[0]);
"""


def fetch_headlines(urls: list[str], per_feed: int = 6) -> list[dict]:
    """
    Reads RSS feeds and returns their newest stories as dicts with title, summary, date and url.

    The summary matters: from a title alone, the model makes up the rest of the story.
    """
    def plain(text: str | None, limit: int) -> str:
        text = html.unescape(re.sub(r"<[^>]+>", " ", html.unescape(text or "")))
        return re.sub(r"\s+", " ", text).strip()[:limit]

    stories: list[dict] = []
    for url in urls:
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "flashcard-bot/1.0"})
            with urllib.request.urlopen(req, timeout=8) as resp:
                root = ET.fromstring(resp.read())
        except Exception as exc:
            print(f"  feed failed: {url}: {type(exc).__name__}")
            continue
        found = [
            {
                "title": plain(item.findtext("title"), 200),
                "summary": plain(item.findtext("description"), 450),
                "date": plain(item.findtext("pubDate"), 40),
                "url": (item.findtext("link") or "").strip(),
            }
            for item in root.iter("item")
        ]
        stories += [f for f in found if f["title"] and re.match(r"https?://", f["url"])][:per_feed]
    return stories


def _story_lines(stories: list[dict]) -> str:
    """The stories as prompt text, one per line."""
    return "\n".join(f"- {s['title']}: {s['summary']} ({s['date']}, {s['url']})" for s in stories)


def load_favorites() -> list[dict]:
    """Reads favorites.json from the flashcards directory if it exists."""
    if FAVORITES_PATH.exists():
        try:
            return json.loads(FAVORITES_PATH.read_text(encoding="utf-8"))
        except Exception:
            return []
    return []


def _recent_titles_context(topic_id: str) -> str:
    """
    Reads titles of recently generated cards for this topic from daily JSON files.

    Skips today's file (not yet written) and looks back up to 6 prior days.
    Returns a prompt fragment listing titles to avoid so Groq picks a fresh topic.

    Parameters
    ----------
    topic_id : str
        The topic ID to look up in each daily JSON file.
    """
    titles: list[str] = []
    files = sorted(OUTPUT_DIR.glob("????-??-??.json"), reverse=True)
    for f in files[:6]:
        try:
            data = json.loads(f.read_text(encoding="utf-8"))
            for card in data.get("cards", []):
                if card.get("id") == topic_id and card.get("title"):
                    titles.append(card["title"])
        except Exception:
            pass
    if not titles:
        return ""
    lines = [
        "\n\nYou have already covered these topics recently — choose something DIFFERENT today:"
    ]
    for t in titles:
        lines.append(f"  - {t}")
    return "\n".join(lines)


def _favorites_context(favorites: list[dict], topic_id: str) -> str:
    """
    Formats saved favorites as a Groq system-prompt appendix.

    Prioritizes examples from the same topic, then fills with others,
    capped at 5 total to stay concise.

    Parameters
    ----------
    favorites : list[dict]
        All saved favorites from favorites.json.
    topic_id : str
        The topic being generated — used to surface most-relevant examples first.
    """
    if not favorites:
        return ""
    same = [f for f in favorites if f.get("topic") == topic_id]
    other = [f for f in favorites if f.get("topic") != topic_id]
    examples = (same[-3:] + other[-2:])[:5]
    lines = [
        "\n\nThe user has saved these flashcards as favorites — match their depth, "
        "specificity, and writing style:"
    ]
    for fav in examples:
        lines.append(f"  [{fav.get('topic', '?')}] {fav.get('title', '?')}")
    return "\n".join(lines)


# LaTeX commands whose first letter collides with a JSON escape (\n, \r, \t).
_LATEX_NRT = re.compile(
    r"(nabla|neq?|nu|ni|not|rho|rightarrow|right|rangle|rceil|rfloor|rm|"
    r"tau|theta|times|text\w*|tan|to|tfrac|triangle)(?![a-z])"
)


def _repair_backslashes(raw: str) -> str:
    """
    Doubles stray backslashes (LaTeX such as \\omega) so the text is valid JSON.

    Walks each backslash together with the character after it, so an already
    escaped pair is left alone. \\f and \\b followed by a letter are always
    LaTeX (\\frac, \\beta), never form feeds or backspaces.
    """
    def fix(m: re.Match) -> str:
        nxt, rest = m.group(1), raw[m.start() + 1:m.start() + 40]
        if nxt in '"\\/':
            return m.group(0)
        if nxt == "u" and re.match(r"u[0-9a-fA-F]{4}", rest):
            return m.group(0)
        if nxt in "bf" and not re.match(r"[bf][a-zA-Z]", rest):
            return m.group(0)
        if nxt in "nrt" and not _LATEX_NRT.match(rest):
            return m.group(0)
        return "\\" + m.group(0)

    return re.sub(r"\\(.)", fix, raw, flags=re.S)


def _clean_figure(fig, body_text: str) -> dict | None:
    """
    Checks one graphic from the model's reply and returns only the fields the page draws.

    Returns None for anything malformed, and for bars or dates whose numbers are not
    in the card's own text, so a graphic can't introduce made-up figures.
    """
    def text(value, limit: int) -> str:
        return str(value or "").strip()[:limit]

    def in_body(value: str) -> bool:
        return all(re.search(rf"(?<![\d.]){re.escape(n)}(?![\d])", body_text) for n in re.findall(r"\d+(?:\.\d+)?", value))

    if not isinstance(fig, dict) or not text(fig.get("title"), 90):
        return None
    out = {"type": fig.get("type"), "title": text(fig["title"], 90)}

    def dicts(key: str) -> list[dict]:
        value = fig.get(key)
        return [v for v in value if isinstance(v, dict)] if isinstance(value, list) else []

    if out["type"] == "flow":
        steps = [{"label": text(s.get("label"), 40), "note": text(s.get("note"), 70)} for s in dicts("steps")]
        out["steps"] = [s for s in steps if s["label"]]
        return out if 3 <= len(out["steps"]) <= 6 else None
    if out["type"] == "timeline":
        events = [{"when": text(e.get("when"), 30), "what": text(e.get("what"), 110)} for e in dicts("events")]
        out["events"] = [e for e in events if e["when"] and e["what"] and in_body(e["when"])]
        return out if 3 <= len(out["events"]) <= 7 else None
    if out["type"] == "bars":
        items = []
        for b in dicts("items"):
            shown = text(b.get("text"), 24)
            value = b.get("value")
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not 0 < value < 1e15:
                return None
            if not text(b.get("label"), 48) or not re.search(r"\d", shown) or not in_body(shown.replace(",", "")):
                return None
            items.append({"label": text(b["label"], 48), "value": value, "text": shown})
        out["items"] = items
        return out if 2 <= len(items) <= 6 else None
    if out["type"] == "curve":
        out["x"], out["y"] = text(fig.get("x"), 50), text(fig.get("y"), 50)
        out["series"] = []
        for s in dicts("series")[:3]:
            points = s.get("points")
            try:
                points = sorted([round(float(x), 3), round(float(y), 3)] for x, y in points)
            except (TypeError, ValueError):
                return None
            if not 4 <= len(points) <= 40 or not all(abs(n) < 1e9 for p in points for n in p):
                return None
            if points[0][0] == points[-1][0]:
                return None
            out["series"].append({"name": text(s.get("name"), 40), "points": points})
        return out if out["x"] and out["y"] and out["series"] else None
    return None


def parse_card(raw: str, topic_id: str) -> dict:
    """Parses and checks one card from the model's reply; raises ValueError if unusable."""
    card = json.loads(_repair_backslashes(raw), strict=False)
    if not isinstance(card, dict) or not card.get("title"):
        raise ValueError("reply is not a flashcard")
    body = card.get("body") or []
    sources = card.get("sources")
    figures = card.get("figures")
    paragraphs = [str(p) for p in ([body] if isinstance(body, str) else body)]
    body_text = re.sub(r"(?<=\d)[,\s\u00a0\u202f](?=\d{3})", "", " ".join(paragraphs))
    return {
        "id": topic_id,
        "title": str(card["title"]),
        "body": paragraphs,
        "why": str(card.get("why") or ""),
        "sources": [
            {"name": str(s.get("name") or s["url"]), "url": s["url"]}
            for s in (sources if isinstance(sources, list) else [])
            if isinstance(s, dict) and re.match(r"https?://", str(s.get("url") or ""))
        ],
        "figures": [
            clean
            for f in (figures if isinstance(figures, list) else [])
            if (clean := _clean_figure(f, body_text))
        ][:2],
    }


def generate_card_with_retry(
    client: Groq, topic: dict, headlines: list[dict], today: str, favorites: list[dict], attempts: int = 3
) -> dict | None:
    """Writes and fact-checks a card, a few times if needed; returns None so one bad card can't stop the deck."""
    rejected: list[str] = []
    for n in range(1, attempts + 1):
        card = None
        try:
            card = generate_card(client, topic, headlines, today, favorites, rejected)
            card = fact_check_with_retry(client, card, headlines, today)
            keep_working_sources(card)
            return card
        except Exception as exc:
            if card and isinstance(exc, CardRejected):
                rejected.append(f"{card['title']}: {exc}")
            print(f"  Attempt {n}/{attempts} failed: {type(exc).__name__}: {exc}")
            if n < attempts:
                time.sleep(15 * n)
    return None


def generate_card(
    client: Groq,
    topic: dict,
    headlines: list[dict],
    today: str,
    favorites: list[dict],
    rejected: list[str],
) -> dict:
    """
    Calls Groq to generate one flashcard for the given topic.

    Parameters
    ----------
    client : Groq
        Initialized Groq client.
    topic : dict
        Topic config dict from TOPICS.
    headlines : list[dict]
        Recent stories from fetch_headlines() (may be empty).
    today : str
        ISO date string for grounding the prompt.
    favorites : list[dict]
        User-saved favorites used as style feedback.
    rejected : list[str]
        Titles and reasons of drafts that failed the fact check today.

    Returns
    -------
    dict
        Card dict with keys: id, title, body, why, sources, figures.
    """
    if topic["id"] == "news":
        grounding = (
            "\n\nPick ONE of these real stories. State only what its title and summary say, plus long-established "
            "background. Do not add details, dates, numbers, names, quotes, reactions or motives that are not given. "
            "1-3 short paragraphs are enough. Use the story's own link as the source:\n" + _story_lines(headlines)
        )
    else:
        grounding = (
            "\n\nWrite about something well established and widely documented for at least two years. "
            "Do not describe a new product, release, mission, company or paper"
        )
        grounding += (
            ", unless it is one of these real stories. If you use one, state only what its title and summary say "
            "about it and give its link as a source:\n" + _story_lines(headlines) if headlines else "."
        )
    if rejected:
        grounding += "\n\nA fact checker turned down your earlier drafts. Choose a different topic:\n" + "\n".join(
            f"- {r[:300]}" for r in rejected
        )

    system = (
        topic["prompt"]
        + _recent_titles_context(topic["id"])
        + _favorites_context(favorites, topic["id"])
    )
    user = (
        f"Today is {today}. Generate exactly ONE flashcard in this JSON format:\n\n"
        '{"id": "<topic_id>", "title": "<specific descriptive title>", '
        '"body": ["<paragraph 1>", "<paragraph 2>", ...], '
        '"why": "<one concise paragraph: high-level significance, real-world impact, '
        'or why an engineer should care — written in plain English accessible to a non-specialist>", '
        '"sources": [{"name": "<source name>", "url": "<url>"}], '
        '"figures": [<one or two graphics, see below>]}\n\n'
        "Requirements:\n"
        "- title: specific and informative (not generic)\n"
        "- body: 2-5 paragraphs, technically accurate, self-contained\n"
        "- facts: use only numbers, names, products and papers you are sure of, and leave out the rest. "
        "Explain ideas first, with only a few standard numbers. Work out every calculation again before you answer\n"
        "- why: exactly 1 paragraph, plain English, explains broader significance\n"
        "- sources: 1-3 real, reputable pages you are sure exist, such as an encyclopedia article, a standard "
        "or a well-known paper. Never make up a URL\n"
        "- figures: 1 or 2 graphics that explain the card better than words, each one of:\n"
        '  {"type": "flow", "title": "...", "steps": [{"label": "<1-4 words>", "note": "<under 10 words>"}]} '
        "for a signal chain, process or cause and effect, 3-6 steps\n"
        '  {"type": "timeline", "title": "...", "events": [{"when": "<date>", "what": "<under 15 words>"}]} '
        "for dated events, 3-7 events\n"
        '  {"type": "bars", "title": "...", "items": [{"label": "...", "value": <number>, "text": "<number and unit>"}]} '
        "to compare 2-6 amounts in the same unit\n"
        '  {"type": "curve", "title": "...", "x": "<axis>", "y": "<axis>", "series": [{"name": "...", "points": [[x, y], ...]}]} '
        "for a relationship between two quantities, 1-3 lines with 6-20 points each in arbitrary units and the correct shape\n"
        "- figures: use only dates and amounts that are also written in the body\n"
        f'- id field must be: "{topic["id"]}"\n'
        "- respond with ONLY the JSON object, no markdown fences"
        + grounding
    )

    card = parse_card(ask_model(client, system, user, temperature=0.6), topic["id"])
    if topic["id"] == "news":
        links = {h["url"] for h in headlines}
        card["sources"] = [s for s in card["sources"] if s["url"] in links]
        if not card["sources"]:
            raise ValueError("news card doesn't cite one of the stories")
    return card


_last_request = 0.0


def ask_model(client: Groq, system: str, user: str, temperature: float) -> str:
    """Sends one request to Groq, spaced out from the last one, and returns the reply's JSON text."""
    global _last_request
    if _last_request:
        time.sleep(max(0.0, _last_request + SECONDS_BETWEEN_REQUESTS - time.monotonic()))
    _last_request = time.monotonic()
    response = client.chat.completions.create(
        model=MODEL,
        messages=[
            {"role": "system", "content": system},
            {"role": "user", "content": user},
        ],
        max_tokens=MAX_REPLY_TOKENS,
        temperature=temperature,
        extra_body={"reasoning_effort": "low"},
    )
    raw = (response.choices[0].message.content or "").strip()
    raw = re.sub(r"^```[a-z]*\n?", "", raw)
    return re.sub(r"\n?```$", "", raw)


class CardRejected(ValueError):
    """The fact check found the card's main claim wrong or invented."""


def fact_check(client: Groq, card: dict, headlines: list[dict], today: str) -> dict:
    """
    Has the model review a finished card as a skeptic and returns the corrected card.

    The model has no web access, so this catches impossible numbers, contradictions
    and invented products or papers, not every wrong fact. Raises CardRejected when
    the main claim can't be saved.
    """
    system = (
        "You are a skeptical fact checker for technical and history flashcards. "
        "Assume the card may contain invented details. You did not write it."
    )
    user = (
        f"Today is {today}. Check this flashcard:\n\n"
        + json.dumps({k: card[k] for k in ("title", "body", "why", "figures")}, ensure_ascii=False)
        + (
            "\n\nThese recent stories are real, even if newer than your training data. "
            "What they state is true. Remove details of a story that go beyond its title and summary, including reactions and motives, "
            "and reject only if no story and nothing you know supports the main claim:\n" + _story_lines(headlines)
            if headlines else ""
        )
        + "\n\nCheck each of these:\n"
        "- Physics: recompute every number you can. Nothing beats light (300 km per ms in vacuum, "
        "about 200 km per ms in fiber), Shannon capacity, the diffraction limit or conservation of energy. "
        "Units and orders of magnitude must be right.\n"
        "- Consistency: numbers, dates and equations must agree with each other, the title and the graphics.\n"
        "- Invention: remove any product, paper, version, quote or precise figure that you do not know to be real "
        "and that no story supports. A general statement you are sure of is better than a precise one you are not.\n"
        "- Your own corrections: never replace a date, a name or an office holder with another one, since you can be wrong too. "
        "Delete the claim, or reject the card if it can't stand without it. Correct a number only by a calculation you can show.\n"
        "- Overstatement: tone down claims such as first, most or always unless they are certain.\n\n"
        "Reply with ONLY a JSON object, no markdown fences:\n"
        '- nothing to fix: {"verdict": "ok"}\n'
        '- fixable: {"verdict": "fixed", "changes": ["<short note per change>"], "title": "...", "body": ["..."], '
        '"why": "...", "figures": [...]} with the full corrected card, same format, length and level of detail '
        "where the facts allow. Graphics may use only dates and amounts written in the body.\n"
        '- the main claim is false or invented: {"verdict": "reject", "changes": ["<why>"]}'
    )
    raw = ask_model(client, system, user, temperature=0.2)
    review = json.loads(_repair_backslashes(raw), strict=False)
    verdict = review.get("verdict") if isinstance(review, dict) else None
    notes = review.get("changes") if isinstance(review, dict) else None
    for note in notes if isinstance(notes, list) else []:
        print(f"    fact check: {str(note)[:200]}")
    if verdict == "ok":
        return card
    if verdict == "reject":
        raise CardRejected(str(notes[0]) if isinstance(notes, list) and notes else "main claim not supported")
    if verdict != "fixed" or not review.get("body"):
        raise ValueError("unusable fact check reply")
    return parse_card(json.dumps({**review, "sources": card["sources"]}), card["id"])


def fact_check_with_retry(client: Groq, card: dict, headlines: list[dict], today: str) -> dict:
    """Tries the fact check twice; a card is dropped rather than published unchecked."""
    try:
        return fact_check(client, card, headlines, today)
    except CardRejected:
        raise
    except Exception as exc:
        print(f"    fact check failed, trying again: {type(exc).__name__}: {exc}")
        return fact_check(client, card, headlines, today)


def link_works(url: str) -> bool:
    """
    Says whether a source link leads to a page.

    Many real sites turn scripts away (401, 403, 429), so only a clear "no such page",
    a home page shown in place of the article, or an address that doesn't exist counts as broken.
    """
    request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (compatible; link check)"})
    try:
        with urllib.request.urlopen(request, timeout=15) as reply:
            asked, got = urlsplit(url).path.strip("/"), urlsplit(reply.geturl()).path.strip("/")
            return bool(got) or not asked
    except urllib.error.HTTPError as exc:
        return exc.code not in (404, 410)
    except (TimeoutError, OSError) as exc:
        return "timed out" in str(exc)
    except ValueError:
        return False


def keep_working_sources(card: dict) -> None:
    """Drops sources whose links are broken, which the model often makes up."""
    working = []
    for source in card["sources"][:5]:
        if link_works(source["url"]):
            working.append(source)
        else:
            print(f"    broken source link dropped: {source['url']}")
    card["sources"] = working


def cleanup_old_json() -> None:
    """Deletes dated JSON files older than HISTORY_DAYS days."""
    cutoff = (datetime.now(timezone.utc) - timedelta(days=HISTORY_DAYS)).date()
    for f in OUTPUT_DIR.glob("????-??-??.json"):
        try:
            file_date = date.fromisoformat(f.stem)
            if file_date < cutoff:
                f.unlink()
                print(f"  Deleted old: {f.name}")
        except ValueError:
            pass


def get_available_dates() -> list[str]:
    """Returns ISO date strings for all existing daily JSON files, newest first."""
    dates = []
    for f in OUTPUT_DIR.glob("????-??-??.json"):
        try:
            date.fromisoformat(f.stem)
            dates.append(f.stem)
        except ValueError:
            pass
    return sorted(dates, reverse=True)


def build_html(available_dates: list[str]) -> str:
    """
    Generates the flashcards index.html shell.

    The page is a JS app that fetches YYYY-MM-DD.json on demand. The list of
    available dates and topic metadata are embedded as JS constants so the
    week-nav can be built without additional requests.

    Parameters
    ----------
    available_dates : list[str]
        ISO date strings for all existing daily JSON files, newest first.
    """
    dates_json = json.dumps(available_dates)
    topics_json = json.dumps(
        {t["id"]: {"label": t["label"], "color": t["color"]} for t in TOPICS}
    )
    return f"""<!DOCTYPE html>
<html lang="en" data-page="flashcards">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
  <title>Daily Flashcards</title>
  <meta name="description" content="A few new flashcards every day on engineering, news, history and AI.">
  <meta name="theme-color" content="#0E1116">
  <link rel="icon" href="/icons/icon.svg" type="image/svg+xml">
  <link rel="icon" href="/icons/icon-32.png" sizes="32x32">
  <link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">
  <meta property="og:title" content="Daily Flashcards">
  <meta property="og:description" content="A few new flashcards every day on engineering, news, history and AI.">
  <meta property="og:image" content="https://ryanmstark.github.io/icons/share.png">
  <meta property="og:url" content="https://ryanmstark.github.io/flashcards/">
  <meta property="og:type" content="website">
  <meta name="twitter:card" content="summary_large_image">
  <link rel="stylesheet" href="/vendor/fonts/fonts.css">
  <link rel="stylesheet" href="/site.css">
  <style>{_CSS}</style>
  <link rel="stylesheet" href="/tabs.css?v=1">
  <link rel="stylesheet" href="/desktop.css?v=1" media="(min-width: 1000px) and (pointer: fine)">
</head>
<body>
  <header class="page-head">
    <a class="back" href="/other/"><svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m15 6-6 6 6 6"/></svg>Other</a>
    <h1>Daily Flashcards</h1>
  </header>
  <main>
    <div class="pills" id="week-nav" role="group" aria-label="Day"></div>
    <div class="deck-nav" id="dot-nav" role="group" aria-label="Cards"></div>
    <div id="cards-container"></div>
    <div class="prev-next">
      <button class="btn" id="prev-btn" disabled>&#x2190; Previous</button>
      <button class="btn" id="next-btn">Next &#x2192;</button>
    </div>
    <div class="tile saved-panel">
      <button id="saved-toggle" aria-expanded="false">&#x2606; Saved cards (0)</button>
      <div id="saved-content" hidden>
        <div id="saved-list"></div>
        <button class="btn" id="export-btn">Download favorites.json</button>
        <p class="export-note">
          Add the downloaded file to the site as flashcards/favorites.json, and future decks will use your saved cards as style examples.
        </p>
      </div>
    </div>
  </main>
  <script>
const AVAILABLE_DATES = {dates_json};
const TOPICS_CONFIG = {topics_json};
{_JS}
  </script>
  <nav class="tabbar" aria-label="Site"><div>
    <a href="/news/"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h13v14H6a2 2 0 0 1-2-2zM17 9h3v8a2 2 0 0 1-2 2M7.5 9h6M7.5 12.5h6M7.5 16h3.5"/></svg>News</a>
    <a href="/sports/"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 3.5v17M3.5 12h17M6 6a8.5 8.5 0 0 1 0 12M18 6a8.5 8.5 0 0 0 0 12"/></svg>Sports</a>
    <a href="/games/"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="6" width="10" height="14" rx="2" transform="rotate(-8 9 13)"/><path d="m12.5 4.2 5.7 1.1a2 2 0 0 1 1.6 2.3l-1.9 9.9"/></svg>Games</a>
    <a href="/recipes/"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3v18M4.5 3v4.5a2.5 2.5 0 0 0 5 0V3M17 21v-7c-2.5 0-3-2-3-5 0-3.5 1.5-6 3-6z"/></svg>Recipes</a>
    <a href="/other/" aria-current="true"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="6.5" height="6.5" rx="1.8"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.8"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.8"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.8"/></svg>Other</a>
  </div></nav>
  <script src="/tabs.js?v=1"></script>
</body>
</html>
"""


def main() -> None:
    """Fetches RSS, generates cards via Groq, writes daily JSON and rebuilds index.html."""
    client = Groq(api_key=os.environ["GROQ_API_KEY"])
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    generated_at = datetime.now(timezone.utc).strftime("%B %d, %Y at %H:%M UTC")

    favorites = load_favorites()
    if favorites:
        print(f"  Loaded {len(favorites)} saved favorites for Groq context")

    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)

    cards = []
    for topic in TOPICS:
        headlines = fetch_headlines(topic["rss"])
        if topic["id"] == "news" and not headlines:
            print("  [news] skipped: no stories to work from")
            continue
        card = generate_card_with_retry(client, topic, headlines, today, favorites)
        if card is None:
            print(f"  [{topic['id']}] skipped")
            continue
        cards.append(card)
        print(f"  [{topic['id']}] {card.get('title', '(no title)')}")

    if not cards:
        raise SystemExit("No cards could be generated")

    today_data = {
        "date": today,
        "generated_at": generated_at,
        "cards": cards,
    }
    (OUTPUT_DIR / f"{today}.json").write_text(
        json.dumps(today_data, indent=2), encoding="utf-8"
    )

    cleanup_old_json()

    available_dates = get_available_dates()
    page = build_html(available_dates)
    (OUTPUT_DIR / "index.html").write_text(page, encoding="utf-8")
    print(f"Wrote index.html ({len(available_dates)} date(s) available)")


if __name__ == "__main__":
    main()
