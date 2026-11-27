#!/usr/bin/env python3
"""Render the pinned Pumpout PHOENIX 2 v1.03.0 catalog to stdout."""

import argparse
import hashlib
import json
import sqlite3
import sys
from collections import defaultdict
from pathlib import Path

SOURCE = "https://raw.githubusercontent.com/aaaaaa2493/pumpout-db-updates/29ee8fb8332fcb8350b0e5778662e436458edacf/db/pumpout-phoenix-2-1.03.db"
SHA256 = "7d8a018fa713b053f4ec8fb070283942048fb0e0f5103a3df34affbacbe44e52"
VERSION = "v1.03.0"
ANCESTRY = """
    WITH RECURSIVE ancestry(id, distance) AS (
        SELECT versionId, 0 FROM version JOIN mix USING (mixId)
        WHERE mix.internalTitle = 'Phoenix 2' AND version.internalTitle = ?
        UNION ALL
        SELECT parentVersionId, distance + 1 FROM version JOIN ancestry ON versionId = id
        WHERE parentVersionId IS NOT NULL
    )
"""


def catalog(connection):
    def latest(table, key):
        # Titles and ratings are replaced by key; presence and label tables are operation logs.
        return connection.execute(f"""{ANCESTRY}
            SELECT * FROM (
                SELECT {table}.*, row_number() OVER (PARTITION BY {key} ORDER BY distance) AS latest
                FROM {table} JOIN ancestry ON versionId = id
            ) WHERE latest = 1
        """, (VERSION,))

    removed = connection.execute("SELECT operationId FROM operation WHERE internalTitle = 'DELETE'").fetchone()[0]
    active_songs = {row["songId"] for row in latest("songVersion", "songId") if row["operationId"] != removed}
    active_charts = {row["chartId"] for row in latest("chartVersion", "chartId") if row["operationId"] != removed}
    active_labels = {row["songLabelId"] for row in latest("songLabelVersion", "songLabelId") if row["operationId"] != removed}

    active_chart_labels = {
        row["chartLabelId"] for row in latest("chartLabelVersion", "chartLabelId") if row["operationId"] != removed
    }

    titles = {row["songTitleId"]: row["title"].strip() for row in connection.execute("SELECT * FROM songTitle")}
    languages = {row["languageId"]: row["code"] for row in connection.execute("SELECT * FROM language")}
    localized_titles = defaultdict(dict)
    for row in latest("songTitleVersion", "songId, languageId"):
        localized_titles[row["songId"]][languages[row["languageId"]]] = titles[row["songTitleId"]]

    access_by_label = {"PREMIUM MODE EXCLUSIVE": "premium", "STEAM LINK EXCLUSIVE": "steam"}
    access = defaultdict(set)
    for label_id, song_id, name in connection.execute("""
        SELECT songLabelId, songId, internalTitle FROM songLabel JOIN label USING (labelId)
    """):
        if label_id in active_labels and name in access_by_label:
            access[song_id].add(access_by_label[name])

    flag_by_label = {"PREMIUM MODE EXCLUSIVE": "requiresPremium", "STEAM LINK EXCLUSIVE": "requiresSteam"}
    chart_restrictions = defaultdict(set)
    for label_id, chart_id, name in connection.execute("""
        SELECT chartLabelId, chartId, internalTitle FROM chartLabel JOIN label USING (labelId)
    """):
        if label_id in active_chart_labels and name in flag_by_label:
            chart_restrictions[chart_id].add(flag_by_label[name])

    artists = defaultdict(list)
    for song_id, prefix, name in connection.execute("""
        SELECT songId, prefix, internalTitle FROM songArtist JOIN artist USING (artistId)
        ORDER BY songId, sortOrder, songArtist.rowid
    """):
        names = artists[song_id]
        separator = f" {prefix.strip()} " if prefix.strip() else ", "
        names.append((separator if names else "") + name.strip())

    chart_songs = dict(connection.execute("SELECT chartId, songId FROM chart"))
    ratings = {
        rating_id: (mode, level, mode_order, level_order)
        for rating_id, mode, level, mode_order, level_order in connection.execute("""
            SELECT chartRatingId, internalAbbreviation, value, mode.sortOrder, difficulty.sortOrder
            FROM chartRating JOIN mode USING (modeId) JOIN difficulty USING (difficultyId)
        """)
    }
    charts = defaultdict(lambda: defaultdict(set))
    chart_order = {}
    resolved_chart_ids = set()
    for row in latest("chartRatingVersion", "chartId"):
        chart_id = row["chartId"]
        if chart_id in active_charts and chart_songs[chart_id] in active_songs:
            resolved_chart_ids.add(chart_id)
            mode, level, mode_order, level_order = ratings[row["chartRatingId"]]
            chart_order[mode, level] = (mode_order, level_order)
            charts[chart_songs[chart_id]][mode, level].add(frozenset(chart_restrictions[chart_id]))

    if resolved_chart_ids != {chart_id for chart_id in active_charts if chart_songs[chart_id] in active_songs}:
        raise ValueError("Active charts without ratings")
    if not active_songs or active_songs != charts.keys():
        raise ValueError("Missing target release or active songs without charts")
    songs = []
    for song_id, internal_title, cut in connection.execute("""
        SELECT songId, song.internalTitle, cut.internalTitle FROM song JOIN cut USING (cutId) ORDER BY songId
    """):
        if song_id not in active_songs:
            continue
        song_titles = localized_titles[song_id]
        title = song_titles.get("en") or internal_title.strip()
        if cut != "Arcade" and cut.casefold() not in title.casefold():
            title = f"{title} ({cut})"
        item = {"id": song_id, "title": title}
        if korean_title := song_titles.get("kr"):
            item["koreanTitle"] = korean_title
        if len(access[song_id]) > 1:
            raise ValueError(f"Conflicting access labels on song {song_id}")
        item["artist"] = "".join(artists[song_id])
        item["access"] = next(iter(access[song_id]), "standard")
        song_charts = []
        for mode, level in sorted(charts[song_id], key=chart_order.__getitem__):
            variants = charts[song_id][mode, level]
            least_restrictive = min(variants, key=len)
            if not all(least_restrictive <= variant for variant in variants):
                raise ValueError(f"Incomparable restrictions on song {song_id}, chart {mode}{level}")
            song_charts.append({"mode": mode, "level": level, **dict.fromkeys(sorted(least_restrictive), True)})
        item["charts"] = song_charts
        songs.append(item)
    return songs


def render(songs):
    rows = ("  " + json.dumps(song, ensure_ascii=False, separators=(",", ":")) for song in songs)
    return "[\n" + ",\n".join(rows) + "\n]\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path, help=f"SQLite database downloaded from {SOURCE}")
    args = parser.parse_args()
    with args.database.open("rb") as source:
        if hashlib.file_digest(source, "sha256").hexdigest() != SHA256:
            parser.error("unexpected database SHA-256")
    connection = sqlite3.connect(f"{args.database.resolve().as_uri()}?mode=ro", uri=True)
    try:
        connection.row_factory = sqlite3.Row
        sys.stdout.buffer.write(render(catalog(connection)).encode("utf-8"))
    finally:
        connection.close()


if __name__ == "__main__":
    main()
