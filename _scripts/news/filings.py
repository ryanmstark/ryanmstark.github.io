"""
FCC satellite filings for the Radar page.

The FCC lists satellite applications and decisions in public notices ("Report
No. SAT-..." for space stations, "SES-..." for earth stations). Its index pages
refuse automated readers, but the notices themselves are plain text files with
consecutive numbers, so this looks forward from the last number it saw and
re-checks recent gaps, because notices are not always posted in order.

Everything shown is copied from the notice or calculated from it. No LLM.
Writes news/filings.json and keeps its place in filings_state.json.
"""

import json
import math
import re
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[2]
OUT_FILE = ROOT / "news" / "filings.json"
STATE_FILE = Path(__file__).parent / "filings_state.json"
UA = "Mozilla/5.0 (compatible; ryanmstark-news-digest/1.0; +https://ryanmstark.github.io/news/)"
DOC_URL = "https://docs.fcc.gov/public/attachments/DOC-{}A1.{}"

LOOK_AHEAD = 400      # the widest gap between notices seen in Nov-Dec 2026 was 145
MAX_AHEAD = 1600      # most new numbers to read in one run
RECHECK = 250         # recent missing numbers to try again
KEEP_DAYS = 60
MIN_HOURS = 20        # at most one scan a day
MAX_ERRORS = 15

KINDS = {
    "LIC": "New earth station license", "LOA": "New satellite system", "LOI": "Letter of intent",
    "PDR": "US market access request", "STA": "Special temporary authority", "MOD": "License modification",
    "AMD": "Amendment to a pending application", "MFS": "Modification", "RWL": "License renewal",
    "ASG": "License assignment", "T/C": "Transfer of control", "REG": "Registration",
}
ADMIN = {"RWL", "ASG", "T/C"}
WAIVERS = {
    "2.106": "use of a band outside its US frequency allocation",
    "25.156": "how the application is processed",
    "25.157": "the processing round for non-geostationary systems",
    "25.165": "the surety bond",
    "25.283(c)": "venting stored energy at end of life",
}
BANDS = [(300, 1000, "UHF"), (1000, 2000, "L-band"), (2000, 4000, "S-band"), (3400, 4200, "C-band"), (4200, 7075, "C-band"),
         (7075, 10700, "X-band"), (10700, 17300, "Ku-band"), (17300, 31000, "Ka-band"), (31000, 36000, "Ka-band"),
         (36000, 60000, "Q/V-band"), (60000, 71000, "V-band"), (71000, 92000, "E-band"), (92000, 110000, "W-band"),
         (110000, 170000, "D-band")]
ORDERS = {"BPSK": 1, "QPSK": 2, "8PSK": 3, "16APSK": 4, "32APSK": 5, "64APSK": 6, "128APSK": 7, "256APSK": 8}

