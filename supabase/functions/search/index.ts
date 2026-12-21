// OuikFinder – relais de recherche (Supabase Edge Function)
// Ne tourne que quand la PWA appelle /search : aucune tâche de fond.
//
// GET  /search?date=AAAA-MM-JJ&days=N&skiers=N  → prix Ouik + liens trouvés
// POST /search/share     {url, date?, note?}     → enregistre un lien partagé
// POST /search/watch | /search/unwatch           → surveiller un groupe (notifications)
// POST /search/watch-report {key, date, items}   → la VM envoie la lecture des dates surveillées
// POST /search/fb-report {key, ok, posts, …}     → la VM envoie sa lecture du groupe Facebook (demandée via vm_take_fb)
// POST /search/fb-refresh {key}                  → pg_cron : lecture du groupe Facebook (VM ou Apify, à tour de rôle)
// GET  /search/fb-health?key=…                   → surveillance : dernières lectures, crédit Apify, état de la VM
// POST /search/admin-alerts {key, sub}           → notifications de surveillance pour l'administrateur
// Ouikalendar : la VM du bureau prend les demandes dans la table vm_jobs (fonctions vm_take_job / vm_finish_job)

import { createClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const OUIK = "https://www.ouik-serrechevalier.ski";
const UA = "OuikFinder/1.0 (usage perso, recherche ponctuelle)";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-device",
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
/** Lien Ouik propre (Ouikalendar écrit parfois « .ski//group/… »). */
const cleanOuik = (u: unknown) => (u ? String(u).replace(/(ouik-serrechevalier\.ski)\/+/i, "$1/").split("?")[0] : null);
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

const RANK: Record<string, number> = { exacte: 0, "durée différente": 1, proche: 1, "même mois": 2, inconnue: 3, autre: 4 };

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
  shared?: boolean; // ajouté à la main (case « Ajouter un groupe » ou menu Partager)
  order?: Order;    // état réel du groupe lu sur Ouik
  mine?: boolean;   // ajouté depuis cet appareil
};

type Consulted = { group: string; name: string; url: string; status: string; found?: number; detail?: string };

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
  const u = `${OUIK}/api/pricing/view/date?date=${from}&nbPerson=${persons}&dayNumber=1`;
  let txt: string;
  try {
    txt = await get(u, 20000);
  } catch {
    await new Promise((r) => setTimeout(r, 800)); // seconde tentative si Ouik a mis trop de temps
    txt = await get(u, 20000);
  }
  const raw = JSON.parse(txt);
  const data: DayPrice[] = (raw.response ?? []).map((x: any) => ({
    date: x.pricing.date,
    price: x.pricing.price / 100,
    public: (x.currentPrice ?? 6800) / 100,
  }));
  priceCache.set(k, { at: Date.now(), data });
  return data;
}

async function ouikPrices(date: string, days: number, skiers: number, publicDays = days) {
  const tomorrow = addDays(new Date().toISOString().slice(0, 10), 1);
  const from = addDays(date, -7) < tomorrow ? tomorrow : addDays(date, -7);
  const sizes = [4, 5, 6, 7, 8];
  const errors: string[] = [];
  const cals = await Promise.all(sizes.map((n) => ouikCalendar(from, n).catch((e) => { errors.push(String(e?.message ?? e)); return [] as DayPrice[]; })));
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
  // prix public : celui des jours de la sortie (moyenne par jour), jamais celui du premier jour du calendrier,
  // qui peut être dans une autre période tarifaire (54,50 € jusqu'au 18/12, 68 € ensuite)
  const publicOn = (d: string) => cals.map((c) => byDate(c, d)).find(Boolean)?.public ?? 68;
  const pub = Array.from({ length: publicDays }, (_, i) => publicOn(addDays(date, i))).reduce((s, x) => s + x, 0) / publicDays;
  return {
    ok: cals.some((c) => c.length),
    error: errors[0] ?? null,
    publicDay: pub,
    yourSize,
    needMore: skiers < 4 ? 4 - skiers : 0,
    groupSizes,
    nearby: window.map((x) => ({ date: x.date, price: x.price })),
    cheapestNearby: [...window].sort((a, b) => a.price - b.price).slice(0, 3),
    organizeUrl: `${OUIK}/organize`,
  };
}

// ---------- 1 bis. Holiski (grille publiée sur holiskiserrechevalier.com, relevée le 29/11/2026, vérifiée le 15/12/2026) ----------
// d = prix adulte par jour de la semaine : [dim, lun, mar, mer, jeu, ven, sam]
const HOLISKI: { from: string; to: string; d: number[] }[] = [
  { from: "2026-12-05", to: "2026-12-11", d: [42, 46.5, 46.5, 46.5, 46.5, 46.5, 42] },
  { from: "2026-12-12", to: "2026-12-18", d: [42, 46.5, 46.5, 46.5, 46.5, 46.5, 38] },
  { from: "2026-12-19", to: "2026-12-25", d: [57.6, 57.6, 57.6, 57.6, 57.6, 52.5, 52.5] },
  { from: "2026-12-26", to: "2027-01-01", d: [58, 57.6, 57.6, 57.6, 57.6, 57.6, 58] },
  { from: "2027-01-02", to: "2027-01-08", d: [40.8, 57.6, 57.6, 57.6, 57.6, 57.6, 52.5] },
  { from: "2027-01-09", to: "2027-01-22", d: [40.8, 57.6, 57.6, 57.6, 57.6, 57.6, 40.8] },
  { from: "2027-01-23", to: "2027-01-29", d: [52.5, 57.6, 57.6, 57.6, 57.6, 57.6, 52.5] },
  { from: "2027-01-30", to: "2027-02-05", d: [57.6, 57.6, 57.6, 57.6, 57.6, 57.6, 52.5] },
  { from: "2027-02-06", to: "2027-02-12", d: [50.6, 57.6, 57.6, 57.6, 57.6, 57.6, 50.6] },
  { from: "2027-02-13", to: "2027-02-26", d: [59.5, 59.5, 59.5, 59.5, 59.5, 59.5, 52.5] },
  { from: "2027-02-27", to: "2027-03-05", d: [52.5, 57.6, 57.6, 57.6, 57.6, 57.6, 52.5] },
  { from: "2027-03-06", to: "2027-03-12", d: [50.6, 57.6, 57.6, 57.6, 57.6, 57.6, 50.6] },
  { from: "2027-03-13", to: "2027-03-19", d: [40.8, 57.6, 57.6, 57.6, 57.6, 57.6, 40.8] },
  { from: "2027-03-20", to: "2027-03-26", d: [52.5, 57.6, 57.6, 57.6, 57.6, 57.6, 52.5] },
  { from: "2027-03-27", to: "2027-04-02", d: [39, 35, 46.5, 46.5, 46.5, 40.8, 38] },
  { from: "2027-04-03", to: "2027-04-09", d: [40.8, 33.5, 33.5, 33.5, 33.5, 33.5, 40.8] },
  { from: "2027-04-10", to: "2027-04-16", d: [31.5, 33.5, 33.5, 33.5, 33.5, 33.5, 31.5] },
  { from: "2027-04-17", to: "2027-04-18", d: [25, 25, 25, 25, 25, 25, 25] },
];
function holiskiDay(iso: string): number | null {
  const p = HOLISKI.find((x) => iso >= x.from && iso <= x.to);
  return p ? p.d[new Date(iso + "T12:00:00Z").getUTCDay()] : null;
}

/** Prix à payer par jour dans un texte de fiche (« Prix 38,50 € »). */
function priceIn(text: string): number | null {
  const m = text.match(/prix[^0-9€]{0,20}€?\s*(\d{2,3}(?:[.,]\d{1,2})?)/i) ?? text.match(/€\s*(\d{2,3}(?:[.,]\d{1,2})?)/) ?? text.match(/(\d{2,3}(?:[.,]\d{1,2})?)\s*€/);
  return m ? +m[1].replace(",", ".") : null;
}

// ---------- 2. Forums publics ----------
async function skipassForum(date: string, days: number): Promise<{ items: Item[]; pages: Consulted[] }> {
  const listUrl = "https://www.skipass.com/forum-station/serre-chevalier/forum.html";
  const html = await get(listUrl);
  const topics = [...html.matchAll(/<a[^>]+href="([^"]+sujet-\d+\.html)"[^>]*>([\s\S]*?)<\/a>/gi)]
    .map((m) => ({ url: new URL(m[1], listUrl).href, title: stripHtml(m[2]).trim() }))
    .filter((t) => /ouik|ou!k|forfait|group|grouper|tribu/i.test(t.title));
  const uniq = [...new Map(topics.map((t) => [t.url, t])).values()].slice(0, 6);
  const consulted: Consulted[] = [{ group: "Forums", name: "Skipass – forum Serre Chevalier (liste des sujets)", url: listUrl, status: "ok", detail: `${uniq.length} sujet(s) sur les forfaits` }];
  const pages = await Promise.allSettled(uniq.map(async (t) => {
    const page = await get(t.url);
    // dernier message du sujet avant la saison 2026-2027 : ancienne saison, on l'ignore
    const stamps = [...stripHtml(page).matchAll(/\b\d{1,2}(?:er)? (?:janvier|février|mars|avril|mai|juin|juillet|août|septembre|octobre|novembre|décembre) (20\d\d)\b/gi)]
      .map((m) => +m[1])
      .concat([...page.matchAll(/\b\d{1,2}\/\d{1,2}\/(20\d\d)\b/g)].map((m) => +m[1]));
    if (stamps.length && Math.max(...stamps) < 2026) {
      consulted.push({ group: "Forums", name: `Skipass – ${t.title}`, url: t.url, status: "ignoré", detail: "sujet d'une saison passée" });
      return [] as Item[];
    }
    const items = extractItems("Skipass", t.url, page, date, days);
    consulted.push({ group: "Forums", name: `Skipass – ${t.title}`, url: t.url, status: "ok", found: items.length });
    return items;
  }));
  return { items: pages.flatMap((p) => (p.status === "fulfilled" ? p.value : [])), pages: consulted };
}

