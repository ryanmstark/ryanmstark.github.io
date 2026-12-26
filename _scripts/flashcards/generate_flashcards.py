"""
Daily flashcard generator.

Each day's cards are saved to flashcards/YYYY-MM-DD.json. Files older than
7 days are deleted. flashcards/index.html is rebuilt each run as a JS app
shell with the available date list embedded for week-history navigation.

If flashcards/favorites.json exists (committed by the user after exporting
from the browser UI), its titles are passed to Groq as style/depth examples.
"""

import json
import os
import re
import time
import urllib.request
import xml.etree.ElementTree as ET
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from groq import Groq

OUTPUT_DIR = Path(__file__).parent.parent.parent / "flashcards"
FAVORITES_PATH = OUTPUT_DIR / "favorites.json"
HISTORY_DAYS = 7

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
            "https://feeds.reuters.com/reuters/topNews",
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

.deck-nav { display: flex; justify-content: center; }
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
.card-sources { margin-top: 16px; padding-top: 12px; border-top: 1px solid var(--border); font-size: 14px; color: var(--muted); }
.card-sources a { display: inline-block; padding: 4px 0; }

.prev-next { display: flex; gap: 12px; margin-top: 14px; }
.prev-next .btn { flex: 1; min-height: 52px; font-size: 16px; }

.saved-panel { margin-top: 28px; padding: 0; overflow: hidden; }
#saved-toggle { width: 100%; min-height: 52px; padding: 0 18px; text-align: left; font-size: 15px; font-weight: 600; background: none; border: none; }
#saved-content { border-top: 1px solid var(--border); padding: 6px 18px 18px; }
.saved-item { padding: 10px 0; border-bottom: 1px solid var(--border); font-size: 15px; }
.saved-item:last-of-type { border-bottom: none; }
.saved-title { display: block; }
.saved-date, .no-saved, .export-note { font-size: 13px; color: var(--muted); }
.no-saved { padding: 10px 0; }
#export-btn { margin: 14px 0 8px; }"""

_JS = """
let currentDate = AVAILABLE_DATES[0] || null;
let currentDeck = null;
let currentCard = 0;

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function(c) { return '&#' + c.charCodeAt(0) + ';'; });
}
function safeUrl(u) { return /^https?:\\/\\//i.test(u || '') ? esc(u) : '#'; }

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
    btn.onclick = function() { loadDeck(dateStr); };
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

  const paras = (card.body || []).map(function(p) { return '<p>' + esc(p) + '</p>'; }).join('');

  const whyHtml = card.why
    ? '<div class="why-section"><div class="why-label">Why it matters</div><p>' + esc(card.why) + '</p></div>'
    : '';

  const srcLinks = (card.sources || [])
    .map(function(s) { return '<a href="' + safeUrl(s.url) + '" target="_blank" rel="noopener">' + esc(s.name) + '</a>'; })
    .join(', ');
  const sourcesHtml = srcLinks
    ? '<div class="card-sources"><strong>Sources:</strong> ' + srcLinks + '</div>'
    : '';

  div.innerHTML =
    '<div class="card-top">' +
      '<div class="card-label">' + meta.label + '</div>' +
      '<button class="save-btn" aria-label="Save this card" aria-pressed="' + saved + '">' +
        (saved ? '★' : '☆') +
      '</button>' +
    '</div>' +
    '<h2>' + esc(card.title) + '</h2>' +
    '<div class="card-body">' + paras + '</div>' +
    whyHtml +
    sourcesHtml;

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
    return '<div class="saved-item" style="--cc:' + meta.color + '">' +
      '<span class="saved-topic">' + meta.label + '</span>' +
      '<span class="saved-title">' + esc(f.title) + '</span>' +
      '<span class="saved-date">' + esc(formatDateLabel(f.date)) + '</span>' +
      '</div>';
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
document.getElementById('export-btn').onclick = exportFavorites;

buildWeekNav();
updateSavedPanel();
if (AVAILABLE_DATES.length > 0) loadDeck(AVAILABLE_DATES[0]);
"""


