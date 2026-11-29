"""
OuikFinder – lecture de Ouikalendar (à lancer sur la VM Windows).

Quand tu lances une recherche sur ton téléphone, le relais Supabase appelle ce service.
Il ouvre la page publique https://www.ouikalendar.fr/ dans un navigateur invisible,
comme un visiteur (sans connexion), va au mois de ta date, ouvre chaque groupe affiché
et renvoie ceux qui tombent sur tes jours : date, places, prix, capitaine et lien Ouik.

Une seule lecture par mois toutes les 10 minutes au maximum (sinon cache).
"""

import json
import os
import re
import secrets
import subprocess
import threading
import time
import urllib.request
from datetime import date, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent


def load_env():
    env_file = HERE / "config.env"
    if env_file.exists():
        for line in env_file.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip())


load_env()
RELAY = os.environ.get("OUIKFINDER_RELAY", "https://bjuiovhcxanjivjdcmkt.supabase.co/functions/v1/search")
ANON = os.environ["OUIKFINDER_ANON_KEY"]
KEY = os.environ["OUIKFINDER_KEY"]
SITE = "https://www.ouikalendar.fr/"
PORT = int(os.environ.get("PORT", "8765"))
CLOUDFLARED = os.environ.get("CLOUDFLARED", str(HERE / "cloudflared.exe"))
CACHE_SECONDS = 600

TOKEN = secrets.token_urlsafe(32)
MOIS = ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août",
        "septembre", "octobre", "novembre", "décembre"]
MOIS_COURT = {"janv": 1, "févr": 2, "fevr": 2, "mars": 3, "avr": 4, "mai": 5, "juin": 6, "juil": 7,
              "août": 8, "aout": 8, "sept": 9, "oct": 10, "nov": 11, "déc": 12, "dec": 12}
OUIK_RE = re.compile(r"https?://(?:www\.)?ouik-serrechevalier\.ski/[^\s\"'<>)\]]+", re.I)

_lock = threading.Lock()
_cache: dict = {}


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def parse_fr_dates(text: str) -> list:
    """Dates écrites à la française dans la fiche (« 16 janvier 2027 », « 16 janv. 2027 »)."""
    out = []
    for m in re.finditer(r"(\d{1,2})(?:er)?\s+([a-zéû]+)\.?\s+(20\d\d)", text.lower()):
        word = m.group(2)
        mon = MOIS.index(word) + 1 if word in MOIS else MOIS_COURT.get(word[:4]) or MOIS_COURT.get(word[:5])
        if mon:
            try:
                out.append(date(int(m.group(3)), mon, int(m.group(1))))
            except ValueError:
                pass
    return out


def read_month(year: int, month: int) -> list:
    """Ouvre Ouikalendar au mois voulu et lit la fiche de chaque groupe affiché."""
    target = f"{MOIS[month - 1]} {year}"
    groups = []
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        page = browser.new_page(locale="fr-FR", viewport={"width": 1400, "height": 1000})
        try:
            page.goto(SITE, wait_until="networkidle", timeout=45000)
            page.locator("h1, h2, h3").filter(has_text=re.compile(r"\b20\d\d\b")).first.wait_for(timeout=15000)

            # navigation jusqu'au bon mois
            for _ in range(24):
                heading = page.locator("h1, h2, h3").filter(has_text=re.compile(r"\b20\d\d\b")).first.inner_text().strip().lower()
                if heading == target:
                    break
                cur = next((i for i, m in enumerate(MOIS) if heading.startswith(m)), None)
                cur_y = int(re.search(r"20\d\d", heading).group(0))
                forward = (cur_y, (cur or 0) + 1) < (year, month)
                page.get_by_role("button", name="Suivant" if forward else "Précédent").click()
                page.wait_for_timeout(700)
            else:
                raise RuntimeError(f"mois {target} introuvable sur Ouikalendar")
            page.wait_for_timeout(1500)

            # éléments cliquables dans la grille du calendrier (= les groupes)
            items = page.locator("[class*='cursor-pointer'], [role='button']").filter(
                has_not_text=re.compile(r"^\s*\d{1,2}\s*$"))
            count = min(items.count(), 50)
            log(f"{target} : {count} éléments à ouvrir")
            for i in range(count):
                item = items.nth(i)
                try:
                    label = item.inner_text(timeout=1000).strip()
                    if not label or label in ("Aujourd'hui", "Précédent", "Suivant", "Disponibles", "Nouveau groupe", "Toggle theme", "Fastfolio", "Streetwise"):
                        continue
                    item.click(timeout=2000)
                    dialog = page.get_by_role("dialog")
                    dialog.wait_for(timeout=3000)
                    page.wait_for_timeout(400)
                    text = dialog.inner_text()
                    if "Capitaine" not in text:
                        page.keyboard.press("Escape")
                        continue
                    hrefs = dialog.locator("a[href]").evaluate_all("els => els.map(e => e.href)")
                    link = next((h for h in hrefs if "ouik-serrechevalier.ski" in h), None)
                    if not link:
                        m = OUIK_RE.search(text)
                        link = m.group(0) if m else None
                    groups.append({"text": re.sub(r"\s+", " ", text)[:600], "ouikLink": link})
                    page.keyboard.press("Escape")
                    page.wait_for_timeout(300)
                except Exception:
                    try:
                        page.keyboard.press("Escape")
                    except Exception:
                        pass
        finally:
            browser.close()
    # dédoublonnage
    seen, uniq = set(), []
    for g in groups:
        k = g["ouikLink"] or g["text"][:120]
        if k not in seen:
            seen.add(k)
            uniq.append(g)
    return uniq