async function braveSearch(date: string, days: number): Promise<{ items: Item[]; pages: Consulted[] }> {
  const key = Deno.env.get("BRAVE_API_KEY");
  if (!key) return { items: [], pages: [] };
  const consulted: Consulted[] = [];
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
      consulted.push({ group: "Recherche web", name: `Brave Search : ${q}`, url: `https://search.brave.com/search?q=${encodeURIComponent(q)}`, status: r.ok ? "ok" : `erreur ${r.status}`, found: (j?.web?.results ?? []).length, detail: "résultats web" });
      for (const res of j?.web?.results ?? []) {
        if (/facebook\.com|ouik-serrechevalier\.ski\/(home|organize)?$/i.test(res.url)) continue;
        urls.add(res.url);
      }
    } catch { /* on continue */ }
  }
  const list = [...urls].slice(0, 8);
  const pages = await Promise.allSettled(
    list.map(async (u) => {
      const host = new URL(u).hostname.replace(/^www\./, "");
      try {
        const items = extractItems(host, u, await get(u, 10000), date, days);
        consulted.push({ group: "Pages trouvées sur le web", name: host, url: u, status: "ok", found: items.length });
        return items;
      } catch (e) {
        consulted.push({ group: "Pages trouvées sur le web", name: host, url: u, status: "inaccessible" });
        return [] as Item[];
      }
    }),
  );
  return { items: pages.flatMap((p) => (p.status === "fulfilled" ? p.value : [])), pages: consulted };
}

// ---------- 3. Ouikalendar, lu par la VM du bureau ----------
async function config(key: string) {
  const { data } = await db.from("app_config").select("value, updated_at").eq("key", key).maybeSingle();
  return data;
}

async function ouikalendar(date: string, days: number, device: string | null = null, signal?: AbortSignal): Promise<{ status: string; items: Item[] }> {
  // la VM du bureau vient chercher les demandes elle-même (pas de tunnel) : on dépose une demande et on attend
  const seen = await config("vm_seen");
  if (!seen) return { status: "non configuré", items: [] };
  if (Date.now() - Date.parse(seen.updated_at) > 120_000) return { status: "VM éteinte ou déconnectée", items: [] };
  // une nouvelle recherche du même appareil annule sa demande précédente encore en attente :
  // la VM ne perd plus de temps sur un jour que tu as déjà quitté
  if (device) await db.from("vm_jobs").update({ status: "cancelled" }).eq("device", device).eq("status", "pending");
  const { data: job, error } = await db.from("vm_jobs").insert({ ski_date: date, days, device }).select("id").single();
  if (error || !job) return { status: "erreur base", items: [] };
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1500));
    if (signal?.aborted) { // l'appli a fermé la connexion (autre jour, appli fermée)
      await db.from("vm_jobs").update({ status: "cancelled" }).eq("id", job.id).eq("status", "pending");
      return { status: "annulée", items: [] };
    }
    const { data } = await db.from("vm_jobs").select("status, result").eq("id", job.id).single();
    if (!data || data.status === "cancelled") return { status: "annulée (nouvelle recherche)", items: [] };
    if (data?.status === "done") {
      const j = data.result ?? {};
      const items: Item[] = (j.items ?? []).map((x: any) => {
        const dates: string[] = Array.isArray(x.dates) && x.dates.length ? x.dates : findDates(String(x.text ?? ""));
        return {
          source: "Ouikalendar",
          page: x.permalink ?? "https://www.ouikalendar.fr/",
          ouikLink: cleanOuik(x.ouikLink),
          snippet: String(x.text ?? "").replace(/\s+/g, " ").slice(0, 220),
          dates,
          match: matchLevel(dates, date, days),
          postedAt: x.postedAt ?? null,
        };
      });
      return { status: j.status ?? "ok", items };
    }
  }
  await db.from("vm_jobs").delete().eq("id", job.id);
  return { status: "VM trop lente (pas de réponse en 2 min)", items: [] };
}

// ---------- 4. Liens partagés depuis le téléphone ----------
// Chaque appareil a un identifiant anonyme (en-tête x-device, créé par l'appli).
// Un lien ajouté est privé par défaut : seul son appareil le voit, sauf s'il a choisi de le montrer aux autres.
const deviceOf = (req: Request) => {
  const d = req.headers.get("x-device") ?? "";
  return /^[A-Za-z0-9-]{16,64}$/.test(d) ? d : null;
};
async function shared(date: string, days: number, device: string | null): Promise<Item[]> {
  const today = new Date().toISOString().slice(0, 10);
  let q = db.from("shared_links").select("*").order("created_at", { ascending: false }).limit(300);
  q = device ? q.or(`public.eq.true,owner.eq.${device}`) : q.eq("public", true);
  const { data } = await q;
  return (data ?? []).filter((r: any) => !r.ski_date || r.ski_date >= today).map((r: any) => {
    const dates = r.ski_date ? [r.ski_date] : findDates(r.note ?? "");
    const mine = !!device && r.owner === device;
    return {
      source: mine ? (r.public ? "Ajouté par toi · visible par tous" : "Ajouté par toi") : "Partagé par un utilisateur",
      page: r.ouik_url,
      ouikLink: r.ouik_url,
      snippet: r.note ? String(r.note).slice(0, 220) : mine ? "Lien de groupe que tu as ajouté" : "Lien de groupe partagé par un autre utilisateur de SerreCheap",
      dates,
      match: matchLevel(dates, date, days),
      postedAt: r.created_at,
      shared: true,
      mine,
    };
  }).filter((it) => it.match !== "autre");
}

// ---------- 5. Groupe Facebook public « Ouik Serre Chevalier » ----------
// Lu sans compte Facebook (comme un visiteur), à tour de rôle par la VM du bureau et par l'outil Apify « facebook-groups-scraper » (voir 5 bis) : jeudi, vendredi, samedi
// à 7h, 13h, 17h, 18h, 19h, 20h, 21h, 22h, les autres jours à 12h et 17h (hors créneaux repères : sautés sans activité) (pg_cron → fb_refresh_call() → POST /search/fb-refresh). Les publications sont gardées dans la table fb_posts.
const FB_GROUP = "https://www.facebook.com/groups/484792575772143/";
// ---------- 5 bis. Deux lecteurs en alternance : la VM du bureau (gratuit) et Apify (tant qu'il reste du crédit) ----------
// Chaque lecture (créneau pg_cron ou recherche) va à tour de rôle à la VM puis à Apify (clé fb_next_source).
// Si l'un n'est pas disponible (VM éteinte ou en pause, crédit Apify épuisé), l'autre lit. Si la VM échoue sur un
// créneau, Apify la remplace tout de suite (s'il reste du crédit). Chaque lecture est notée dans la table fb_reads.
const nowIso = () => new Date().toISOString();
const setCfg = (key: string, value: string) => db.from("app_config").upsert({ key, value, updated_at: nowIso() });
const delCfg = (key: string) => db.from("app_config").delete().eq("key", key);
const isFuture = (c: { value: string } | null) => !!c && Date.parse(c.value) > Date.now();
const ageMs = (c: { updated_at: string } | null) => (c ? Date.now() - Date.parse(c.updated_at) : Infinity);

async function logRead(r: { source: string; trigger: string; ok: boolean; seen?: number; posts?: number; links?: number; error?: string | null }) {
  await db.from("fb_reads").insert({ ...r, error: r.error ? String(r.error).slice(0, 300) : null });
  await db.from("fb_reads").delete().lt("at", new Date(Date.now() - 60 * 864e5).toISOString());
}

// SerreCheap • deux comptes autorisés, chacun avec son propre cycle de crédit.
type ApifyId = 1 | 2;
type Credit = { ok: boolean; usage?: number; max?: number; endAt?: string; why?: string };
const outKey = (id: ApifyId) => id === 1 ? "apify_out" : "apify_out_2";
async function apifyKey(id: ApifyId): Promise<string> {
  const key = id === 1 ? (await config("apify_token"))?.value : Deno.env.get("APIFY_TOKEN_2");
  return (key || "").trim();
}
async function apifyCredit(id: ApifyId, token: string): Promise<Credit> {
  if (!token) return { ok: false, why: "absent" };
  const out = await config(outKey(id));
  if (isFuture(out)) return { ok: false, endAt: out!.value, why: "budget" };
  try {
    const r = await fetch("https://api.apify.com/v2/users/me/limits", {
      headers: { Authorization: "Bearer " + token }, signal: AbortSignal.timeout(6000),
    });
    if (!r.ok) return { ok: false, why: "HTTP " + r.status };
    const d = (await r.json()).data;
    const usage = d?.current?.monthlyUsageUsd, max = d?.limits?.maxMonthlyUsageUsd;
    const endAt = d?.monthlyUsageCycle?.endAt;
    if (!Number.isFinite(usage) || usage < 0 || !Number.isFinite(max) || max <= 0)
      return { ok: false, why: "budget inconnu" };
    if (usage >= Math.min(max, 5) - 0.30) return { ok: false, why: "budget", usage, max, endAt };
    return { ok: true, usage, max, endAt };
  } catch { return { ok: false, why: "contrôle impossible" }; }
}
async function apifyOut(id: ApifyId, endAt?: string) {
  const until = endAt && Date.parse(endAt) > Date.now() ? endAt : new Date(Date.now() + 3600e3).toISOString();
  await setCfg(outKey(id), until);
  const d = new Date(until).toLocaleString("fr-FR", { timeZone: "Europe/Paris" });
  await fbAlert(outKey(id), "Apify " + id + " en pause (budget). Nouveau contrôle le " + d + ".", false);
}
async function apifyHealth() {
  const [a, b, next] = await Promise.all([apifyKey(1), apifyKey(2), config("fb_next_apify")]);
  const [one, two] = await Promise.all([apifyCredit(1, a), apifyCredit(2, b)]);
  return { one, two, nextAccount: next?.value === "2" ? 2 : 1 };
}

