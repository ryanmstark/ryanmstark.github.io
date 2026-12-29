#!/usr/bin/env python3
"""
Twice-daily EE / satcom news digest.

Surveys the sources in sources.json (news sites, blogs/Substacks, Reddit,
forums incl. Hacker News, YouTube, Bluesky/X), scores every item by
  topic relevance (weights from Ryan's interest list)
  x activity (points, comments, views, reactions, cross-coverage)
  x recency,
lets Groq pick and annotate the best per category, and writes
  news/runs/<date>-<slot>.json, news/top-week.json, news/index.json.

Repeat rule: a link may appear in at most two runs, and only on the same
day (e.g. 6:30 and again at 11:30). Anything shown on an earlier day is
never shown again (except in "Top of the Week").
"""

import json
import math
import os
import re
import sys
import time
import base64
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path
from urllib.parse import urlencode, urlparse, urlunparse, parse_qsl, quote, urljoin
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo

import feedparser

import anthropic_news
import filings

ROOT = Path(__file__).resolve().parents[2]
BASE = Path(__file__).parent
OUT = ROOT / "news"
RUNS = OUT / "runs"
SEEN_FILE = BASE / "seen_urls.json"
YT_CACHE = BASE / "youtube_channels.json"
SOURCES = json.loads((BASE / "sources.json").read_text())

TZ = ZoneInfo("America/Los_Angeles")
NOW = datetime.now(timezone.utc)
UA = "Mozilla/5.0 (compatible; ryanmstark-news-digest/1.0; +https://ryanmstark.github.io/news/)"
KEEP_DAYS = 8          # run files kept for the history selector
SOURCE_CAP = {"social": 3, "blogs": 3, "reddit": 4, "news": 3, "forums": 4, "youtube": 2}
PER_CATEGORY = {"social": 10, "blogs": 10, "reddit": 12, "news": 12, "forums": 12, "youtube": 8}
CATEGORIES = ["social", "blogs", "reddit", "news", "forums", "youtube"]
LOG: list[str] = []


def log(msg: str) -> None:
    print(msg, flush=True)
    LOG.append(msg)


# ── Interests ────────────────────────────────────────────────────────────────
# Weights come from Ryan's yes/no list (high=3, medium=2, low=1).

