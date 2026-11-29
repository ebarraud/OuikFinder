// OuikFinder – relais de recherche (Supabase Edge Function)
// Ne tourne que quand la PWA appelle /search : aucune tâche de fond.
//
// GET  /search?date=AAAA-MM-JJ&days=N&skiers=N  → prix Ouik + liens trouvés
// POST /search/share     {url, date?, note?}     → enregistre un lien partagé depuis Facebook
// POST /search/register  {url, token} + header x-key → la VM du bureau annonce l'adresse de son tunnel (lecteur Ouikalendar)

import { createClient } from "npm:@supabase/supabase-js@2";

const OUIK = "https://www.ouik-serrechevalier.ski";
const UA = "OuikFinder/1.0 (usage perso, recherche ponctuelle)";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-key",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" },
  });

// ---------- utilitaires ----------
const GROUP_RE = /https?:\/\/(?:www\.)?ouik-serrechevalier\.ski\/group\/[A-Za-z0-9_-]+/gi;
const ANY_OUIK_RE = /https?:\/\/(?:www\.)?ouik-serrechevalier\.ski\/[^\s"'<>)\]]*/gi;

const MONTHS: Record<string, number> = {
  janvier: 1, jan: 1, january: 1, fevrier: 2, février: 2, fev: 2, fév: 2, february: 2, feb: 2,
  mars: 3, march: 3, mar: 3, avril: 4, april: 4, avr: 4, apr: 4,
  decembre: 12, décembre: 12, dec: 12, déc: 12, december: 12,
};

function addDays(iso: string, n: number) {
  const d = new Date(iso + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function seasonYear(month: number) {
  return month === 12 ? 2026 : 2027; // saison 2026-2027
}
function iso(y: number, m: number, d: number) {
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** Dates de ski repérées dans un texte (formats FR et EN courants). */
function findDates(text: string): string[] {
  const t = text.toLowerCase();
  const out = new Set<string>();
  // 14/01, 14/01/2027, 14.01.27
  for (const m of t.matchAll(/\b(\d{1,2})[\/.](\d{1,2})(?:[\/.](\d{2,4}))?\b/g)) {
    const d = +m[1], mo = +m[2];
    if (![12, 1, 2, 3, 4].includes(mo)) continue;
    let y = m[3] ? +m[3] : seasonYear(mo);
    if (y < 100) y += 2000;
    const v = iso(y, mo, d);
    if (v) out.add(v);
  }
  // 14 janvier, du 12 au 16 février, 23rd march
  const monthNames = Object.keys(MONTHS).join("|");
  const re = new RegExp(
    `\\b(?:du\\s+)?(\\d{1,2})(?:er|st|nd|rd|th)?(?:\\s*(?:au|-|–|to)\\s*(\\d{1,2})(?:er|st|nd|rd|th)?)?\\s+(${monthNames})\\b`,
    "g",
  );
  for (const m of t.matchAll(re)) {
    const mo = MONTHS[m[3]];
    const y = seasonYear(mo);
    const a = iso(y, mo, +m[1]);
    if (a) out.add(a);
    if (m[2]) {
      const b = iso(y, mo, +m[2]);
      if (b) out.add(b);
    }
  }
  return [...out].sort();
}

function matchLevel(dates: string[], target: string, days: number) {
  if (!dates.length) return "inconnue";
  const end = addDays(target, days - 1);
  const t0 = Date.parse(target), t1 = Date.parse(end);
  let best = Infinity;
  for (const d of dates) {
    const x = Date.parse(d);
    if (x >= t0 && x <= t1) return "exacte";
    best = Math.min(best, Math.abs(x - t0) / 864e5, Math.abs(x - t1) / 864e5);
  }
  if (best <= 3) return "proche";
  if (dates.some((d) => d.slice(0, 7) === target.slice(0, 7))) return "même mois";
  return "autre";
}

const RANK: Record<string, number> = { exacte: 0, proche: 1, "même mois": 2, inconnue: 3, autre: 4 };

function stripHtml(html: string) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m)
    .replace(/[ \t]+/g, " ");
}
const ENTITIES: Record<string, string> = {
  nbsp: " ", amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", rsquo: "’", lsquo: "‘", hellip: "…",
  laquo: "«", raquo: "»", agrave: "à", acirc: "â", eacute: "é", egrave: "è", ecirc: "ê", euml: "ë",
  icirc: "î", iuml: "ï", ocirc: "ô", ugrave: "ù", ucirc: "û", ccedil: "ç", oelig: "œ",
};

/** Vrai si le passage parle d'une saison passée (année explicite antérieure à 2026). */
function isOldSeason(text: string) {
  const years = [...text.matchAll(/\b(20[12]\d)\b/g)].map((m) => +m[1]);
  return years.length > 0 && years.every((y) => y < 2026);
}

async function get(url: string, ms = 12000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { headers: { "User-Agent": UA, "Accept-Language": "fr-FR,fr;q=0.9,en;q=0.6" }, signal: ctrl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.text();
  } finally {
    clearTimeout(timer);
  }
}

type Item = {
  source: string;
  page: string;
  ouikLink: string | null;
  snippet: string;
  dates: string[];
  match: string;
  postedAt?: string | null;
};

/** Découpe une page en passages autour de chaque mention de Ouik. */
function extractItems(source: string, page: string, html: string, target: string, days: number): Item[] {
  const items: Item[] = [];
  const hrefs = [...html.matchAll(/href="([^"]+)"/gi)].map((m) => m[1].replace(/&amp;/g, "&"));
  const text = stripHtml(html);
  const blocks = text.split(/\n{2,}|\n\s*\n/).map((b) => b.trim()).filter(Boolean);
  const seen = new Set<string>();
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (!/ouik|ou!k/i.test(b)) continue;
    const ctx = [blocks[i - 1] ?? "", b, blocks[i + 1] ?? ""].join(" ").replace(/\s+/g, " ");
    if (isOldSeason(ctx)) continue;
    const links = ctx.match(GROUP_RE) ?? [];
    const dates = findDates(ctx);
    const snippet = b.replace(/\s+/g, " ").slice(0, 220);
    const key = (links[0] ?? "") + snippet.slice(0, 80);
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ source, page, ouikLink: links[0] ?? null, snippet, dates, match: matchLevel(dates, target, days) });
  }
  // liens de groupe présents seulement dans les href
  for (const h of hrefs) {
    const m = h.match(GROUP_RE);
    if (m && !items.some((it) => it.ouikLink === m[0])) {
      items.push({ source, page, ouikLink: m[0], snippet: "Lien de groupe Ouik trouvé sur la page", dates: [], match: "inconnue" });
    }
  }
  return items;
}

