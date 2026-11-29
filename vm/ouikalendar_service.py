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
import sys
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
        for line in env_file.read_text(encoding="utf-8-sig").splitlines():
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
WATCH_EVERY = 2 * 3600   # relecture des groupes surveillés toutes les 2 h (de 7h à 22h)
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


def read_month(year: int, month: int, wanted: set, stats: dict) -> list:
    """Ouvre Ouikalendar au mois voulu et lit la fiche des groupes des jours voulus."""
    target = f"{MOIS[month - 1]} {year}"
    groups = []
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        page = browser.new_page(locale="fr-FR", viewport={"width": 1400, "height": 1000})
        # on note les liens que la page voudrait ouvrir, sans ouvrir de nouvel onglet
        page.route(re.compile(r"\.(png|jpe?g|gif|webp|svg|woff2?|ttf|ico)(\?|$)", re.I), lambda r: r.abort())
        page.add_init_script("window.__opened = []; window.open = function (u) { window.__opened.push(String(u)); return null; };")
        try:
            page.goto(SITE, wait_until="domcontentloaded", timeout=45000)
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
                page.wait_for_timeout(400)
            else:
                raise RuntimeError(f"mois {target} introuvable sur Ouikalendar")
            page.wait_for_timeout(800)

            # les groupes sont des boutons dans les cases du calendrier (texte : capitaine + places).
            # On ne garde que ceux des cases de tes jours de ski.
            skip = ["Aujourd'hui", "Précédent", "Suivant", "Disponibles", "Nouveau groupe", "Toggle theme"]
            buttons = page.locator("button:visible")
            info = buttons.evaluate_all("""(els, skip) => els.map((b, i) => {
                const label = (b.innerText || '').trim();
                if (!label || skip.includes(label) || /^\\d{1,2}$/.test(label)) return null;
                const c = b.closest('div.group');
                if (!c || !/^\\d{1,2}/.test((c.innerText || '').trim())) return null;
                return { i, label, day: parseInt(c.innerText.trim(), 10), outside: c.getAttribute('data-outside-cell') === 'true' };
            }).filter(Boolean)""", skip)
            todo = []
            for x in info:
                y, mo = year, month
                if x["outside"]:
                    mo = month - 1 if x["day"] > 15 else month + 1
                    if mo == 0: y, mo = y - 1, 12
                    if mo == 13: y, mo = y + 1, 1
                try:
                    d = date(y, mo, x["day"])
                except ValueError:
                    continue
                if d in wanted:
                    todo.append((x["i"], d))
            stats["vus"] += len(info)
            stats["jour"] += len(todo)
            if info and not todo:
                stats["erreurs"].append("cases lues : " + ", ".join(f"{x['day']}{'*' if x['outside'] else ''}" for x in info[:8]))
            log(f"{target} : {len(info)} groupe(s) dans le mois, {len(todo)} sur tes jours")
            for i, d in todo:
                try:
                    buttons.nth(i).evaluate("b => b.click()")  # clic direct, même si un autre élément le recouvre
                    dialog = page.locator("[role=dialog]").filter(has_text="Capitaine").first
                    try:
                        dialog.wait_for(timeout=6000)
                    except Exception:
                        stats["erreurs"].append(f"{d.day}/{d.month} : fiche non ouverte")
                        page.keyboard.press("Escape")
                        continue
                    page.wait_for_timeout(300)
                    text = dialog.inner_text()
                    g = {"text": re.sub(r"\s+", " ", text)[:600], "ouikLink": None, "date": d.isoformat()}
                    groups.append(g)  # gardé même si le lien n'est pas récupéré
                    stats["lus"] += 1
                    hrefs = dialog.locator("a[href]").evaluate_all("els => els.map(e => e.href)")
                    link = next((h for h in hrefs if "ouik-serrechevalier.ski" in h), None)
                    if not link:
                        # le lien s'ouvre au clic sur « Rejoindre le groupe sur Ouik » : on le note sans ouvrir Ouik
                        page.evaluate("window.__opened = []")
                        join = dialog.locator("button, a").filter(has_text=re.compile(r"Rejoindre", re.I))
                        if join.count():
                            join.first.evaluate("b => b.click()")
                            page.wait_for_timeout(500)
                            if "ouik-serrechevalier.ski" in page.url:  # la page a navigué au lieu d'ouvrir un onglet
                                link = page.url
                                page.go_back(wait_until="networkidle")
                            else:
                                link = next((u for u in page.evaluate("window.__opened || []") if "ouik-serrechevalier.ski" in u), None)
                    g["ouikLink"] = link.split("?")[0] if link else None
                    if g["ouikLink"]:
                        stats["liens"] += 1
                    page.keyboard.press("Escape")
                    page.wait_for_timeout(250)
                except Exception as e:  # noqa: BLE001
                    log("fiche illisible :", e)
                    stats["erreurs"].append(f"{d.day}/{d.month} : {str(e).splitlines()[0][:120]}")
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
    stay = [day + timedelta(d) for d in range(days)]
    stats = {"vus": 0, "jour": 0, "lus": 0, "liens": 0, "erreurs": []}
    items, cached = [], True
    with _lock:
        todo = [d for d in stay if not (_cache.get(d) and time.time() - _cache[d][0] < CACHE_SECONDS)]
        for y, m in sorted({(d.year, d.month) for d in todo}):
            want = {d for d in todo if (d.year, d.month) == (y, m)}
            j0, l0 = stats["jour"], stats["lus"]
            found = read_month(y, m, want, stats)
            complete = stats["lus"] - l0 >= stats["jour"] - j0
            if not complete:
                # des fiches n'ont pas pu être lues (site lent) : une seconde tentative
                stats["erreurs"].append("2e essai")
                j0, l0 = stats["jour"], stats["lus"]
                found = read_month(y, m, want, stats)
                complete = stats["lus"] - l0 >= stats["jour"] - j0
            for d in want:
                g = [g for g in found if g["date"] == d.isoformat()]
                if complete:  # on ne garde en mémoire qu'une lecture complète
                    _cache[d] = (time.time(), g)
                else:
                    _cache.pop(d, None)
                    items.extend({**x, "permalink": SITE, "dates": [x["date"]]} for x in g)
            cached = False
        for d in stay:
            for g in (_cache[d][1] if d in _cache else []):
                items.append({**g, "permalink": SITE, "dates": [g["date"]]})
    status = "ok (cache)" if cached else (f"ok v10 : {stats['vus']} groupe(s) dans le mois, {stats['jour']} sur tes jours, {stats['lus']} fiche(s) lue(s), {stats['liens']} lien(s)"
                                                   + (f" – problèmes : {'; '.join(stats['erreurs'][:3])}" if stats["erreurs"] else ""))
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