TOPICS = {
    "Constellation health": (3, r"anomal|off-nominal|lost contact|loss of (the )?satellite|not transmitting|stopped transmitting|deorbit|re-?entr|safe mode|debris|conjunction|failed to (deploy|unfold)|satellite (failure|lost)|insurance claim"),
    "Satcom operators": (2, r"starlink|kuiper|amazon leo|oneweb|o3b|mpower|iridium|globalstar|bluebird|ast spacemobile|\basts\b|telesat|lightspeed|spacesail|qianfan|guowang|ses\b|intelsat|eutelsat|viasat|echostar|hughes|astranis|inmarsat"),
    "Direct-to-device": (3, r"direct[- ]to[- ](device|cell|phone)|\bd2d\b|\bd2c\b|\bntn\b|non-terrestrial|satellite[- ]to[- ](phone|smartphone)|t-satellite|starlink mobile|lynk|skylo|satellite messaging|supplemental coverage"),
    "Launch": (2, r"falcon 9|falcon heavy|starship|new glenn|vulcan|ariane 6|electron|neutron|long march|lvm3|launch (failure|scrub|delay)|booster"),
    "GEO operators": (1, r"geostationary|\bgeo\b|high[- ]throughput satellite|\bhts\b"),
    "Filings": (1.5, r"\bfcc\b|\bitu\b|filing|experimental license|spectrum application|petition|waiver|\bnprm\b"),
    "Defense space": (2, r"space development agency|\bsda\b|space force|tranche|golden dome|\bnro\b|missile (warning|tracking)|pwsa|milnet|protected tactical"),
    "Optical ISL": (3, r"laser (link|terminal|crosslink|communication)|optical (terminal|inter-?satellite|crosslink|ground station)|inter-?satellite link|\bisl\b|free[- ]space optic|\bfso\b|mynaric|tesat|condor|caci optical"),
    "In-space manufacturing": (3, r"in-space manufactur|in-orbit manufactur|zblan|microgravity|varda|space factory|flawless photonics|made in space|space-made"),
    "3GPP": (3, r"3gpp|release[- ]?(19|20|21)|rel-?(19|20|21)\b|5g[- ]advanced|ran plenary|\bnr\b ntn|redcap"),
    "6G": (3, r"\b6g\b|imt-2030|\bisac\b|sub-thz|upper mid-?band|\bfr3\b|7-8 ghz|7–8 ghz"),
    "Wi-Fi / BT / UWB": (2, r"wi-?fi ?[78]|802\.11|bluetooth|\buwb\b|ultra-wideband|\bthread\b protocol"),
    "Apple / Qualcomm modems": (3, r"apple.{0,40}(modem|baseband|\bc1x?\b|\bc2\b|\bn1\b)|\bc1x\b|qualcomm|snapdragon|\bx8[05]\b|mediatek|baseband|5g modem|cellular modem"),
    "Teardowns": (2.5, r"teardown|tear down|die shot|die photo|x-ray|chip id|techinsights|ifixit|reverse[- ]engineer"),
    "Carriers": (2, r"t-mobile|verizon|at&t|carrier|spectrum auction|fixed wireless|\bfwa\b|\bc-band\b|cbrs|upper c-band"),
    "RF / mmWave ICs": (3, r"\brfic\b|\bmmic\b|mmwave|millimeter[- ]wave|beamformer|phased[- ]array|beam ?steer|beamforming|\baesa\b|\bgan\b|\bgaas\b|\bsige\b|\blna\b|power amplifier|rf front[- ]end|transceiver|rfsoc|direct rf|\badc\b|\bdac\b|antenna[- ]in[- ]package|reflectarray|metasurface"),
    "Semiconductors": (3, r"tsmc|intel foundry|samsung foundry|\b(1\.4|1\.6|2|3)\s?nm\b|\b18a\b|\b14a\b|gate-all-around|\bgaa\b|backside power|\beuv\b|high-na|asml|semiconductor|foundry|\bfab\b|wafer|lithograph"),
    "Chiplets / packaging": (3, r"chiplet|cowos|advanced packaging|hybrid bond|\bucie\b|interposer|\bsoic\b|glass (core|substrate)|\bhbm\d?\b|3d stack|panel-level"),
    "Test & measurement": (2, r"oscilloscope|spectrum analy[sz]er|\bvna\b|network analy[sz]er|keysight|rohde|tektronix|signal analy[sz]er|anechoic"),
    "Photonics / HCF / CPO": (3, r"hollow[- ]core|co-packaged optic|\bcpo\b|\bnpo\b|\blpo\b|silicon photonic|photonic|optical interconnect|optical transceiver|1\.6t|800g|\bvcsel\b|optical fib(er|re)|lithium niobate"),
    "Subsea cables": (3, r"subsea|submarine cable|undersea cable|cable (cut|damage|repair|landing)|landing station|telegeography"),
    "Power electronics": (1, r"\bsic\b|silicon carbide|gan power|inverter|power supply|power conversion"),
    "AI hardware": (1.5, r"\bgpu\b|nvidia|\btpu\b|accelerator|blackwell|rubin|ai chip|data ?cent(er|re)|inference chip"),
    "Quantum": (2.5, r"quantum|qubit|error correct|post-quantum"),
    "Batteries": (0.5, r"solid-state batter|battery chemistry|lithium-ion|sodium-ion"),
    "Fusion / SMR": (2, r"fusion|tokamak|stellarator|\bsmr\b|small modular reactor|microreactor|helion|commonwealth fusion|\bnif\b"),
    "Robotics / drones": (2, r"humanoid|robot|drone|\buav\b|evtol"),
    "Automotive radar / lidar": (3, r"automotive radar|imaging radar|4d radar|\blidar\b|\badas\b|radar (chip|sensor|mmic)|77 ?ghz|79 ?ghz|8t8r|corner radar"),
    "GNSS / jamming": (3, r"\bgps\b|\bgnss\b|jamming|jammer|spoof|\bpnt\b|eloran|galileo|beidou|navigation warfare|leo pnt|xona|timing resilience"),
    "Radio astronomy": (2, r"radio astronom|radio telescope|\bska\b|\balma\b|\bngvla\b|\bvla\b|dark and quiet sk"),
    "Ham / SDR": (2, r"ham radio|amateur radio|\bsdr\b|software[- ]defined radio|satnogs|hackrf|rtl-sdr|gnu ?radio|\bamsat\b"),
    "RF / HW security": (2, r"side[- ]channel|hardware security|fault injection|glitch(ing)? attack|tempest|baseband (exploit|vuln)|rf attack|firmware vuln"),
}
TOPIC_RE = {k: re.compile(p, re.I) for k, (w, p) in TOPICS.items()}
RUMOR_RE = re.compile(r"reportedly|rumou?r|sources (say|said|tell)|people familiar|leak(ed|s)?\b|insider|unconfirmed|allegedly|according to (a )?report|supply chain (says|report)|tipster", re.I)
STOP = set("the a an and or of to in on for with from by at as is are was were be been this that these those it its into over after new how why what who your you our we their about than more most just will can could may says said".split())


def relevance(text: str) -> tuple[float, list[str]]:
    hits = sorted(((w, k) for k, (w, _) in TOPICS.items() if TOPIC_RE[k].search(text)), reverse=True)
    score = sum(w * f for (w, _), f in zip(hits, (1.0, 0.5, 0.25, 0.15)))
    return score, [k for _, k in hits[:3]]


# ── HTTP helpers ─────────────────────────────────────────────────────────────

def fetch(url: str, headers: dict | None = None, timeout: int = 20, data: bytes | None = None) -> bytes:
    req = Request(url, data=data, headers={"User-Agent": UA, **(headers or {})})
    with urlopen(req, timeout=timeout) as resp:
        return resp.read()


def fetch_json(url: str, headers: dict | None = None, timeout: int = 20):
    return json.loads(fetch(url, headers, timeout))


TRACK = re.compile(r"^(utm_|ref$|ref_src$|s$|t$|si$|feature$|fbclid$|gclid$|mc_|cmpid$|source$|smid$)", re.I)


def norm_url(url: str) -> str:
    try:
        p = urlparse(url.strip())
        host = p.netloc.lower().removeprefix("www.").removeprefix("m.").removeprefix("old.")
        if host in ("twitter.com", "mobile.twitter.com", "fxtwitter.com", "vxtwitter.com"):
            host = "x.com"
        if host == "youtu.be":
            return f"youtube.com/watch?v={p.path.strip('/')}"
        q = [(k, v) for k, v in parse_qsl(p.query) if not TRACK.match(k)]
        if host.endswith("youtube.com"):
            q = [(k, v) for k, v in q if k == "v"]
        path = p.path.rstrip("/") or "/"
        return urlunparse(("", host, path, "", urlencode(q), "")).lstrip("/")
    except Exception:
        return url