// ---------- 1. Prix Ouik ----------
type DayPrice = { date: string; price: number; public: number };
const priceCache = new Map<string, { at: number; data: DayPrice[] }>();

async function ouikCalendar(from: string, persons: number): Promise<DayPrice[]> {
  const k = `${from}|${persons}`;
  const c = priceCache.get(k);
  if (c && Date.now() - c.at < 10 * 60_000) return c.data;
  const raw = JSON.parse(await get(`${OUIK}/api/pricing/view/date?date=${from}&nbPerson=${persons}&dayNumber=1`));
  const data: DayPrice[] = (raw.response ?? []).map((x: any) => ({
    date: x.pricing.date,
    price: x.pricing.price / 100,
    public: (x.currentPrice ?? 6800) / 100,
  }));
  priceCache.set(k, { at: Date.now(), data });
  return data;
}

async function ouikPrices(date: string, days: number, skiers: number) {
  const tomorrow = addDays(new Date().toISOString().slice(0, 10), 1);
  const from = addDays(date, -7) < tomorrow ? tomorrow : addDays(date, -7);
  const sizes = [4, 5, 6, 7, 8];
  const cals = await Promise.all(sizes.map((n) => ouikCalendar(from, n).catch(() => [] as DayPrice[])));
  const byDate = (cal: DayPrice[], d: string) => cal.find((x) => x.date === d) ?? null;
  const stayDates = Array.from({ length: days }, (_, i) => addDays(date, i));

  const groupSizes = sizes.map((n, i) => {
    const per = stayDates.map((d) => byDate(cals[i], d));
    const ok = per.every(Boolean);
    return {
      persons: n,
      perDay: ok ? +(per.reduce((s, p) => s + p!.price, 0) / days).toFixed(2) : null,
      total: ok ? +per.reduce((s, p) => s + p!.price, 0).toFixed(2) : null,
    };
  });
  const yourSize = Math.min(8, Math.max(4, skiers));
  const cal = cals[sizes.indexOf(yourSize)];
  const window = cal.filter((x) => x.date >= addDays(date, -7) && x.date <= addDays(date, 7));
  const pub = cal[0]?.public ?? 68;
  return {
    ok: cals.some((c) => c.length),
    publicDay: pub,
    yourSize,
    needMore: skiers < 4 ? 4 - skiers : 0,
    groupSizes,
    nearby: window.map((x) => ({ date: x.date, price: x.price })),
    cheapestNearby: [...window].sort((a, b) => a.price - b.price).slice(0, 3),
    organizeUrl: `${OUIK}/organize`,
  };
}