NUM = r"\d[\d,]*(?:\.\d+)?"
HEAD_RE = re.compile(r"^((?:SAT|SES)-([A-Z/]+)-\d{8}-\d{5})\b[ \t]*(.*)$")
EMISSION_RE = re.compile(r"(?<![\w.])(\d{1,3}[HKMG]\d{0,2}[A-Z][0-9A-Z][A-Z][A-Z]{0,2})(?!\w)")
EIRP_RE = re.compile(r"(-?\d+(?:\.\d+)?)\s*dBW")
RANGE_RE = re.compile(rf"({NUM})(?:\s*(?:-|–|to)\s*({NUM}))?\s*(GHz|MHz)\s*(\([^)]*(?:Earth|space)[^)]*\))?", re.I)
RUN_RE = re.compile(rf"{RANGE_RE.pattern}(?:[\s,;]*(?:and)?[\s,;]*{RANGE_RE.pattern})*(?:\s*(?:center )?(?:frequency|frequencies))?(?:\s*bands?)?(?!\w)", re.I)
WIDTH_RE = re.compile(r"\s*with (?:an )?emission bandwidths? of (\d[\d.,]*\s*[kMG]?Hz(?:(?:,| or| and)+\s*\d[\d.,]*\s*[kMG]?Hz(?!\s*with))*)", re.I)
BOILERPLATE = re.compile(r"This STA is granted on an unprotected|Application granted pursuant to section 1\.62", re.I)
KNOWN = [       # names that appear in notices without saying what they are
    (r"T1TL|Tranche 1 Transport", "T1TL is the Space Development Agency's Tranche 1 Transport Layer, a US military LEO network"),
    (r"T1TR|Tranche 1 Tracking", "T1TR is the Space Development Agency's Tranche 1 Tracking Layer, for missile warning"),
    (r"T2TL|Tranche 2 Transport", "T2TL is the Space Development Agency's Tranche 2 Transport Layer, a US military LEO network"),
    (r"\bAcadia-\d", "Acadia is Capella Space's radar imaging satellite line"),
    (r"\bVigoride", "Vigoride is Momentus's orbital transfer vehicle"),
    (r"\bMEV-\d", "MEV is a servicing craft that docks with a GEO satellite to extend its life"),
    (r"\bBlackJack\b", "Blackjack is DARPA's low-orbit military satellite demonstration"),
    (r"\bOtter\b", "Otter is Starfish Space's satellite servicing craft"),
]


# ── Reading notices ──────────────────────────────────────────────────────────

def fetch_notice(num: int) -> tuple[int, str, str]:
    """Return (number, "ok" | "missing" | "error", text)."""
    try:
        with urlopen(Request(DOC_URL.format(num, "txt"), headers={"User-Agent": UA}), timeout=30) as resp:
            text = resp.read().decode("utf-8", "replace")
    except HTTPError as exc:
        return num, "missing" if exc.code == 404 else "error", ""
    except Exception:
        return num, "error", ""
    # A missing notice comes back as a small web page with status 200.
    if "<html" in text[:600].lower() or "page not found" in text[:3000].lower():
        return num, "missing", ""
    return num, "ok", text


# ── Parsing ──────────────────────────────────────────────────────────────────

def squash(s: str) -> str:
    return re.sub(r"\s+", " ", s).strip()


def mhz(value: str, unit: str = "MHz") -> float:
    return float(value.replace(",", "")) * (1000 if unit.lower() == "ghz" else 1)


def bandwidth_mhz(designator: str) -> float:
    m = re.match(r"(\d+)([HKMG])(\d*)", designator)
    scale = {"H": 1e-6, "K": 1e-3, "M": 1, "G": 1000}[m[2]]
    return float(f"{m[1]}.{m[3] or 0}") * scale


def parse_carriers(lines: list[str]) -> list[dict]:
    """Read the frequency table. Long ranges wrap, with "MHz" on a later line."""
    rows, row = [], None
    for line in lines:
        em, power = EMISSION_RE.search(line), EIRP_RE.search(line)
        left = line[:em.start()] if em else line
        m = re.match(rf"\s*({NUM})\s*-\s*({NUM})\s*MHz", left)
        if m:
            row = {"lo": mhz(m[1]), "hi": mhz(m[2])}
            rows.append(row)
        elif (m := re.match(rf"\s*({NUM})\s*-\s*({NUM})?(?=\s|$)", left)) and "°" not in line:
            row = {"lo": mhz(m[1]), "hi": mhz(m[2]) if m[2] else None}
            rows.append(row)
        elif (m := re.match(rf"\s*({NUM})?\s*MHz", left)):
            if row and row["hi"] is None and m[1]:
                row["hi"] = mhz(m[1])
            elif m[1]:
                row = {"lo": mhz(m[1]), "hi": mhz(m[1])}
                rows.append(row)
        if em and row and "bw" not in row:
            row["bw"] = bandwidth_mhz(em[1])
        if power and row and "eirp" not in row:
            row["eirp"] = float(power[1])
    return [r for r in rows if r.get("hi") is not None and "bw" in r]


