"""Optional, bounded reader for the public Ouik Serre Chevalier group."""
import re
import time
from datetime import datetime, timedelta
from urllib.parse import parse_qs, unquote, urljoin, urlsplit
from zoneinfo import ZoneInfo

from playwright.sync_api import TimeoutError as BrowserTimeout, expect, sync_playwright

GROUP_ID = "484792575772143"
GROUP = f"https://www.facebook.com/groups/{GROUP_ID}/"
OUIK_HOST = "www.ouik-serrechevalier.ski"
PARIS = ZoneInfo("Europe/Paris")
MONTHS = "janvier février mars avril mai juin juillet août septembre octobre novembre décembre".split()
DATE_RE = re.compile(rf"\b(\d{{1,2}})(?:er)?\s+({'|'.join(MONTHS)})(?:\s+(\d{{4}}))?\b", re.I)
ORDER_RE = re.compile(r"/group/(ord_[a-z0-9-]+)/?", re.I)
FEED_POSTS = '[role=feed] [aria-label^="Actions pour cette publication"]'
TIMESTAMP_RE = re.compile(r"^(?:il y a |hier\b|(?:\w+ )?\d{1,2}(?:er)? (?:%s)|\d+\s*(?:min|h|j|sem)\b)" % "|".join(MONTHS), re.I)


class FacebookStopped(RuntimeError):
    """The browser must be checked manually before collection resumes."""


def invitation_url(value):
    url = urlsplit(value)
    if url.hostname == "l.facebook.com" and url.path == "/l.php":
        value = unquote(parse_qs(url.query).get("u", [""])[0])
        url = urlsplit(value)
    if url.scheme != "https" or url.hostname not in (OUIK_HOST, OUIK_HOST[4:]):
        return None
    match = ORDER_RE.fullmatch(re.sub(r"/+", "/", url.path))
    return f"https://{OUIK_HOST}/group/{match[1].lower()}" if match else None


def post_url(value):
    p = urlsplit(urljoin(GROUP, value))
    if p.hostname not in ("facebook.com", "www.facebook.com"):
        return None
    match = re.fullmatch(rf"/groups/{GROUP_ID}/(?:posts|permalink)/(\d+)/?", p.path)
    return f"{GROUP}posts/{match[1]}/" if match else None


def french_date(value, default_year=None):
    match = DATE_RE.search(value.lower())
    if not match or not (match[3] or default_year):
        return None
    try:
        return datetime(int(match[3] or default_year), MONTHS.index(match[2]) + 1, int(match[1]), tzinfo=PARIS)
    except ValueError:
        return None


def published_at(value, now):
    value = value.lower().replace("\xa0", " ").strip()
    day = french_date(value, now.year)
    if day:
        if not re.search(r"\b\d{4}\b", value) and day.date() > now.date():
            day = day.replace(year=day.year - 1)
        clock = re.search(r"\b(\d{1,2})\s*[:h]\s*(\d{2})\b", value)
        if clock and int(clock[1]) < 24 and int(clock[2]) < 60:
            day = day.replace(hour=int(clock[1]), minute=int(clock[2]))
        return day
    if value.startswith("hier"):
        return now - timedelta(days=1)
    match = re.search(r"\b(\d+|une?)\s*(minutes?|min|heures?|h|jours?|j|semaines?|sem)\b", value)
    if match:
        n = int(match[1]) if match[1].isdigit() else 1
        unit = {"m": "minutes", "h": "hours", "j": "days", "s": "weeks"}[match[2][0]]
        return now - timedelta(**{unit: n})
    return None