async function vmState(): Promise<{ ok: boolean; why?: string }> {
  const [seen, paused] = await Promise.all([config("vm_seen"), config("fb_vm_paused")]);
  if (isFuture(paused)) return { ok: false, why: "VM en pause (Facebook)" };
  if (ageMs(seen) > 3 * 60e3) return { ok: false, why: "VM éteinte ou lecteur arrêté" };
  return { ok: true };
}

/** Alerte de surveillance : affichée dans l'appli, et notification à l'administrateur (au plus une par type toutes les 12 h). */
async function fbAlert(kind: string, text: string, show = true) {
  if (show) await setCfg("fb_alert", JSON.stringify({ kind, text, at: nowIso() }));
  const last = await config(`fb_alert_sent_${kind}`);
  if (ageMs(last) < 12 * 3600e3) return;
  await setCfg(`fb_alert_sent_${kind}`, nowIso());
  const sub = await config("admin_sub");
  if (!sub) return;
  await setupPush();
  try {
    await webpush.sendNotification(JSON.parse(sub.value), JSON.stringify({ title: "SerreCheap : lecture Facebook", body: text, url: "https://ebarraud.github.io/OuikFinder/" }), { TTL: 24 * 3600, urgency: "high" });
  } catch (e: any) {
    if (e?.statusCode === 404 || e?.statusCode === 410) await delCfg("admin_sub");
    console.error("push admin", e?.statusCode, e?.body ?? e?.message);
  }
}
async function fbAlertClear(kinds: string[]) {
  const a = await config("fb_alert");
  try { if (a && kinds.includes(JSON.parse(a.value).kind)) await delCfg("fb_alert"); } catch { await delCfg("fb_alert"); }
}

/** Surveillance à chaque créneau, même sauté : groupe pas lu depuis 26 h, VM qui ne prend plus les demandes. */
async function fbWatchdog() {
  const [last, pend, vm] = await Promise.all([config("fb_last"), config("fb_vm_request"), vmState()]);
  if (pend && ageMs(pend) > 5 * 60e3) {
    await delCfg("fb_vm_request");
    await logRead({ source: "vm", trigger: (() => { try { return JSON.parse(pend.value).trigger; } catch { return "slot"; } })(), ok: false, error: "demande jamais prise par la VM" });
  }
  if (!vm.ok && vm.why?.startsWith("VM éteinte")) await fbAlert("vm_off", "La VM du bureau ne répond plus (éteinte ou lecteur arrêté) : ni Ouikalendar ni sa lecture Facebook. Apify lit seul tant qu'il reste du crédit.");
  else await fbAlertClear(["vm_off"]);
  let at = 0;
  try { at = Date.parse(JSON.parse(last?.value ?? "{}").at ?? "") || 0; } catch { /* */ }
  if (Date.now() - at > 26 * 3600e3) await fbAlert("stale", "Le groupe Facebook n'a pas été lu depuis plus de 26 h (VM et Apify indisponibles).");
}

/** Une lecture du groupe : choisit la source (alternance), dépose la demande pour la VM ou lit avec Apify. */
async function fbRead(trigger: "slot" | "search", force?: "vm" | "apify"): Promise<{ source: string; ran: boolean; result?: any }> {
  await setCfg("fb_last_try", nowIso());
  const [vm, next] = await Promise.all([vmState(), config("fb_next_source")]);
  if (force !== "vm" && (force === "apify" || next?.value === "apify" || !vm.ok)) {
    const result = await fbRefreshLocked(trigger);
    if (!("unavailable" in result)) {
      if ("busy" in result) return { source: "none", ran: false, result };
      return { source: "apify", ran: true, result };
    }
    if (!vm.ok || force === "apify") {
      await logRead({ source: "aucune", trigger, ok: false, error: "Aucun compte disponible" });
      return { source: "none", ran: false, result };
    }
  }
  await setCfg("fb_next_source", "apify");
  await setCfg("fb_vm_request", JSON.stringify({ at: nowIso(), trigger }));
  return { source: "vm", ran: false };
}

// lecture à la demande (pendant une recherche) : au plus une toutes les 20 min, quelle que soit la source
async function fbRefreshIfStale(): Promise<{ ran: boolean; result?: any }> {
  const [last, lastTry] = await Promise.all([config("fb_last"), config("fb_last_try")]);
  let at = 0;
  try { at = Date.parse(JSON.parse(last?.value ?? "{}").at ?? "") || 0; } catch { /* */ }
  if (Date.now() - at < 20 * 60e3 || ageMs(lastTry) < 20 * 60e3) return { ran: false };
  const r = await fbRead("search");
  return { ran: r.ran, result: r.result };
}

// Un seul appel Apify en cours, même si deux requêtes arrivent ensemble.
// La clé primaire de app_config garantit une réservation atomique.
async function fbRefreshLocked(trigger: string, limit?: number) {
  const lock = crypto.randomUUID();
  await db.from("app_config").delete().eq("key", "fb_running")
    .lt("updated_at", new Date(Date.now() - 4 * 60e3).toISOString());
  const { error } = await db.from("app_config").insert({ key: "fb_running", value: lock, updated_at: nowIso() });
  if (error) return { busy: true, error: "Réservation Apify indisponible" };
  try {
    const second = (await config("fb_next_apify"))?.value === "2";
    const order: ApifyId[] = second ? [2, 1] : [1, 2];
    for (const id of order) {
      const token = await apifyKey(id);
      if (!token) continue;
      const credit = await apifyCredit(id, token);
      const source = "apify" + id;
      if (!credit.ok) {
        if (credit.why === "budget") {
          if (credit.usage !== undefined) await apifyOut(id, credit.endAt);
        } else {
          await logRead({ source, trigger, ok: false, error: "Crédit : " + credit.why });
          await fbAlert("apify_check_" + id, "Apify " + id + " : " + credit.why, false);
        }
        continue;
      }
      const saved = await setCfg("fb_next_apify", id === 1 ? "2" : "1");
      if (saved.error) return { unavailable: true, error: "Rotation indisponible" };
      if (trigger !== "essai") await setCfg("fb_next_source", "vm");
      try {
        const result = await fbRefresh(id, token, credit.endAt, limit, trigger);
        if ("rejected" in result) continue;
        return { ...result, account: id };
      } catch {
        // Si un lancement a pu être facturé, ne pas lancer de deuxième exécution.
        await logRead({ source, trigger, ok: false, error: "Lecture interrompue" });
        return { account: id, error: "Lecture interrompue" };
      }
    }
    return { unavailable: true, error: "Aucun compte disponible" };
  } finally {
    await db.from("app_config").delete().eq("key", "fb_running").eq("value", lock);
  }
}

/** Lecture envoyée par la VM (POST /fb-report). */
async function fbReport(b: any) {
  const trigger = String(b.trigger ?? "slot");
  const t = nowIso();
  const posts: any[] = Array.isArray(b.posts) ? b.posts.slice(0, 200) : [];
  let rows = posts.filter((p) => /^\d{5,}$/.test(String(p.id ?? ""))).map((p) => {
    const text = String(p.text ?? "").slice(0, 2000);
    const raw = [...(Array.isArray(p.links) ? p.links : []), text].join(" ");
    const links = [...new Set((raw.match(/https?:\/\/(?:www\.)?ouik-serrechevalier\.ski\/+group\/ord_[A-Za-z0-9-]+/gi) ?? []).map((u) => cleanOuik(u)!))];
    const when = p.posted_at && !Number.isNaN(Date.parse(p.posted_at)) ? new Date(p.posted_at).toISOString() : t;
    return { id: `vm:${p.id}`, url: `${FB_GROUP}permalink/${p.id}/`, posted_at: when, text, ouik_links: links, dates: findDates(text), fetched_at: t };
  });
  if (rows.length) {
    // une publication déjà lue par Apify (même lien) n'est pas ajoutée une seconde fois
    const { data: ex } = await db.from("fb_posts").select("url").in("url", rows.map((r) => r.url));
    const known = new Set((ex ?? []).map((r: any) => r.url));
    rows = rows.filter((r) => !known.has(r.url));
    if (rows.length) await db.from("fb_posts").upsert(rows, { onConflict: "id", ignoreDuplicates: true });
  }
  const links = rows.reduce((n, x) => n + x.ouik_links.length, 0);
  const ok = !!b.ok;
  await logRead({ source: "vm", trigger, ok, seen: +b.seen || 0, posts: rows.length, links, error: b.error ?? null });
  if (ok) {
    await setCfg("fb_last", JSON.stringify({ at: t, since: null, posts: rows.length, links, source: "vm" }));
    await delCfg("fb_vm_paused");
    await fbAlertClear(["vm_blocked", "vm_error", "stale"]);
    if (rows.length) background(primeOrders());
    return { ok: true, posts: rows.length, links };
  }
  // échec : pause de la VM de 55 min, alerte, et Apify prend le relais sur un créneau
  await setCfg("fb_vm_paused", new Date(Date.now() + 55 * 60e3).toISOString());
  await fbAlert(b.blocked ? "vm_blocked" : "vm_error",
    b.blocked ? `Facebook bloque la lecture sans compte depuis la VM (${b.error}). Pause de 55 min (nouvel essai au créneau suivant), Apify prend le relais tant qu'il reste du crédit.`
      : `La VM n'a pas pu lire le groupe Facebook (${b.error}). Pause de 55 min, Apify prend le relais tant qu'il reste du crédit.`);
  let fallback = null;
  if (trigger === "slot") {
    fallback = "apify";
    background(fbRefreshLocked("fallback").then(() => primeOrders()));
  }
  return { ok: false, paused: true, fallback };
}