def search(day: date, days: int) -> tuple:
    stay = {day + timedelta(d) for d in range(days)}
    months = sorted({(d.year, d.month) for d in stay})
    items, status = [], "ok"
    with _lock:
        for y, m in months:
            c = _cache.get((y, m))
            if c and time.time() - c[0] < CACHE_SECONDS:
                groups, status = c[1], "ok (cache)"
            else:
                groups = read_month(y, m)
                _cache[(y, m)] = (time.time(), groups)
            for g in groups:
                dates = parse_fr_dates(g["text"])
                if not dates or any(d in stay for d in dates):
                    items.append({**g, "permalink": SITE, "dates": [d.isoformat() for d in dates]})
    return items, status


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, code, body):
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == "/health":
            return self._send(200, {"ok": True})
        if not secrets.compare_digest(self.headers.get("x-token", ""), TOKEN):
            return self._send(401, {"error": "non autorisé"})
        m = re.match(r"^/search\?date=(\d{4}-\d{2}-\d{2})&days=(\d+)", self.path)
        if not m:
            return self._send(400, {"error": "paramètres attendus : date, days"})
        try:
            items, status = search(date.fromisoformat(m.group(1)), max(1, min(6, int(m.group(2)))))
            log(f"recherche {m.group(1)} : {len(items)} groupe(s) ({status})")
            self._send(200, {"status": status, "items": items})
        except Exception as e:  # noqa: BLE001
            log("erreur :", e)
            self._send(200, {"status": f"erreur : {e}", "items": []})


def register(url: str):
    req = urllib.request.Request(
        RELAY + "/register",
        data=json.dumps({"url": url, "token": TOKEN}).encode(),
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {ANON}", "x-key": KEY},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=20) as r:
        return r.read().decode()


def start_tunnel():
    proc = subprocess.Popen(
        [CLOUDFLARED, "tunnel", "--no-autoupdate", "--protocol", "http2", "--url", f"http://localhost:{PORT}"],
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1,
    )
    for line in proc.stdout:
        m = re.search(r"https://[a-z0-9-]+\.trycloudflare\.com", line)
        if m:
            url = m.group(0)
            # attend que l'adresse du tunnel soit vraiment joignable avant de l'annoncer
            for _ in range(30):
                try:
                    with urllib.request.urlopen(url + "/health", timeout=10) as r:
                        if r.status == 200:
                            break
                except Exception:
                    pass
                time.sleep(3)
            log("tunnel joignable :", url)
            for _ in range(10):
                try:
                    log("tunnel :", url, "-> enregistrement :", register(url))
                    break
                except Exception as e:  # noqa: BLE001
                    log("enregistrement impossible, nouvel essai dans 15 s :", e)
                    time.sleep(15)
            break
    threading.Thread(target=lambda: [None for _ in proc.stdout], daemon=True).start()
    return proc


def main():
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    log(f"service Ouikalendar prêt sur le port {PORT}")
    while True:
        proc = start_tunnel()
        proc.wait()
        log("tunnel arrêté, redémarrage dans 10 s")
        time.sleep(10)


if __name__ == "__main__":
    main()