def confirmed_details(text, can_join):
    compact = " ".join(text.lower().split())
    duration = re.search(r"\b([1-5])\s+jours?\b", compact)
    ski_day = french_date(compact[duration.end():], None) if duration else None
    members = re.search(r"\b([0-8])\s+participants?\b", compact)
    limit = re.search(r"date limite de participation\s*:\s*([^\.]+)", compact)
    expires = french_date(limit[1]) if limit else None
    clock = re.search(r"\b(\d{1,2})\s*[:h]\s*(\d{2})\b", limit[1]) if limit else None
    if expires and clock and int(clock[1]) < 24 and int(clock[2]) < 60:
        expires = expires.replace(hour=int(clock[1]), minute=int(clock[2]))
    else:
        expires = None
    explicitly_closed = re.search(r"groupe (?:complet|ferm[ée]|cl[ôo]tur[ée])|(?:bon plan|groupe) (?:a pris fin|est termin[ée])", compact)
    if not (duration and ski_day and members and expires) or not (can_join or explicitly_closed or int(members[1]) == 8):
        return None
    return {
        "skiDate": ski_day.date().isoformat(),
        "days": int(duration[1]),
        "places": 8 - int(members[1]) if can_join else 0,
        "closesAt": expires.isoformat(),
    }


def check_access(page, response=None):
    path = urlsplit(page.url).path
    blocked_path = re.match(r"/(?:login(?:\.php)?|checkpoint|recover|captcha|two_step_verification)(?:/|$)", path)
    blocked_text = page.get_by_text(re.compile(
        r"vous [êe]tes temporairement bloqu[ée]|"
        r"you.re temporarily blocked|confirmez votre identit[ée]|"
        r"we limit how often|essayez de nouveau plus tard", re.I
    )).first
    if (response and response.status in (401, 403, 429)) or blocked_path or blocked_text.is_visible():
        raise FacebookStopped("connexion, limite ou vérification Facebook")


def extract_post(card):
    return card.evaluate(r"""node => Array.from(node.querySelectorAll('a[href]'))
        .filter(link => link.getClientRects().length)
        .map(link => ({
          href: link.href,
          date: link.getAttribute('aria-label') || link.getAttribute('title') || link.innerText.trim()
        }))""")


def resolve_preview(page, card):
    preview = card.get_by_role("link", name=re.compile(r"^(?:www\.)?ouik-serrechevalier\.ski\b", re.I)).first
    if not preview.is_visible():
        return None
    with page.expect_popup(timeout=7000) as opened:
        preview.click(timeout=5000)
    popup = opened.value
    try:
        popup.wait_for_url(re.compile(r"^https://(?:www\.)?ouik-serrechevalier\.ski/+group/"), timeout=8000)
        return invitation_url(popup.url)
    finally:
        popup.close()


def verify_invitation(page, url):
    response = page.goto(url, wait_until="domcontentloaded", timeout=12000)
    if not response or not response.ok or invitation_url(page.url) != url:
        return None
    page.get_by_text(re.compile(r"\b[1-5]\s+jours?\b", re.I)).first.wait_for(timeout=8000)
    join = page.get_by_role("button", name=re.compile(r"^Rejoindre le groupe$", re.I)).first
    text = page.locator("body").inner_text(timeout=5000)
    return confirmed_details(text, join.is_visible() and join.is_enabled())