async function fbRefresh(id: ApifyId, token: string, endAt: string | undefined, limit?: number, trigger = "slot") {
  const source = "apify" + id;
  // On ne lit que les publications parues depuis la lecture précédente (+1 h de marge), 30 au plus :
  // aucune n'est ratée, et on ne paie que les nouvelles (≈ 0,007 $ par publication).
  // repère : la publication la plus récente déjà lue (le filtre accepte une date-heure précise : rien n'est payé deux fois)
  const { data: newest } = await db.from("fb_posts").select("posted_at").order("posted_at", { ascending: false }).limit(1);
  const floor = Date.now() - 72 * 3600e3;
  const sinceMs = Math.max(floor, newest?.[0]?.posted_at ? Date.parse(newest[0].posted_at) + 1000 : Date.now() - 48 * 3600e3);
  const since = new Date(sinceMs).toISOString().replace(/\.\d{3}Z$/, "Z");
  const input: any = { startUrls: [{ url: FB_GROUP }], viewOption: "CHRONOLOGICAL" };
  if (limit) input.resultsLimit = limit; else { input.resultsLimit = 30; input.onlyPostsNewerThan = since; }
  const r = await fetch(
    "https://api.apify.com/v2/acts/apify~facebook-groups-scraper/run-sync-get-dataset-items?maxTotalChargeUsd=0.25&timeout=120",
    { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: JSON.stringify(input), signal: AbortSignal.timeout(125000) },
  );
  if (!r.ok) {
    const error = "Apify " + id + " HTTP " + r.status;
    await logRead({ source, trigger, ok: false, error });
    if (r.status === 402) await apifyOut(id, endAt);
    else await fbAlert("apify_run_" + id, error, false);
    if (r.status === 401 || r.status === 402 || r.status === 403) return { rejected: true, error };
    return { error };
  }
  const posts: any[] = await r.json();
  const rows = posts.filter((p) => p.id || p.url).map((p) => {
    const raw = JSON.stringify(p);
    const links = [...new Set((raw.match(/https?:\\?\/\\?\/(?:www\.)?ouik-serrechevalier\.ski\\?\/+group\\?\/ord_[A-Za-z0-9-]+/gi) ?? [])
      .map((u) => cleanOuik(u.replace(/\\/g, ""))!))];
    const text = String(p.text ?? "");
    return { id: String(p.id ?? p.url), url: p.url ?? null, posted_at: p.time ?? null, text: text.slice(0, 2000),
      ouik_links: links, dates: findDates(text), fetched_at: new Date().toISOString() };
  });
  // une publication déjà lue par la VM (même lien) n'est pas ajoutée une seconde fois
  const urls = rows.map((x) => x.url).filter(Boolean);
  const { data: ex } = urls.length ? await db.from("fb_posts").select("id, url").in("url", urls) : { data: [] };
  const other = new Set((ex ?? []).filter((x: any) => String(x.id).startsWith("vm:")).map((x: any) => x.url));
  const keep = rows.filter((x) => !other.has(x.url));
  if (keep.length) await db.from("fb_posts").upsert(keep, { onConflict: "id" });
  await db.from("fb_posts").delete().lt("posted_at", new Date(Date.now() - 60 * 864e5).toISOString());
  const nLinks = keep.reduce((n, x) => n + x.ouik_links.length, 0);
  await db.from("app_config").upsert({ key: "fb_last", value: JSON.stringify({ at: new Date().toISOString(), since: limit ? null : since, posts: keep.length, links: nLinks, source: "apify" }), updated_at: new Date().toISOString() });
  await logRead({ source, trigger, ok: true, seen: posts.length, posts: keep.length, links: nLinks });
  await fbAlertClear(["stale"]);
  return { posts: keep.length, links: nLinks };
}

// créneaux pg_cron (en UTC, voir supabase/schema.sql). Créneaux « repères », toujours faits (heure de Paris) :
// jeudi-samedi 7h, 13h, 18h ; dimanche-mercredi 12h et 17h. Les autres sont sautés sans recherche récente.
const isAnchor = (paris: string) => {
  const d = new Date(paris.slice(0, 10) + "T12:00:00Z").getUTCDay(), h = +paris.slice(11, 13);
  return [4, 5, 6].includes(d) ? [7, 13, 18].includes(h) : [12, 17].includes(h);
};
const FB_SLOTS_UTC: { dows: number[]; hours: number[] }[] = [
  { dows: [4, 5, 6], hours: [6, 12, 16, 17, 18, 19, 20, 21] },
  { dows: [0, 1, 2, 3], hours: [11, 16] },
];
function fbNextSlot(from = new Date()) {
  for (let h = 0; h < 8 * 24; h++) {
    const t = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate(), from.getUTCHours() + h, 5));
    if (t <= from) continue;
    if (FB_SLOTS_UTC.some((s) => s.dows.includes(t.getUTCDay()) && s.hours.includes(t.getUTCHours()))) {
      return { at: t.toISOString(), always: isAnchor(t.toLocaleString("sv-SE", { timeZone: "Europe/Paris" })) };
    }
  }
  return null;
}

// Annonces de logement postées dans le groupe (l'appli ne parle que de forfaits). Un message qui cherche aussi un groupe
// (« on loge à Briançon, on est 4, cherche 2 personnes pour un Ouik ») est gardé, comme tout message avec un lien Ouik.
const LODGING_URL_RE = /\b(airbnb|abritel|booking|leboncoin|gites-de-france|vrbo)\.(com|fr)\b/i;
const LODGING_RE = /\b(appart(?:ement)?s?|logements?|studios?|chalets?|h[ée]bergements?|g[iî]tes?|couchages?|chambres?|duplex)(?![a-zà-ÿ])/i;
const PASS_RE = /\b(ouik|ou!k|forfaits?|ski-?pass|pass)\b/i;
const GROUP_WORDS_RE = /\b(groupes?|rejoindre|rejoins|rejoignez|capitaine|compl[ée]ter)(?![a-zà-ÿ])/i;
function isLodgingAd(text: string) {
  const t = text.replace(/ouik-serrechevalier/gi, "ouik");
  if (PASS_RE.test(t)) return false;
  return LODGING_URL_RE.test(t) || (LODGING_RE.test(t) && !GROUP_WORDS_RE.test(t));
}

async function facebook(date: string, days: number): Promise<{ items: Item[]; consulted: Consulted; state: any }> {
  const since = new Date(Date.now() - 45 * 864e5).toISOString();
  const [{ data }, last, skipped, alert] = await Promise.all([
    db.from("fb_posts").select("*").gte("posted_at", since).order("posted_at", { ascending: false }).limit(200),
    config("fb_last"),
    config("fb_skipped"),
    config("fb_alert"),
  ]);
  const items: Item[] = [];
  for (const p of data ?? []) {
    if (!p.ouik_links?.length && isLodgingAd(String(p.text ?? ""))) continue;
    const dates: string[] = p.dates ?? [];
    const snippet = String(p.text ?? "").replace(/\s+/g, " ").slice(0, 220) || "Publication du groupe Facebook";
    const base = { source: "Facebook", page: p.url ?? FB_GROUP, snippet, dates, match: matchLevel(dates, date, days), postedAt: p.posted_at };
    if (p.ouik_links?.length) for (const l of p.ouik_links) items.push({ ...base, ouikLink: l });
    else items.push({ ...base, ouikLink: null });
  }
  let info: any = null;
  try { info = last ? JSON.parse(last.value) : null; } catch { /* */ }
  const at = info?.at ? new Date(info.at).toLocaleString("fr-FR", { timeZone: "Europe/Paris", weekday: "short", hour: "2-digit", minute: "2-digit" }) : null;
  const found = items.filter((i) => i.match === "exacte" || i.match === "proche");
  return {
    items,
    // état affiché dans l'appli : dernière lecture, lecture sautée, prochaine lecture
    state: {
      lastAt: info?.at ?? null, posts: info?.posts ?? null, links: info?.links ?? null,
      source: info?.source ?? "apify", // qui a fait la dernière lecture : « vm » (VM du bureau) ou « apify »
      alert: (() => { try { return alert ? JSON.parse(alert.value).text : null; } catch { return null; } })(),
      skippedAt: skipped && (!info?.at || skipped.value > info.at) ? skipped.value : null,
      next: fbNextSlot(),
      // messages pour la date exacte, et pour une date proche (± 3 jours), séparément
      forDate: found.filter((i) => i.match === "exacte").length,
      forDateLinks: found.filter((i) => i.match === "exacte" && i.ouikLink).length,
      near: found.filter((i) => i.match === "proche").length,
      nearLinks: found.filter((i) => i.match === "proche" && i.ouikLink).length,
    },
    consulted: { group: "Groupes à rejoindre", name: "Groupe Facebook « Ouik Serre Chevalier » (public, lu sans compte)", url: FB_GROUP,
      status: info ? "ok" : "pas encore lu", found: found.length,
      detail: at ? `dernière lecture ${at} par ${info?.source === "vm" ? "la VM du bureau" : "Apify"} (jeu.-sam. : 7h, 13h, puis chaque heure de 17h à 22h ; autres jours : 12h et 17h)` : undefined },
  };
}

// ---------- un même groupe Ouik n'apparaît qu'une fois ----------
// (posté plusieurs fois sur Facebook, ou présent sur Facebook et Ouikalendar) : on garde le message le plus récent
// et on cumule les sources.
function dedupGroups(items: Item[]): Item[] {
  const byKey = new Map<string, Item>();
  for (const it of items) {
    const key = it.ouikLink ? cleanOuik(it.ouikLink)! : (it.page ?? "") + "|" + it.snippet.slice(0, 60);
    const prev = byKey.get(key);
    if (!prev) { byKey.set(key, { ...it }); continue; }
    const newer = (it.postedAt ?? "") > (prev.postedAt ?? "") ? it : prev;
    const sources = [...new Set([...prev.source.split(" · "), ...it.source.split(" · ")])].join(" · ");
    byKey.set(key, { ...newer, source: sources, order: prev.order ?? it.order, shared: prev.shared || it.shared, mine: prev.mine || it.mine });
  }
  return [...byKey.values()];
}