def parse_antennas(lines: list[str]) -> list[dict]:
    out = []
    starts = [i for i, l in enumerate(lines) if l.startswith("ANTENNA ID:")]
    for n, i in enumerate(starts):
        end = starts[n + 1] if n + 1 < len(starts) else len(lines)
        size = re.search(r"(\d+(?:\.\d+)?)\s+meters", lines[i])
        if not size and i and i + 1 < len(lines) and re.search(r"\bmeters\b", lines[i + 1]):
            size = re.match(r"\s*(\d+(?:\.\d+)?)\b", lines[i - 1])      # wrapped onto the line above
        body = lines[i + 1:end]
        out.append({"size": float(size[1]) if size else None, "carriers": parse_carriers(body),
                    "mods": modulation(" ".join(body))})
    return out


def modulation(text: str) -> tuple[str, int] | None:
    """The highest-order modulation named, and its bits per symbol."""
    found = []
    for m in re.finditer(r"(\d*)\s?-?(APSK|QAM|PSK)\b", text.upper()):
        if m[1] and int(m[1]) >= 8 and math.log2(int(m[1])).is_integer():
            found.append((int(math.log2(int(m[1]))), f"{m[1]}{m[2]}"))
    for name in ("BPSK", "QPSK"):
        if name in text.upper():
            found.append((ORDERS[name], name))
    return (max(found)[1], max(found)[0]) if found else None


def parse_points(lines: list[str]) -> list[dict]:
    out = []
    try:
        start = next(i for i, l in enumerate(lines) if l.startswith("Points of communication"))
    except StopIteration:
        return out
    for line in lines[start + 1:]:
        cells = re.split(r"\s{2,}", line.strip())
        if len(cells) >= 2 and "Common Name" not in line and re.search(r"GSO|\d\s*°?\s*[EW]", cells[-1]):
            out.append({"name": cells[-2], "orbit": cells[-1]})
    return out


def coordinates(text: str) -> tuple[float, float] | None:
    m = re.search(r"(\d+)\s*°\s*(\d+)\s*'\s*([\d.]+)\s*\"?\s*([NS])\s+LAT\.\s*(\d+)\s*°\s*(\d+)\s*'\s*([\d.]+)\s*\"?\s*([EW])\s+LONG", text)
    if not m:
        return None
    lat = int(m[1]) + int(m[2]) / 60 + float(m[3]) / 3600
    lon = int(m[5]) + int(m[6]) / 60 + float(m[7]) / 3600
    return (lat if m[4] == "N" else -lat, lon if m[8] == "E" else -lon)


def place(location: str) -> str:
    """City and state only: street addresses are left to the linked notice."""
    parts = [p.strip() for p in location.split(",") if p.strip()]
    if len(parts) < 2:
        return ""
    state = re.sub(r"\s*\d{5}(-\d{4})?$", "", parts[-1]).strip()
    rest = parts[:-1]
    city = rest[-2] if len(rest) >= 3 else rest[-1]     # street, city, county, ST zip
    return f"{city.title()}, {state}" if state else city.title()


def split_entries(text: str) -> list[tuple[int, re.Match, list[str]]]:
    page, entries, current = 1, [], None
    lines = text.splitlines()
    for i, line in enumerate(lines):
        if re.match(r"\s*Page \d+ of \d+\s*$", line):
            page += 1
            continue
        m = HEAD_RE.match(line)
        if m and any(l.startswith("Date filed:") for l in lines[i + 1:i + 4]):
            current = (page, m, [])
            entries.append(current)
        elif current:
            current[2].append(line.rstrip())
    return entries


