(() => {
  const { api, anonKey, vapidPublic } = window.OUIKFINDER;
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  // identifiant anonyme de l'appareil : les groupes ajoutés à la main sont rattachés à lui (privés par défaut)
  const device = (() => {
    try {
      let d = localStorage.getItem("serrecheap-device");
      if (!d) { d = crypto.randomUUID(); localStorage.setItem("serrecheap-device", d); }
      return d;
    } catch { return crypto.randomUUID(); }
  })();
  const headers = { Authorization: `Bearer ${anonKey}`, apikey: anonKey, "x-device": device };
  const euro = (n) => (n == null ? "–" : n.toLocaleString("fr-FR", { style: "currency", currency: "EUR" }));
  const fr = (iso, opts = { weekday: "short", day: "numeric", month: "short" }) =>
    new Date(iso + "T12:00:00").toLocaleDateString("fr-FR", opts);
  const longDate = (iso) => fr(iso, { weekday: "long", day: "numeric", month: "long" });
  const todayIso = () => new Date().toLocaleDateString("sv-SE");
  const addDays = (iso, n) => { const d = new Date(iso + "T12:00:00"); d.setDate(d.getDate() + n); return d.toLocaleDateString("sv-SE"); };
  const safeUrl = (u) => (typeof u === "string" && /^https:\/\//i.test(u) ? u : null);
  const SEASON_START = "2026-12-05", SEASON_END = "2027-04-18";

  // ---------- état du formulaire ----------
  const state = { date: null, days: 1, skiers: 1, holiskiPass: false };
  const minDate = (() => { const t = addDays(todayIso(), 1); return t > SEASON_START ? t : SEASON_START; })();
  $("date").min = minDate;

  function setDate(iso) {
    state.date = iso;
    $("date").value = iso;
    document.querySelectorAll("#quickDates .chip").forEach((c) => c.setAttribute("aria-pressed", String(c.dataset.v === iso)));
    $("deadline").textContent = `À réserver sur Ouik au plus tard le ${longDate(addDays(iso, -1))} avant 22h59.`;
  }
  function setDays(n) {
    state.days = n;
    document.querySelectorAll("#days button").forEach((b) => b.setAttribute("aria-checked", String(+b.dataset.v === n)));
  }
  function setSkiers(n) {
    state.skiers = Math.min(20, Math.max(1, n));
    $("skiersOut").textContent = state.skiers;
  }

  // dates rapides : prochains samedis et dimanches de la saison
  (function quickDates() {
    const box = $("quickDates");
    const picks = [];
    let d = minDate;
    while (picks.length < 6 && d <= SEASON_END) {
      const wd = new Date(d + "T12:00:00").getDay();
      if (wd === 6 || wd === 0) picks.push(d);
      d = addDays(d, 1);
    }
    if (minDate !== picks[0]) picks.unshift(minDate);
    picks.slice(0, 6).forEach((iso, i) => {
      const b = el("button", "chip", i === 0 && iso === minDate && iso === addDays(todayIso(), 1) ? `Demain · ${fr(iso, { day: "numeric", month: "short" })}` : fr(iso));
      b.type = "button";
      b.dataset.v = iso;
      b.addEventListener("click", () => setDate(iso));
      box.appendChild(b);
    });
  })();

  $("date").addEventListener("change", () => setDate($("date").value));
  document.querySelectorAll("#days button").forEach((b) => b.addEventListener("click", () => setDays(+b.dataset.v)));
  document.querySelectorAll("[data-step]").forEach((b) => b.addEventListener("click", () => setSkiers(state.skiers + +b.dataset.step)));

  let saved = {};
  try { saved = JSON.parse(localStorage.getItem("serrecheap") || "{}"); } catch {}
  setDate(saved.date && saved.date >= minDate && saved.date <= SEASON_END ? saved.date : minDate);
  setDays(1);
  setSkiers(1);
  state.holiskiPass = !!saved.holiskiPass;
  $("holiskiPass").checked = state.holiskiPass;
  $("holiskiPass").addEventListener("change", () => {
    state.holiskiPass = $("holiskiPass").checked;
    save();
    if (lastResult) render(lastResult);
  });
  function save() {
    try { localStorage.setItem("serrecheap", JSON.stringify({ date: state.date, holiskiPass: state.holiskiPass })); } catch {}
  }
  let lastResult = null;
  let cal = null; // calendrier du mois (défini plus bas)

  function toast(msg, kind = "warn") {
    const t = $("toast");
    if (!msg) { t.hidden = true; return; }
    t.textContent = msg;
    t.className = `toast ${kind}`;
    t.hidden = false;
  }

  // ---------- chargement ----------
  const STEPS = ["Prix Ouik en direct", "Grille Holiski", "Prix public", "Groupe Facebook « Ouik Serre Chevalier »", "Forum Skipass", "Recherche web (Brave)"];
  let stepTimer = null;
  function startLoading() {
    $("results").hidden = true;
    $("loading").hidden = false;
    const ul = $("checklist");
    ul.replaceChildren(...STEPS.map((s) => el("li", "", s)));
    let i = 0;
    clearInterval(stepTimer);
    stepTimer = setInterval(() => {
      if (i < STEPS.length - 1) ul.children[i++].classList.add("done");
    }, 1600);
    $("sheetBody").scrollTop = 0;
  }
  function stopLoading() {
    clearInterval(stepTimer);
    $("loading").hidden = true;
  }

  // places restantes d'un groupe (état réel Ouik, sinon fiche Ouikalendar) ; null si inconnu
  function placesLeft(l) {
    if (l.order && l.order.members != null) return Math.max(0, 8 - l.order.members);
    const nb = String(l.snippet || "").match(/(\d+)\s*places? disponibles?/i)?.[1];
    return nb != null ? +nb : null;
  }
  // groupe complet pour toi : moins de places libres que de skieurs
  const isFull = (l) => { const p = placesLeft(l); return p != null && p < state.skiers; };
  // groupe utilisable : ta date, et assez de places pour toi
  const joinable = (l) => l.match === "exacte" && !isFull(l);

  // ---------- suivi de la lecture des groupes Ouik ----------
  const ouik = { pending: false, done: false, start: 0, fresh: new Set(), timer: null };
  const secs = () => Math.round((Date.now() - ouik.start) / 1000);
  function ouikTick() {
    if (!ouik.pending) return;
    $("ouikText").textContent = `Recherche des groupes Ouik… ${secs()} s`;
    $("ouikProgress").style.width = `${Math.min(95, (secs() / 60) * 100)}%`;
    $("heroStatus").textContent = `⏳ Meilleur prix provisoire · je cherche encore des groupes Ouik… ${secs()} s`;
  }
  const ouikDnsMessage = "Ouikalendar est inaccessible. Les résultats des autres sources restent disponibles.";
  function ouikBar(mode, n = 0, status = "") {
    const bar = $("ouikBar"), go = $("ouikGo");
    clearInterval(ouik.timer); clearTimeout(ouik.hide);
    bar.className = "ouikbar" + (mode === "pending" ? "" : ` done ${mode}`);
    bar.hidden = mode === "off";
    go.hidden = mode !== "found";
    if (mode === "pending") { ouikTick(); ouik.timer = setInterval(ouikTick, 1000); return; }
    if (mode === "found") $("ouikText").textContent = `${n} groupe${n > 1 ? "s" : ""} Ouik trouvé${n > 1 ? "s" : ""} pour ta date`;
    if (mode === "none") $("ouikText").textContent = "Aucun groupe Ouik pour ta date pour l'instant";
    if (mode === "err") $("ouikText").textContent = status === ouikDnsMessage
      ? ouikDnsMessage : `Groupes Ouik non vérifiés : ${status || "pas de réponse"}`;
    if (mode !== "found") ouik.hide = setTimeout(() => { bar.hidden = true; }, mode === "err" ? 10000 : 6000);
  }
  $("ouikGo").addEventListener("click", () => {
    const t = document.querySelector("#results .fresh") || $("links");
    t.scrollIntoView({ behavior: "smooth", block: "center" });
    setTimeout(() => { $("ouikBar").hidden = true; }, 800);
  });

  // ---------- comptage des appareils (anonyme, refusable dans le mode d'emploi) ----------
  const STAT_KEY = "serrecheap-stat"; // { off, name, seen }
  const stat = (() => { try { return JSON.parse(localStorage.getItem(STAT_KEY) || "{}"); } catch { return {}; } })();
  const saveStat = () => { try { localStorage.setItem(STAT_KEY, JSON.stringify(stat)); } catch {} };
  let lastVisit = 0;
  function visit(body = {}) {
    if (stat.off && !body.forget) return;
    lastVisit = Date.now();
    fetch(`${api}/visit`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => {});
  }

  // ---------- recherche ----------
  let searchId = 0;
  let vmAbort = null;
  async function search() {
    if (!state.date) return;
    save();
    toast("");
    $("go").disabled = true;
    startLoading();
    ouik.pending = false; ouik.done = false; ouikBar("off");
    $("heroNew").hidden = true;
    const q = `date=${state.date}&days=${state.days}&skiers=${state.skiers}`;
    const id = ++searchId;
    visit({ search: true });
    // Ouikalendar (lu par la VM) est lent : on le lance à part et on l'ajoute dès qu'il arrive.
    // La recherche précédente est abandonnée : le relais retire sa demande de la file de la VM.
    vmAbort?.abort();
    vmAbort = new AbortController();
    const vm = fetch(`${api}/vm?${q}`, { headers, signal: vmAbort.signal }).then((r) => r.json()).catch((e) => ({ status: `erreur : ${e.message}`, links: [], options: [] }));
    try {
      const r = await fetch(`${api}?${q}&vm=0`, { headers });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || `erreur ${r.status}`);
      stopLoading();
      ouik.pending = true; ouik.done = false; ouik.start = Date.now(); ouik.fresh = new Set();
      const before = render(j);
      ouikBar("pending");
      const v = await vm;
      if (id !== searchId) return;
      // nouvelles publications Facebook lues pendant la recherche (sans doublon)
      // un même groupe Ouik (même lien) n'apparaît qu'une fois, d'où qu'il vienne
      const key = (l) => l.ouikLink ? l.ouikLink.replace(/\?.*/, "") : (l.page || "") + "|" + l.snippet.slice(0, 40);
      const known = new Set((j.links || []).map(key));
      const fbNew = (v.fbLinks || []).filter((l) => !known.has(key(l)));
      const okNew = (v.links || []).filter((l) => !known.has(key(l)));
      for (const l of v.links || []) {
        const same = (j.links || []).find((x) => key(x) === key(l));
        if (same && !same.source.includes(l.source)) same.source += " · " + l.source;
      }
      const knownOpt = new Set((j.options || []).map((o) => o.url));
      j.links = [...okNew, ...fbNew, ...(j.links || [])];
      j.options = [...(j.options || []), ...[...(v.options || []), ...(v.fbOptions || [])].filter((o) => !knownOpt.has(o.url) && knownOpt.add(o.url))].sort((a, b) => a.total - b.total);
      if (v.facebook) j.facebook = v.facebook;
      const c = (j.consulted || []).find((x) => /Ouikalendar/.test(x.name));
      // Une panne DNS d’Ouikalendar n’invalide pas les résultats Facebook.
      j.ouikDnsError = /ERR_NAME_NOT_RESOLVED/.test(v.status || "");
      if (c) { c.status = j.ouikDnsError ? "Adresse introuvable (DNS)" : v.status || "erreur"; c.found = (v.links || []).length; }
      ouik.pending = false; ouik.done = /^ok/.test(v.status || "");
      // « N groupes trouvés » ne compte que les nouveaux groupes de ta date où il reste de la place pour toi
      const usable = [...okNew, ...fbNew].filter(joinable);
      const n = usable.length;
      ouik.fresh = new Set(usable.map((l) => l.ouikLink).filter(Boolean));
      const after = render(j);
      // un groupe trouvé fait baisser le meilleur prix : on le montre
      if (before && after && after.kind === "join" && after.url !== before.url && after.total < before.total) {
        $("heroNew").textContent = `Nouveau : ${after.captain ? `groupe de ${after.captain}` : "groupe Ouik"}, −${euro(before.total - after.total)}`;
        $("heroNew").hidden = false;
        const h = $("hero"); h.classList.remove("flash"); void h.offsetWidth; h.classList.add("flash");
      }
      ouikBar(!ouik.done ? "err" : n ? "found" : "none", n, j.ouikDnsError ? ouikDnsMessage : v.status);
    } catch (err) {
      stopLoading();
      if (ouik.pending && id === searchId) { ouik.pending = false; ouikBar("err", 0, "erreur d'affichage"); } // le compteur ne tourne plus dans le vide
      toast(`La recherche n'a pas abouti (${err.message}). Vérifie ta connexion et réessaie.`);
    } finally {
      $("go").disabled = false;
      if (id === searchId && cal) cal.refresh(true); // les groupes trouvés apparaissent dans le calendrier
    }
  }
  $("search").addEventListener("submit", (e) => { e.preventDefault(); search(); });

  // ---------- surveillance d'un groupe (notifications) ----------
  const WKEY = "serrecheap-watch";
  const watched = () => { try { return JSON.parse(localStorage.getItem(WKEY) || "[]"); } catch { return []; } };
  const setWatched = (l) => { try { localStorage.setItem(WKEY, JSON.stringify(l)); } catch {} renderWatched(); };
  const b64 = (s) => { const p = "=".repeat((4 - (s.length % 4)) % 4); const r = atob((s + p).replace(/-/g, "+").replace(/_/g, "/")); return Uint8Array.from([...r].map((c) => c.charCodeAt(0))); };
  async function pushSub() {
    if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
      throw new Error("ce navigateur ne gère pas les notifications. Sur iPhone, ajoute d'abord SerreCheap à l'écran d'accueil (Partager → Sur l'écran d'accueil) et ouvre-le depuis l'icône");
    }
    if ((await Notification.requestPermission()) !== "granted") throw new Error("notifications refusées : autorise-les dans les réglages du navigateur");
    const reg = await navigator.serviceWorker.ready;
    return (await reg.pushManager.getSubscription()) || reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(vapidPublic) });
  }
  function watchButton(o, date, days, skiers) {
    const b = el("button", "opt-go");
    b.type = "button";
    const on = () => watched().some((w) => w.url === o.url);
    const paint = () => { b.textContent = on() ? "Surveillé ✓" : "Surveiller"; b.classList.toggle("on", on()); };
    paint();
    b.addEventListener("click", async () => {
      b.disabled = true;
      try {
        if (on()) { await unwatch(o.url); }
        else {
          const sub = await pushSub();
          const r = await fetch(`${api}/watch`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" },
            body: JSON.stringify({ sub: sub.toJSON(), date, days, skiers, holiskiPass: state.holiskiPass, ouikLink: o.url, captain: o.captain }) });
          const jr = await r.json();
          if (!r.ok) throw new Error(jr.error || `erreur ${r.status}`);
          setWatched([...watched().filter((w) => w.url !== o.url), { url: o.url, date, captain: o.captain || null }]);
          toast("Je surveille ce groupe : notification s'il passe devant, et rappel la veille au soir.", "ok");
        }
      } catch (e) { toast(`Surveillance impossible : ${e.message}.`); }
      b.disabled = false;
      paint();
    });
    return b;
  }
  async function unwatch(url) {
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) await fetch(`${api}/unwatch`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ endpoint: sub.endpoint, ouikLink: url }) });
    } catch {}
    setWatched(watched().filter((w) => w.url !== url));
  }
  function renderWatched() {
    const l = watched().filter((w) => w.date >= todayIso());
    $("bellCount").textContent = l.length;
    $("bellCount").hidden = !l.length;
    $("watchHint").textContent = l.length ? "Tu reçois une notification quand le groupe passe devant, et un rappel la veille au soir."
      : "Aucun groupe surveillé. Dans la fiche d'un jour, touche « Surveiller » sur un groupe à faire grossir.";
    if (cal) cal.draw();
    $("watchList").replaceChildren(...l.map((w) => {
      const li = el("li", "opt");
      li.append(el("span", "opt-label", `${w.captain ? `Groupe de ${w.captain}` : "Groupe Ouik"} · ${fr(w.date)}`));
      const side = el("div", "opt-btns");
      const a = el("a", "opt-go", "Ouvrir"); a.href = w.url; a.target = "_blank"; a.rel = "noopener";
      const x = el("button", "opt-go", "Arrêter"); x.type = "button"; x.addEventListener("click", () => unwatch(w.url));
      side.append(a, x);
      li.append(side);
      return li;
    }));
  }
  renderWatched();

  // ---------- affichage ----------
  // état de la lecture du groupe Facebook (dernière lecture, lecture sautée, prochaine lecture)
  function renderFb(f) {
    const box = $("fbState");
    if (!f) { box.hidden = true; return; }
    const ago = (iso) => {
      const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
      return m < 1 ? "à l'instant" : m < 60 ? `il y a ${m} min` : m < 24 * 60 ? `il y a ${Math.round(m / 60)} h` : `il y a ${Math.round(m / 1440)} j`;
    };
    const at = (iso) => {
      const d = new Date(iso), today = new Date().toDateString() === d.toDateString();
      const h = d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }).replace(":", "h");
      return today ? `à ${h}` : `${d.toLocaleDateString("fr-FR", { weekday: "long" })} à ${h}`;
    };
    const parts = [];
    const by = f.source === "vm" ? " par la VM du bureau" : f.source === "apify" ? " par Apify" : "";
    if (f.lastAt) parts.push(`<b>Groupe Facebook lu ${ago(f.lastAt)}</b>${by} (${f.posts ?? 0} nouvelle${f.posts > 1 ? "s" : ""} publication${f.posts > 1 ? "s" : ""})`);
    else parts.push("<b>Groupe Facebook pas encore lu</b>");
    const n = (k, l) => `${k} message${k > 1 ? "s" : ""}${l ? ` (dont ${l} avec un lien Ouik)` : ""}`;
    parts.push(f.forDate ? `${n(f.forDate, f.forDateLinks)} pour ta date` : "aucun message pour ta date");
    if (f.skippedAt) parts.push(`lecture ${at(f.skippedAt)} sautée (personne ne cherchait)`);
    if (f.next) parts.push(`prochaine lecture ${at(f.next.at)}${f.next.always ? "" : " si quelqu'un cherche d'ici là"}`);
    const stale = !f.lastAt || Date.now() - Date.parse(f.lastAt) > 26 * 3600e3;
    const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
    box.className = "fbstate" + (stale || f.alert ? " warn" : "");
    box.innerHTML = `<span>📘</span><span>${parts.join(" · ")}${stale ? " · la lecture semble en panne" : ""}.${f.alert ? `<br>⚠️ ${esc(f.alert)}` : ""}</span>`;
    box.hidden = false;
  }

  function render(j) {
    lastResult = j;
    renderFb(j.facebook);
    const { date, days, skiers } = j.query;
    // prix Ouik par personne pour le séjour selon la taille du groupe (4 à 8)
    const gs = j.prices?.groupSizes || [];
    const k = days / Math.min(days, 5);
    const size = (n) => { const g = gs.find((x) => x.persons === n); return g?.total != null ? +(g.total * k).toFixed(2) : null; };
    const opts = (j.options || []).filter((o) => !(o.kind === "join" && o.verified === false)).map((o) => ({ ...o })); // pas de prix sans vérification sur Ouik
    // groupes déjà vérifiés pour le calendrier : la fiche les reprend, pour ne jamais afficher plus cher que la case du jour
    const clean = (u) => String(u || "").replace(/\?.*/, "");
    for (const g of cal?.data[monthOf(date)]?.groups || []) {
      if (g.start !== date || g.days !== days || opts.some((o) => clean(o.url) === clean(g.link))) continue;
      opts.push({ kind: "join", url: g.link, captain: g.captain, places: g.places, verified: true, due: g.due,
        total: +((g.price || 0)).toFixed(2), perDay: +((g.price || 0) / days).toFixed(2),
        note: `Trouvé : ${(g.sources || []).join(", ") || "Ouik"}, vérifié sur Ouik. Le prix baisse encore si d'autres rejoignent le groupe.` });
    }
    for (const o of opts) {
      if (o.kind === "holiski") {
        if (!state.holiskiPass) {
          o.total = +(o.total + 29).toFixed(2);
          o.label = "Holiski (abonnement compris)";
          o.note = "Prix adulte + abonnement de la saison (29 €, 23 € avec un parrain). Si tu l'as déjà, coche la case en haut.";
        } else {
          o.note = "Prix adulte 18-64 ans, abonnement déjà pris.";
        }
        o.perDay = +(o.total / days).toFixed(2);
      }
      if (o.kind === "join" && o.places != null) {
        // un groupe Ouik compte 8 places ; tu paies le prix final du groupe
        o.members = Math.max(0, 8 - o.places);
        const pl = (n, w) => `${n} ${w}${n > 1 ? "s" : ""}`;
        o.label = `Rejoindre le groupe Ouik${o.captain ? ` de ${o.captain}` : ""}\nDéjà ${pl(o.members, "inscrit")}, il reste ${pl(o.places, "place")}`;
        o.fits = o.places >= skiers;
        o.under4 = o.members + skiers < 4; // Ouik demande au moins 4 personnes
        const now = size(Math.min(8, Math.max(4, o.members + skiers)));
        if (now != null) { o.total = now; o.perDay = +(now / days).toFixed(2); }
        o.full = size(8);
      }
    }
    const pub = opts.find((o) => o.kind === "public");
    // disponible tout de suite = ce qu'on peut acheter sans chercher d'autres skieurs
    const isReady = (o) => o.kind === "public" || o.kind === "holiski" || (o.kind === "join" && o.fits !== false && !o.under4) || (o.kind === "ouik" && skiers >= 4);
    const ready = opts.filter(isReady).sort((a, b) => a.total - b.total);
    const best = ready[0];
    const actions = opts.filter((o) => !isReady(o) && o.kind !== "join" && best && o.total < best.total).sort((a, b) => a.total - b.total);
    const refName = !best ? "" : best.kind === "holiski" ? "Holiski" : best.kind === "public" ? "le prix public"
      : best.kind === "join" ? (best.captain ? `le groupe de ${best.captain}` : "l'autre groupe") : best.label;
    // groupes existants qui peuvent passer devant s'ils grossissent
    const grow = opts.filter((o) => o.kind === "join" && o.fits !== false && o !== best && o.full != null && best && o.full < best.total);
    for (const o of grow) {
      for (let n = 4; n <= 8; n++) { const v = size(n); if (v != null && v < best.total) { o.need = n; break; } }
      if (o.under4) o.total = size(4);
    }
    $("results").hidden = false;

    // meilleur prix disponible maintenant
    const period = days > 1 ? `du ${fr(date, { day: "numeric", month: "short" })} au ${fr(addDays(date, days - 1), { day: "numeric", month: "short" })}` : `le ${longDate(date)}`;
    const hs = $("heroStatus");
    hs.hidden = !ouik.pending && !ouik.done && !j.ouikDnsError;
    if (j.ouikDnsError) hs.textContent = "Résultats partiels · Ouikalendar inaccessible";
    hs.className = "hero-status" + (ouik.done ? " ok" : "");
    if (ouik.pending) ouikTick(); else if (ouik.done) hs.textContent = "✓ Meilleur prix confirmé · groupes Ouik vérifiés";
    $("heroKicker").textContent = `Disponible tout de suite ${period}${skiers > 1 ? ` · ${skiers} skieurs` : ""}`;
    $("heroPrice").textContent = best ? euro(best.total) : "–";
    $("heroLabel").textContent = best ? best.label : "Aucun prix disponible";
    if (best && pub && best !== pub) {
      const save = pub.total - best.total;
      $("heroSaving").textContent = `${euro(save)} de moins que le prix public (−${Math.round((save / pub.total) * 100)} %)${skiers > 1 ? `, soit ${euro(save * skiers)} pour vous ${skiers}` : ""}`;
      $("heroSaving").hidden = false;
    } else {
      $("heroSaving").hidden = true;
    }
    $("heroNote").textContent = [days > 1 ? `${euro(best?.perDay)} par jour et par personne.` : "", best?.note || ""].filter(Boolean).join(" ");
    const go = $("heroGo");
    const u = safeUrl(best?.url);
    go.hidden = !u;
    if (u) {
      go.href = u;
      go.textContent = best.kind === "join" ? "Rejoindre ce groupe" : best.kind === "holiski" ? "Aller sur Holiski" : best.kind === "public" ? "Acheter sur l'e-shop" : "Créer mon groupe sur Ouik";
    }

    // pour payer encore moins : ce qu'il faut faire
    const need = Math.max(0, 4 - skiers);
    const howTo = (o) => {
      if (o.kind === "ouik") return need ? `Trouve ${need} skieur${need > 1 ? "s" : ""} de plus et crée un groupe Ouik à 4.` : `Crée un groupe Ouik avec tes ${skiers} skieurs.`;
      if (o.kind === "ouik8") return skiers >= 4 ? `Complète ton groupe Ouik jusqu'à 8 personnes (${8 - skiers} de plus), ou rejoins un groupe de 8.` : "Rejoins un groupe Ouik qui sera complet à 8, ou crée-le et partage le lien.";
      return o.note || o.label;
    };
    $("actionsCard").hidden = !actions.length && !grow.length && !ouik.pending;
    const growLis = grow.map((o) => {
      const li = el("li", "opt opt-grow" + (ouik.fresh.has(o.url) ? " fresh" : ""));
      const who = o.captain ? `le groupe de ${o.captain}` : "ce groupe";
      const missing = o.need ? Math.max(1, o.need - o.members - skiers) : null;
      li.append(el("span", "opt-label", `Rejoins ${who} (${o.members} inscrit${o.members > 1 ? "s" : ""}) et attends qu'il grossisse`));
      const side = el("div", "opt-side");
      side.append(el("span", "opt-price good", `→ ${euro(o.full)}`));
      side.append(el("span", "opt-delta", o.under4 ? `à 4 : ${euro(o.total)}` : `aujourd'hui ${euro(o.total)}`));
      const btns = el("div", "opt-btns");
      const ou = safeUrl(o.url);
      if (ou) { const a = el("a", "opt-go", "Rejoindre"); a.href = ou; a.target = "_blank"; a.rel = "noopener"; btns.append(a); }
      btns.append(watchButton(o, date, days, skiers));
      side.append(btns);
      li.append(side);
      li.append(el("span", "opt-note",
        `Passe sous ${refName} (${euro(best.total)}) dès ${o.need} personnes` +
        (missing ? ` : il manque ${missing} skieur${missing > 1 ? "s" : ""} en plus de toi.` : ".") +
        ` ${euro(o.full)} s'il est complet à 8. Tu paies le prix final : rejoindre tôt ne coûte rien de plus si le groupe grossit` +
        (o.under4 ? `, mais Ouik demande au moins 4 personnes pour que le groupe se fasse.` : `, mais s'il n'atteint pas ${o.need} tu paieras ${euro(o.total)}.`)));
      const m = el("div", "meter");
      for (let i = 1; i <= 8; i++) {
        const c = el("i", i <= o.members ? "in" : i <= o.members + skiers ? "you" : "");
        if (i === o.need) c.classList.add("goal");
        m.append(c);
      }
      li.append(m);
      return li;
    });
    $("actions").replaceChildren(...growLis, ...actions.map((o) => {
      const li = el("li", "opt");
      li.append(el("span", "opt-label", howTo(o)));
      const side = el("div", "opt-side");
      side.append(el("span", "opt-price good", euro(o.total)));
      side.append(el("span", "opt-delta good", `−${euro(best.total - o.total)}`));
      const ou = safeUrl(o.url);
      if (ou) { const a = el("a", "opt-go", "Sur Ouik"); a.href = ou; a.target = "_blank"; a.rel = "noopener"; side.append(a); }
      li.append(side);
      li.append(el("span", "opt-note", "Le groupe dispose de 6 jours pour se remplir ; plus il y a de monde, plus le prix baisse pour tous."));
      return li;
    }));

    if (ouik.pending) $("actions").prepend(el("li", "skel", "Groupes Ouik en cours de lecture… un groupe existant peut apparaître ici."));

    // autres options disponibles tout de suite
    const others = ready.slice(1).filter((o) => !grow.includes(o));
    $("othersCard").hidden = !others.length;
    $("options").replaceChildren(...others.map((o) => {
      const li = el("li", "opt");
      li.append(el("span", "opt-label", o.label));
      const side = el("div", "opt-side");
      side.append(el("span", "opt-price", euro(o.total)));
      if (best) side.append(el("span", "opt-delta", `+${euro(o.total - best.total)}`));
      const ou = safeUrl(o.url);
      if (ou) { const a = el("a", "opt-go", o.kind === "public" ? "Acheter" : o.kind === "join" ? "Rejoindre" : "Voir"); a.href = ou; a.target = "_blank"; a.rel = "noopener"; side.append(a); }
      li.append(side);
      if (o.note) li.append(el("span", "opt-note", o.note));
      return li;
    }));

    // groupes à rejoindre
    const links = j.links || [];
    $("linkCount").textContent = links.length;
    const box = $("links");
    if (!links.length && ouik.pending) {
      box.replaceChildren(el("div", "skel", "Groupes Ouik en cours de lecture…"));
    } else if (!links.length) {
      const e = el("div", "empty");
      e.append(el("p", "", j.ouikDnsError
        ? "Aucun groupe trouvé dans les sources disponibles. Ouikalendar n’a pas pu être consulté."
        : "Aucun groupe ouvert trouvé pour ces dates pour l'instant. Les groupes apparaissent souvent quelques jours avant : relance la recherche plus tard, ou lance le tien."));
      const row = el("div", "row");
      const a1 = el("a", "", "Créer mon groupe sur Ouik"); a1.href = "https://www.ouik-serrechevalier.ski/organize"; a1.target = "_blank"; a1.rel = "noopener";
      const a2 = el("a", "", "Voir Ouikalendar"); a2.href = "https://www.ouikalendar.fr/"; a2.target = "_blank"; a2.rel = "noopener";
      const a3 = el("a", "", "Groupe Facebook"); a3.href = "https://www.facebook.com/groups/484792575772143/"; a3.target = "_blank"; a3.rel = "noopener";
      row.append(a1, a2, a3);
      e.append(row);
      box.replaceChildren(e);
    } else {
      const tpl = $("linkTpl");
      const nodes = links.map((l) => {
        const n = tpl.content.firstElementChild.cloneNode(true);
        if (l.ouikLink && ouik.fresh.has(l.ouikLink)) n.classList.add("fresh");
        const full = isFull(l);
        const b = n.querySelector(".badge");
        b.textContent = full ? "Complet" : { exacte: "Ta date", "durée différente": "Autre durée", proche: "Date proche", "même mois": "Même mois" }[l.match] ?? "Date à vérifier";
        b.dataset.m = full ? "complet" : l.match;
        n.querySelector(".from").textContent = l.source;
        n.querySelector(".when").textContent = (l.dates || []).slice(0, 3).map((d) => fr(d)).join(", ");
        // fiche Ouikalendar : « Capitaine X · N places libres · prix » au lieu du texte brut
        const cap = l.snippet.match(/Capitaine\s+(.+?)\s+Places/i)?.[1];
        const nb = l.snippet.match(/(\d+)\s*places? disponibles?/i)?.[1];
        const pr = l.snippet.match(/Prix\s*€?\s*(\d+(?:[.,]\d+)?)/i)?.[1];
        const o = l.order;
        n.querySelector(".snippet").textContent = o && o.members != null
          ? [o.captain ? `Groupe de ${o.captain}` : "Groupe Ouik", `pass ${o.days > 1 ? `${o.days} jours` : "1 jour"}`, `${o.members} inscrit${o.members > 1 ? "s" : ""}, ${Math.max(0, 8 - o.members)} place${8 - o.members > 1 ? "s" : ""} libre${8 - o.members > 1 ? "s" : ""}`,
              o.price ? `${euro(o.price)} aujourd'hui` : null, o.due ? `à rejoindre avant le ${fr(o.due.slice(0, 10), { weekday: "short", day: "numeric", month: "short" })}` : null, "✓ vérifié sur Ouik"].filter(Boolean).join(" · ")
          : cap
          ? [`Groupe de ${cap}`, nb ? `${nb} place${+nb > 1 ? "s" : ""} libre${+nb > 1 ? "s" : ""} (${8 - +nb} inscrit${8 - +nb > 1 ? "s" : ""})` : null, pr ? `${pr.replace(".", ",")} € affiché` : null].filter(Boolean).join(" · ")
          : l.snippet;
        const jl = safeUrl(l.ouikLink), pl = safeUrl(l.page);
        const join = n.querySelector(".join"), open = n.querySelector(".open");
        if (jl && !full) join.href = jl; else join.remove(); // pas de « Rejoindre » sur un groupe complet
        if (pl && pl !== jl) open.href = pl; else open.remove();
        const rm = n.querySelector(".remove");
        if (l.mine) {
          rm.addEventListener("click", async () => {
            rm.disabled = true;
            try {
              await fetch(`${api}/unshare`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ url: l.ouikLink }) });
              n.remove();
              toast("Groupe retiré.", "ok");
            } catch { rm.disabled = false; toast("Impossible de retirer ce groupe pour l'instant."); }
          });
        } else rm.remove();
        return n;
      });
      // un forfait Ouik ne vaut que pour son jour : seuls les groupes de ta date sont affichés,
      // les autres (jours proches, même mois, date inconnue) sont repliés en dessous
      // les groupes complets de ta date sont aussi repliés : on ne peut plus les rejoindre
      const main = nodes.filter((_, i) => joinable(links[i]));
      const fullNodes = nodes.filter((_, i) => links[i].match === "exacte" && isFull(links[i]));
      const other = nodes.filter((_, i) => links[i].match !== "exacte");
      const more = [];
      if (fullNodes.length) {
        const d = el("details", "more");
        d.append(el("summary", "", `${fullNodes.length} groupe${fullNodes.length > 1 ? "s" : ""} complet${fullNodes.length > 1 ? "s" : ""} pour ta date (plus de place pour toi)`));
        d.append(...fullNodes);
        more.push(d);
      }
      if (other.length) {
        const d = el("details", "more");
        d.append(el("summary", "", `${other.length} message${other.length > 1 ? "s" : ""} pour d'autres dates (pas utilisable${other.length > 1 ? "s" : ""} pour ta sortie)`));
        d.append(...other);
        more.push(d);
      }
      if (!main.length && !ouik.pending) main.push(el("p", "hint", j.ouikDnsError
        ? "Aucun groupe trouvé pour ta date dans les sources disponibles."
        : "Aucun groupe Ouik pour ta date pour l'instant."));
      box.replaceChildren(...(ouik.pending ? [el("div", "skel", "Groupes Ouik en cours de lecture…")] : []), ...main, ...more);
      $("linkCount").textContent = main.length;
    }

    // calendrier ±7 jours
    const p = j.prices;
    const bars = $("bars");
    if (p && p.ok && p.nearby?.length) {
      $("calendarCard").hidden = false;
      $("calHint").textContent = `Prix Ouik par jour pour un groupe de ${p.yourSize}. Touche un jour pour relancer la recherche.`;
      const max = Math.max(...p.nearby.map((x) => x.price));
      const min = Math.min(...p.nearby.map((x) => x.price));
      const stay = new Set(Array.from({ length: days }, (_, i) => addDays(date, i)));
      bars.replaceChildren(...p.nearby.map((x) => {
        const b = el("button", "bar" + (stay.has(x.date) ? " sel" : "") + (x.price === min ? " best" : ""));
        b.type = "button";
        b.setAttribute("aria-label", `${longDate(x.date)} : ${euro(x.price)}`);
        const fill = el("i"); fill.style.height = `${Math.max(10, (x.price / max) * 100)}%`;
        b.append(el("span", "v", Math.round(x.price)), fill, el("span", "w", fr(x.date, { weekday: "narrow" })), el("span", "d", fr(x.date, { day: "numeric" })));
        b.addEventListener("click", () => { setDate(x.date); search(); });
        return b;
      }));
      const tb = $("sizes").querySelector("tbody");
      tb.replaceChildren(...p.groupSizes.map((g) => {
        const tr = el("tr", g.persons === p.yourSize ? "mine" : "");
        const pct = g.perDay != null ? Math.round((1 - g.perDay / p.publicDay) * 100) : null;
        [`${g.persons} personnes`, `${euro(g.perDay)} / jour`, pct != null ? `−${pct} %` : ""].forEach((t) => tr.append(el("td", "", t)));
        return tr;
      }));
    } else {
      $("calendarCard").hidden = true;
    }

    // sites consultés
    const cons = j.consulted || [];
    $("srcCount").textContent = cons.length;
    const okCount = cons.filter((c) => c.status === "ok" || String(c.status).startsWith("ok")).length;
    $("srcSummary").textContent = `${cons.length} sources interrogées à ${new Date(j.generatedAt).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}, dont ${okCount} ont répondu.`;
    const groups = [...new Set(cons.map((c) => c.group))];
    $("sources").replaceChildren(...groups.map((g) => {
      const sec = el("div", "src-group");
      sec.append(el("h3", "", g));
      cons.filter((c) => c.group === g).forEach((c) => {
        const row = el("div", "src");
        const ok = c.status === "ok" || String(c.status).startsWith("ok");
        const off = /non configuré|ignoré|hors saison/.test(c.status);
        row.append(el("span", `ic ${ok ? "ok" : off ? "off" : "ko"}`, ok ? "✓" : off ? "–" : "!"));
        const su = safeUrl(c.url);
        if (su) { const a = el("a", "", c.name); a.href = su; a.target = "_blank"; a.rel = "noopener"; row.append(a); } else row.append(el("span", "", c.name));
        const bits = [];
        if (!ok) bits.push(c.status);
        if (c.found != null) {
          const unit = c.group === "Recherche web" ? ["résultat web", "résultats web"]
            : c.group === "Groupes à rejoindre" ? ["groupe pour ta date", "groupes pour ta date"]
            : ["mention de Ouik", "mentions de Ouik"];
          bits.push(c.found === 0 ? (c.group === "Groupes à rejoindre" ? "aucun groupe pour ta date" : `aucun${c.group === "Recherche web" ? " résultat" : "e mention de Ouik"}`) : `${c.found} ${unit[c.found > 1 ? 1 : 0]}`);
        }
        if (c.detail && c.detail !== "résultats web") bits.push(c.detail);
        row.append(el("span", "d", bits.join(" · ")));
        sec.append(row);
      });
      return sec;
    }));

    const ouikSrc = cons.find((c) => c.name.startsWith("Ouik"));
    if (ouikSrc && ouikSrc.status !== "ok") toast("Les prix Ouik n'ont pas répondu cette fois : le classement est incomplet. Relance la recherche dans un instant.");

    // on ne fait défiler qu'au premier affichage (pas quand les groupes Ouik arrivent)
    if (ouik.pending) $("sheetBody").scrollTop = 0;
    return best;
  }

  // ======================================================================
  // ---------- calendrier du mois + fiche du jour ----------
  // ======================================================================
  const monthOf = (iso) => iso.slice(0, 7);
  cal = {
    month: null, data: {}, loading: false,
    // meilleur prix disponible tout de suite pour un jour, selon les réglages
    cell(d) {
      const m = this.data[monthOf(d)];
      if (!m) return null;
      const all = { ...(this.data[monthOf(addDays(d, 7))]?.days || {}), ...m.days };
      const stay = Array.from({ length: state.days }, (_, i) => addDays(d, i));
      const infos = stay.map((x) => all[x]);
      if (infos.some((x) => !x || x.public == null)) return null;
      const sum = (f) => { let t = 0; for (const x of infos) { const v = f(x); if (v == null) return null; t += v; } return +t.toFixed(2); };
      const opts = [{ kind: "public", total: sum((x) => x.public) }];
      const hol = sum((x) => x.holiski);
      if (hol != null) opts.push({ kind: "holiski", total: +(hol + (state.holiskiPass ? 0 : 29)).toFixed(2) });
      // ton propre groupe Ouik (pass de 1 à 5 jours seulement)
      if (state.skiers >= 4 && state.days <= 5) { const o = sum((x) => x.ouik[Math.min(8, state.skiers)]); if (o != null) opts.push({ kind: "ouik", total: o }); }
      const groups = (m.groups || []).filter((g) => g.start === d && g.days === state.days && g.places >= state.skiers);
      for (const g of groups) {
        const n = Math.min(8, g.members + state.skiers);
        if (n < 4) continue;
        const t = sum((x) => x.ouik[n]);
        opts.push({ kind: "join", total: t ?? g.price, g });
      }
      opts.sort((a, b) => a.total - b.total);
      return { best: opts[0], groups: groups.length };
    },
    async load(month, quiet = false) {
      if (!quiet) $("calStatus").textContent = "Chargement des prix du mois…";
      try {
        const r = await fetch(`${api}/month?month=${month}`, { headers });
        const j = await r.json();
        if (!r.ok) throw new Error(j.error || r.status);
        this.data[month] = j;
        const next = monthOf(addDays(j.monthEnd, 1));
        if (!this.data[next] && state.days > 1) this.load(next, true); // séjours à cheval sur deux mois
      } catch (e) {
        if (!quiet) $("calStatus").textContent = `Prix du mois indisponibles (${e.message}).`;
      }
      if (month === this.month) this.draw();
    },
    refresh(quiet) { if (this.month) this.load(this.month, quiet); },
    show(month) {
      this.month = month;
      this.draw();
      if (!this.data[month]) this.load(month);
    },
    draw() {
      const m = this.month;
      if (!m) return;
      const first = `${m}-01`;
      $("calTitle").textContent = new Date(first + "T12:00:00").toLocaleDateString("fr-FR", { month: "long", year: "numeric" });
      $("calPrev").disabled = m <= monthOf(SEASON_START);
      $("calNext").disabled = m >= monthOf(SEASON_END);
      const lead = (new Date(first + "T12:00:00").getDay() + 6) % 7;
      const cells = [];
      const watchedDates = new Set(watched().map((w) => w.date));
      const data = this.data[m];
      const vals = [];
      const n = new Date(+m.slice(0, 4), +m.slice(5, 7), 0).getDate();
      const info = {};
      for (let i = 1; i <= n; i++) {
        const d = `${m}-${String(i).padStart(2, "0")}`;
        info[d] = data && d >= minDate && d <= SEASON_END ? this.cell(d) : null;
        if (info[d]) vals.push(info[d].best.total);
      }
      const min = vals.length ? Math.min(...vals) : 0;
      for (let i = 0; i < lead; i++) cells.push(el("span", "cday empty"));
      for (let i = 1; i <= n; i++) {
        const d = `${m}-${String(i).padStart(2, "0")}`;
        const c = info[d];
        const b = el("button", "cday");
        b.type = "button";
        if (d === state.date && !$("sheet").hidden) b.classList.add("sel");
        if (watchedDates.has(d)) b.classList.add("ring");
        b.append(el("b", "", String(i)));
        if (c) {
          if (c.best.total <= min * 1.08) b.classList.add("lo");
          b.append(el("span", "cprice", `${c.best.total.toLocaleString("fr-FR", { maximumFractionDigits: c.best.total >= 100 ? 0 : 1 })} €`));
          if (c.groups) b.append(el("span", "cdot", `● ${c.groups}`));
          b.setAttribute("aria-label", `${longDate(d)} : ${euro(c.best.total)}${c.groups ? `, ${c.groups} groupe${c.groups > 1 ? "s" : ""} ouvert${c.groups > 1 ? "s" : ""}` : ""}`);
          b.addEventListener("click", () => openDay(d));
        } else {
          b.disabled = true;
          if (!data && d >= minDate && d <= SEASON_END) b.append(el("span", "cprice skel-t", "…"));
        }
        cells.push(b);
      }
      $("calGrid").replaceChildren(...cells);
      if (data) {
        const at = new Date(data.generatedAt).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }).replace(":", "h");
        const all = data.groups || [];
        const ok = all.filter((g) => g.days === state.days && g.places >= state.skiers).length;
        const full = all.filter((g) => g.places === 0).length;
        const other = all.filter((g) => g.places > 0 && g.days !== state.days).length;
        const few = all.filter((g) => g.places > 0 && g.days === state.days && g.places < state.skiers).length;
        const why = [full && `${full} complet${full > 1 ? "s" : ""}`, other && `${other} en pass d'une autre durée`, few && `${few} sans assez de places`].filter(Boolean).join(", ");
        $("calStatus").textContent = `Prix pour ${state.skiers} skieur${state.skiers > 1 ? "s" : ""}, ${state.days} jour${state.days > 1 ? "s" : ""}. ` +
          `${all.length} groupe${all.length > 1 ? "s" : ""} Ouik trouvé${all.length > 1 ? "s" : ""} ce mois, dont ${ok} que tu peux rejoindre (● dans les cases)` + (why ? ` ; les autres : ${why}` : "") + `. Vérifiés à ${at}.`;
      }
    },
  };

  // ---------- réglages en pastilles ----------
  function paintChips() {
    $("chipDays").textContent = `${state.days} jour${state.days > 1 ? "s" : ""}`;
    $("chipSkiers").textContent = `${state.skiers} skieur${state.skiers > 1 ? "s" : ""}`;
    $("chipPass").textContent = `Holiski : ${state.holiskiPass ? "abonné" : "non"}`;
  }
  ["chipDays", "chipSkiers", "chipPass"].forEach((id) => $(id).addEventListener("click", () => {
    $("settingsPanel").hidden = !$("settingsPanel").hidden;
    if (!$("settingsPanel").hidden) $("settingsPanel").scrollIntoView({ behavior: "smooth", block: "nearest" });
  }));
  let settingsDirty = false;
  const onSetting = () => { paintChips(); cal.draw(); settingsDirty = true; };
  document.querySelectorAll("#days button, [data-step]").forEach((b) => b.addEventListener("click", onSetting));
  $("holiskiPass").addEventListener("change", onSetting);
  $("settingsOk").addEventListener("click", () => {
    $("settingsPanel").hidden = true;
    if (settingsDirty && !$("sheet").hidden) search(); // la fiche ouverte suit les nouveaux réglages
    settingsDirty = false;
  });

  // ---------- fiche du jour ----------
  const sheet = $("sheet");
  function openDay(d) {
    setDate(d);
    $("settingsPanel").hidden = true;
    sheet.hidden = false;
    sheet.classList.remove("full");
    document.body.classList.add("sheet-open");
    $("sheetTitle").textContent = longDate(d).replace(/^./, (c) => c.toUpperCase());
    $("sheetSub").textContent = `${state.days} jour${state.days > 1 ? "s" : ""} · ${state.skiers} skieur${state.skiers > 1 ? "s" : ""} · réservation Ouik avant le ${fr(addDays(d, -1), { weekday: "short", day: "numeric" })} 22h59`;
    if (cal.month !== monthOf(d)) cal.show(monthOf(d)); else cal.draw();
    search();
  }
  function closeDay() {
    searchId++; vmAbort?.abort(); // fiche fermée : plus besoin de la lecture Ouikalendar en cours
    sheet.hidden = true;
    document.body.classList.remove("sheet-open");
    ouikBar("off");
    cal.draw();
  }
  $("sheetClose").addEventListener("click", closeDay);
  $("sheetHandle").addEventListener("click", () => sheet.classList.toggle("full"));
  // glisser haut/bas sur la poignée = agrandir/réduire (plus de changement de jour au glissé : trop de changements involontaires)
  let touch = null;
  sheet.addEventListener("touchstart", (e) => { const t = e.touches[0]; touch = { x: t.clientX, y: t.clientY, onHandle: !!e.target.closest(".sheet-handle, .sheet-head") }; }, { passive: true });
  sheet.addEventListener("touchend", (e) => {
    if (!touch) return;
    const t = e.changedTouches[0], dx = t.clientX - touch.x, dy = t.clientY - touch.y;
    if (touch.onHandle && Math.abs(dy) > 40 && Math.abs(dy) > Math.abs(dx)) {
      if (dy < 0) sheet.classList.add("full");
      else if (sheet.classList.contains("full")) sheet.classList.remove("full");
      else closeDay();
    }
    touch = null;
  }, { passive: true });

  $("calPrev").addEventListener("click", () => cal.show(monthOf(addDays(`${cal.month}-01`, -1))));
  $("calNext").addEventListener("click", () => cal.show(monthOf(addDays(`${cal.month}-28`, 7))));

  // ---------- cloche : groupes surveillés ----------
  $("bellBtn").addEventListener("click", () => {
    const c = $("watchCard");
    c.hidden = !c.hidden;
    if (!c.hidden) { closeDay(); c.scrollIntoView({ behavior: "smooth", block: "start" }); }
  });

  // ---------- bouton + : ajouter un groupe reçu par message ----------
  $("fab").addEventListener("click", () => {
    const c = $("addCard");
    closeDay();
    c.hidden = false; c.open = true;
    if (!$("addDate").value && state.date) $("addDate").value = state.date;
    c.scrollIntoView({ behavior: "smooth", block: "start" });
  });

  // ---------- mode d'emploi : bouton ? ; affiché seul au premier lancement ----------
  const HELP_KEY = "serrecheap-help-vu";
  let firstVisit = false;
  try { firstVisit = !localStorage.getItem(HELP_KEY); } catch {}
  function showHelp(on) {
    $("helpCard").hidden = $("helpBack").hidden = !on;
    document.body.classList.toggle("help-open", on);
    if (on) { $("helpBody").scrollTop = 0; $("helpCard").focus({ preventScroll: true }); }
  }
  function closeHelp() {
    try { localStorage.setItem(HELP_KEY, "1"); } catch {}
    showHelp(false);
    if (firstVisit) { firstVisit = false; openDay(state.date); }
  }
  $("helpBtn").addEventListener("click", () => ($("helpCard").hidden ? showHelp(true) : closeHelp()));
  for (const id of ["helpOk", "helpClose", "helpBack"]) $(id).addEventListener("click", closeHelp);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("helpCard").hidden) closeHelp(); });

  // ---------- réglages du comptage ----------
  $("statName").value = stat.name || "";
  $("statOff").checked = !!stat.off;
  $("statName").disabled = !!stat.off;
  $("statName").addEventListener("change", () => {
    stat.name = $("statName").value.trim().slice(0, 30); saveStat();
    visit({ name: stat.name });
  });
  $("statOff").addEventListener("change", () => {
    stat.off = $("statOff").checked; saveStat();
    $("statName").disabled = stat.off;
    visit(stat.off ? { forget: true } : { name: stat.name || "" });
  });
  $("statOk").addEventListener("click", () => { stat.seen = true; saveStat(); $("statBar").hidden = true; });
  if (firstVisit) { stat.seen = true; saveStat(); } // le mode d'emploi, affiché d'office, contient déjà l'information
  $("statBar").hidden = !!stat.seen;
  visit();
  // appli laissée ouverte puis reprise plus tard : nouvelle visite
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && Date.now() - lastVisit > 30 * 60e3) visit(); });

  // ---------- démarrage : mois en cours, fiche du prochain samedi ----------
  paintChips();
  (function start() {
    let d = state.date && state.date >= minDate ? state.date : minDate;
    if (!(saved.date && saved.date >= minDate)) {
      while (new Date(d + "T12:00:00").getDay() !== 6 && d < SEASON_END) d = addDays(d, 1);
    }
    cal.show(monthOf(d));
    if (firstVisit) { setDate(d); showHelp(true); } // au premier lancement : le mode d'emploi d'abord
    else openDay(d);
  })();

  // ---------- ajout manuel d'un lien ----------
  $("addLink").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("addMsg").textContent = "Ajout…";
    try {
      const r = await fetch(`${api}/share`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ url: $("addUrl").value, date: $("addDate").value, note: $("addNote").value, public: $("addPublic").checked }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || `erreur ${r.status}`);
      $("addMsg").textContent = `Groupe ajouté pour le ${longDate(j.skiDate)}${j.public ? ", visible par tous les utilisateurs" : ", visible seulement sur cet appareil"}. Il apparaîtra dans « Groupes à rejoindre ».`;
      $("addUrl").value = ""; $("addNote").value = ""; $("addPublic").checked = false;
    } catch (err) {
      $("addMsg").textContent = `Pas ajouté : ${err.message}`;
    }
  });

  // la date du formulaire d'ajout reprend celle de la recherche
  $("addCard").addEventListener("toggle", () => { if ($("addCard").open && !$("addDate").value && state.date) $("addDate").value = state.date; });

  // ---------- retour d'un partage (share.html) ----------
  const qs = new URLSearchParams(location.search);
  if (qs.get("partage") === "ok") toast("Groupe Ouik ajouté : il apparaît dans la fiche de sa date.", "ok");
  if (qs.get("partage") === "erreur") toast(`Partage non enregistré : ${qs.get("msg") || "aucun lien Ouik trouvé"}.`);

  // ---------- alertes de surveillance (administrateur) ----------
  // Ouvrir l'appli une fois avec ?alertes=<clé de la VM> : un bouton active les notifications de panne de la lecture Facebook.
  // (le bouton est nécessaire : l'iPhone n'autorise la demande de notifications qu'après un geste)
  if (qs.get("alertes")) {
    const key = qs.get("alertes");
    history.replaceState(null, "", location.pathname);
    const b = el("button", "opt-go", "🔔 Activer les alertes de surveillance Facebook");
    b.type = "button";
    b.style.cssText = "position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:50;padding:12px 18px;box-shadow:0 4px 16px rgba(0,0,0,.25)";
    b.addEventListener("click", async () => {
      b.disabled = true;
      try {
        const sub = await pushSub();
        const r = await fetch(`${api}/admin-alerts`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ key, sub: sub.toJSON() }) });
        const jr = await r.json();
        if (!r.ok) throw new Error(jr.error || `erreur ${r.status}`);
        toast("Alertes activées : une notification de test arrive.", "ok");
        b.remove();
      } catch (e) { toast(`Alertes non activées : ${e.message}.`); b.disabled = false; }
    });
    document.body.append(b);
  }

  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});

  // ---------- version ----------
  // Une seule source pour la dernière version publiée : version.json (mis à jour par deploy-web.sh).
  const VERSION = "41", VERSION_DATE = "2026-12-21";
  const vDate = (d) => new Date(d + "T12:00:00Z").toLocaleDateString("fr-FR", { day: "numeric", month: "short", timeZone: "UTC" });
  $("ver").textContent = `v${VERSION}`;
  $("ver").title = `Version ${VERSION} du ${vDate(VERSION_DATE)}`;
  $("appVersion").textContent = `Version ${VERSION} du ${vDate(VERSION_DATE)}`;
  async function checkVersion() {
    try {
      const r = await fetch(`version.json?t=${Date.now()}`, { cache: "no-store" });
      const v = await r.json();
      if (!v.version || String(v.version) === VERSION) { $("updBar").hidden = true; return; }
      $("updText").textContent = `Nouvelle version v${v.version} disponible (tu as la v${VERSION})`;
      $("updBar").hidden = false;
    } catch { /* hors ligne : on réessaiera */ }
  }
  $("updGo").addEventListener("click", async () => {
    $("updGo").disabled = true;
    $("updGo").textContent = "Mise à jour…";
    try {
      const reg = await navigator.serviceWorker?.getRegistration();
      await reg?.update();
      if (window.caches) await Promise.all((await caches.keys()).map((k) => caches.delete(k)));
    } catch {}
    location.reload();
  });
  checkVersion();
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") checkVersion(); });
})();