// ---------- 2. Forums publics ----------
async function skipassForum(date: string, days: number): Promise<Item[]> {
  const listUrl = "https://www.skipass.com/forum-station/serre-chevalier/forum.html";
  const html = await get(listUrl);
  const topics = [...html.matchAll(/<a[^>]+href="([^"]+sujet-\d+\.html)"[^>]*>([\s\S]*?)<\/a>/gi)]
    .map((m) => ({ url: new URL(m[1], listUrl).href, title: stripHtml(m[2]).trim() }))
    .filter((t) => /ouik|ou!k|forfait|group|grouper|tribu/i.test(t.title));
  const uniq = [...new Map(topics.map((t) => [t.url, t])).values()].slice(0, 6);
  const pages = await Promise.allSettled(uniq.map(async (t) => {
    const page = await get(t.url);
    // dernier message du sujet avant la saison 2026-2027 : ancienne saison, on l'ignore
    const stamps = [...stripHtml(page).matchAll(/\b\d{1,2}(?:er)? (?:janvier|février|mars|avril|mai|juin|juillet|août|septembre|octobre|novembre|décembre) (20\d\d)\b/gi)]
      .map((m) => +m[1])
      .concat([...page.matchAll(/\b\d{1,2}\/\d{1,2}\/(20\d\d)\b/g)].map((m) => +m[1]));
    if (stamps.length && Math.max(...stamps) < 2026) return [] as Item[];
    return extractItems("Skipass", t.url, page, date, days);
  }));
  return pages.flatMap((p) => (p.status === "fulfilled" ? p.value : []));
}