def parse_notice(num: int, text: str) -> list[dict]:
    m = re.search(r"^\s*Report No\.?\s*:?\s*((?:SAT|SES)-\d+)\s+\w+day,?\s+(\w+ \d{1,2}, \d{4})", text, re.M)
    if not m:
        return []
    date = datetime.strptime(m[2], "%B %d, %Y").date().isoformat()
    decided = bool(re.search(r"RE:\s*Actions Taken", text, re.I))
    return [parse_entry(num, m[1], date, decided, *e) for e in split_entries(text)]


def parse_entry(num, report, date, decided, page, head, lines) -> dict:
    kind = head[2]
    rest = re.match(r"([A-Z]{1,3}\d{2,6}\b)?\s*(.*)", head[3])
    body = "\n".join(lines)
    action = re.search(r"^\s*(\S.*?)\s+Date of Action:\s*(\d{4}-\d\d-\d\d)", body, re.M)
    field = lambda name: (re.search(rf"^{name}:?[ \t]*(\S.*)$", body, re.M) or [None, ""])[1].strip()

    # The description runs from the application type to the first form field.
    stop = next((i for i, l in enumerate(lines) if re.match(r"(Class of Station|Nature of Service|SITE ID|Points of|Current licensee|FROM:|For more information)", l)), len(lines))
    filed_at = next((i for i, l in enumerate(lines) if l.startswith("Date filed:")), -1)
    prose = [l for l in lines[filed_at + 2:stop] if "Date of Action" not in l]
    text = squash(" ".join(prose))

    antennas = parse_antennas(lines)
    f = {
        "id": head[1], "kind": kind, "type": KINDS.get(kind, "Application"), "company": squash(rest[2]),
        "call_sign": rest[1] or "", "report": report, "date": date, "filed": field("Date filed"),
        "decision": squash(action[1]) if action else "", "decided": action[2] if action else "",
        "status": "decision" if decided else "application", "admin": kind in ADMIN,
        "url": DOC_URL.format(num, "pdf") + f"#page={page}",
    }
    site = re.search(r"^LOCATION:[ \t]*(.*?)(?=^\s+\d+ ?°|^ANTENNA|^SITE|^Points|\Z)", body, re.M | re.S)
    f["facts"], f["inferred"] = describe(f, text, body, antennas, parse_points(lines),
                                         place(squash(site[1])) if site else "", coordinates(body),
                                         field("Class of Station"), field("SITE ID"), field("FROM"), field("TO"))
    f["admin"] = f["admin"] or not f["facts"]      # decisions that only carry standard wording
    f["score"] = score(f, text, antennas)
    return f


# ── Describing a filing ──────────────────────────────────────────────────────

def ghz(v: float) -> str:
    return f"{v / 1000:.4f}".rstrip("0").rstrip(".")


def span(lo: float, hi: float) -> str:
    if hi < 3000:
        a, b = (f"{v:.3f}".rstrip("0").rstrip(".") for v in (lo, hi))
        return f"{a} MHz" if a == b else f"{a}–{b} MHz"
    return f"{ghz(lo)} GHz" if ghz(lo) == ghz(hi) else f"{ghz(lo)}–{ghz(hi)} GHz"


def spans(ranges) -> str:
    merged = []
    for lo, hi in sorted(set(ranges)):
        if merged and lo <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], hi)
        else:
            merged.append([lo, hi])
    shown = ", ".join(span(*r) for r in merged[:8])
    return shown + (f" and {len(merged) - 8} more" if len(merged) > 8 else "")


def band_names(ranges) -> list[str]:
    names = []
    for lo, hi in sorted(set(ranges)):
        mid = (lo + hi) / 2
        name = next((n for a, b, n in reversed(BANDS) if a <= mid < b), None)
        if name and name not in names:
            names.append(name)
    return names


def width(v: float) -> str:
    return f"{v / 1000:g} GHz" if v >= 1000 else f"{v:g} MHz" if v >= 1 else f"{v * 1000:g} kHz"


