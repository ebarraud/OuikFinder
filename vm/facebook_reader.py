"""
SerreCheap – lecture du groupe Facebook public « Ouik Serre Chevalier » depuis la VM, SANS compte Facebook.

Le relais dépose une demande (fonction vm_take_fb) aux heures de lecture prévues, ou pendant une recherche.
On ouvre le groupe comme un visiteur non connecté (navigateur invisible, profil vide, rien n'est gardé),
on fait défiler le fil jusqu'à retomber sur des publications déjà connues, puis on envoie les nouvelles
au relais (POST /search/fb-report), qui les range dans la table fb_posts comme celles d'Apify.

Si Facebook demande une connexion ou bloque, on s'arrête tout de suite et on le signale au relais :
c'est lui qui met la VM en pause et qui prévient (surveillance).
"""
import re
import time
from datetime import datetime, timedelta
from urllib.parse import urlsplit
from pathlib import Path
from zoneinfo import ZoneInfo

from playwright.sync_api import sync_playwright

GROUP_ID = "484792575772143"
GROUP = f"https://www.facebook.com/groups/{GROUP_ID}/"
# Profil de navigateur gardé entre les lectures, TOUJOURS sans compte : il garde les cookies de visiteur
# (dont l'acceptation des cookies), pour que Facebook voie un visiteur habituel plutôt qu'un inconnu à chaque fois.
PROFILE = Path(__file__).resolve().parent / "fb-profile"
PARIS = ZoneInfo("Europe/Paris")
MAX_SCROLLS = 30          # ≈ 90 publications un vendredi chargé
MAX_SECONDS = 150         # une lecture ne dépasse jamais 2 min 30
MOIS = ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août",
        "septembre", "octobre", "novembre", "décembre"]
POST_ID_RE = re.compile(rf"/groups/(?:{GROUP_ID}|[^/]+)/(?:posts|permalink)/(\d+)", re.I)
BLOCK_TEXT_RE = re.compile(r"temporairement bloqu|temporarily blocked|confirmez votre identit|confirm your identity|"
                           r"vous devez vous connecter|you must log in|we limit how often|essayez de nouveau plus tard", re.I)

# Lecture des cartes du fil dans la page (texte, lien de la publication, horodatage, liens sortants)
JS_POSTS = r"""() => {
  const out = [];
  const decode = (h) => { try { const u = new URL(h); if (u.hostname.endsWith('l.facebook.com')) return decodeURIComponent(u.searchParams.get('u') || h); } catch (e) {} return h; };
  for (const c of document.querySelectorAll('[role="article"]')) {
    if (c.parentElement && c.parentElement.closest('[role="article"]')) continue; // commentaires
    const links = Array.from(c.querySelectorAll('a[href]')).map(a => ({ href: decode(a.href), label: (a.getAttribute('aria-label') || a.innerText || '').trim().slice(0, 120) }));
    const perma = links.find(l => /\/groups\/[^/]+\/(posts|permalink)\/\d+/.test(l.href));
    const msg = c.querySelector('[data-ad-preview="message"], [data-ad-comet-preview="message"]');
    out.push({ perma: perma ? perma.href : null, when: perma ? perma.label : null,
               message: msg ? msg.innerText : null, full: c.innerText || '',
               links: links.map(l => l.href).filter(h => /ouik-serrechevalier\.ski/i.test(h)) });
  }
  return out;
}"""


def post_id(href):
    m = POST_ID_RE.search(href or "")
    return m.group(1) if m else None


def published_at(when, full, now):
    """Date de publication : date complète si Facebook l'écrit (« samedi 19 décembre 2026 à 09:01 »), sinon « 2 h », « hier à 18:30 »…"""
    date_re = r"(\d{1,2})(?:er)?\s+(" + "|".join(MOIS) + r")(?:\s+(20\d\d))?(?:\s+à\s+(\d{1,2})[:h](\d{2}))?"
    # dans le texte de la carte, seule la date d'en-tête compte (« voir la publication samedi 19 décembre 2026 à 09:01 »),
    # pas les dates de sortie écrites dans le message
    head = re.search(r"voir la publication\s+(?:[a-z]+\s+)?" + date_re, (full or "").lower())
    for m in ([head] if head else []) + [re.search(date_re, (when or "").lower())]:
        if m:
            y = int(m.group(3)) if m.group(3) else now.year
            try:
                d = datetime(y, MOIS.index(m.group(2)) + 1, int(m.group(1)), int(m.group(4) or 12), int(m.group(5) or 0), tzinfo=PARIS)
            except ValueError:
                continue
            if not m.group(3) and d > now + timedelta(days=1):
                d = d.replace(year=y - 1)
            return d
    w = (when or "").lower().replace("\xa0", " ").strip()
    m = re.match(r"hier(?:\s+à\s+(\d{1,2})[:h](\d{2}))?", w)
    if m:
        d = now - timedelta(days=1)
        return d.replace(hour=int(m.group(1)), minute=int(m.group(2))) if m.group(1) else d
    m = re.match(r"(?:il y a\s+)?(\d+|une?)\s*(min|minutes?|h|heures?|j|jours?|sem|semaines?)\b", w)
    if m:
        n = int(m.group(1)) if m.group(1).isdigit() else 1
        unit = {"m": "minutes", "h": "hours", "j": "days", "s": "weeks"}[m.group(2)[0]]
        return now - timedelta(**{unit: n})
    return None


