"""
OuikFinder – lecture de Ouikalendar (à lancer sur la VM Windows).

Quand tu lances une recherche sur ton téléphone, le relais Supabase dépose une demande
dans la base. Ce service vérifie les demandes toutes les 4 secondes (simple appel HTTPS
sortant, aucun port ouvert, aucun tunnel), puis il ouvre la page publique https://www.ouikalendar.fr/ dans un navigateur invisible,
comme un visiteur (sans connexion), va au mois de ta date, ouvre chaque groupe affiché
et renvoie ceux qui tombent sur tes jours : date, places, prix, capitaine et lien Ouik.

Une seule lecture par mois toutes les 10 minutes au maximum (sinon cache).
"""

import json
import os
import re
import threading
import time
import urllib.error
import urllib.request
from datetime import date, timedelta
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
SUPABASE = os.environ.get("OUIKFINDER_SUPABASE", "https://bjuiovhcxanjivjdcmkt.supabase.co")
ANON = os.environ["OUIKFINDER_ANON_KEY"]
KEY = os.environ["OUIKFINDER_KEY"]
SITE = "https://www.ouikalendar.fr/"
POLL_SECONDS = 4
CACHE_SECONDS = 180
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
        # on note les liens que la page voudrait ouvrir, sans ouvrir de nouvel onglet
        page.add_init_script("window.__opened = []; window.open = function (u) { window.__opened.push(String(u)); return null; };")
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

            # les groupes sont des boutons dans les cases du calendrier (texte : capitaine + places)
            skip = {"Aujourd'hui", "Précédent", "Suivant", "Disponibles", "Nouveau groupe", "Toggle theme"}
            buttons = page.locator("button:visible")
            labels = buttons.evaluate_all("els => els.map(e => (e.innerText || '').trim())")
            idx = [i for i, t in enumerate(labels) if t and t not in skip and not re.fullmatch(r"\d{1,2}", t)]
            log(f"{target} : {len(idx)} groupe(s) affiché(s)")
            for i in idx[:60]:
                try:
                    buttons.nth(i).click(timeout=3000)
                    dialog = page.get_by_role("dialog")
                    dialog.wait_for(timeout=4000)
                    page.wait_for_timeout(300)
                    text = dialog.inner_text()
                    if "Capitaine" not in text:
                        page.keyboard.press("Escape")
                        page.wait_for_timeout(200)
                        continue
                    # le lien Ouik n'est pas dans la page : il s'ouvre au clic sur « Rejoindre le groupe sur Ouik »
                    page.evaluate("window.__opened = []")
                    link = None
                    join = dialog.get_by_role("button", name=re.compile(r"Rejoindre", re.I))
                    if join.count():
                        join.first.click(timeout=3000)
                        page.wait_for_timeout(400)
                        opened = page.evaluate("window.__opened || []")
                        link = next((u for u in opened if "ouik-serrechevalier.ski" in u), None)
                    if not link:
                        hrefs = dialog.locator("a[href]").evaluate_all("els => els.map(e => e.href)")
                        link = next((h for h in hrefs if "ouik-serrechevalier.ski" in h), None)
                    groups.append({"text": re.sub(r"\s+", " ", text)[:600], "ouikLink": link.split("?")[0] if link else None})
                    page.keyboard.press("Escape")
                    page.wait_for_timeout(300)
                except Exception as e:  # noqa: BLE001
                    log("fiche illisible :", e)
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


def rpc(name: str, payload: dict):
    """Appel d'une fonction de la base Supabase (HTTPS sortant uniquement)."""
    req = urllib.request.Request(
        f"{SUPABASE}/rest/v1/rpc/{name}",
        data=json.dumps({"p_key": KEY, **payload}).encode("utf-8"),
        headers={"Content-Type": "application/json", "apikey": ANON, "Authorization": f"Bearer {ANON}"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as r:
        body = r.read().decode("utf-8")
        return json.loads(body) if body else None


def main():
    log("lecteur Ouikalendar v7 démarré, vérification des demandes toutes les", POLL_SECONDS, "s")
    connected = False
    while True:
        try:
            jobs = rpc("vm_take_job", {}) or []
            if not connected:
                log("relais OK : connecté à Supabase")
                connected = True
            for job in jobs:
                try:
                    items, status = search(date.fromisoformat(job["ski_date"]), max(1, min(6, int(job["days"]))))
                    log(f"recherche {job['ski_date']} : {len(items)} groupe(s) ({status})")
                    result = {"status": status, "items": items}
                except Exception as e:  # noqa: BLE001
                    log("erreur de lecture :", e)
                    result = {"status": f"erreur : {e}", "items": []}
                rpc("vm_finish_job", {"p_id": job["id"], "p_result": result})
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "replace")[:200]
            log("relais : erreur", e.code, detail)
            connected = False
            time.sleep(30 if "cle invalide" in detail else 10)
        except Exception as e:  # noqa: BLE001
            if connected:
                log("relais injoignable :", e)
            connected = False
            time.sleep(10)
        time.sleep(POLL_SECONDS)


if __name__ == "__main__":
    main()