def look_angle(site: tuple[float, float], slot: float) -> float:
    """Elevation in degrees from a site to a geostationary slot."""
    lat, dlon = math.radians(site[0]), math.radians(slot - site[1])
    c = math.cos(lat) * math.cos(dlon)
    return math.degrees(math.atan2(c - 6378.137 / 42164.17, math.sqrt(max(1 - c * c, 1e-12))))


def tagged_ranges(text: str) -> list[tuple[tuple[float, float], str]]:
    """Frequency ranges with their direction. In "A, B and C (Earth-to-space)" the direction covers all three."""
    out, group, end = [], [], 0
    for m in RANGE_RE.finditer(text):
        if group and not re.fullmatch(r"[\s,;•]*(?:and|&)?[\s,;•]*", text[end:m.start()]):
            out += [(r, "") for r in group]
            group = []
        lo, hi = mhz(m[1], m[3]), mhz(m[2] or m[1], m[3])
        if 100 <= lo <= hi <= 300000:
            group.append((lo, hi))
        if m[4]:
            out += [(r, m[4].lower()) for r in group]
            group = []
        end = m.end()
    out += [(r, "") for r in group]
    return [t for t in out if t[1] or t[0][0] < t[0][1]]       # a lone figure with no direction may not be a carrier


def summary(text: str) -> str:
    """The request in the notice's words, without the frequency and waiver lists shown separately."""
    if BOILERPLATE.match(text):
        return ""
    text = re.split(r"\s*(?:,|\b(?:using|use|uses|in|and|on))?\s*the following (?:center )?(?:frequenc|commission|bands)", text, flags=re.I)[0]
    text = re.split(r"\s+\S+(?: \S+){0,8} (?:requests?|seeks?) (?:a )?waivers? of", text)[0]
    text = RUN_RE.sub(lambda m: "listed bands" if re.search(r"\d\s*(?:-|–)\s*\d|space", m[0], re.I) else m[0], text)
    text = re.sub(r"(?<=[.!?])\s+[A-Z][^.!?]{0,80}\b(?:requests? to operate|(?:will )?(?:operates?|be performed))$", "", text)     # a stub left by the cut
    return re.sub(r"[\s,;:]+(?:and operates?|and|in|using)?$", "", text).strip()


