#!/usr/bin/env python3
"""Rebuild the past results behind /tennis/ from ESPN's public scoreboard feed.

    python3 _scripts/tennis/build_history.py [--first 2017] [--cache DIR]

Writes tennis/data/:
  index.json    tournament levels and the last 12 months of tournaments
  recent.json   player id -> tournaments played in the last 12 months
  t/<id>.json   every singles main draw of one tournament, by year

Live scores are not here: the page reads those from ESPN itself.
"""
import argparse
import datetime as dt
import json
import pathlib
import time
import urllib.request

API = "https://site.web.api.espn.com/apis/site/v2/sports/tennis/{}/scoreboard?dates={}-{}&limit=1000"
QUARTERS = [("0101", "0331"), ("0401", "0630"), ("0701", "0930"), ("1001", "1231")]
OUT = pathlib.Path(__file__).resolve().parents[2] / "tennis" / "data"

# ESPN does not say how big a tournament is, so levels are kept here by ESPN id.
# Anything missing is a 250 on the men's side and a 125 on the women's side.
SLAMS = [154, 172, 188, 189]
LEVELS = {
    "m": {
        "slam": SLAMS,
        "finals": [339],
        "1000": [411, 713, 42, 413, 414, 421, 718, 315, 13],
        "500": [836, 4, 119, 375, 25, 711, 338, 12, 942, 27, 129, 888, 5, 959, 10, 23],
        "none": [865, 771],  # Next Gen Finals and the Olympics carry no points
    },
    "w": {
        "slam": SLAMS,
        "finals": [382],
        "1000": [256, 25, 411, 713, 413, 414, 421, 718, 959, 381],
        "500": [970, 611, 930, 911, 228, 199, 254, 237, 997, 635, 636, 888, 341, 887, 1009, 963, 264],
        "250": [925, 245, 1053, 793, 524, 908, 900, 231, 415, 866, 444, 874, 1069, 1002, 401, 1067,
                1005, 811, 232, 380, 889, 345, 1055],
        "none": [771],
    },
}
SLUGS = {"mens-singles": "m", "womens-singles": "w"}
CANCELED = {"STATUS_CANCELED", "STATUS_POSTPONED"}


def fetch(league, year, quarter, cache):
    path = cache / f"{league}-{year}-{quarter[0]}-{quarter[1]}.json" if cache else None
    if path and path.exists():
        return json.loads(path.read_text())
    url = API.format(league, f"{year}{quarter[0]}", f"{year}{quarter[1]}")
    for attempt in range(4):
        try:
            with urllib.request.urlopen(url, timeout=60) as r:
                body = r.read()
            break
        except OSError:
            if attempt == 3:
                raise
            time.sleep(2 ** attempt)
    if path:
        path.write_bytes(body)
    return json.loads(body)


def score(comp):
    """Sets from the first player's side: '6-4 6-7(5) 7-6(3)', tiebreak loser's points in brackets."""
    first, second = comp["competitors"]
    sets = []
    for a, b in zip(first.get("linescores", []), second.get("linescores", [])):
        text = f"{int(a.get('value', 0))}-{int(b.get('value', 0))}"
        if "tiebreak" in a and "tiebreak" in b:
            text += f"({min(a['tiebreak'], b['tiebreak'])})"
        sets.append(text)
    return " ".join(sets)


def fix_rounds(matches):
    """Number the early rounds of a finished draw by counting back from the final.

    ESPN sometimes files second-round matches under round 1, and so on down the draw. Rounds
    1 to 4 are renumbered when every match leads to the final; otherwise they stay as given.
    """
    finals = [m for m in matches if m[0] == 7]
    if len(finals) != 1 or any(m[0] == 15 for m in matches):
        return
    played = {}
    for m in sorted(matches, key=lambda m: (m[6], m[0])):
        for pid in m[1:3]:
            played.setdefault(pid, []).append(m)
    depth = {}
    for m in matches:
        steps, at = 0, m
        while at is not finals[0]:
            path = played[at[at[3]]]
            following = path[next(i for i, x in enumerate(path) if x is at) + 1:]
            if not following or steps > 7:
                return
            at, steps = following[0], steps + 1
        depth[id(m)] = steps
    counts = {}
    for d in depth.values():
        counts[d] = counts.get(d, 0) + 1
    if any(n > 2 ** d for d, n in counts.items()):
        return
    first = max(counts)
    for m in matches:
        d = depth[id(m)]
        m[0] = 7 - d if d < 3 else first - d + 1


