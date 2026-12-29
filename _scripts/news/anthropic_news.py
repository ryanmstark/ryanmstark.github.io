"""
Claude updates and Anthropic discoveries for the Radar page.

Anthropic has no feed for its news and research, so this reads the article data
built into three of its public pages: the Claude changelog, the newsroom and the
research page. Titles and summaries are Anthropic's own words. No LLM.
Writes news/anthropic.json: everything from the last KEEP_DAYS days, newest first.
"""

import html
import json
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urljoin
from urllib.request import Request, urlopen

OUT_FILE = Path(__file__).resolve().parents[2] / "news" / "anthropic.json"
KEEP_DAYS = 35
UA = "Mozilla/5.0 (compatible; ryanmstark-news-digest/1.0; +https://ryanmstark.github.io/news/)"
CHANGELOG = "https://claude.com/changelog"
NEWS = "https://www.anthropic.com/news"
RESEARCH = "https://www.anthropic.com/research"
SITES = re.compile(r"https://([\w-]+\.)*(anthropic\.com|claude\.com|claude\.dev)/")
MODEL_NEWS = {"models", "product"}      # newsroom categories that are about Claude itself


def fetch(url: str) -> str:
    with urlopen(Request(url, headers={"User-Agent": UA}), timeout=30) as resp:
        return resp.read().decode("utf-8", "replace")


def objects(page: str, key: str):
    """Every JSON object in the page's embedded data that directly holds `key`."""
    chunks = re.findall(r'self\.__next_f\.push\(\[1,"(.*?)"\]\)', page, re.S)
    data = "".join(json.loads(f'"{c}"') for c in chunks)
    decoder = json.JSONDecoder()
    for m in re.finditer(rf'"{key}":', data):
        start = m.start()
        for _ in range(60):              # step out until an object contains the key
            start = data.rfind("{", 0, start)
            if start < 0:
                break
            try:
                obj, end = decoder.raw_decode(data, start)
            except ValueError:
                continue
            if end > m.start():
                if key in obj:
                    yield obj
                break


def clean(text) -> str:
    return re.sub(r"\s+", " ", str(text or "")).strip()


def slug_of(obj: dict) -> str:
    s = obj.get("slug")
    return (s.get("current") if isinstance(s, dict) else s) or ""


def make(kind: str, url: str, title: str, date: str, summary: str, tag: str = "", minor: bool = False) -> dict | None:
    date = str(date)[:10]
    if not (SITES.match(url) and clean(title) and re.fullmatch(r"\d{4}-\d\d-\d\d", date)):
        return None
    d = {"kind": kind, "url": url, "title": clean(title), "date": date, "summary": clean(summary)[:500], "tag": clean(tag)}
    if minor:
        d["minor"] = True
    return d


def changelog(page: str) -> list[dict]:
    out = []
    for p in objects(page, "publishedDate"):
        if not slug_of(p):
            continue
        summary = " ".join("".join(c.get("text", "") for c in b.get("children", []))
                           for b in p.get("summary") or [] if isinstance(b, dict))
        plans = {a["slug"] for a in p.get("accountTypes") or []}
        # "Minor" = only for developers using the API or for company administrators.
        minor = "individual" not in plans if plans else bool(p.get("departments"))
        out.append(make("update", f"{CHANGELOG}/{slug_of(p)}", p.get("title"), p["publishedDate"], summary,
                        {"beta": "Beta", "deprecated": "Going away"}.get((p.get("stage") or {}).get("slug"), ""), minor))
    return [i for i in out if i]


def articles(page: str) -> list[dict]:
    best: dict[str, dict] = {}           # the same article appears several times, once in full
    for a in objects(page, "publishedOn"):
        if a.get("title") and (slug_of(a) or a.get("linkedUrl")):
            k = a.get("_id") or slug_of(a)
            if k not in best or len(a) > len(best[k]):
                best[k] = a
    out = []
    for a in best.values():
        research = a.get("articleType") == "research"
        url = urljoin(NEWS, a.get("linkedUrl") or f"/{'research' if research else 'news'}/{slug_of(a)}")
        kind = "discovery" if research else "update" if MODEL_NEWS & set(a.get("newsCategories") or []) else "company"
        teams = [t.get("title") for t in a.get("cardTeams") or []]
        tag = (teams or [a.get("category") or (a.get("topicTag") or {}).get("name")])[0]
        out.append(make(kind, url, a["title"], a["publishedOn"], a.get("summary"), tag))
    return [i for i in out if i]


def describe(url: str) -> str:
    """The description on the article's own page, for the few that are listed without one."""
    try:
        m = re.search(r'<meta name="description" content="([^"]*)"', fetch(url))
        text = clean(html.unescape(m.group(1)))[:500] if m else ""
        return "" if text.startswith("Anthropic is an AI safety") else text   # the site's general description
    except Exception:
        return ""


def key(it: dict) -> str:
    return it["url"].rstrip("/").rsplit("/", 1)[-1]


def update(log=print) -> None:
    now = datetime.now(timezone.utc)
    cutoff = (now.date() - timedelta(days=KEEP_DAYS)).isoformat()
    old = json.loads(OUT_FILE.read_text()) if OUT_FILE.exists() else {"items": []}
    items = {key(i): i for i in old["items"]}
    known = set(items)
    failed = []
    # The changelog goes last: a launch in both places keeps the changelog's plain wording.
    for name, url, parse in (("research", RESEARCH, articles), ("news", NEWS, articles), ("changelog", CHANGELOG, changelog)):
        try:
            found = parse(fetch(url))
            if not found:
                raise ValueError("no articles found, the page layout may have changed")
        except Exception as exc:
            log(f"  ✗ Anthropic {name}: {exc}")
            failed.append(name)
            continue
        recent = [i for i in found if i["date"] >= cutoff]
        for i in recent:
            before = items.get(key(i), {})
            i["summary"] = i["summary"] or before.get("summary", "")
            i["tag"] = i["tag"] or before.get("tag", "")
            items[key(i)] = i
        log(f"  ✓ Anthropic {name}: {len(recent)}")
    keep = sorted((i for i in items.values() if i["date"] >= cutoff), key=lambda i: (i["date"], i["title"]), reverse=True)
    for i in keep:
        if not i["summary"] and key(i) not in known:      # look once, when it is new
            i["summary"] = describe(i["url"])
    updated = now.isoformat() if len(failed) < 3 else old.get("updated")
    OUT_FILE.write_text(json.dumps({"updated": updated, "failed": failed, "items": keep}, indent=1, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    update()