def describe(f, text, body, antennas, points, where, site, station, site_id, seller, buyer):
    facts, inferred = [], []
    low = f"{text} {body}".lower()
    waivers = list(dict.fromkeys(re.findall(r"(?:CFR|C\.F\.R\.)\s*§+\s*(\d+\.\d+(?:\([a-z0-9]+\))*)", text)))
    prose = summary(WIDTH_RE.sub("", text))
    if prose:
        cut = prose if len(prose) <= 700 else prose[:700].rsplit(" ", 1)[0] + "…"
        facts.append(["Details" if f["status"] == "decision" else "Request", cut if cut.endswith((".", "…")) else cut + "."])
    if seller or buyer:
        facts.append(["Change", f"{seller or 'Not listed'} to {buyer or 'not listed'}"])
    if where or site_id:
        facts.append(["Site", " · ".join(dict.fromkeys(x for x in (site_id if len(site_id) > 3 else "", where) if x))])

    carriers = [c for a in antennas for c in a["carriers"]]
    up, down = [c for c in carriers if "eirp" in c], [c for c in carriers if "eirp" not in c]
    channel = list(dict.fromkeys(WIDTH_RE.findall(text)))
    text = WIDTH_RE.sub("", text)          # or a bandwidth reads as a carrier frequency
    tagged = tagged_ranges(text)
    if carriers:
        if up:
            facts.append(["Transmits", f"{spans((c['lo'], c['hi']) for c in up)}, up to {max(c['eirp'] for c in up):g} dBW EIRP"])
        if down:
            facts.append(["Receives", spans((c["lo"], c["hi"]) for c in down)])
    elif tagged:
        for label, key in (("Uplink", "earth-to-space"), ("Downlink", "space-to-earth"), ("Satellite links", "space-to-space")):
            hit = [r for r, d in tagged if key in d.replace(" ", "")]
            if hit:
                facts.append([label, spans(hit)])
        bare = [r for r, d in tagged if not d]
        if bare:
            facts.append(["Also lists", spans(bare)])
    if channel:
        facts.append(["Bandwidth", "; ".join(channel)])
    sizes = sorted({a["size"] for a in antennas if a["size"]})
    if sizes:
        facts.append(["Antenna", f"{sizes[0]:g} m" if len(sizes) == 1 else f"{len(sizes)} sizes, {sizes[0]:g} to {sizes[-1]:g} m"])
    if carriers:
        widest = max(c["bw"] for c in carriers)
        mods = max((a["mods"] for a in antennas if a["mods"]), key=lambda x: x[1], default=None)
        facts.append(["Widest channel", width(widest) + (f", up to {mods[0]}" if mods else "")])
    names = list(dict.fromkeys(f"{p['name']} ({p['orbit']})" for p in points))
    if names:
        facts.append(["Talks to", ", ".join(names[:5]) + (f" and {len(names) - 5} more" if len(names) > 5 else "")])
    if waivers:
        facts.append(["Waivers", ", ".join("§ " + w + (f" ({WAIVERS[w]})" if w in WAIVERS else "") for w in waivers)])
    if f["admin"]:
        return facts, []

    # Calculated from the listed values.
    use = purpose(low, station) if f["id"].startswith("SES") else ""
    if use:
        inferred.append(use)
    ranges = [(c["lo"], c["hi"]) for c in carriers] or [r for r, _ in tagged]
    names = band_names(ranges)
    if names:
        inferred.append("Bands: " + ", ".join(names))
    best = max(((c["eirp"], c, a) for a in antennas if a["size"] for c in a["carriers"] if "eirp" in c),
               key=lambda x: (x[0], -x[1]["hi"]), default=None)
    if best:
        eirp, c, a = best
        wave = 299.792458 / ((c["lo"] + c["hi"]) / 2)
        if a["size"] / wave > 8:           # the dish formula is poor for small apertures
            gain = 10 * math.log10(0.6 * (math.pi * a["size"] / wave) ** 2)
            watts = 10 ** ((eirp - gain) / 10)
            power = f"{watts:,.0f} W" if watts >= 10 else f"{watts:.1f} W" if watts >= 0.1 else f"{watts * 1000:.0f} mW"
            inferred.append(f"At {span(c['lo'], c['hi'])}: about {gain:.0f} dBi of gain, a {70 * wave / a['size']:.2g}° beam and "
                            f"{power} into the antenna for {eirp:g} dBW (assumes a 60% efficient dish)")
    if carriers and mods and widest >= 50:
        gbps = widest * mods[1] / 1000
        inferred.append(f"Ceiling of about {gbps:.2g} Gb/s per {width(widest)} channel at {mods[0]}, before coding and overhead")
    slots = {p["name"]: m for p in points if (m := re.search(r"(\d+(?:\.\d+)?)\s*°?\s*([EW])", p["orbit"]))}
    if site and slots:
        looks = [(n, look_angle(site, float(m[1]) * (1 if m[2] == "E" else -1))) for n, m in list(slots.items())[:3]]
        inferred.append("Elevation from the site: " + ", ".join(f"{n} {e:.0f}°" for n, e in looks))
    inferred += [note for pattern, note in KNOWN if re.search(pattern, f"{text} {body}")]
    if re.search(r"additional (?:period of )?\d+[- ]days?", low):
        inferred.append("An extension, so the operation is probably already running")
    return facts, inferred