// ---------- vraie proposition de groupe ? ----------
// On ne garde que : un lien de groupe Ouik, une fiche Ouikalendar, un lien partagé,
// ou un message qui propose / cherche un groupe (places, rejoindre, on est 3…).
// Les articles qui parlent simplement de Ouik ou de la station sont écartés.
const OFFER_RE = /\b(reste|restent|il reste|places?|rejoindre|rejoignez|rejoins|se grouper|grouper|on est \d|nous sommes \d|on cherche|je cherche|cherche \d|recherche \d|int[ée]ress[ée]s?|compl[ée]ter|capitaine|lien du groupe|mon groupe|notre groupe|join|spots? left|looking for|anyone|dm me|mp)\b/i;
function isGroupOffer(it: Item) {
  if (it.ouikLink) return true;
  if (it.source === "Ouikalendar" || it.shared) return true;
  if (it.source === "Facebook" && it.dates.length) return true; // groupe dédié à Ouik : un message daté y est presque toujours une offre ou une recherche de groupe
  return /grou?pe?|tribu|ouik/i.test(it.snippet) && OFFER_RE.test(it.snippet);
}

// ---------- état réel d'un groupe sur Ouik ----------
// GET {OUIK}/api/orders/{ord_…} (public, utilisé par la page du groupe) : nombre de participants, prix,
// date, durée, date limite. 404 = groupe annulé par l'organisateur.
type Order = { cancelled: boolean; members?: number; price?: number; start?: string; days?: number; due?: string; captain?: string | null };
// au plus 6 lectures Ouik en même temps : 40 d'un coup finissaient en délai dépassé (groupes non vérifiés)
let orderActive = 0;
const orderQueue: (() => void)[] = [];
async function orderSlot<T>(fn: () => Promise<T>): Promise<T> {
  while (orderActive >= 6) await new Promise<void>((r) => orderQueue.push(r));
  orderActive++;
  try { return await fn(); } finally { orderActive--; orderQueue.shift()?.(); }
}
// Mémoire commune à tous les utilisateurs (table ouik_orders) : vérifier tous les liens à chaque ouverture prenait ~30 s,
// alors que presque tous sont des groupes annulés ou passés.
// - groupe terminé (annulé, date limite ou date de ski passée) : état repris de la base, sans interroger Ouik ;
// - groupe ouvert : relu en direct sur Ouik si sa dernière lecture a plus de 2 min (places et prix à jour) ;
// - annulation : confirmée une seule fois, 6 h plus tard et en arrière-plan, au cas où Ouik aurait répondu 404 par erreur.
type OrderRow = { id: string; state: Order | null; checked_at: string; dead_since: string | null };
const FRESH = 120_000, RETRY = 10 * 60_000, FALLBACK = 30 * 60_000, CONFIRM = 6 * 3600_000;
const orderId = (link: unknown) => String(link ?? "").match(/group\/(ord_[A-Za-z0-9-]+)/)?.[1] ?? null;
const parisToday = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });
const isPast = (o: Order) => (!!o.due && Date.parse(o.due) < Date.now()) || (!!o.start && o.start.slice(0, 10) < parisToday());
const age = (iso: string) => Date.now() - Date.parse(iso);

/** Tâche poursuivie après la réponse à l'utilisateur. */
function background(p: Promise<unknown>) {
  const q = p.catch((e) => console.error("arrière-plan", String(e?.message ?? e)));
  (globalThis as any).EdgeRuntime?.waitUntil?.(q);
}

async function orderRows(ids: string[]): Promise<Map<string, OrderRow>> {
  const parts: string[][] = [];
  for (let i = 0; i < ids.length; i += 80) parts.push(ids.slice(i, i + 80));
  const res = await Promise.all(parts.map((p) => db.from("ouik_orders").select("id, state, checked_at, dead_since").in("id", p)));
  for (const x of res) if (x.error) console.error("ouik_orders", x.error.message);
  return new Map(res.flatMap((x) => (x.data ?? []) as OrderRow[]).map((x) => [x.id, x]));
}

/** Lit un groupe sur Ouik et mémorise son état. Deux demandes simultanées du même groupe ne font qu'une lecture. */
const orderPending = new Map<string, Promise<Order | null>>();
function checkOrder(id: string, row?: OrderRow): Promise<Order | null> {
  const running = orderPending.get(id);
  if (running) return running;
  const p = (async () => {
    let o = await orderSlot(() => fetchOrder(id));
    if (!o) { await new Promise((r) => setTimeout(r, 700)); o = await orderSlot(() => fetchOrder(id)); } // un nouvel essai
    const now = new Date().toISOString();
    if (o) {
      const dead = o.cancelled || isPast(o);
      const state = dead ? { ...o, captain: null } : o;
      const { error } = await db.from("ouik_orders").upsert({ id, state, checked_at: now, dead_since: dead ? row?.dead_since ?? now : null });
      if (error) console.error("ouik_orders", error.message);
      return o;
    }
    // Ouik ne répond pas : un état ouvert lu il y a moins de 30 min reste utilisable, sinon le groupe est « non vérifié »
    if (!row) await db.from("ouik_orders").upsert({ id, state: null, checked_at: now, dead_since: null }, { ignoreDuplicates: true });
    else if (!row.state) await db.from("ouik_orders").update({ checked_at: now }).eq("id", id).is("state", null);
    return row?.state && age(row.checked_at) < FALLBACK ? row.state : null;
  })().finally(() => orderPending.delete(id));
  orderPending.set(id, p);
  return p;
}

/** État des groupes, dans l'ordre de priorité donné. Au plus `liveMax` lectures Ouik pendant que l'utilisateur attend, le reste après. */
async function ouikOrders(links: string[], liveMax = 24): Promise<Map<string, Order | null>> {
  const out = new Map<string, Order | null>();
  const idOf = new Map(links.map((l) => [l, orderId(l)] as const).filter((x): x is readonly [string, string] => !!x[1]));
  const rows = await orderRows([...new Set(idOf.values())]);
  const open: [string, string][] = [], fresh: [string, string][] = [], later: string[] = [];
  for (const [l, id] of idOf) {
    const row = rows.get(id);
    const o = row?.state ?? null;
    if (row && o && (o.cancelled || isPast(o))) {
      out.set(l, o.due && Date.parse(o.due) < Date.now() ? { ...o, cancelled: true } : o);
      const confirmed = row.dead_since && Date.parse(row.checked_at) - Date.parse(row.dead_since) >= CONFIRM;
      if (!isPast(o) && !confirmed && age(row.checked_at) >= CONFIRM) later.push(id);
    } else if (row && o) {
      out.set(l, o);
      if (age(row.checked_at) >= FRESH) open.push([l, id]);
    } else {
      out.set(l, null);
      if (!row || age(row.checked_at) >= RETRY) fresh.push([l, id]);
    }
  }
  const todo = [...open, ...fresh];
  for (const [l, id] of todo.slice(liveMax)) { out.set(l, null); later.push(id); } // jamais de prix non vérifié
  await Promise.all(todo.slice(0, liveMax).map(async ([l, id]) => out.set(l, await checkOrder(id, rows.get(id)))));
  if (later.length) background(Promise.all(later.map((id) => checkOrder(id, rows.get(id)))));
  return out;
}
const ouikOrder = async (link: string | null) => (link ? (await ouikOrders([link])).get(link) ?? null : null);

/** Vérifie d'avance les nouveaux liens Facebook (lectures programmées), pour que personne n'attende à l'ouverture. */
async function primeOrders() {
  const { data } = await db.from("fb_posts").select("ouik_links").gte("posted_at", new Date(Date.now() - 14 * 864e5).toISOString())
    .order("posted_at", { ascending: false }).limit(1000);
  const ids = [...new Set((data ?? []).flatMap((p: any) => p.ouik_links ?? []).map(orderId).filter(Boolean) as string[])];
  const rows = await orderRows(ids);
  await Promise.all(ids.filter((id) => !rows.has(id)).slice(0, 120).map((id) => checkOrder(id)));
  await db.from("ouik_orders").delete().lt("checked_at", new Date(Date.now() - 75 * 864e5).toISOString());
}
async function fetchOrder(id: string): Promise<Order | null> {
  let o: Order | null = null;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch(`${OUIK}/api/orders/${id}`, { headers: { "User-Agent": UA, Accept: "application/json" }, signal: ctrl.signal });
    if (r.status === 404) o = { cancelled: true };
    else if (r.ok) {
      const j = await r.json();
      const cap = j.captain ?? (j.contributors ?? []).find((x: any) => x.isCaptain);
      o = {
        cancelled: !/confirm/i.test(String(j.status ?? "")) || (j.dueDate && Date.parse(j.dueDate) < Date.now()),
        members: +j.nbPerson || 0,
        price: (+j.price || 0) / 100,
        start: j.start,
        days: +j.range || 1,
        due: j.dueDate ?? null,
        captain: cap ? `${cap.firstName ?? ""}${cap.lastName ? " " + String(cap.lastName)[0] + "." : ""}`.trim() || null : null,
      };
    }
  } catch { /* Ouik ne répond pas : état inconnu */ } finally { clearTimeout(t); }
  return o;
}

// ordre de vérification : un message sans date lisible (« groupe pour demain ») passe avant ceux d'une autre date du mois
const VERIFY_RANK: Record<string, number> = { exacte: 0, "durée différente": 1, proche: 1, inconnue: 2, "même mois": 3, autre: 4 };
/** Vérifie sur Ouik chaque groupe trouvé : écarte les groupes annulés ou expirés, ajoute l'état réel aux autres. */
async function verifyGroups(items: Item[], date: string, days: number) {
  // les groupes annoncés pour la date cherchée, puis pour les jours proches, sont vérifiés en premier
  // (avant : les 30 premiers liens dans l'ordre des messages, et des groupes du jour passaient à la trappe)
  const rank = new Map<string, number>();
  for (const it of items) {
    const l = cleanOuik(it.ouikLink);
    if (!l || !/\/group\/ord_/.test(l)) continue;
    const r = VERIFY_RANK[it.match] ?? 5;
    if (!rank.has(l) || r < rank.get(l)!) rank.set(l, r);
  }
  const links = [...rank.keys()].sort((a, b) => rank.get(a)! - rank.get(b)!);
  const orders = await ouikOrders(links);
  let removed = 0;
  const kept = items.filter((it) => {
    const o = orders.get(cleanOuik(it.ouikLink) ?? "");
    if (!o) return true;
    if (o.cancelled) { removed++; return false; }
    it.order = o;
    if (o.start) {
      it.dates = Array.from({ length: o.days ?? 1 }, (_, i) => addDays(o.start!, i));
      it.match = matchLevel(it.dates, date, days);
      // un pass Ouik vaut pour un jour de début ET une durée précis : sinon il n'est pas utilisable pour cette sortie
      if (it.match === "exacte" && (o.start !== date || (o.days ?? 1) !== days)) it.match = "durée différente";
    }
    return true;
  });
  return { kept, removed };
}