def fetch_headlines(urls: list[str], limit: int = 8) -> list[str]:
    """
    Fetches RSS feeds and returns up to `limit` headline strings.

    Parameters
    ----------
    urls : list[str]
        RSS feed URLs to try, in order.
    limit : int
        Max total headlines to return across all feeds.
    """
    headlines: list[str] = []
    for url in urls:
        if len(headlines) >= limit:
            break
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "flashcard-bot/1.0"})
            with urllib.request.urlopen(req, timeout=8) as resp:
                body = resp.read()
            root = ET.fromstring(body)
            ns = {"atom": "http://www.w3.org/2005/Atom"}
            for item in root.iter("item"):
                title = item.findtext("title", "").strip()
                if title:
                    headlines.append(title)
                if len(headlines) >= limit:
                    break
            if not headlines:
                for entry in root.findall("atom:entry", ns):
                    title_el = entry.find("atom:title", ns)
                    if title_el is not None and title_el.text:
                        headlines.append(title_el.text.strip())
                    if len(headlines) >= limit:
                        break
        except Exception:
            pass
    return headlines[:limit]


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


def parse_card(raw: str, topic_id: str) -> dict:
    """Parses and checks one card from the model's reply; raises ValueError if unusable."""
    card = json.loads(_repair_backslashes(raw), strict=False)
    if not isinstance(card, dict) or not card.get("title"):
        raise ValueError("reply is not a flashcard")
    body = card.get("body") or []
    sources = card.get("sources")
    return {
        "id": topic_id,
        "title": str(card["title"]),
        "body": [str(p) for p in ([body] if isinstance(body, str) else body)],
        "why": str(card.get("why") or ""),
        "sources": [
            {"name": str(s.get("name") or s["url"]), "url": s["url"]}
            for s in (sources if isinstance(sources, list) else [])
            if isinstance(s, dict) and re.match(r"https?://", str(s.get("url") or ""))
        ],
    }


def generate_card_with_retry(*args, attempts: int = 3) -> dict | None:
    """Tries a card a few times; returns None so one bad card can't stop the deck."""
    for n in range(1, attempts + 1):
        try:
            return generate_card(*args)
        except Exception as exc:
            print(f"  Attempt {n}/{attempts} failed: {type(exc).__name__}: {exc}")
            if n < attempts:
                time.sleep(15 * n)
    return None


def generate_card(
    client: Groq,
    topic: dict,
    headlines: list[str],
    today: str,
    favorites: list[dict],
) -> dict:
    """
    Calls Groq to generate one flashcard for the given topic.

    Parameters
    ----------
    client : Groq
        Initialized Groq client.
    topic : dict
        Topic config dict from TOPICS.
    headlines : list[str]
        Recent headlines for context (may be empty).
    today : str
        ISO date string for grounding the prompt.
    favorites : list[dict]
        User-saved favorites used as style feedback.

    Returns
    -------
    dict
        Card dict with keys: id, title, body, why, sources.
    """
    headline_block = ""
    if headlines:
        headline_block = "\n\nRecent headlines for context:\n" + "\n".join(
            f"- {h}" for h in headlines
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
        '"sources": [{"name": "<source name>", "url": "<url>"}]}\n\n'
        "Requirements:\n"
        "- title: specific and informative (not generic)\n"
        "- body: 2-5 paragraphs, technically accurate, self-contained\n"
        "- why: exactly 1 paragraph, plain English, explains broader significance\n"
        "- sources: 1-3 real, reputable sources with real URLs\n"
        f'- id field must be: "{topic["id"]}"\n'
        "- respond with ONLY the JSON object, no markdown fences"
        + headline_block
    )

    response = client.chat.completions.create(
        # llama-3.3-70b-versatile was retired by Groq on 2026-08-16.
        model="openai/gpt-oss-120b",
        messages=[
            {"role": "system", "content": system},
            {"role": "user", "content": user},
        ],
        max_tokens=6000,
        temperature=0.72,
        extra_body={"reasoning_effort": "low"},
    )

    raw = response.choices[0].message.content.strip()
    raw = re.sub(r"^```[a-z]*\n?", "", raw)
    raw = re.sub(r"\n?```$", "", raw)
    return parse_card(raw, topic["id"])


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
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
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
</head>
<body>
  <header class="page-head">
    <a class="back" href="/"><svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m15 6-6 6 6 6"/></svg>Home</a>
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
        headlines = fetch_headlines(topic["rss"]) if topic["rss"] else []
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
    html = build_html(available_dates)
    (OUTPUT_DIR / "index.html").write_text(html, encoding="utf-8")
    print(f"Wrote index.html ({len(available_dates)} date(s) available)")


if __name__ == "__main__":
    main()