def send_report(route: str, payload: dict):
    req = urllib.request.Request(
        f"{SUPABASE}/functions/v1/search/{route}",
        data=json.dumps({"key": KEY, **payload}).encode("utf-8"),
        headers={"Content-Type": "application/json", "apikey": ANON, "Authorization": f"Bearer {ANON}"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=120) as r:
        return json.loads(r.read().decode("utf-8") or "{}")


def mark_progress():
    (HERE / "service.heartbeat").touch()


def watch_tick():
    for w in rpc("vm_watch_dates", {}) or []:
        mark_progress()
        try:
            items, status = search(date.fromisoformat(w["ski_date"]), max(1, min(6, int(w["days"]))))
            res = send_report("watch-report", {"date": w["ski_date"], "items": items})
            log(f"surveillance {w['ski_date']} : {len(items)} groupe(s) ({status}) → {res}")
        except Exception as e:  # noqa: BLE001
            log("surveillance : erreur", w, e)


FB_PROFILE = HERE / "facebook-profile"
FB_STOP_FILE = HERE / "facebook.pause"


def facebook_worker():
    from facebook_collector import FacebookStopped, run_collection

    try:
        scrolls = min(16, max(1, int(os.environ.get("FB_SCROLLS") or 8)))
    except ValueError:
        scrolls = 8
    while True:
        if FB_STOP_FILE.exists():
            return
        (HERE / "facebook.heartbeat").touch()
        status, items = "erreur", []
        try:
            if not FB_PROFILE.is_dir():
                raise FacebookStopped("profil séparé à ouvrir avec facebook-login.bat")
            status, items = run_collection(FB_PROFILE, scrolls)
            log(f"Facebook {status} : {len(items)} invitation(s) vérifiée(s)")
        except FacebookStopped as e:
            log("Facebook arrêté :", e)
            FB_STOP_FILE.write_text(str(e), encoding="utf-8")
            status = "arrêté"
        except Exception as e:
            log("Facebook erreur :", type(e).__name__)
        try:
            send_report("facebook-report", {"status": status, "items": items})
        except Exception as e:
            log("Rapport Facebook :", type(e).__name__)
        if status == "arrêté":
            return
        (HERE / "facebook.heartbeat").touch()
        time.sleep(2 * 3600)


def main():
    mark_progress()
    if os.environ.get("FACEBOOK_ENABLED") == "1" and not FB_STOP_FILE.exists():
        (HERE / "facebook.heartbeat").touch()
        threading.Thread(target=facebook_worker, name="facebook", daemon=True).start()
    log("lecteur Ouikalendar v12 démarré, vérification des demandes toutes les", POLL_SECONDS, "s")
    connected = False
    last_watch = 0.0
    while True:
        mark_progress()
        try:
            hour = time.localtime().tm_hour
            if 7 <= hour < 22 and time.time() - last_watch > WATCH_EVERY:
                last_watch = time.time()
                watch_tick()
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
    if sys.argv[1:] == ["--facebook-login"]:
        from facebook_collector import open_login

        open_login(FB_PROFILE)
    else:
        main()