def purpose(low: str, station: str) -> str:
    st = station.lower()
    if "esaa" in st or "aircraft" in low:
        return "In-flight terminals"
    if "esv" in st or "vessel" in low:
        return "Maritime terminals"
    if "user terminal" in low or "multiple locations without" in st:
        return "User terminals, licensed as a group rather than by site"
    if re.search(r"launch and early orbit|leop", low):
        return "Launch and early orbit support"
    if "gateway" in low:
        return "Gateway station"
    if re.search(r"tt&c|telemetry", low):
        return "Includes satellite control (TT&C)"
    return ""


def score(f, text, antennas) -> float:
    """Order filings within a notice: new systems and unusual hardware first."""
    s = {"LOA": 6, "PDR": 6, "LOI": 5, "LIC": 4, "MOD": 3, "AMD": 2.5, "MFS": 2.5, "STA": 2}.get(f["kind"], 0)
    top = max([c["hi"] for a in antennas for c in a["carriers"]] + [r[1] for r, _ in tagged_ranges(text)], default=0)
    s += 1.5 if top >= 60000 else 0.75 if top >= 36000 else 0
    s += 1 if any((a["size"] or 0) >= 9 for a in antennas) else 0
    s += 1 if re.search(r"direct-to-device|D2D|inter-?satellite|space-to-space|optical|lunar|re-?entry", text, re.I) else 0
    s -= 1 if re.search(r"additional (?:period of )?\d+[- ]days?|extend the license term", text) else 0
    return s


# ── Updating ─────────────────────────────────────────────────────────────────

def scan(state: dict, log) -> tuple[dict[int, str], dict]:
    """Read new notices. Returns their text and the updated place."""
    last, missing = state["last"], set(state["missing"])
    found, errors = {}, 0

    def read(nums) -> bool:
        nonlocal errors
        with ThreadPoolExecutor(max_workers=3) as ex:
            for num, status, text in ex.map(fetch_notice, nums):
                if status == "ok":
                    found[num] = text
                    missing.discard(num)
                else:
                    missing.add(num)       # an error is retried like a gap
                    errors += status == "error"
        return errors <= MAX_ERRORS

    ok = read(sorted(missing))
    top, pos = last, last + 1
    while ok and pos <= top + LOOK_AHEAD and pos <= last + MAX_AHEAD:
        block = range(pos, pos + 50)
        ok = read(block)
        top = max([top, *(n for n in block if n in found)])
        pos += 50
    if not ok:
        raise RuntimeError(f"the FCC site refused or failed {errors} requests")
    log(f"  ✓ FCC notices: {len(found)} new, up to DOC-{top}")
    return found, {"last": top, "missing": sorted(n for n in missing if top - RECHECK <= n < top)}


def merge(old: list[dict], new: list[dict], today) -> list[dict]:
    by_key = {(f["id"], f["report"]): f for f in old + new}
    cutoff = (today - timedelta(days=KEEP_DAYS)).isoformat()
    kept = [f for f in by_key.values() if f["date"] >= cutoff]
    return sorted(kept, key=lambda f: (f["date"], f["score"], f["id"]), reverse=True)


def update(log=print, force: bool = False) -> None:
    now = datetime.now(timezone.utc)
    state = json.loads(STATE_FILE.read_text())
    if not force and now - datetime.fromisoformat(state["scanned"]) < timedelta(hours=MIN_HOURS):
        return
    notices, place_kept = scan(state, log)
    new = []
    for num, text in sorted(notices.items()):
        try:
            new += parse_notice(num, text)
        except Exception as exc:
            log(f"  ✗ FCC notice DOC-{num}: {exc!r}")
    old = json.loads(OUT_FILE.read_text())["filings"] if OUT_FILE.exists() else []
    filings = merge(old, new, now.date())
    OUT_FILE.write_text(json.dumps({"updated": now.isoformat(), "filings": filings}, indent=1, ensure_ascii=False) + "\n")
    STATE_FILE.write_text(json.dumps({"scanned": now.isoformat(), **place_kept}) + "\n")
    log(f"  ✓ Filings: {len(new)} new, {len(filings)} kept")


if __name__ == "__main__":
    update(force=True)