def parse_time(entry) -> datetime | None:
    for key in ("published_parsed", "updated_parsed"):
        t = entry.get(key)
        if t:
            return datetime(*t[:6], tzinfo=timezone.utc)
    for key in ("published", "updated", "pubDate"):
        s = entry.get(key)
        if s:
            try:
                d = parsedate_to_datetime(s)
                return d if d.tzinfo else d.replace(tzinfo=timezone.utc)
            except Exception:
                pass
    return None


def strip_html(s: str) -> str:
    s = re.sub(r"<[^>]+>", " ", s or "")
    s = re.sub(r"&nbsp;|&#160;", " ", s)
    s = re.sub(r"&amp;", "&", s)
    s = re.sub(r"&#8217;|&rsquo;", "'", s)
    s = re.sub(r"&#82(20|21);|&[lr]dquo;", '"', s)
    s = re.sub(r"&[a-z#0-9]+;", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def item(category, source, url, title, published, snippet="", prior=0.0, engagement=None,
         eng_label="", eng_group=None, discussion=None, extra=None) -> dict:
    d = {
        "category": category, "source": source, "url": url, "key": norm_url(url),
        "title": strip_html(title)[:300], "published": published.isoformat() if published else None,
        "snippet": strip_html(snippet)[:400], "prior": prior,
        "engagement": engagement, "eng_label": eng_label,
        "eng_group": eng_group or f"{category}:{source}", "discussion": discussion,
    }
    if extra:
        d.update(extra)
    return d


def age_hours(it) -> float:
    if not it.get("published"):
        return 24.0
    return max(0.5, (NOW - datetime.fromisoformat(it["published"])).total_seconds() / 3600)


# ── Collectors ───────────────────────────────────────────────────────────────

def rss_items(category: str, cfg: dict, max_age_h: float) -> list[dict]:
    try:
        raw = fetch(cfg["url"])
    except Exception as exc:
        log(f"  ✗ {cfg['name']}: {exc}")
        return []
    feed = feedparser.parse(raw)
    out = []
    for e in feed.entries[:60]:
        pub = parse_time(e)
        if pub and (NOW - pub).total_seconds() / 3600 > max_age_h:
            continue
        link = urljoin(cfg["url"], e.get("link") or "")   # some feeds use relative links
        if not link.startswith(("http://", "https://")) or (category == "forums" and re.match(r"(Re:|\[\w+\]\s*(FS|WTB|FT)\b|FS:|WTB:)", e.get("title", ""))):
            continue
        snippet = e.get("summary") or ""
        out.append(item(category, cfg["name"], link, e.get("title", ""), pub, snippet, cfg.get("prior", 0)))
    log(f"  ✓ {cfg['name']}: {len(out)}")
    return out


def substack_reactions(it: dict) -> None:
    """Fill reactions/comments for Substack posts (any host with /p/<slug>)."""
    m = re.match(r"(https?://[^/]+)/p/([^/?#]+)", it["url"])
    if not m:
        return
    try:
        d = fetch_json(f"{m.group(1)}/api/v1/posts/{m.group(2)}", timeout=10)
        likes = d.get("reaction_count") or 0
        comments = d.get("comment_count") or 0
        it["engagement"] = likes + 2 * comments
        it["eng_label"] = f"{likes} likes · {comments} comments"
        it["eng_group"] = "blogs:substack"
    except Exception:
        pass


# Hacker News via Algolia — also used as a cross-reference for every other link.
HN_BY_URL: dict[str, dict] = {}


def hn_items() -> list[dict]:
    since = int((NOW - timedelta(hours=36)).timestamp())
    minp = SOURCES["forums"].get("hn_min_points", 15)
    url = ("https://hn.algolia.com/api/v1/search_by_date?" +
           urlencode({"tags": "story", "hitsPerPage": 1000,
                      "numericFilters": f"created_at_i>{since},points>{minp}"}))
    try:
        hits = fetch_json(url)["hits"]
    except Exception as exc:
        log(f"  ✗ Hacker News: {exc}")
        return []
    out = []
    for h in hits:
        disc = f"https://news.ycombinator.com/item?id={h['objectID']}"
        link = h.get("url") or disc
        pts, com = h.get("points") or 0, h.get("num_comments") or 0
        pub = datetime.fromtimestamp(h["created_at_i"], timezone.utc)
        it = item("forums", "Hacker News", link, h.get("title", ""), pub, h.get("story_text") or "",
                  0, pts + com, f"{pts} points · {com} comments", "forums:hn", disc)
        HN_BY_URL[it["key"]] = {"points": pts, "comments": com, "discussion": disc}
        out.append(it)
    log(f"  ✓ Hacker News: {len(out)} stories >{minp} pts")
    return out


def lobsters_items() -> list[dict]:
    try:
        data = fetch_json("https://lobste.rs/hottest.json")
    except Exception as exc:
        log(f"  ✗ Lobsters: {exc}")
        return []
    out = []
    for s in data:
        pub = datetime.fromisoformat(s["created_at"].replace("Z", "+00:00"))
        link = s.get("url") or s["comments_url"]
        out.append(item("forums", "Lobsters", link, s["title"], pub, " ".join(s.get("tags", [])), 0,
                        s["score"] + s["comment_count"], f"{s['score']} points · {s['comment_count']} comments",
                        "forums:lobsters", s["comments_url"]))
    log(f"  ✓ Lobsters: {len(out)}")
    return out


def discourse_items(cfg: dict) -> list[dict]:
    try:
        data = fetch_json(f"{cfg['base']}/top.json?period=weekly")
    except Exception as exc:
        log(f"  ✗ {cfg['name']}: {exc}")
        return []
    out = []
    topics = data.get("topic_list", {}).get("topics", [])
    for rank, t in enumerate(topics):
        created = datetime.fromisoformat(t["created_at"].replace("Z", "+00:00")) if t.get("created_at") else None
        last = datetime.fromisoformat(t["last_posted_at"].replace("Z", "+00:00")) if t.get("last_posted_at") else None
        # long-running megathreads (launch threads etc.) only count if started this week
        if not created or (NOW - created) > timedelta(days=7) or (last and NOW - last > timedelta(hours=72)):
            continue
        replies, likes, views = t.get("posts_count", 1) - 1, t.get("like_count", 0), t.get("views", 0)
        out.append(item("forums", cfg["name"], f"{cfg['base']}/t/{t['slug']}/{t['id']}", t["title"], last,
                        t.get("excerpt", ""), cfg.get("prior", 0), len(topics) - rank,
                        f"{replies} replies · {likes} likes · {views} views", f"forums:{cfg['name']}"))
    log(f"  ✓ {cfg['name']}: {len(out)}")
    return out


# Reddit: OAuth app credentials if present (reliable from CI), else public JSON, else RSS.
_REDDIT_TOKEN = None
REDDIT_EXTERNAL: dict[str, dict] = {}
REDDIT_BLOCKED: list[str] = []


def _reddit_token():
    global _REDDIT_TOKEN
    cid, sec = os.environ.get("REDDIT_CLIENT_ID"), os.environ.get("REDDIT_CLIENT_SECRET")
    if not cid or not sec or _REDDIT_TOKEN is not None:
        return _REDDIT_TOKEN or None
    try:
        auth = base64.b64encode(f"{cid}:{sec}".encode()).decode()
        d = json.loads(fetch("https://www.reddit.com/api/v1/access_token",
                             {"Authorization": f"Basic {auth}"}, data=b"grant_type=client_credentials"))
        _REDDIT_TOKEN = d.get("access_token", "")
    except Exception as exc:
        log(f"  ✗ Reddit OAuth: {exc}")
        _REDDIT_TOKEN = ""
    return _REDDIT_TOKEN or None


def reddit_items(cfg: dict) -> list[dict]:
    sub = cfg["sub"]
    tok = _reddit_token()
    posts = None
    try:
        if tok:
            posts = fetch_json(f"https://oauth.reddit.com/r/{sub}/top?t=day&limit=30&raw_json=1",
                               {"Authorization": f"bearer {tok}"})["data"]["children"]
        else:
            posts = fetch_json(f"https://www.reddit.com/r/{sub}/top.json?t=day&limit=30&raw_json=1")["data"]["children"]
    except Exception as exc:
        REDDIT_BLOCKED.append(sub)
        log(f"  … r/{sub} JSON failed ({exc}); trying RSS")
    out = []
    if posts is not None:
        for p in posts:
            d = p["data"]
            if d.get("stickied"):
                continue
            thread = "https://www.reddit.com" + d["permalink"]
            ext = None if d.get("is_self") else d.get("url_overridden_by_dest") or d.get("url")
            if ext and "reddit.com" in ext or (ext and "redd.it" in ext):
                ext = None
            sc, com = d.get("score", 0), d.get("num_comments", 0)
            pub = datetime.fromtimestamp(d["created_utc"], timezone.utc)
            it = item("reddit", f"r/{sub}", thread, d["title"], pub, d.get("selftext", ""), cfg.get("prior", 0),
                      sc + 2 * com, f"{sc} upvotes · {com} comments", f"reddit:{sub}",
                      extra={"linked": ext, "flair": d.get("link_flair_text")})
            out.append(it)
            if ext:
                REDDIT_EXTERNAL.setdefault(norm_url(ext), {"score": sc, "comments": com, "thread": thread, "sub": sub, "title": d["title"], "published": pub})
        log(f"  ✓ r/{sub}: {len(out)}")
        return out
    try:
        feed = feedparser.parse(fetch(f"https://old.reddit.com/r/{sub}/top/.rss?t=day&limit=25"))
        for e in feed.entries:
            out.append(item("reddit", f"r/{sub}", e.link, e.title, parse_time(e), e.get("summary", ""),
                            cfg.get("prior", 0), None, "", f"reddit:{sub}"))
        log(f"  ✓ r/{sub} (RSS, no scores): {len(out)}")
    except Exception as exc:
        log(f"  ✗ r/{sub}: {exc}")
    return out


def yt_channel_id(handle: str, cache: dict) -> str | None:
    if handle in cache:
        return cache[handle]
    try:
        html = fetch(f"https://www.youtube.com/@{handle}", {"Accept-Language": "en"}).decode("utf-8", "ignore")
        m = (re.search(r'<link rel="canonical" href="https://www\.youtube\.com/channel/(UC[\w-]{22})"', html)
             or re.search(r'"externalId":"(UC[\w-]{22})"', html)
             or re.search(r'"channelId":"(UC[\w-]{22})"', html))
        if m:
            cache[handle] = m.group(1)
            return m.group(1)
    except Exception as exc:
        log(f"  ✗ YouTube @{handle} lookup: {exc}")
    return None


def youtube_items(cfg: dict, cache: dict) -> list[dict]:
    cid = yt_channel_id(cfg["handle"], cache)
    if not cid:
        log(f"  ✗ YouTube @{cfg['handle']}: channel id not found")
        return []
    try:
        feed = feedparser.parse(fetch(f"https://www.youtube.com/feeds/videos.xml?channel_id={cid}"))
    except Exception as exc:
        log(f"  ✗ YouTube @{cfg['handle']}: {exc}")
        return []
    out = []
    for e in feed.entries[:10]:
        pub = parse_time(e)
        if pub and NOW - pub > timedelta(days=10):
            continue
        views = int(e.get("media_statistics", {}).get("views", 0) or 0)
        likes = int(e.get("media_starrating", {}).get("count", 0) or 0)
        title = e.get("title", "")
        if "#shorts" in title.lower() or "/shorts/" in e.get("link", ""):
            continue
        hrs = max(1.0, (NOW - pub).total_seconds() / 3600) if pub else 24
        out.append(item("youtube", feed.feed.get("title", cfg["handle"]), e.link, title, pub,
                        e.get("summary", ""), cfg.get("prior", 0), (views + 20 * likes) / hrs ** 0.7,
                        f"{views:,} views · {likes:,} likes", "youtube"))
    log(f"  ✓ YouTube @{cfg['handle']}: {len(out)}")
    return out


def bluesky_items(handle: str) -> list[dict]:
    try:
        d = fetch_json("https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?" +
                       urlencode({"actor": handle, "limit": 40, "filter": "posts_no_replies"}))
    except Exception as exc:
        log(f"  ✗ Bluesky {handle}: {exc}")
        return []
    out = []
    for f in d.get("feed", []):
        p = f["post"]
        if f.get("reason"):  # skip reposts
            continue
        rec = p.get("record", {})
        pub = datetime.fromisoformat(rec.get("createdAt", "").replace("Z", "+00:00")) if rec.get("createdAt") else None
        if pub and NOW - pub > timedelta(hours=48):
            continue
        rkey = p["uri"].rsplit("/", 1)[-1]
        url = f"https://bsky.app/profile/{p['author']['handle']}/post/{rkey}"
        text = rec.get("text", "")
        likes, reposts, replies = p.get("likeCount", 0), p.get("repostCount", 0), p.get("replyCount", 0)
        name = p["author"].get("displayName") or handle
        out.append(item("social", f"{name} (Bluesky)", url, text[:180], pub, text, 1.5,
                        likes + 2 * reposts + replies, f"{likes} likes · {reposts} reposts · {replies} replies",
                        "social:bluesky"))
    log(f"  ✓ Bluesky {handle}: {len(out)}")
    return out


def x_api_items(users: list[str]) -> list[dict]:
    tok = os.environ.get("X_BEARER_TOKEN")
    if not tok:
        return []
    out = []
    since = (NOW - timedelta(hours=36)).strftime("%Y-%m-%dT%H:%M:%SZ")
    q = " OR ".join(f"from:{u}" for u in users) + " -is:retweet -is:reply"
    try:
        d = fetch_json("https://api.x.com/2/tweets/search/recent?" + urlencode({
            "query": q, "max_results": 100, "start_time": since,
            "tweet.fields": "public_metrics,created_at,author_id", "expansions": "author_id",
            "user.fields": "username,name"}), {"Authorization": f"Bearer {tok}"})
        users_by_id = {u["id"]: u for u in d.get("includes", {}).get("users", [])}
        for t in d.get("data", []):
            u = users_by_id.get(t["author_id"], {})
            m = t["public_metrics"]
            pub = datetime.fromisoformat(t["created_at"].replace("Z", "+00:00"))
            out.append(item("social", f"@{u.get('username', '?')} (X)", f"https://x.com/{u.get('username', 'i')}/status/{t['id']}",
                            t["text"][:180], pub, t["text"], 1.5,
                            m["like_count"] + 2 * m["retweet_count"] + m["reply_count"] + 2 * m.get("quote_count", 0),
                            f"{m['like_count']} likes · {m['retweet_count']} reposts · {m['reply_count']} replies", "social:x"))
        log(f"  ✓ X API: {len(out)}")
    except Exception as exc:
        log(f"  ✗ X API: {exc}")
    return out


def x_links_shared(hn: list[dict]) -> list[dict]:
    """X/Twitter and Bluesky posts that are getting traction on Reddit and HN."""
    out = []
    for key, r in REDDIT_EXTERNAL.items():
        if key.startswith(("x.com/", "bsky.app/")):
            src = "X" if key.startswith("x.com") else "Bluesky"
            handle = key.split("/")[1] if src == "X" else key.split("/")[2]
            out.append(item("social", f"@{handle} ({src}, via r/{r['sub']})", "https://" + key, r["title"], r["published"],
                            "", 1.0 if r["sub"] in ("ASTSpaceMobile", "Starlink", "satellites") else 0,
                            r["score"] + 2 * r["comments"], f"{r['score']} upvotes · {r['comments']} comments on Reddit",
                            "social:shared", r["thread"]))
    for h in hn:
        if h["key"].startswith(("x.com/", "bsky.app/")):
            out.append({**h, "category": "social", "source": f"{h['key'].split('/')[1]} (via HN)", "eng_group": "social:shared"})
    log(f"  ✓ X/Bluesky links shared on Reddit/HN: {len(out)}")
    return out


# ── Scoring ──────────────────────────────────────────────────────────────────

def tokens(s: str) -> set[str]:
    return {w for w in re.findall(r"[a-z0-9][a-z0-9\-\.]{2,}", s.lower()) if w not in STOP}


def score_all(items: list[dict]) -> list[dict]:
    # Cross-reference HN / Reddit activity for links from news, blogs, YouTube.
    for it in items:
        if it["category"] in ("news", "blogs", "youtube"):
            hn = HN_BY_URL.get(it["key"])
            rd = REDDIT_EXTERNAL.get(it["key"])
            bonus = 0
            labels = []
            if hn:
                bonus += hn["points"] + hn["comments"]
                labels.append(f"HN {hn['points']} pts")
                it["discussion"] = it.get("discussion") or hn["discussion"]
            if rd:
                bonus += rd["score"] + 2 * rd["comments"]
                labels.append(f"r/{rd['sub']} {rd['score']} upvotes")
                it["discussion"] = it.get("discussion") or rd["thread"]
            if bonus:
                it["buzz"] = bonus
                it["eng_label"] = " · ".join(filter(None, [it.get("eng_label"), *labels]))

    # Cross-coverage: the same story covered by several outlets = activity signal for news.
    news = [it for it in items if it["category"] in ("news", "blogs")]
    toks = [tokens(it["title"]) for it in news]
    for i, a in enumerate(news):
        srcs = set()
        for j, b in enumerate(news):
            if i != j and a["source"] != b["source"] and toks[i] and toks[j]:
                jac = len(toks[i] & toks[j]) / len(toks[i] | toks[j])
                if jac >= 0.34:
                    srcs.add(b["source"])
        a["coverage"] = len(srcs)
        if srcs:
            a["eng_label"] = " · ".join(filter(None, [a.get("eng_label"), f"covered by {len(srcs) + 1} outlets"]))

    # Percentile of engagement within each comparable group.
    groups: dict[str, list[dict]] = {}
    for it in items:
        if it.get("engagement") is not None:
            groups.setdefault(it["eng_group"], []).append(it)
    for g in groups.values():
        g.sort(key=lambda x: x["engagement"])
        n = len(g)
        for r, it in enumerate(g):
            it["eng_pct"] = (r + 1) / n if n > 1 else 0.6

    for it in items:
        rel, topics = relevance(f"{it['title']} {it['snippet']} {it.get('flair') or ''}")
        it["topics"] = topics
        it["rel"] = rel
        it["rumor"] = bool(RUMOR_RE.search(f"{it['title']} {it['snippet']}"))
        base = rel + it["prior"] + (1.0 if it["rumor"] and rel > 0 else 0)
        if rel == 0 and it["prior"] < 1.0:
            it["score"] = 0.0
            continue
        pct = it.get("eng_pct", 0.45)
        if it.get("buzz"):
            pct = min(1.0, pct + 0.2 + 0.1 * math.log10(1 + it["buzz"]))
        act = 0.5 + pct
        if it["eng_group"] == "forums:hn":
            act *= 0.7 + 0.15 * math.log10(1 + it["engagement"])   # absolute HN points matter
        cov = 1 + 0.25 * min(it.get("coverage", 0), 3)
        decay = math.exp(-age_hours(it) / (72 if it["category"] in ("blogs", "youtube") else 40))
        it["score"] = round(base * act * cov * (0.35 + 0.65 * decay), 4)
    return items


# ── Dedupe across runs ───────────────────────────────────────────────────────

def load_seen(run_id: str, today: str) -> dict:
    if not SEEN_FILE.exists():
        return {}
    seen = json.loads(SEEN_FILE.read_text())
    cutoff = (datetime.now(TZ).date() - timedelta(days=30)).isoformat()
    out = {}
    for k, v in seen.items():
        runs = [r for r in v["runs"] if r != run_id]           # re-running a slot rebuilds it
        if runs and v["first"] >= cutoff:
            out[k] = {"first": min(r[:10] for r in runs), "runs": runs}
    return out


def allowed(key: str, seen: dict, today: str) -> tuple[bool, bool]:
    """Return (allowed, is_repeat). A link may repeat once, same day only."""
    s = seen.get(key)
    if not s:
        return True, False
    if all(r.startswith(today) for r in s["runs"]) and len(s["runs"]) == 1:
        return True, True
    return False, False


# ── LLM curation ─────────────────────────────────────────────────────────────

PROFILE = """Reader: senior EE (MS), years in satellite communications (GEO/MEO, phased arrays, modems, RF).
High interest: constellation health & anomalies, direct-to-device business, optical inter-satellite links,
in-space manufacturing, 3GPP releases, 6G, Apple/Qualcomm modems & chips, good teardowns, RF/mmWave ICs,
semiconductors, chiplets/packaging, photonics/hollow-core fiber/CPO, subsea cables, automotive radar/lidar,
GNSS jamming/spoofing/alternatives. Medium: launch, defense space, Wi-Fi/BT/UWB, carriers, test & measurement,
quantum, fusion/SMR, robotics/drones, radio astronomy, ham/SDR, RF/hardware security, interesting FCC/ITU filings.
Low: GEO operators, AI hardware, power electronics, batteries. They WANT credible rumors and insider takes,
both headlines and deep technical pieces. They hate low-effort, clickbait, consumer deals, generic AI hype."""


def groq_pick(category: str, cands: list[dict], k: int) -> list[dict] | None:
    key = os.environ.get("GROQ_API_KEY")
    if not key or not cands:
        return None
    try:
        from groq import Groq
    except ImportError:
        return None
    lines = []
    for i, c in enumerate(cands):
        lines.append(f"[{i}] {c['title']} | {c['source']} | {c.get('eng_label') or 'no activity data'} | "
                     f"{age_hours(c):.0f}h old | {c['snippet'][:220]}")
    prompt = f"""{PROFILE}

Below are {len(cands)} candidate items for the "{category}" section of their news digest, pre-ranked by a
relevance x activity heuristic. Pick the best {k} (fewer if the rest are weak). Prefer genuinely new information,
technical depth, credible rumors, and items with real community activity. Drop duplicates of the same story
(keep the best version), press-release fluff, routine product announcements, listicles, deals, and off-topic items.
Do not stretch relevance: if an item only matters to the reader by a long chain of reasoning, skip it.
The "why" must state what is actually new; never claim a connection to the reader's field that the item does not make.

Aim for breadth across the reader's interests rather than several items on one theme.

Return ONLY JSON: {{"picks": [{{"idx": N, "why": "one plain factual sentence, max 25 words, saying what is new or notable in the item itself (no speculation about why it matters)", "rumor": true/false}}]}}
ordered best first.

{chr(10).join(lines)}"""
    try:
        client = Groq(api_key=key)
        for attempt in range(4):           # free tier is 8k tokens/min: wait out 429s
            try:
                resp = client.chat.completions.create(
                    model="openai/gpt-oss-120b", temperature=0.2, max_tokens=6000,
                    extra_body={"reasoning_effort": "low"},
                    messages=[{"role": "user", "content": prompt}])
                break
            except Exception as exc:
                if "429" not in str(exc) or attempt == 3:
                    raise
                log(f"  … Groq rate limit ({category}), waiting 20s")
                time.sleep(20)
        text = resp.choices[0].message.content or ""
        m = re.search(r"\{.*\}", text, re.S)
        if not m:
            log(f"  ✗ Groq ({category}): no JSON in reply: {text[:200]!r} finish={resp.choices[0].finish_reason}")
            return None
        picks = json.loads(m.group(0))["picks"]
        log(f"  Groq ({category}): {len(picks)} picks from {len(cands)}")
        out, used = [], set()
        for p in picks:
            i = int(p["idx"])
            if 0 <= i < len(cands) and i not in used:
                used.add(i)
                out.append({**cands[i], "why": str(p.get("why", ""))[:300],
                            "rumor": bool(p.get("rumor")) or cands[i]["rumor"]})
        return out[:k]
    except Exception as exc:
        log(f"  ✗ Groq ({category}): {exc}")
        return None


# ── Output ───────────────────────────────────────────────────────────────────

PUBLIC_FIELDS = ("url", "title", "source", "published", "eng_label", "discussion", "linked",
                 "topics", "rumor", "why", "repeat", "score", "rank_norm", "category")


def public(it: dict) -> dict:
    return {k: it[k] for k in PUBLIC_FIELDS if it.get(k) not in (None, "", [])}


def build_top_week(today) -> dict:
    cutoff = (today - timedelta(days=6)).isoformat()
    best: dict[str, dict] = {}
    for f in sorted(RUNS.glob("*.json")):
        if f.stem[:10] < cutoff:
            continue
        run = json.loads(f.read_text())
        for cat, items in run["categories"].items():
            for it in items:
                k = norm_url(it["url"])
                ws = it.get("rank_norm", 0.5) * (1 + 0.5 * min(it.get("score", 0), 6) / 6)
                if k in best:
                    best[k]["week_score"] = max(best[k]["week_score"], ws) + 0.15   # appeared twice = stronger
                    best[k]["appearances"] += 1
                else:
                    best[k] = {**it, "week_score": ws, "appearances": 1, "first_run": run["id"]}
    ranked = sorted(best.values(), key=lambda x: -x["week_score"])
    picked, per_cat = [], {}
    for it in ranked:
        c = it.get("category", "news")
        if per_cat.get(c, 0) >= 6:
            continue
        per_cat[c] = per_cat.get(c, 0) + 1
        picked.append(it)
        if len(picked) >= 25:
            break
    return {"generated_at": NOW.isoformat(), "since": cutoff, "items": picked}


def main() -> None:
    local = datetime.now(TZ)
    today = local.date().isoformat()
    forced = os.environ.get("SLOT", "").strip()
    if forced in ("am", "midday"):
        slot = forced
    else:
        if local.hour < 6:
            log(f"{local:%H:%M} PT is before 6 AM — skipping (DST duplicate cron).")
            return
        slot = "am" if local.hour < 11 else "midday"
    try:                             # separate from the digest, so neither can stop the other
        filings.update(log)
    except Exception as exc:
        log(f"  ✗ FCC filings: {exc}")
    try:
        anthropic_news.update(log)
    except Exception as exc:
        log(f"  ✗ Anthropic news: {exc}")
    run_id = f"{today}-{slot}"
    if (RUNS / f"{run_id}.json").exists() and not forced:
        log(f"{run_id} already generated — skipping (DST duplicate cron).")
        return
    log(f"Generating {run_id} at {local:%Y-%m-%d %H:%M %Z}")

    RUNS.mkdir(parents=True, exist_ok=True)
    yt_cache = json.loads(YT_CACHE.read_text()) if YT_CACHE.exists() else {}

    log("Fetching sources…")
    with ThreadPoolExecutor(max_workers=12) as ex:
        news_f = [ex.submit(rss_items, "news", c, 48) for c in SOURCES["news"]]
        blog_f = [ex.submit(rss_items, "blogs", c, 24 * 7) for c in SOURCES["blogs"]]
        forum_f = [ex.submit(discourse_items, c) for c in SOURCES["forums"].get("discourse", [])]
        forum_f += [ex.submit(rss_items, "forums", c, 48) for c in SOURCES["forums"].get("rss", [])]
        if SOURCES["forums"].get("lobsters"):
            forum_f.append(ex.submit(lobsters_items))
        hn_f = ex.submit(hn_items)
        bsky_f = [ex.submit(bluesky_items, h) for h in SOURCES["social"].get("bluesky", [])]
        yt_f = [ex.submit(youtube_items, c, yt_cache) for c in SOURCES["youtube"]]
        news = [i for f in news_f for i in f.result()]
        blogs = [i for f in blog_f for i in f.result()]
        forums = [i for f in forum_f for i in f.result()]
        hn = hn_f.result()
        social = [i for f in bsky_f for i in f.result()]
        youtube = [i for f in yt_f for i in f.result()]
    reddit = []
    for c in SOURCES["reddit"]:          # sequential: Reddit rate-limits bursts
        reddit += reddit_items(c)
        time.sleep(1.2)
    social += x_api_items(SOURCES["social"].get("x_users", []))
    social += x_links_shared(hn)
    for b in blogs:
        if "/p/" in b["url"]:
            substack_reactions(b)
    YT_CACHE.write_text(json.dumps(yt_cache, indent=2, sort_keys=True) + "\n")

    all_items = score_all(news + blogs + forums + hn + reddit + social + youtube)
    seen = load_seen(run_id, today)

    categories: dict[str, list[dict]] = {}
    used_keys: set[str] = set()
    for cat in CATEGORIES:
        pool = []
        for it in sorted((i for i in all_items if i["category"] == cat and i["score"] > 0), key=lambda x: -x["score"]):
            if it["key"] in used_keys:
                continue
            tk = tokens(it["title"])
            if tk and any(len(tk & tokens(p["title"])) / len(tk | tokens(p["title"])) >= 0.6 for p in pool):
                continue      # same story already in this tab from a better-scored source
            ok, rep = allowed(it["key"], seen, today)
            if not ok:
                continue
            if sum(1 for p in pool if p["source"] == it["source"]) >= SOURCE_CAP.get(cat, 4):
                continue
            it["repeat"] = rep
            pool.append(it)
            used_keys.add(it["key"])
            if len(pool) >= 35:
                break
        k = PER_CATEGORY[cat]
        picks = groq_pick(cat, pool, k)
        time.sleep(8)                      # spread calls under Groq's per-minute token limit
        if picks is None:
            picks = [{**p, "why": ""} for p in pool[:k]]
        elif len(picks) < 3:     # LLM was very strict: backfill only direct high-interest topic matches
            have = {p["key"] for p in picks}
            strong = [p for p in pool if p["key"] not in have and p.get("rel", 0) >= 3 and p["eng_group"] != "forums:EEVblog Forum"]
            picks += [{**p, "why": ""} for p in strong][:3 - len(picks)]
        for r, p in enumerate(picks):
            p["rank_norm"] = round(1 - r / max(len(picks), 1), 3)
        # release keys that weren't picked so they can surface in a later run
        picked_keys = {p["key"] for p in picks}
        used_keys -= {p["key"] for p in pool if p["key"] not in picked_keys}
        categories[cat] = picks
        log(f"{cat}: {len(pool)} candidates → {len(picks)} picks")

    for items in categories.values():
        for it in items:
            s = seen.setdefault(it["key"], {"first": today, "runs": []})
            if run_id not in s["runs"]:
                s["runs"].append(run_id)
    SEEN_FILE.write_text(json.dumps(seen, indent=1, sort_keys=True) + "\n")

    run = {
        "id": run_id, "date": today, "slot": slot, "generated_at": NOW.isoformat(),
        "label": f"{local:%a %b} {local.day} · {'6:30 AM' if slot == 'am' else '11:30 AM'}",
        "categories": {c: [public(i) for i in v] for c, v in categories.items()},
        "notes": ({"reddit": "Reddit blocks unauthenticated requests from GitHub's servers. Add REDDIT_CLIENT_ID and "
                              "REDDIT_CLIENT_SECRET repo secrets (a Reddit 'script' app) to fill this tab."}
                  if len(REDDIT_BLOCKED) == len(SOURCES["reddit"]) and not os.environ.get("REDDIT_CLIENT_ID") else {}),
        "log": LOG[-120:],
    }
    (RUNS / f"{run_id}.json").write_text(json.dumps(run, indent=1, ensure_ascii=False) + "\n")

    # prune history
    cutoff = (local.date() - timedelta(days=KEEP_DAYS)).isoformat()
    for f in RUNS.glob("*.json"):
        if f.stem[:10] < cutoff:
            f.unlink()

    week = build_top_week(local.date())
    (OUT / "top-week.json").write_text(json.dumps(week, indent=1, ensure_ascii=False) + "\n")

    runs_meta = []
    for f in sorted(RUNS.glob("*.json"), reverse=True):
        r = json.loads(f.read_text())
        runs_meta.append({"id": r["id"], "label": r["label"],
                          "counts": {c: len(v) for c, v in r["categories"].items()}})
    (OUT / "index.json").write_text(json.dumps({"updated": NOW.isoformat(), "runs": runs_meta}, indent=1) + "\n")
    log(f"Done: {sum(len(v) for v in categories.values())} links written to {run_id}.json")


if __name__ == "__main__":
    sys.exit(main())