// ---------- groupes Ouik à rejoindre → options d'achat ----------
function joinOptions(items: Item[], days: number) {
  const out: any[] = [];
  const seen = new Set<string>();
  for (const l of items) {
    if (!l.ouikLink || l.match !== "exacte" || /\bcomplet\b/i.test(l.snippet)) continue;
    if (l.order?.days && l.order.days !== days) continue; // pass d'une autre durée
    const key = cleanOuik(l.ouikLink)!;
    if (seen.has(key)) continue;
    const o = l.order;
    if (!o) continue; // jamais de prix pour un groupe qui n'a pas pu être vérifié sur Ouik
    // sur Ouik, « price » est le prix par participant pour tout le pass (1 à 5 jours) ; ailleurs, un prix par jour
    const pr = o?.price ? o.price / (o.days ?? 1) : priceIn(l.snippet);
    if (pr == null) continue;
    const places = o?.members != null ? String(Math.max(0, 8 - o.members)) : l.snippet.match(/(\d+)\s*places? disponibles?/i)?.[1];
    const captain = o?.captain ?? l.snippet.match(/Capitaine\s+(.+?)\s+Places/i)?.[1];
    seen.add(key);
    out.push({
      kind: "join", places: places ? +places : null, captain: captain ?? null, listed: pr, verified: !!o, due: o?.due ?? null,
      label: `Rejoindre le groupe Ouik${captain ? ` de ${captain}` : ""}${places ? ` (${places} place${+places > 1 ? "s" : ""})` : ""}`,
      total: +(pr * days).toFixed(2), perDay: pr, url: l.ouikLink,
      note: `Trouvé : ${l.source}${o ? ", vérifié sur Ouik" : ""}. Le prix baisse encore si d'autres rejoignent le groupe.`,
    });
  }
  return out;
}

// ---------- surveillance de groupes + notifications ----------
let vapidReady = false;
async function setupPush() {
  if (vapidReady) return;
  const { data } = await db.from("app_config").select("key, value").in("key", ["vapid_public", "vapid_private"]);
  const v = Object.fromEntries((data ?? []).map((r: any) => [r.key, r.value]));
  webpush.setVapidDetails("https://ebarraud.github.io/OuikFinder/", v.vapid_public, v.vapid_private);
  vapidReady = true;
}
async function push(w: any, title: string, body: string, url: string) {
  await setupPush();
  try {
    await webpush.sendNotification(w.sub, JSON.stringify({ title, body, url }), { TTL: 24 * 3600, urgency: "high" });
    return true;
  } catch (e: any) {
    if (e?.statusCode === 404 || e?.statusCode === 410) await db.from("watches").update({ active: false }).eq("endpoint", w.endpoint);
    console.error("push", e?.statusCode, e?.body ?? e?.message);
    return false;
  }
}
async function sha256hex(t: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
const eur = (n: number) => n.toFixed(2).replace(".", ",") + " €";
const frDay = (d: string) => new Date(d + "T12:00:00Z").toLocaleDateString("fr-FR", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });

/** Prix par personne pour le séjour selon la taille du groupe, et prix de référence (Holiski / public). */
async function watchPrices(date: string, days: number, holiskiPass: boolean) {
  const p = await ouikPrices(date, Math.min(days, 5), 4, days);
  const k = days / Math.min(days, 5);
  const size = (n: number) => { const g = p.groupSizes.find((x) => x.persons === n); return g?.total != null ? +(g.total * k).toFixed(2) : null; };
  const stay = Array.from({ length: days }, (_, i) => addDays(date, i));
  const hol = stay.map(holiskiDay);
  const holTotal = hol.every((x) => x != null) ? hol.reduce((s, x) => s + x!, 0) + (holiskiPass ? 0 : 29) : null;
  const pub = p.publicDay * days;
  const ref = holTotal != null && holTotal < pub ? { total: holTotal, label: "Holiski" } : { total: pub, label: "le prix public" };
  return { size, ref };
}

async function watchReport(date: string, items: any[]) {
  const { data: ws } = await db.from("watches").select("*").eq("ski_date", date).eq("active", true);
  const paris = new Date().toLocaleString("sv-SE", { timeZone: "Europe/Paris" });
  const today = paris.slice(0, 10), hour = +paris.slice(11, 13);
  let sent = 0;
  for (const w of ws ?? []) {
    const st = { ...(w.state ?? {}) };
    const { size, ref } = await watchPrices(date, w.days, w.holiski_pass);
    const who = w.captain ? `le groupe de ${w.captain}` : "le groupe";
    const Who = who[0].toUpperCase() + who.slice(1);
    const msgs: [string, string][] = [];
    const o = await ouikOrder(w.ouik_link);
    let g: any = items.find((x) => cleanOuik(x.ouikLink) === w.ouik_link);
    if (o?.cancelled) {
      if (!st.cancelled) msgs.push([`${Who} a été annulé`, `L'organisateur a annulé ce groupe sur Ouik. Pour le ${frDay(date)}, ${ref.label} reste à ${eur(ref.total)}.`]);
      st.cancelled = true;
      g = null; st.seen = false; // pas de message « a disparu » en plus
    } else if (o?.members != null) {
      g = { text: `${Math.max(0, 8 - o.members)} places disponibles` }; // état réel, prioritaire sur Ouikalendar
    }
    if (st.cancelled) {
      // rien de plus à surveiller
    } else if (!g) {
      if (st.seen && !st.gone) msgs.push([`${Who} a disparu`, `Il n'est plus sur Ouikalendar (complet ou supprimé). Pour le ${frDay(date)}, ${ref.label} reste à ${eur(ref.total)}.`]);
      st.gone = true;
    } else {
      st.seen = true; st.gone = false;
      const places = +(String(g.text).match(/(\d+)\s*places? disponibles?/i)?.[1] ?? NaN);
      const members = Number.isNaN(places) ? null : 8 - places;
      if (!Number.isNaN(places) && places < w.skiers) {
        if (!st.full) msgs.push([`${Who} est presque complet`, `Il ne reste que ${places} place(s), il en faut ${w.skiers}.`]);
        st.full = true;
      } else if (members != null) {
        const formed = members + w.skiers >= 4; // Ouik demande au moins 4 personnes
        const now = size(Math.min(8, Math.max(4, members + w.skiers)));
        if (formed && now != null && now < ref.total && !st.cheaper) {
          msgs.push([`${Who} passe sous ${ref.label} !`, `${members} inscrit(s) : ${eur(now)} par personne au lieu de ${eur(ref.total)}. Rejoins-le avant la veille 22h59.`]);
          st.cheaper = true;
        } else if (st.members != null && members > st.members && now != null && !(formed && now < ref.total)) {
          let need = null;
          for (let n = 4; n <= 8; n++) { const v = size(n); if (v != null && v < ref.total) { need = n; break; } }
          msgs.push([`${Who} grossit : ${members} inscrit(s)`, `${eur(now)} pour toi s'il en reste là (${ref.label} : ${eur(ref.total)}).` + (need ? ` Il passe devant à ${need} personnes.` : "")]);
        }
        st.members = members; st.now = now;
      }
    }
    if (today === addDays(date, -1) && hour >= 18 && !st.eve) {
      st.eve = true;
      msgs.push(st.cheaper && !st.gone && !st.full
        ? [`Dernier jour pour rejoindre ${who}`, `${eur(st.now ?? 0)} au lieu de ${eur(ref.total)} (${ref.label}). Commande avant 22h59.`]
        : [`Demain : pars sur ${ref.label}`, `${Who} n'a pas assez grossi${st.now ? ` (${eur(st.now)} pour toi)` : ""} : ${ref.label} à ${eur(ref.total)} reste le moins cher.`]);
    }
    for (const [t, b] of msgs) if (await push(w, t, b, w.ouik_link)) sent++;
    await db.from("watches").update({ state: st, active: today < date && !st.cancelled }).eq("id", w.id);
  }
  return { watches: ws?.length ?? 0, sent };
}

