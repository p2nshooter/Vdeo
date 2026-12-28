#!/usr/bin/env python3
"""Pemeriksaan token Google di repo ini (YouTube + Colab dalam satu refresh token). Gratis, tidak mengubah apa pun.

Untuk tiap set secret (YOUTUBE_*, COLAB_*): token diterima atau tidak, izin yang ada, apakah umurnya terbatas (aplikasi OAuth
berstatus „Testing“ = 7 hari), kanal YouTube, dan GPU Colab yang boleh dipakai. Isi token tidak pernah dicetak (repo publik)."""
import json, os, re, sys, urllib.error, urllib.parse, urllib.request

YT = "https://www.googleapis.com/youtube/v3/"
COLAB = "https://colaboratory.googleapis.com/v1beta/"


def minta(url, at=None, data=None):
    req = urllib.request.Request(url, urllib.parse.urlencode(data).encode() if data else None, {"authorization": "Bearer " + at} if at else {})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.status, json.load(r)
    except urllib.error.HTTPError as e:
        t = e.read().decode(errors="replace")
        try: b = json.loads(t)
        except Exception: b = {"error": t[:200]}
        return e.code, b


def pesan(b):
    e = b.get("error")
    t = (e.get("message") if isinstance(e, dict) else f"{e}: {b.get('error_description', '')}") or ""
    return re.sub(r"https?://\S+|\d{6,}|[\w-]{40,}", "…", t)[:220]


def cek(nama, awal):
    cid, sec, rt = (os.environ.get(f"{awal}_{k}", "").strip() for k in ("CLIENT_ID", "CLIENT_SECRET", "REFRESH_TOKEN"))
    if not (cid and sec and rt):
        print(f"{nama}: secret {awal}_* tidak lengkap di repo ini"); return
    st, t = minta("https://oauth2.googleapis.com/token", data={"client_id": cid, "client_secret": sec, "refresh_token": rt, "grant_type": "refresh_token"})
    if st != 200:
        print(f"{nama}: DITOLAK Google ({st}): {pesan(t)}"); return
    at = t["access_token"]; print(f"::add-mask::{at}")
    izin = [s.rstrip("/").rsplit("/", 1)[-1] for s in t.get("scope", "").split()]
    sisa = t.get("refresh_token_expires_in")
    print(f"{nama}: diterima · izin: {', '.join(izin)} · umur token: {'TERBATAS, sisa %.1f hari' % (sisa / 86400) if sisa else 'tidak dibatasi waktu'}")
    if any("youtube" in s for s in izin):
        st, y = minta(YT + "channels?part=snippet,statistics&mine=true", at)
        for c in y.get("items", []):
            s = c["statistics"]; print(f"  kanal: {c['snippet']['title']} · {s.get('videoCount')} video · {s.get('subscriberCount')} pelanggan · {s.get('viewCount')} tayangan")
        if st != 200: print("  kanal tidak terbaca:", st, pesan(y))
    st, r = minta(COLAB + "runtimespecs", at)
    if st == 200:
        g = [f"{s['key'].get('accelerator')}/{str(s['key'].get('shape')).replace('SHAPE_', '')}" for s in r.get("runtimeSpecs", []) if s.get("eligible") and s["key"].get("variant") != "VARIANT_CPU"]
        st2, a = minta(COLAB + "runtimes", at)
        print(f"  Colab: bisa dipakai · GPU/TPU gratis yang boleh: {', '.join(g) or 'tidak ada'} · runtime aktif: {len(a.get('runtimes') or []) if st2 == 200 else pesan(a)}")
    else:
        print(f"  Colab: tidak bisa ({st}): {pesan(r)}")


for nama, awal in (("Token YouTube", "YOUTUBE"), ("Token Colab", "COLAB")):
    cek(nama, awal)
