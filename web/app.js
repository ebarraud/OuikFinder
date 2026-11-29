(() => {
  const { api, anonKey } = window.OUIKFINDER;
  const $ = (id) => document.getElementById(id);
  const headers = { Authorization: `Bearer ${anonKey}`, apikey: anonKey };
  const euro = (n) => n == null ? "–" : n.toLocaleString("fr-FR", { style: "currency", currency: "EUR" });
  const frDate = (iso, opts = { weekday: "short", day: "numeric", month: "short" }) =>
    new Date(iso + "T12:00:00").toLocaleDateString("fr-FR", opts);
  const todayIso = () => new Date().toLocaleDateString("sv-SE");
  const addDays = (iso, n) => { const d = new Date(iso + "T12:00:00"); d.setDate(d.getDate() + n); return d.toLocaleDateString("sv-SE"); };
  const safeUrl = (u) => (typeof u === "string" && /^https:\/\//i.test(u) ? u : null);

  // ---------- formulaire ----------
  const saved = (() => { try { return JSON.parse(localStorage.getItem("ouikfinder") || "{}"); } catch { return {}; } })();
  const minDate = (() => { const t = addDays(todayIso(), 1); return t > "2026-12-05" ? t : "2026-12-05"; })();
  $("date").min = minDate;
  $("date").value = saved.date && saved.date >= minDate ? saved.date : minDate;

  document.querySelectorAll("[data-step]").forEach((b) =>
    b.addEventListener("click", () => {
      const v = Math.min(20, Math.max(1, (+$("skiers").value || 1) + +b.dataset.step));
      $("skiers").value = v;
    }),
  );

  function updateDeadline() {
    const d = $("date").value;
    if (!d) return;
    const veille = addDays(d, -1);
    $("deadline").textContent = `Sur Ouik, il faut commander au plus tard la veille (${frDate(veille, { weekday: "long", day: "numeric", month: "long" })}) avant 22h59.`;
  }
  $("date").addEventListener("change", updateDeadline);
  updateDeadline();

  function notice(msg, kind = "info") {
    const n = $("notice");
    if (!msg) { n.hidden = true; return; }
    n.textContent = msg;
    n.className = `notice ${kind}`;
    n.hidden = false;
  }

  // ---------- recherche ----------
  $("search").addEventListener("submit", async (e) => {
    e.preventDefault();
    const date = $("date").value, days = +$("days").value, skiers = +$("skiers").value || 1;
    try { localStorage.setItem("ouikfinder", JSON.stringify({ date, days, skiers })); } catch {}
    $("go").disabled = true;
    $("go").textContent = "Recherche en cours…";
    notice("Je lis les prix Ouik et je fouille les forums… (jusqu'à 1 min 30 quand Ouikalendar est lu)");
    try {
      const r = await fetch(`${api}?date=${date}&days=${days}&skiers=${skiers}`, { headers });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || `Erreur ${r.status}`);
      render(j);
      notice("");
    } catch (err) {
      notice(`La recherche n'a pas abouti : ${err.message}. Vérifie ta connexion et relance.`, "error");
    } finally {
      $("go").disabled = false;
      $("go").textContent = "Chercher";
    }
  });

  function render(j) {
    $("results").hidden = false;
    const { days, skiers, date } = j.query;
    const p = j.prices;

    // classement des options
    const ol = $("options");
    const opts = j.options || [];
    $("bestTitle").textContent = `Le meilleur prix pour le ${frDate(date, { weekday: "long", day: "numeric", month: "long" })}${days > 1 ? ` (${days} jours)` : ""}`;
    ol.replaceChildren(...opts.map((o, i) => {
      const li = document.createElement("li");
      li.className = "opt" + (i === 0 ? " top" : "");
      const head = document.createElement("div"); head.className = "opt-head";
      const lab = document.createElement("span"); lab.className = "opt-label"; lab.textContent = o.label;
      const pr = document.createElement("span"); pr.className = "opt-price"; pr.textContent = euro(o.total);
      head.append(lab, pr);
      li.append(head);
      const sub = document.createElement("div"); sub.className = "opt-sub";
      sub.textContent = (days > 1 ? `${euro(o.perDay)} / jour` : "") + (o.note ? (days > 1 ? " · " : "") + o.note : "");
      if (sub.textContent) li.append(sub);
      const u = safeUrl(o.url);
      if (u) {
        const a = document.createElement("a"); a.href = u; a.target = "_blank"; a.rel = "noopener";
        a.className = "opt-go"; a.textContent = o.kind === "join" ? "Rejoindre" : o.kind === "public" ? "Acheter" : "Y aller";
        li.append(a);
      }
      return li;
    }));

    // prix
    if (p && p.ok) {
      const mine = p.groupSizes.find((g) => g.persons === p.yourSize);
      const per = mine?.perDay;
      $("perDay").textContent = euro(per);
      $("perDayLabel").textContent = `par personne et par jour, groupe de ${p.yourSize}`;
      $("publicPrice").textContent = euro(p.publicDay);
      if (per != null) {
        const save = (p.publicDay - per) * days * skiers;
        $("saving").textContent = `${skiers} skieur${skiers > 1 ? "s" : ""} × ${days} jour${days > 1 ? "s" : ""} : ${euro(per * days * skiers)} au lieu de ${euro(p.publicDay * days * skiers)}, soit ${euro(save)} d'économie.`;
      } else {
        $("saving").textContent = "Pas de prix Ouik pour ces dates (hors saison ou trop proche).";
      }
      const warns = [];
      if (p.needMore) warns.push(`Ouik demande au moins 4 skieurs : il vous en manque ${p.needMore}. Rejoins un groupe ci-dessous ou trouve des partenaires.`);
      if (skiers > 8) warns.push(`Un groupe Ouik compte 8 personnes au maximum : faites ${Math.ceil(skiers / 8)} groupes.`);
      if (days > 5) warns.push(`Ouik va jusqu'à 5 jours : prends 2 groupes (par exemple 3 j + ${days - 3} j).`);
      $("sizeWarn").hidden = !warns.length;
      $("sizeWarn").textContent = warns.join(" ");

      const tb = $("sizes").querySelector("tbody");
      tb.replaceChildren(...p.groupSizes.map((g) => {
        const tr = document.createElement("tr");
        if (g.persons === p.yourSize) tr.className = "mine";
        const pct = g.perDay != null ? Math.round((1 - g.perDay / p.publicDay) * 100) : null;
        [`${g.persons} pers.`, euro(g.perDay) + " / j", pct != null ? `−${pct} %` : ""].forEach((t) => {
          const td = document.createElement("td"); td.textContent = t; tr.appendChild(td);
        });
        return tr;
      }));

      const bars = $("bars");
      const max = Math.max(...p.nearby.map((x) => x.price), 1);
      const min = Math.min(...p.nearby.map((x) => x.price));
      const stay = new Set(Array.from({ length: days }, (_, i) => addDays(date, i)));
      bars.replaceChildren(...p.nearby.map((x) => {
        const col = document.createElement("div");
        col.className = "bar" + (stay.has(x.date) ? " sel" : "") + (x.price === min ? " best" : "");
        col.title = `${frDate(x.date)} : ${euro(x.price)}`;
        const v = document.createElement("span"); v.className = "v"; v.textContent = Math.round(x.price);
        const fill = document.createElement("i"); fill.style.height = `${Math.max(8, (x.price / max) * 100)}%`;
        const l = document.createElement("span"); l.className = "l"; l.textContent = frDate(x.date, { day: "numeric" });
        const w = document.createElement("span"); w.className = "w"; w.textContent = frDate(x.date, { weekday: "narrow" });
        col.append(v, fill, w, l);
        return col;
      }));
      const c = p.cheapestNearby?.[0];
      $("cheapest").textContent = c ? `Le moins cher autour de ta date : ${frDate(c.date, { weekday: "long", day: "numeric", month: "long" })}, ${euro(c.price)} par jour.` : "";
    } else {
      $("perDay").textContent = "–";
      $("saving").textContent = "Les prix Ouik ne répondent pas pour le moment. Ouvre Ouik directement avec le bouton ci-dessous.";
      $("sizes").querySelector("tbody").replaceChildren();
      $("bars").replaceChildren();
      $("cheapest").textContent = "";
    }

    // liens
    const box = $("links");
    const tpl = $("linkTpl");
    const links = j.links || [];
    $("linkCount").textContent = links.length ? `${links.length}` : "";
    if (!links.length) {
      const p0 = document.createElement("p");
      p0.className = "empty";
      p0.textContent = "Aucun groupe trouvé pour ces dates pour l'instant. Relance la recherche dans quelques jours, regarde le groupe Facebook, ou crée ton groupe sur Ouik.";
      box.replaceChildren(p0);
    } else {
      box.replaceChildren(...links.map((l) => {
        const n = tpl.content.firstElementChild.cloneNode(true);
        const badge = n.querySelector(".badge");
        badge.textContent = l.match === "exacte" ? "Ta date" : l.match === "proche" ? "Date proche" : l.match === "même mois" ? "Même mois" : "Date à vérifier";
        badge.dataset.m = l.match;
        n.querySelector(".src").textContent = l.source;
        n.querySelector(".when").textContent = l.dates?.length ? l.dates.slice(0, 3).map((d) => frDate(d)).join(", ") : "";
        n.querySelector(".snippet").textContent = l.snippet;
        const join = n.querySelector(".join"), open = n.querySelector(".open");
        const jl = safeUrl(l.ouikLink), pl = safeUrl(l.page);
        if (jl) join.href = jl; else join.remove();
        if (pl && pl !== jl) open.href = pl; else open.remove();
        return n;
      }));
    }

    const s = j.sources || {};
    const lab = { ok: "ok", "non configuré": "pas encore branché", indisponible: "indisponible" };
    $("sources").textContent = `Sources — Ouik : ${lab[s.ouik] ?? s.ouik} · Skipass : ${lab[s.skipass] ?? s.skipass} · Recherche web : ${lab[s.web] ?? s.web} · Ouikalendar : ${lab[s.ouikalendar] ?? s.ouikalendar}. Mis à jour à ${new Date(j.generatedAt).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}.`;
    $("results").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  // ---------- ajout manuel d'un lien ----------
  async function share(body) {
    const r = await fetch(`${api}/share`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || `Erreur ${r.status}`);
    return j;
  }
  $("addLink").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("addMsg").textContent = "Ajout…";
    try {
      const j = await share({ url: $("addUrl").value, date: $("addDate").value || undefined });
      $("addMsg").textContent = `Lien ajouté${j.skiDate ? ` pour le ${frDate(j.skiDate, { day: "numeric", month: "long" })}` : ""}. Il apparaîtra dans tes prochaines recherches.`;
      $("addUrl").value = "";
    } catch (err) {
      $("addMsg").textContent = `Pas ajouté : ${err.message}`;
    }
  });

  // ---------- retour d'un partage (share.html) ----------
  const qs = new URLSearchParams(location.search);
  if (qs.get("partage") === "ok") notice("Lien Ouik enregistré. Lance une recherche pour le voir avec les autres.", "ok");
  if (qs.get("partage") === "erreur") notice(`Le partage n'a pas été enregistré : ${qs.get("msg") || "aucun lien Ouik trouvé"}.`, "error");

  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
})();