// ---------- routeur ----------
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const url = new URL(req.url);
  const path = url.pathname.replace(/^.*\/search/, "") || "/";

  try {
    if (req.method === "POST" && path === "/share") {
      const device = deviceOf(req);
      if (!device) return json({ error: "appareil non reconnu : recharge l'appli" }, 400);
      const body = await req.json();
      const raw = String(body.url ?? "") + " " + String(body.text ?? "");
      const link = cleanOuik(raw.match(/https?:\/\/(?:www\.)?ouik-serrechevalier\.ski\/+group\/[A-Za-z0-9_-]+/i)?.[0] ?? raw.match(ANY_OUIK_RE)?.[0]);
      if (!link) return json({ error: "aucun lien Ouik trouvé" }, 400);
      const note = String(body.note ?? body.text ?? "").replace(link, "").trim().slice(0, 500) || null;
      const skiDate = /^\d{4}-\d{2}-\d{2}$/.test(body.date ?? "") ? body.date : findDates(raw)[0] ?? null;
      if (body.check) return json({ ok: true, link, skiDate }); // simple vérification (page de partage)
      if (!skiDate) return json({ error: "indique la date de ski du groupe" }, 400);
      const { error } = await db.from("shared_links").upsert(
        { ouik_url: link, ski_date: skiDate, note, owner: device, public: !!body.public },
        { onConflict: "owner,ouik_url" },
      );
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true, link, skiDate, public: !!body.public });
    }
    if (req.method === "POST" && path === "/visit") {
      // Compteur d'utilisation : un appareil = une ligne. L'identifiant de l'appli n'est pas gardé, seulement son empreinte.
      const device = deviceOf(req);
      if (!device) return json({ error: "appareil non reconnu" }, 400);
      const b = await req.json().catch(() => ({}));
      const id = (await sha256hex("visite:" + device)).slice(0, 20);
      if (b.forget) {
        const { error } = await db.from("devices").delete().eq("id", id);
        return error ? json({ error: error.message }, 500) : json({ ok: true });
      }
      const ua = req.headers.get("user-agent") ?? "";
      const platform = /iPhone|iPad/i.test(ua) ? "iPhone" : /Android/i.test(ua) ? "Android" : "Ordinateur";
      const name = typeof b.name === "string" ? b.name.replace(/\s+/g, " ").trim().slice(0, 30) : null; // null = inchangé, "" = effacé
      const { error } = await db.rpc("track_visit", { p_id: id, p_platform: platform, p_search: !!b.search, p_name: name });
      return error ? json({ error: error.message }, 500) : json({ ok: true });
    }
    if (req.method === "POST" && path === "/unshare") {
      const device = deviceOf(req);
      const body = await req.json();
      if (!device) return json({ error: "appareil non reconnu" }, 400);
      await db.from("shared_links").delete().eq("owner", device).eq("ouik_url", cleanOuik(body.url) ?? "");
      return json({ ok: true });
    }

    if (req.method === "POST" && path === "/watch") {
      const b = await req.json();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(b.date ?? "") || !b.sub?.endpoint || !/ouik-serrechevalier\.ski\/+group\//.test(String(b.ouikLink ?? ""))) return json({ error: "demande incomplète" }, 400);
      const row = {
        ski_date: b.date, days: Math.min(6, Math.max(1, +b.days || 1)), skiers: Math.min(8, Math.max(1, +b.skiers || 1)),
        holiski_pass: !!b.holiskiPass, ouik_link: cleanOuik(b.ouikLink)!, captain: b.captain ? String(b.captain).slice(0, 60) : null,
        sub: b.sub, endpoint: b.sub.endpoint, active: true, state: {},
      };
      const { data, error } = await db.from("watches").upsert(row, { onConflict: "endpoint,ouik_link" }).select("id").single();
      if (error) return json({ error: error.message }, 500);
      const { ref } = await watchPrices(row.ski_date, row.days, row.holiski_pass);
      const ok = await push(row, "Surveillance activée", `${row.captain ? `Groupe de ${row.captain}` : "Groupe"} du ${frDay(row.ski_date)} : je te préviens s'il passe sous ${ref.label} (${eur(ref.total)}), et la veille au soir.`, row.ouik_link);
      return json({ ok: true, id: data.id, pushed: ok });
    }
    if (req.method === "POST" && path === "/unwatch") {
      const b = await req.json();
      await db.from("watches").update({ active: false }).eq("endpoint", String(b.endpoint ?? "")).eq("ouik_link", cleanOuik(b.ouikLink) ?? "");
      return json({ ok: true });
    }
    // Contrôle des crédits pour la tâche planifiée. Aucun lancement, même en cas d'erreur.
    if (req.method === "POST" && path === "/fb-credits") {
      const b = await req.json().catch(() => ({}));
      const sec = await config("cron_secret");
      if (!b?.key || b.key !== sec?.value) return json({ error: "clé invalide" }, 403);
      const [accounts, next, vm] = await Promise.all([apifyHealth(), config("fb_next_source"), vmState()]);
      return json({ accounts, vm, next: next?.value ?? "vm" });
    }
    if (req.method === "POST" && path === "/fb-refresh") {
      // appelé par pg_cron (clé cron_secret) ; ?limit= pour un essai plus large
      const b = await req.json().catch(() => ({}));
      const sec = await config("cron_secret");
      if (!b.key || b.key !== sec?.value) return json({ error: "clé invalide" }, 403);
      await fbWatchdog().catch((e) => console.error("surveillance facebook", e));
      // Lectures adaptées à l'activité : les créneaux « repères » (voir isAnchor) ont toujours lieu ;
      // les autres sont sautés si personne n'a cherché depuis 3 h et qu'aucun groupe surveillé ne skie dans les 3 jours.
      if (!b.force) {
        if (!isAnchor(new Date().toLocaleString("sv-SE", { timeZone: "Europe/Paris" }))) {
          const since = new Date(Date.now() - 3 * 3600e3).toISOString();
          const soon = addDays(new Date().toISOString().slice(0, 10), 3);
          const [{ count: searches }, { count: watches }] = await Promise.all([
            db.from("search_log").select("id", { count: "exact", head: true }).gte("at", since),
            db.from("watches").select("id", { count: "exact", head: true }).eq("active", true).lte("ski_date", soon),
          ]);
          if (!searches && !watches) {
            await db.from("app_config").upsert({ key: "fb_skipped", value: new Date().toISOString(), updated_at: new Date().toISOString() });
            return json({ skipped: true, reason: "aucune recherche depuis 3 h" });
          }
        }
      }
      if (b.limit) { // essai plus large, toujours avec Apify
        const done = await fbRefreshLocked("essai", Math.min(30, Math.max(1, +b.limit)));
        background(primeOrders());
        return json(done);
      }
      const done = await fbRead("slot", b.source === "vm" || b.source === "apify" ? b.source : undefined);
      if (done.ran) background(primeOrders());
      return json(done);
    }
    if (req.method === "POST" && path === "/fb-report") {
      // la VM envoie sa lecture du groupe Facebook (même clé que la surveillance)
      const b = await req.json();
      const { data: k } = await db.from("app_config").select("value").eq("key", "fb_key_sha256").single();
      if (!b.key || (await sha256hex(String(b.key))) !== k?.value) return json({ error: "clé invalide" }, 403);
      return json(await fbReport(b));
    }
    if (req.method === "POST" && path === "/admin-alerts") {
      // l'administrateur reçoit les alertes de surveillance (clé de la VM demandée une fois, depuis l'appli)
      const b = await req.json();
      const { data: k } = await db.from("app_config").select("value").eq("key", "fb_key_sha256").single();
      if (!b.key || (await sha256hex(String(b.key))) !== k?.value) return json({ error: "clé invalide" }, 403);
      if (!b.sub?.endpoint) return json({ error: "abonnement manquant" }, 400);
      await setCfg("admin_sub", JSON.stringify(b.sub));
      await setupPush();
      await webpush.sendNotification(b.sub, JSON.stringify({ title: "Alertes SerreCheap activées", body: "Tu seras prévenu si la lecture du groupe Facebook tombe en panne.", url: "https://ebarraud.github.io/OuikFinder/" }), { TTL: 3600 }).catch(() => null);
      return json({ ok: true });
    }
    if (req.method === "GET" && path === "/fb-health") {
      // état de la lecture Facebook (clé de la VM) : 30 dernières lectures, crédit Apify, VM
      const key = url.searchParams.get("key") ?? "";
      const { data: k } = await db.from("app_config").select("value").eq("key", "fb_key_sha256").single();
      if (!key || (await sha256hex(key)) !== k?.value) return json({ error: "clé invalide" }, 403);
      const [reads, vm, apify, alert, next] = await Promise.all([
        db.from("fb_reads").select("*").order("at", { ascending: false }).limit(30), vmState(), apifyHealth(), config("fb_alert"), config("fb_next_source")]);
      return json({ vm, apify: apify.one, apifyAccounts: apify, next: next?.value ?? "vm", alert: alert ? JSON.parse(alert.value) : null, reads: reads.data });
    }
    if (req.method === "POST" && path === "/watch-report") {
      const b = await req.json();
      const { data: k } = await db.from("app_config").select("value").eq("key", "fb_key_sha256").single();
      if (!b.key || (await sha256hex(String(b.key))) !== k?.value) return json({ error: "clé invalide" }, 403);
      return json(await watchReport(String(b.date), Array.isArray(b.items) ? b.items : []));
    }

    if (req.method === "GET" && path === "/month") {
      // Calendrier du mois : prix par jour (public, Holiski, Ouik par taille de groupe) et groupes Ouik ouverts vérifiés.
      // L'appli calcule elle-même le meilleur prix de chaque case selon les réglages (jours, skieurs, abonnement Holiski).
      const m = url.searchParams.get("month") ?? "";
      if (!/^\d{4}-\d{2}$/.test(m)) return json({ error: "mois attendu au format AAAA-MM" }, 400);
      const monthStart = `${m}-01`;
      const next = new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 1)).toISOString().slice(0, 10);
      const monthEnd = addDays(next, -1);
      const tomorrow = addDays(new Date().toISOString().slice(0, 10), 1);
      const from = monthStart < tomorrow ? tomorrow : monthStart;
      const to = addDays(monthEnd, 6);
      const device = deviceOf(req);
      const sizes = [4, 5, 6, 7, 8];
      const [cals, fbRes, sh, okal] = await Promise.all([
        from > to ? Promise.resolve(sizes.map(() => [] as DayPrice[])) : Promise.all(sizes.map((n) => ouikCalendar(from, n).catch(() => [] as DayPrice[]))),
        facebook(monthStart, 1).catch(() => ({ items: [] as Item[], state: null, consulted: null as any })),
        shared(monthStart, 1, device).catch(() => [] as Item[]),
        db.from("okal_groups").select("ouik_link").gte("seen_at", new Date(Date.now() - 7 * 864e5).toISOString()),
      ]);
      const daysOut: Record<string, any> = {};
      for (let d = from; d <= to && d >= monthStart; d = addDays(d, 1)) {
        const ouik: Record<number, number> = {};
        let pub: number | null = null;
        sizes.forEach((n, i) => { const x = cals[i].find((c) => c.date === d); if (x) { ouik[n] = x.price; pub = x.public; } });
        daysOut[d] = { public: pub, holiski: holiskiDay(d), ouik };
      }
      // groupes : liens Ouik de Facebook, des groupes ajoutés (les tiens + publics) et de Ouikalendar
      const cands = new Map<string, { sources: Set<string>; page: string | null; postedAt: string | null; mine: boolean }>();
      const addCand = (link: string | null | undefined, source: string, page: string | null, postedAt: string | null, mine = false) => {
        const l = cleanOuik(link); if (!l || !/\/group\/ord_/.test(l)) return;
        const c = cands.get(l) ?? { sources: new Set<string>(), page: null, postedAt: null, mine: false };
        c.sources.add(source);
        if (page && (!c.postedAt || (postedAt ?? "") > c.postedAt)) { c.page = page; c.postedAt = postedAt; }
        c.mine = c.mine || mine;
        cands.set(l, c);
      };
      for (const it of fbRes.items) addCand(it.ouikLink, "Facebook", it.page, it.postedAt ?? null);
      for (const it of sh) addCand(it.ouikLink, it.mine ? "Ajouté par toi" : "Partagé", null, it.postedAt ?? null, !!it.mine);
      for (const r of okal.data ?? []) addCand(r.ouik_link, "Ouikalendar", "https://www.ouikalendar.fr/", null);
      const links = [...cands.keys()];
      const orders = await ouikOrders(links);
      const groups = links.map((l) => ({ l, o: orders.get(l) }))
        .filter(({ o }) => o && !o.cancelled && o.start && o.start >= monthStart && o.start <= monthEnd)
        .map(({ l, o }) => {
          const c = cands.get(l)!;
          return { link: l, start: o!.start, days: o!.days ?? 1, members: o!.members ?? 0, places: Math.max(0, 8 - (o!.members ?? 0)),
            price: o!.price ?? null, due: o!.due ?? null, captain: o!.captain ?? null, sources: [...c.sources], page: c.page, mine: c.mine };
        })
        .sort((a, b) => a.start!.localeCompare(b.start!) || (a.price ?? 99) - (b.price ?? 99));
      return json({ month: m, monthStart, monthEnd, from, days: daysOut, groups, facebook: fbRes.state, generatedAt: new Date().toISOString() });
    }

    if (req.method === "GET" && path === "/vm") {
      // Ouikalendar seul (lent) : l'appli l'affiche dès qu'il arrive, sans bloquer le reste
      const date = url.searchParams.get("date") ?? "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "date attendue au format AAAA-MM-JJ" }, 400);
      const days = Math.min(6, Math.max(1, +(url.searchParams.get("days") ?? 1)));
      // pendant la lecture Ouikalendar (lente), on relit aussi le groupe Facebook si la dernière lecture a plus de 20 min
      const t0 = new Date().toISOString();
      const [ok, fbRun] = await Promise.all([ouikalendar(date, days, deviceOf(req), req.signal), fbRefreshIfStale().catch(() => ({ ran: false }))]);
      const { kept, removed } = await verifyGroups(ok.items, date, days);
      const links = dedupGroups(kept.filter((it) => it.match !== "autre"));
      const seenRows = kept.filter((it) => it.ouikLink && it.order).map((it) => ({ ouik_link: cleanOuik(it.ouikLink)!, ski_date: it.order!.start ?? null, seen_at: new Date().toISOString() }));
      if (seenRows.length) await db.from("okal_groups").upsert(seenRows, { onConflict: "ouik_link" });
      let fbLinks: Item[] = [], fbState = null;
      if (fbRun.ran) {
        const fbNow = await facebook(date, days);
        fbState = fbNow.state;
        const { data: fresh } = await db.from("fb_posts").select("url").gte("fetched_at", t0);
        const freshUrls = new Set((fresh ?? []).map((r: any) => r.url));
        const v = await verifyGroups(fbNow.items.filter((it) => freshUrls.has(it.page)), date, days);
        fbLinks = dedupGroups(v.kept.filter((it) => it.match !== "autre" && isGroupOffer(it)));
      }
      return json({ status: ok.status + (removed ? ` · ${removed} groupe(s) annulé(s) sur Ouik écarté(s)` : ""), links, options: joinOptions(links, days), removed,
        fbLinks, fbOptions: joinOptions(fbLinks, days), facebook: fbState });
    }

    if (req.method === "GET" && (path === "/" || path === "")) {
      const date = url.searchParams.get("date") ?? "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "date attendue au format AAAA-MM-JJ" }, 400);
      const days = Math.min(6, Math.max(1, +(url.searchParams.get("days") ?? 1)));
      const skiers = Math.min(20, Math.max(1, +(url.searchParams.get("skiers") ?? 4)));
      // trace minimale (date cherchée + heure), pour adapter la fréquence de lecture Facebook ; gardée 30 jours
      db.from("search_log").insert({ ski_date: date }).then(() => db.from("search_log").delete().lt("at", new Date(Date.now() - 30 * 864e5).toISOString()));

      const [prices, skipass, web, okal, share, fb] = await Promise.allSettled([
        ouikPrices(date, Math.min(days, 5), skiers, days),
        skipassForum(date, days),
        braveSearch(date, days),
        url.searchParams.get("vm") === "0" ? Promise.resolve({ status: "en cours (résultat séparé)", items: [] as Item[] }) : ouikalendar(date, days, deviceOf(req), req.signal),
        shared(date, days, deviceOf(req)),
        facebook(date, days),
      ]);
      const val = <T>(p: PromiseSettledResult<T>, d: T) => (p.status === "fulfilled" ? p.value : d);
      const okRes = val(okal, { status: "erreur", items: [] as Item[] });
      const skp = val(skipass, { items: [] as Item[], pages: [] as Consulted[] });
      const wb = val(web, { items: [] as Item[], pages: [] as Consulted[] });
      const fbRes = val(fb, { items: [] as Item[], state: null, consulted: { group: "Groupes à rejoindre", name: "Groupe Facebook « Ouik Serre Chevalier »", url: FB_GROUP, status: "indisponible" } as Consulted });
      const { kept: all, removed } = await verifyGroups([...val(share, []), ...okRes.items, ...fbRes.items, ...skp.items, ...wb.items], date, days);
      const dedup = dedupGroups(all)
        .filter(isGroupOffer)
        .filter((it) => it.match !== "autre")
        .filter((it) => it.match !== "inconnue" || it.ouikLink || it.source === "Ouikalendar")
        .sort((a, b) => (RANK[a.match] - RANK[b.match]) || (+!!b.ouikLink - +!!a.ouikLink));

      // ----- classement des façons d'acheter pour ces dates (prix par personne) -----
      const stay = Array.from({ length: days }, (_, i) => addDays(date, i));
      const p = val(prices, null);
      const options: { kind: string; label: string; total: number; perDay: number; url: string; note?: string }[] = [];
      const add = (kind: string, label: string, total: number, url: string, note?: string) =>
        options.push({ kind, label, total: +total.toFixed(2), perDay: +(total / days).toFixed(2), url, note });
      const pub = p?.publicDay ?? 68;
      add("public", "Prix public (guichet ou e-shop)", pub * days, "https://www.serrechevalier-pass.com/",
        "Tarif public pour ta date, sans condition.");
      if (p?.ok) {
        const mine = p.groupSizes.find((g) => g.persons === p.yourSize);
        if (mine?.perDay != null) {
          add("ouik", `Créer ton groupe Ouik à ${p.yourSize}`, mine.perDay * days, `${OUIK}/organize`,
            skiers < 4 ? `Il faut être au moins 4 : trouve ${4 - skiers} skieur(s) de plus.` : days > 5 ? "Ouik va jusqu'à 5 jours : prends 2 groupes." : undefined);
        }
        const eight = p.groupSizes.find((g) => g.persons === 8);
        if (eight?.perDay != null && p.yourSize < 8) {
          add("ouik8", "Groupe Ouik complet à 8", eight.perDay * days, `${OUIK}/organize`,
            `Si vous complétez le groupe jusqu'à 8 (ou rejoignez un groupe de 8).`);
        }
      }
      const hol = stay.map(holiskiDay);
      if (hol.every((x) => x != null)) {
        add("holiski", "Holiski (ski à la carte)", hol.reduce((s, x) => s + x!, 0), "https://www.holiskiserrechevalier.com/",
          "Prix adulte 18-64 ans, plus l'abonnement Holiski de la saison : 29 € (23 € avec un parrain).");
      }
      options.push(...joinOptions(dedup, days));
      options.sort((a, b) => a.total - b.total);

      // ----- tout ce qui a été consulté pour cette recherche -----
      const nShared = val(share, []).length;
      const consulted: Consulted[] = [
        { group: "Prix", name: "Ouik – calendrier des prix (groupes de 4 à 8)", url: `${OUIK}/organize`,
          status: p?.ok ? "ok" : "indisponible", detail: p?.ok ? "prix en direct pour ta date et ±7 jours" : (p?.error ?? undefined) },
        { group: "Prix", name: "Holiski – grille des prix par jour (vérifiée le 15/12/2026)", url: "https://www.holiskiserrechevalier.com/",
          status: hol.every((x) => x != null) ? "ok" : "hors saison" },
        { group: "Prix", name: "Serre Chevalier – prix public (e-shop officiel)", url: "https://www.serrechevalier-pass.com/",
          status: "ok", detail: `${+pub.toFixed(2)} € la journée adulte` },
        { group: "Groupes à rejoindre", name: "Ouikalendar (lu par ta VM)", url: "https://www.ouikalendar.fr/",
          status: okRes.status, found: okRes.items.length },
        { group: "Groupes à rejoindre", name: "Groupes ajoutés à la main (les tiens et ceux que d'autres ont choisi de partager)", url: "https://ebarraud.github.io/OuikFinder/",
          status: "ok", found: nShared },
        { group: "Groupes à rejoindre", name: "Ouik – vérification de chaque groupe trouvé (annulé ?, inscrits, prix)", url: `${OUIK}/`,
          status: "ok", detail: removed ? `${removed} groupe(s) annulé(s) écarté(s)` : "aucun groupe annulé" },
        fbRes.consulted,
        ...skp.pages,
        ...(Deno.env.get("BRAVE_API_KEY") ? wb.pages : [{ group: "Recherche web", name: "Brave Search", url: "https://brave.com/search/api/", status: "non configuré" }]),
      ];

      return json({
        query: { date, days, skiers },
        options,
        consulted,
        prices: val(prices, null),
        links: dedup.slice(0, 40),
        facebook: fbRes.state,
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