def collect(context, max_scrolls, now):
    page = context.pages[0] if context.pages else context.new_page()
    details_page = context.new_page()
    page.on("response", lambda response: http_blocks.append(response.status)
            if response.status in (401, 403, 429) and (
                response.request.is_navigation_request() or "/api/graphql" in response.url
            ) and urlsplit(response.url).hostname in ("www.facebook.com", "facebook.com") else None)
    http_blocks = []
    response = page.goto(GROUP, wait_until="domcontentloaded", timeout=15000)
    check_access(page, response)
    sort = page.get_by_role("button", name=re.compile("trier le fil du groupe", re.I))
    try:
        sort.wait_for(timeout=8000)
    except BrowserTimeout:
        check_access(page)
        raise FacebookStopped("fil Facebook indisponible dans le profil")
    if "nouvelles publications" not in (sort.get_attribute("aria-label") or sort.inner_text()).lower():
        sort.click(timeout=5000)
        page.get_by_role("menuitemradio", name=re.compile("nouvelles publications", re.I)).click(timeout=5000)
    newest = page.get_by_role("button", name=re.compile("trier le fil du groupe par nouvelles publications", re.I))
    expect(newest).to_be_enabled(timeout=10000)
    page.locator(FEED_POSTS).first.wait_for(timeout=10000)
    cutoff = now - timedelta(days=10)
    found = {}
    seen = set()
    partial = False

    for scroll in range(max_scrolls + 1):
        if http_blocks:
            raise FacebookStopped("Facebook a refusé une requête")
        check_access(page)
        older = 0
        for menu in page.locator(FEED_POSTS).all():
            card = menu.locator("xpath=ancestor::*[@aria-labelledby][1]")
            data = extract_post(card)
            stamp = next((a for a in data if TIMESTAMP_RE.match(a["date"])), None)
            published = published_at(stamp["date"], now) if stamp else None
            stable = next((post_url(a["href"]) for a in data if post_url(a["href"])), None)
            identity = stable or (stamp["href"] if stamp else None)
            if published is None:
                partial = True
                continue
            if published < cutoff:
                older += 1
                continue
            older = 0
            if identity and identity in seen:
                continue
            if identity:
                seen.add(identity)
            if http_blocks:
                raise FacebookStopped("Facebook a refusé une requête")
            more = card.get_by_role("button", name=re.compile(r"^(?:En voir plus|Voir plus)$", re.I)).first
            try:
                if more.is_visible():
                    more.click(timeout=3500)
                    data = extract_post(card)
                urls = {u for a in data if (u := invitation_url(a["href"]))}
                if not urls:
                    preview = resolve_preview(page, card)
                    if preview:
                        urls.add(preview)
                if not urls:
                    continue
                stable = stable or next((post_url(a["href"]) for a in data if post_url(a["href"])), None)
                if not stable:
                    partial = True
                    continue
                for url in sorted(urls):
                    if url in found:
                        continue
                    if len(found) >= 60:
                        return "partiel", list(found.values())
                    info = verify_invitation(details_page, url)
                    if not info:
                        partial = True
                        continue
                    found[url] = {**info, "ouikLink": url, "facebookPage": stable,
                                  "postedAt": published.isoformat(), "checkedAt": datetime.now(PARIS).isoformat()}
            except BrowserTimeout:
                check_access(page)
                partial = True
        if http_blocks:
            raise FacebookStopped("Facebook a refusé une requête")
        if older >= 2:
            return ("partiel" if partial else "ok"), list(found.values())
        if scroll != max_scrolls:
            page.keyboard.press("End")
            # Facebook charge la suite de façon asynchrone quand la fin du fil est visible.
            time.sleep(2)
    return "partiel", list(found.values())


def allow_navigation(route):
    if route.request.is_navigation_request():
        host = urlsplit(route.request.url).hostname or ""
        if not any(host == allowed or host.endswith("." + allowed)
                   for allowed in ("facebook.com", "ouik-serrechevalier.ski")):
            route.abort()
            return
    route.continue_()


def run_collection(profile, max_scrolls):
    with sync_playwright() as pw:
        ctx = pw.chromium.launch_persistent_context(str(profile), headless=True, locale="fr-FR",
                                                    timezone_id="Europe/Paris", viewport={"width": 1350, "height": 1000})
        try:
            ctx.route("**/*", allow_navigation)
            return collect(ctx, max_scrolls, datetime.now(PARIS))
        finally:
            ctx.close()


def open_login(profile):
    with sync_playwright() as pw:
        ctx = pw.chromium.launch_persistent_context(str(profile), headless=False, locale="fr-FR")
        try:
            ctx.pages[0].goto(GROUP, wait_until="domcontentloaded")
            input("Connectez-vous dans la fenêtre, puis appuyez sur Entrée pour fermer. ")
        finally:
            ctx.close()
