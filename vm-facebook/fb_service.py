"""
OuikFinder – module Facebook (à lancer sur la VM Windows du bureau).

Ce service :
  1. ouvre un tunnel Cloudflare (adresse publique temporaire, sans compte) ;
  2. annonce cette adresse au relais Supabase (protégé par ta clé OUIKFINDER_KEY) ;
  3. quand le relais le demande (= quand tu lances une recherche sur ton téléphone),
     ouvre le groupe Facebook Ouik avec TA session, lit les posts récents
     et renvoie ceux qui contiennent un lien ou parlent de Ouik.

Garde-fous : une lecture réelle au maximum toutes les 5 minutes (sinon cache),
défilement limité, aucune action sur Facebook (ni like, ni message, ni post).
"""

import json
import os
import re
import secrets
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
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
GROUP_URL = os.environ.get("FB_GROUP_URL", "https://www.facebook.com/groups/484792575772143/?sorting_setting=CHRONOLOGICAL")
PORT = int(os.environ.get("PORT", "8765"))
PROFILE_DIR = str(HERE / "chrome-profile")
CLOUDFLARED = os.environ.get("CLOUDFLARED", str(HERE / "cloudflared.exe"))
SCROLLS = int(os.environ.get("FB_SCROLLS", "8"))
MIN_INTERVAL = 300  # secondes entre deux lectures réelles du groupe

TOKEN = secrets.token_urlsafe(32)  # jeton du jour, transmis au relais à l'enregistrement
OUIK_RE = re.compile(r"https?://(?:www\.)?ouik-serrechevalier\.ski/[^\s\"'<>)\]]+", re.I)

_lock = threading.Lock()
_cache = {"at": 0.0, "items": []}


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def decode_fb_link(href: str) -> str:
    """Facebook enrobe les liens externes dans l.facebook.com/l.php?u=…"""
    if "l.facebook.com/l.php" in href or "lm.facebook.com/l.php" in href:
        q = urllib.parse.parse_qs(urllib.parse.urlparse(href).query)
        return q.get("u", [href])[0]
    return href


def read_group() -> list:
    """Lit les posts récents du groupe avec la session Facebook enregistrée."""
    with sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(
            PROFILE_DIR, headless=True, locale="fr-FR",
            viewport={"width": 1280, "height": 1600},
        )
        page = ctx.new_page()
        try:
            page.goto(GROUP_URL, wait_until="domcontentloaded", timeout=45000)
            page.wait_for_timeout(3500)
            if "login" in page.url:
                raise RuntimeError("session Facebook expirée : relance login.py sur la VM")
            for _ in range(SCROLLS):
                # déplie les « Voir plus » pour avoir le texte complet
                for btn in page.get_by_role("button", name=re.compile(r"^(Voir plus|See more)$")).all()[:10]:
                    try:
                        btn.click(timeout=800)
                    except Exception:
                        pass
                page.mouse.wheel(0, 2200)
                page.wait_for_timeout(1500)

            posts = page.evaluate(
                """() => {
                  const out = [];
                  for (const a of document.querySelectorAll('div[role="feed"] > div, div[role="article"]')) {
                    const text = (a.innerText || '').trim();
                    if (!text) continue;
                    const hrefs = [...a.querySelectorAll('a[href]')].map(x => x.href);
                    const perma = hrefs.find(h => /\\/groups\\/[^/]+\\/(posts|permalink)\\//.test(h)) || null;
                    out.push({ text: text.slice(0, 1500), hrefs, permalink: perma });
                  }
                  return out;
                }"""
            )
        finally:
            ctx.close()

    items, seen = [], set()
    for post in posts:
        links = [decode_fb_link(h) for h in post["hrefs"]]
        links += OUIK_RE.findall(post["text"])
        ouik = next((l for l in links if "ouik-serrechevalier.ski/group/" in l), None) \
            or next((l for l in links if "ouik-serrechevalier.ski" in l), None)
        if not ouik and not re.search(r"ouik|ou!k|groupe|forfait|place", post["text"], re.I):
            continue
        key = (ouik or "") + post["text"][:80]
        if key in seen:
            continue
        seen.add(key)
        items.append({
            "text": post["text"],
            "ouikLink": ouik.split("?")[0] if ouik else None,
            "permalink": post["permalink"].split("?")[0] if post["permalink"] else None,
        })
    return items


def get_items():
    with _lock:
        if time.time() - _cache["at"] < MIN_INTERVAL:
            return _cache["items"], "ok (cache)"
        items = read_group()
        _cache.update(at=time.time(), items=items)
        return items, "ok"


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if not secrets.compare_digest(self.headers.get("x-token", ""), TOKEN):
            return self._send(401, {"error": "non autorisé"})
        if not self.path.startswith("/search"):
            return self._send(404, {"error": "inconnu"})
        try:
            items, status = get_items()
            log(f"recherche servie : {len(items)} posts ({status})")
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
        [CLOUDFLARED, "tunnel", "--no-autoupdate", "--url", f"http://localhost:{PORT}"],
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1,
    )
    for line in proc.stdout:
        m = re.search(r"https://[a-z0-9-]+\.trycloudflare\.com", line)
        if m:
            url = m.group(0)
            for attempt in range(10):
                try:
                    log("tunnel :", url, "→ enregistrement :", register(url))
                    break
                except Exception as e:  # noqa: BLE001
                    log("enregistrement impossible, nouvel essai dans 15 s :", e)
                    time.sleep(15)
            break
    # continue à vider la sortie pour ne pas bloquer cloudflared
    threading.Thread(target=lambda: [None for _ in proc.stdout], daemon=True).start()
    return proc


def main():
    if not Path(PROFILE_DIR).exists():
        sys.exit("Pas de session Facebook : lance d'abord  python login.py")
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    log(f"service prêt sur le port {PORT}")
    while True:
        proc = start_tunnel()
        proc.wait()
        log("tunnel arrêté, redémarrage dans 10 s")
        time.sleep(10)


if __name__ == "__main__":
    main()