async function braveSearch(date: string, days: number): Promise<Item[]> {
  const key = Deno.env.get("BRAVE_API_KEY");
  if (!key) return [];
  const mois = ["", "janvier", "février", "mars", "avril", "", "", "", "", "", "", "", "décembre"][+date.slice(5, 7)];
  const queries = [
    `"ouik-serrechevalier.ski/group"`,
    `Ouik Serre Chevalier groupe ${mois} ${date.slice(0, 4)}`,
    `Ouik Serre Chevalier group pass ${date.slice(0, 4)}`,
  ];
  const urls = new Set<string>();
  for (const q of queries) {
    try {
      const r = await fetch(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(q)}&count=10&freshness=py`, {
        headers: { "X-Subscription-Token": key, Accept: "application/json" },
      });
      const j = await r.json();
      for (const res of j?.web?.results ?? []) {
        if (/facebook\.com|ouik-serrechevalier\.ski\/(home|organize)?$/i.test(res.url)) continue;
        urls.add(res.url);
      }
    } catch { /* on continue */ }
  }
  const list = [...urls].slice(0, 8);
  const pages = await Promise.allSettled(
    list.map(async (u) => extractItems(new URL(u).hostname.replace(/^www\./, ""), u, await get(u, 10000), date, days)),
  );
  return pages.flatMap((p) => (p.status === "fulfilled" ? p.value : []));
}

// ---------- 3. Ouikalendar, lu par la VM du bureau ----------
async function sha256(s: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
async function config(key: string) {
  const { data } = await db.from("app_config").select("value, updated_at").eq("key", key).maybeSingle();
  return data;
}

async function ouikalendar(date: string, days: number): Promise<{ status: string; items: Item[] }> {
  const ep = await config("fb_endpoint");
  if (!ep) return { status: "non configuré", items: [] };
  const token = (await config("fb_token"))?.value ?? "";
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 100000);
  try {
    const r = await fetch(`${ep.value}/search?date=${date}&days=${days}`, {
      headers: { "x-token": token },
      signal: ctrl.signal,
    });
    if (!r.ok) return { status: `erreur ${r.status}`, items: [] };
    const j = await r.json();
    const items: Item[] = (j.items ?? []).map((x: any) => {
      const dates: string[] = Array.isArray(x.dates) && x.dates.length ? x.dates : findDates(String(x.text ?? ""));
      return {
        source: "Ouikalendar",
        page: x.permalink ?? "https://www.ouikalendar.fr/",
        ouikLink: x.ouikLink ?? null,
        snippet: String(x.text ?? "").replace(/\s+/g, " ").slice(0, 220),
        dates,
        match: matchLevel(dates, date, days),
        postedAt: x.postedAt ?? null,
      };
    });
    return { status: j.status ?? "ok", items };
  } catch {
    return { status: "VM injoignable", items: [] };
  } finally {
    clearTimeout(timer);
  }
}

// ---------- 4. Liens partagés depuis le téléphone ----------
async function shared(date: string, days: number): Promise<Item[]> {
  const { data } = await db.from("shared_links").select("*").order("created_at", { ascending: false }).limit(200);
  return (data ?? []).map((r: any) => {
    const dates = r.ski_date ? [r.ski_date] : findDates(r.note ?? "");
    return {
      source: "Partagé",
      page: r.ouik_url,
      ouikLink: r.ouik_url,
      snippet: r.note ? String(r.note).slice(0, 220) : "Lien partagé depuis ton téléphone",
      dates,
      match: matchLevel(dates, date, days),
      postedAt: r.created_at,
    };
  }).filter((it) => it.match !== "autre");
}

// ---------- routeur ----------
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const url = new URL(req.url);
  const path = url.pathname.replace(/^.*\/search/, "") || "/";

  try {
    if (req.method === "POST" && path === "/register") {
      const key = req.headers.get("x-key") ?? "";
      const expected = (await config("fb_key_sha256"))?.value;
      if (!expected || (await sha256(key)) !== expected) return json({ error: "clé invalide" }, 401);
      const { url: tunnel, token } = await req.json();
      if (!/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/i.test(tunnel ?? "")) return json({ error: "adresse refusée" }, 400);
      if (typeof token !== "string" || token.length < 24) return json({ error: "jeton manquant" }, 400);
      const now = new Date().toISOString();
      await db.from("app_config").upsert([
        { key: "fb_endpoint", value: tunnel, updated_at: now },
        { key: "fb_token", value: token, updated_at: now },
      ]);
      return json({ ok: true });
    }

    if (req.method === "POST" && path === "/share") {
      const body = await req.json();
      const link = String(body.url ?? body.text ?? "").match(GROUP_RE)?.[0] ?? String(body.url ?? body.text ?? "").match(ANY_OUIK_RE)?.[0];
      if (!link) return json({ error: "aucun lien Ouik trouvé dans ce partage" }, 400);
      const note = String(body.text ?? body.note ?? "").slice(0, 500) || null;
      const skiDate = /^\d{4}-\d{2}-\d{2}$/.test(body.date ?? "") ? body.date : findDates(note ?? "")[0] ?? null;
      await db.from("shared_links").upsert({ ouik_url: link, ski_date: skiDate, note }, { onConflict: "ouik_url" });
      return json({ ok: true, link, skiDate });
    }

    if (req.method === "GET" && (path === "/" || path === "")) {
      const date = url.searchParams.get("date") ?? "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "date attendue au format AAAA-MM-JJ" }, 400);
      const days = Math.min(6, Math.max(1, +(url.searchParams.get("days") ?? 1)));
      const skiers = Math.min(20, Math.max(1, +(url.searchParams.get("skiers") ?? 4)));

      const [prices, skipass, web, okal, share] = await Promise.allSettled([
        ouikPrices(date, Math.min(days, 5), skiers),
        skipassForum(date, days),
        braveSearch(date, days),
        ouikalendar(date, days),
        shared(date, days),
      ]);
      const val = <T>(p: PromiseSettledResult<T>, d: T) => (p.status === "fulfilled" ? p.value : d);
      const okRes = val(okal, { status: "erreur", items: [] as Item[] });
      const all = [...val(share, []), ...okRes.items, ...val(skipass, []), ...val(web, [])];
      const dedup = [...new Map(all.map((it) => [(it.ouikLink ?? it.page) + "|" + it.snippet.slice(0, 60), it])).values()]
        .filter((it) => it.match !== "autre")
        .filter((it) => it.match !== "inconnue" || it.ouikLink || it.source === "Ouikalendar")
        .sort((a, b) => (RANK[a.match] - RANK[b.match]) || (+!!b.ouikLink - +!!a.ouikLink));

      return json({
        query: { date, days, skiers },
        prices: val(prices, null),
        links: dedup.slice(0, 40),
        sources: {
          ouik: prices.status === "fulfilled" && prices.value.ok ? "ok" : "indisponible",
          skipass: skipass.status === "fulfilled" ? "ok" : "indisponible",
          web: Deno.env.get("BRAVE_API_KEY") ? (web.status === "fulfilled" ? "ok" : "indisponible") : "non configuré",
          ouikalendar: okRes.status,
        },
        generatedAt: new Date().toISOString(),
      });
    }
    return json({ error: "route inconnue" }, 404);
  } catch (e) {
    return json({ error: String((e as Error).message ?? e) }, 500);
  }
});