def _strip_header(full):
    """Sans bloc « message » repérable, on retire l'en-tête de la carte (auteur, « voir la publication <date> ») :
    sa date serait sinon prise pour une date de sortie."""
    full = full or ""
    m = re.search(r"voir la publication\s+(?:\S+\s+)?\d{1,2}(?:er)?\s+\S+(?:\s+20\d\d)?(?:\s+à\s+\d{1,2}[:h]\d{2})?(?:[^·\n]{0,20}·)?", full, re.I)
    return full[m.end():] if m else full


def _close_popups(page):
    for name in ("Fermer", "Close", "Refuser les cookies optionnels", "Decline optional cookies",
                 "Autoriser tous les cookies", "Allow all cookies"):
        b = page.get_by_role("button", name=name, exact=True).first
        try:
            if b.is_visible(timeout=300):
                b.click(timeout=2000)
        except Exception:  # noqa: BLE001
            pass


def _blocked(page, statuses):
    path = urlsplit(page.url).path
    if re.match(r"/(login|checkpoint|recover|captcha|two_step_verification)", path):
        return f"Facebook a renvoyé vers {path}"
    if statuses:
        return f"Facebook a refusé des requêtes ({sorted(set(statuses))})"
    try:
        body = page.locator("body").inner_text(timeout=3000)
        m = BLOCK_TEXT_RE.search(body)
        if m:
            return f"Facebook affiche « {m.group(0)} »"
    except Exception:  # noqa: BLE001
        pass
    return None


def read_group(known_ids, since_iso, log=print):
    """Lit le fil du groupe. Renvoie {ok, blocked, error, seen, posts:[{id,url,posted_at,text,links}], scrolls}."""
    now = datetime.now(PARIS)
    since = datetime.fromisoformat(since_iso.replace("Z", "+00:00")) - timedelta(hours=2) if since_iso else now - timedelta(hours=48)
    floor = now - timedelta(hours=72)
    since = max(since, floor)
    known = set(known_ids or [])
    t0 = time.time()
    found, seen_ids, statuses = {}, set(), []
    res = {"ok": False, "blocked": False, "error": None, "seen": 0, "posts": [], "scrolls": 0}
    with sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(str(PROFILE), headless=True, locale="fr-FR", timezone_id="Europe/Paris",
                                                   viewport={"width": 1350, "height": 1000})
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        page.route(re.compile(r"\.(png|jpe?g|gif|webp|mp4|woff2?|ttf|ico)(\?|$)", re.I), lambda r: r.abort())
        page.on("response", lambda r: statuses.append(r.status)
                if r.status in (401, 403, 429) and (r.request.is_navigation_request() or "/api/graphql" in r.url)
                and (urlsplit(r.url).hostname or "").endswith("facebook.com") else None)
        try:
            page.goto(GROUP + "?sorting_setting=CHRONOLOGICAL", wait_until="domcontentloaded", timeout=30000)
            page.wait_for_timeout(3500)
            _close_popups(page)
            if _blocked(page, statuses):
                # page de connexion : un seul nouvel essai, après une pause, par l'accueil puis l'adresse simple du groupe
                log("facebook : page de connexion, nouvel essai dans 20 s")
                statuses.clear()
                page.wait_for_timeout(20000)
                page.goto("https://www.facebook.com/", wait_until="domcontentloaded", timeout=30000)
                page.wait_for_timeout(3000)
                _close_popups(page)
                statuses.clear()
                page.goto(GROUP, wait_until="domcontentloaded", timeout=30000)
                page.wait_for_timeout(3500)
                _close_popups(page)
            reached_known = 0
            for i in range(MAX_SCROLLS + 1):
                res["scrolls"] = i
                why = _blocked(page, statuses)
                if why:
                    res.update(blocked=True, error=why)
                    break
                # « En voir plus » : le texte complet peut contenir le lien Ouik
                for more in page.get_by_role("button", name=re.compile(r"^(En voir plus|Voir plus|See more)$", re.I)).all()[:6]:
                    try:
                        more.click(timeout=1500)
                    except Exception:  # noqa: BLE001
                        pass
                oldest = None
                for x in page.evaluate(JS_POSTS):
                    pid = post_id(x["perma"])
                    if not pid or pid in seen_ids:
                        continue
                    seen_ids.add(pid)
                    when = published_at(x["when"], x["full"], now)
                    if when and (oldest is None or when < oldest):
                        oldest = when
                    if pid in known:
                        reached_known += 1
                        continue
                    text = (x["message"] or _strip_header(x["full"])).strip()
                    found[pid] = {"id": pid, "url": f"{GROUP}permalink/{pid}/",
                                  "posted_at": when.isoformat() if when else None,
                                  "text": re.sub(r"[ \t]+", " ", text)[:2000], "links": x["links"]}
                res["seen"] = len(seen_ids)
                if reached_known >= 3 or (oldest and oldest < since):
                    break
                if time.time() - t0 > MAX_SECONDS:
                    res["error"] = "lecture arrêtée au bout de 2 min 30"
                    break
                page.mouse.wheel(0, 2600)
                page.wait_for_timeout(1700)
                _close_popups(page)
            if not res["blocked"]:
                if not seen_ids:
                    res["error"] = "aucune publication lisible (page Facebook changée ?)"
                else:
                    res["ok"] = True
        except Exception as e:  # noqa: BLE001
            res["error"] = f"erreur : {str(e)[:200]}"
        finally:
            ctx.close()
    res["posts"] = list(found.values())
    log(f"facebook : {res['seen']} publication(s) vue(s), {len(res['posts'])} nouvelle(s), {res['scrolls']} défilement(s)"
        + (f" – {res['error']}" if res["error"] else ""))
    return res