def read_event(event, people):
    """Yield (gender, draw) for each singles draw of an event."""
    for group in event.get("groupings") or []:
        gender = SLUGS.get(group["grouping"]["slug"])
        if not gender:
            continue
        matches, qualified = [], []
        for comp in group["competitions"]:
            status = comp["status"]["type"]
            rnd = int((comp.get("round") or {}).get("id", 0))
            comp["competitors"].sort(key=lambda c: c.get("order", 0))
            players = comp["competitors"]
            if (not rnd or len(players) != 2 or not status["completed"] or status["name"] in CANCELED
                    or any(int(p["id"]) <= 0 for p in players)):
                continue
            winner = next((i for i, p in enumerate(players, 1) if p.get("winner")), 0)
            if not winner:
                continue
            if rnd == 14:
                qualified.append(int(players[winner - 1]["id"]))
            if rnd in (11, 12, 13, 14):
                continue
            for p in players:
                flag = (p["athlete"].get("flag") or {}).get("href", "")
                people[p["id"]] = [p["athlete"]["displayName"], flag.rsplit("/", 1)[-1].removesuffix(".png")]
            how = {"STATUS_RETIRED": "r", "STATUS_WALKOVER": "w"}.get(status["name"], "")
            matches.append([rnd, *(int(p["id"]) for p in players), winner, score(comp), how, comp["date"]])
        # Early 2022 is in the feed twice, so keep one match per pairing outside round robins.
        pairs = {(m[0] if m[0] == 15 else 0, *sorted(m[1:3])): m for m in sorted(matches, key=lambda m: len(m[4]))}
        matches = list(pairs.values())
        if matches:
            fix_rounds(matches)
            for m in matches:
                m[6] = m[6][:10]
            yield gender, {"m": sorted(matches, key=lambda m: (m[0], m[6])), "q": qualified}


def main():
    args = argparse.ArgumentParser()
    args.add_argument("--first", type=int, default=2017)
    args.add_argument("--cache", type=pathlib.Path, help="keep downloads here between runs")
    args = args.parse_args()
    if args.cache:
        args.cache.mkdir(parents=True, exist_ok=True)

    today = dt.date.today()
    year_ago = (today - dt.timedelta(days=370)).isoformat()
    level = {g: {i: lv for lv, ids in table.items() for i in ids} for g, table in LEVELS.items()}
    tournaments, season, recent = {}, {}, {}
    for year in range(args.first, today.year + 1):
        for league in ("atp", "wta"):
            for quarter in QUARTERS:
                if f"{year}{quarter[0]}" > today.strftime("%Y%m%d"):
                    continue
                for event in fetch(league, year, quarter, args.cache).get("events", []):
                    tid, edition = event["id"].split("-")
                    if event["endDate"][:10] > today.isoformat():
                        continue  # still being played: the page has it live
                    people = {}
                    for gender, draw in read_event(event, people):
                        is_recent = event["endDate"][:10] >= year_ago
                        if gender == "w" and int(tid) not in level["w"] and not is_recent:
                            continue  # older 125s
                        t = tournaments.setdefault(tid, {"y": {}, "p": {}})
                        t["y"].setdefault(edition, {
                            "n": event["name"], "s": event["date"][:10], "e": event["endDate"][:10],
                        })[gender] = draw
                        if is_recent:
                            row = season.setdefault(event["id"], {
                                "id": event["id"], "n": event["name"],
                                "v": (event.get("venue") or {}).get("displayName", ""),
                                "s": event["date"][:10], "e": event["endDate"][:10], "g": "",
                            })
                            if gender not in row["g"]:
                                row["g"] += gender
                            for m in draw["m"]:
                                for pid in m[1:3]:
                                    played = recent.setdefault(str(pid), [])
                                    if event["id"] not in played:
                                        played.append(event["id"])
                    if tid in tournaments:
                        tournaments[tid]["p"].update(people)

    if not season:
        raise SystemExit("No recent tournaments came back, so nothing was written")
    (OUT / "t").mkdir(parents=True, exist_ok=True)

    def write(name, data):
        (OUT / name).write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n")

    for tid, t in tournaments.items():
        write(f"t/{tid}.json", t)
    write("index.json", {
        "built": today.isoformat(),
        "levels": {g: {str(i): lv for i, lv in table.items()} for g, table in level.items()},
        "season": sorted(season.values(), key=lambda r: r["s"], reverse=True),
    })
    write("recent.json", recent)
    print(f"{len(tournaments)} tournaments, {len(season)} in the last year, {len(recent)} players")


if __name__ == "__main__":
    main()
