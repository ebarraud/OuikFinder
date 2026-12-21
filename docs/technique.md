# SerreCheap – documentation technique

État au **29/11/2026**. Dépôt : `ebarraud/OuikFinder` (branche `main` = code, branche `gh-pages` = appli publiée).

Sommaire
1. [Composants et adresses](#1-composants-et-adresses)
2. [Appli web (PWA)](#2-appli-web-pwa)
3. [Relais Supabase](#3-relais-supabase-edge-function-search)
4. [Lecteur Ouikalendar (VM Windows)](#4-lecteur-ouikalendar-vm-windows)
5. [Surveillance et notifications](#5-surveillance-et-notifications)
6. [Base de données](#6-base-de-données)
7. [Sources de données](#7-sources-de-données)
8. [Déployer une modification](#8-déployer-une-modification)
9. [Secrets et clés](#9-secrets-et-clés)
10. [Dépannage](#10-dépannage)
11. [Limites connues](#11-limites-connues)
12. [Historique](#12-historique)

---

## 1. Composants et adresses

| Composant | Où | Adresse / identifiant |
|---|---|---|
| Appli (PWA) | GitHub Pages, branche `gh-pages` | https://ebarraud.github.io/OuikFinder/ |
| Relais | Supabase Edge Function `search` | `https://bjuiovhcxanjivjdcmkt.supabase.co/functions/v1/search` (JWT vérifié : clé anon obligatoire) |
| Base | Supabase, projet « ouik-serre-che » | ref `bjuiovhcxanjivjdcmkt` |
| Lecteur Ouikalendar | VM Windows du bureau | `C:\OuikFinder\vm`, tâche planifiée « OuikFinder » |

---

## 2. Appli web (PWA)

Fichiers dans `web/` (aucune compilation, JavaScript natif).

| Fichier | Rôle |
|---|---|
| `index.html` | Structure : en-tête (🔔 groupes surveillés), pastilles de réglages + panneau, calendrier du mois, fiche du jour en bas d'écran (chargement, carte vedette, « Pour payer encore moins », autres options, groupes à rejoindre, tailles de groupe, sources), bouton + (ajout d'un groupe). Le formulaire de recherche existe toujours mais est caché : le calendrier le pilote. |
| `app.js` | Toute la logique (voir ci-dessous). Chargé avec `?v=N` pour forcer la mise à jour. |
| `style.css` | Styles (thème clair/sombre automatique). Chargé avec `?v=N`. |
| `config.js` | `api` (URL du relais), `anonKey` (clé publique Supabase, rôle anon), `vapidPublic` (clé publique des notifications). |
| `sw.js` | Service worker : cache « réseau d'abord » (nom `serrecheap-vN`), réception des notifications (`push`) et ouverture du lien au clic (`notificationclick`). |
| `share.html` | Cible du menu « Partager » d'Android (`share_target` du manifeste) et du raccourci iPhone : repère le lien Ouik et la date dans le message, puis affiche un petit formulaire (date, note, « montrer aux autres ») avant d'enregistrer. |
| `manifest.webmanifest` | Nom « SerreCheap », icônes, `share_target`. |

### Calendrier (`app.js`, objet `cal`)
- `GET {api}/month?month=AAAA-MM` (une fois par mois affiché, puis en silence après chaque recherche) renvoie, pour chaque jour à partir de demain : prix public, prix Holiski du jour, prix Ouik par personne et par jour pour 4 à 8 personnes ; et la liste des **groupes Ouik ouverts du mois**, vérifiés sur Ouik (début, durée, inscrits, places, prix, date limite, capitaine, sources).
- `cal.cell(jour)` calcule dans l'appli le meilleur prix disponible tout de suite pour les réglages : somme sur le séjour du prix public, de Holiski (+29 € sans abonnement), de ton groupe si skieurs ≥ 4, et de chaque groupe qui commence ce jour, a la même durée, a assez de places et atteint 4 personnes avec toi (prix Ouik à la taille obtenue). Changer un réglage recalcule les cases sans rappeler le serveur.
- Toucher une case : `openDay()` ouvre la fiche (`#sheet`) et lance la recherche du jour (déroulé ci-dessous, inchangé).

### Déroulé d'une recherche (`app.js`)

1. Deux appels lancés en même temps :
   - `GET {api}?date&days&skiers&vm=0` : prix + forums + web, **sans** Ouikalendar (3 à 5 s) → affichage immédiat ;
   - `GET {api}/vm?date&days` : Ouikalendar seul (15 à 60 s) → à l'arrivée, ses `links` et `options` sont fusionnés dans le résultat et tout est réaffiché ; la ligne Ouikalendar de « Sites consultés » prend le statut renvoyé par la VM.
2. `render(j)` recalcule côté appli :
   - **Holiski** : `+29 €` si la case « J'ai déjà l'abonnement Holiski » n'est pas cochée (mémorisée dans `localStorage["serrecheap"]`).
   - **Groupes existants** (`kind: "join"`, champ `places`) : `inscrits = 8 − places`, `prix = taille(min(8, max(4, inscrits + skieurs)))`, `complet = taille(8)`, où `taille(n)` est le total par personne Ouik pour n personnes (`j.prices.groupSizes`, extrapolé si plus de 5 jours).
   - **Disponible tout de suite** : `public`, `holiski`, `ouik` si skieurs ≥ 4, `join` si assez de places **et** inscrits + skieurs ≥ 4. Le moins cher devient la carte vedette.
   - **Pour payer encore moins** :
     1. groupes `join` (assez de places) dont le prix complet est sous la vedette : seuil `need` = plus petite taille dont le prix est sous la vedette, skieurs manquants, jauge 8 cases, boutons « Rejoindre » et « Surveiller » ;
     2. options non disponibles moins chères que la vedette (`ouik` à créer, `ouik8`).
3. En tête de « Groupes à rejoindre », un encadré bleu indique l'état de la lecture Facebook (champ `facebook` de la réponse : dernière lecture, nombre de messages pour la date, lecture sautée faute de recherche, prochaine lecture et si elle est conditionnelle). Il passe en orange si la dernière lecture date de plus de 26 h.
3 bis. Pendant la lecture Ouikalendar : barre jaune fixe sous l'en-tête (« Recherche des groupes Ouik… N s », barre de progression), étiquette « Meilleur prix provisoire » sur la carte du haut, lignes grisées animées dans « Pour payer encore moins » et « Groupes à rejoindre ». À l'arrivée : barre verte « N groupe(s) trouvé(s) » avec bouton « Voir ↓ » (ou grise « aucun groupe », orange en cas d'erreur, masquées après quelques secondes), étiquette « Meilleur prix confirmé », bandeau « Nouveau : groupe de X, −Y € » et effet visuel si un groupe fait baisser le meilleur prix, groupes nouveaux surlignés quelques secondes.
4. Une nouvelle recherche invalide la précédente (`searchId`) pour qu'un résultat Ouikalendar en retard ne s'affiche pas sur la mauvaise date.

### Surveillance côté appli
- « Surveiller » : demande la permission de notification, abonne le navigateur (`pushManager.subscribe` avec `vapidPublic`), puis `POST {api}/watch`. Les groupes surveillés sont gardés dans `localStorage["serrecheap-watch"]` et affichés dans la carte « Groupes surveillés » (boutons Ouvrir / Arrêter → `POST {api}/unwatch`).
- iPhone : `PushManager` n'existe que si l'appli est ouverte depuis l'écran d'accueil ; sinon un message l'explique.

---

## 3. Relais Supabase (Edge Function `search`)

Code : `supabase/functions/search/index.ts` (Deno/TypeScript). Dépendances : `npm:@supabase/supabase-js@2`, `npm:web-push@3.6.7`.

La **v44** de `search` contient directement le [fichier TypeScript](../supabase/functions/search/index.ts). Supabase vérifie le JWT. La version de la fonction est indépendante de celles de la PWA et du lecteur Windows.

### Routes

Toutes les routes demandent les en-têtes `Authorization: Bearer <anonKey>` et `apikey: <anonKey>`. L'appli envoie aussi `x-device` : identifiant anonyme de l'appareil (créé au premier lancement, gardé dans `localStorage["serrecheap-device"]`), qui sert à rattacher les groupes ajoutés à la main.

| Route | Entrée | Sortie |
|---|---|---|
| `GET /search` | `date=AAAA-MM-JJ`, `days` (1-6), `skiers` (1-20), `vm=0` (optionnel : ne pas attendre Ouikalendar) | `{query, options, consulted, prices, links, sources, generatedAt}` |
| `GET /search/month` | `month=AAAA-MM` (+ en-tête `x-device`) | `{month, monthStart, monthEnd, from, days: {AAAA-MM-JJ: {public, holiski, ouik: {4..8}}}, groups: [{link, start, days, members, places, price, due, captain, sources, page, mine}], facebook, generatedAt}` |
| `GET /search/vm` | `date`, `days` | `{status, links, options}` (Ouikalendar seul) |
| `POST /search/share` | en-tête `x-device` ; `{url ou text, date, note?, public?, check?}` | `{ok, link, skiDate, public}` ; enregistre dans `shared_links` au nom de l'appareil (date obligatoire, sinon cherchée dans le texte). `check: true` = repère seulement le lien et la date sans rien enregistrer (page de partage). |
| `POST /search/visit` | en-tête `x-device` ; `{search?, name?, forget?}` | `{ok}` ; compte la visite (et la recherche) du jour pour cet appareil ; `forget` efface l'appareil |
| `POST /search/unshare` | en-tête `x-device` ; `{url}` | `{ok}` ; supprime un groupe ajouté par cet appareil |
| `POST /search/watch` | `{sub, date, days, skiers, holiskiPass, ouikLink, captain}` | `{ok, id, pushed}` ; crée/réactive la surveillance (unique par navigateur + groupe) et envoie « Surveillance activée » |
| `POST /search/unwatch` | `{endpoint, ouikLink}` | `{ok}` ; `active = false` |
| `POST /search/watch-report` | `{key, date, items}` (appelé par la VM ; `key` = clé de la VM, vérifiée par sha256) | `{watches, sent}` |
| `POST /search/fb-refresh` | `{key}` avec `cron_secret` | Déclenche une lecture ou signale un créneau sauté. Peut consommer du crédit. |
| `POST /search/fb-credits` | `{key}` avec `cron_secret` | `{accounts, vm, next}` sans lancer de collecte ni modifier la rotation. |
| `POST /search/fb-report` | Clé de la VM, résultat et publications | Enregistre le résultat de la VM et gère le remplacement en cas d’échec. |
| `GET /search/fb-health` | Paramètre `key` de la VM | État, alerte, 30 dernières lectures et crédits. `apify` décrit le compte 1 pour compatibilité. `apifyAccounts` décrit les deux comptes. |

### Format de `GET /search`

- `options[]` : façons d'acheter, prix **par personne pour tout le séjour** :
  `{kind, label, total, perDay, url, note}` avec `kind` =
  `public` (prix public), `holiski` (sans l'abonnement : l'appli l'ajoute), `ouik` (créer ton groupe à max(4, skieurs)), `ouik8` (groupe complet à 8), `join` (groupe existant : champs en plus `places`, `captain`, `listed` = prix affiché sur Ouikalendar).
  Un `join` n'est créé que si le groupe a un lien Ouik, tombe exactement sur la date, n'est pas « complet » et a un prix lisible.
- `prices` : `{ok, error, publicDay, yourSize, needMore, groupSizes[{persons, perDay, total}], nearby[{date, price}], cheapestNearby, organizeUrl}`.
- `links[]` : groupes à rejoindre `{source, page, ouikLink, snippet, dates, match}` ; `match` ∈ `exacte`, `proche` (≤ 3 jours), `même mois`, `inconnue`. Filtre `isGroupOffer` : on ne garde qu'un lien de groupe Ouik, une fiche Ouikalendar, un lien partagé, ou un message qui propose/cherche vraiment un groupe (mots « places », « rejoindre », « on est 3 », « je cherche »…). Les articles qui parlent seulement de Ouik sont écartés.
- `consulted[]` : toutes les sources interrogées `{group, name, url, status, found?, detail?}`.

### Un groupe = une ligne
Un même groupe Ouik (même lien `ord_…`) peut être posté plusieurs fois sur Facebook ou figurer aussi sur Ouikalendar : `dedupGroups()` n'en garde qu'un (le message le plus récent) et cumule les sources (« Facebook · Ouikalendar »). L'appli applique la même règle quand elle ajoute les résultats arrivés après coup.

### Vérification des groupes sur Ouik
Chaque groupe trouvé (Ouikalendar, ajouté à la main, forums) est vérifié sur l'API publique de Ouik, celle qu'utilise la page du groupe : `GET https://www.ouik-serrechevalier.ski/api/orders/{ord_…}`.
- **404** → le groupe a été annulé par l'organisateur : il est retiré des résultats (même s'il reste affiché sur Ouikalendar).
- `status` différent de `confirmed`, ou `dueDate` dépassée → plus rejoignable : retiré.
- Sinon on utilise l'état réel : `nbPerson` (inscrits), `price` (prix actuel par personne et par jour, en centimes), `start` et `range` (date et durée), `dueDate` (date limite pour rejoindre), prénom + initiale du capitaine. Les noms des autres participants ne sont ni lus ni stockés.
- L'état est gardé dans la table `ouik_orders`, commune à tous les utilisateurs (`ouikOrders()`). Groupe terminé (annulé, date limite ou date de ski passée) : repris de la base, sans appel à Ouik (une annulation est confirmée une seule fois, au moins 6 h après, en arrière-plan). Groupe ouvert : relu en direct si sa dernière lecture a plus de 2 min. Nouveau lien : vérifié pendant les lectures Facebook programmées (`primeOrders()`), sinon à la première recherche (24 lectures en direct au plus, le reste après la réponse).
- Si Ouik ne répond pas : état ouvert lu il y a moins de 30 min conservé, sinon groupe « non vérifié » (sans prix), nouvel essai après 10 min.
- La surveillance utilise aussi cette API : notification « a été annulé » et arrêt de la surveillance si le groupe disparaît de Ouik.

### Détails
- Prix Ouik : un appel par taille (4 à 8) à partir de `date − 7 jours` (ou demain), cache 10 min dans la fonction, seconde tentative si Ouik ne répond pas en 20 s.
- Liens Ouik normalisés par `cleanOuik()` (Ouikalendar écrit parfois `…ski//group/…`).
- Ouikalendar : le relais vérifie que la VM est passée il y a moins de 2 min (`vm_seen`), dépose une ligne dans `vm_jobs`, interroge la table toutes les 1,5 s pendant 2 min max.

---

## 4. Lecteur Ouikalendar (VM Windows)

Fichiers dans `vm/`.

| Fichier | Rôle |
|---|---|
| `install.bat` | Demande les droits administrateur, télécharge la **dernière** version de `install.ps1` via l'API GitHub (pas de cache), la lance. |
| `install.ps1` | Installeur en 8 étapes, affiche sa version (`$Version`, actuelle : **v13b – 19/12/2026**). |
| `ouikalendar_service.py` | Le lecteur (boucle infinie). |
| `facebook_reader.py` | Lit le groupe public sur demande du relais. Le navigateur conserve un profil visiteur dans `vm/fb-profile`. |
| `start.bat` | Lancé par la tâche planifiée : relance le lecteur 30 s après un arrêt, sortie dans `service.log`. |
| `config.env.example` | Modèle de `config.env` (`OUIKFINDER_KEY`, `OUIKFINDER_ANON_KEY`). `config.env` n'est jamais dans le dépôt. |

### Étapes de `install.ps1`
1. Python 3.12 (installé si absent) · 2. téléchargement du dépôt (zip) vers `C:\OuikFinder\vm` + copie de `config.env` · 3. `pip install -r requirements.txt` (Playwright 1.49.1) · 4. `playwright install chromium` · 5. suppression de l'ancien tunnel cloudflared · 6. nettoyage de l'ancien module Facebook · 7. tâche planifiée « OuikFinder » au démarrage (avec le mot de passe Windows) · 8. démarrage et attente de « relais OK » dans `service.log`.
L'installeur arrête d'abord l'ancienne version (tâche, processus Python, cloudflared). En cas d'erreur, il affiche le message et attend Entrée.

### Fonctionnement de `ouikalendar_service.py`
- **Boucle** : toutes les 4 s, `vm_take_job` (RPC Supabase, HTTPS sortant). Chaque appel met aussi à jour `vm_seen`.
- **Signe de vie** : un fil séparé appelle `vm_ping` toutes les 20 s, même pendant une lecture, pour que l'appli n'affiche pas « VM éteinte » à tort.
- **Garde-fou** : si une lecture (demande ou surveillance) dure plus de 240 s, la demande est close avec « VM bloquée, lecteur redémarré » et le lecteur s'arrête ; `start.bat` le relance 30 s plus tard.
- **Lecture d'une date** (`search` → `read_month`) :
  1. Chromium invisible (1400×1000, fr-FR), images et polices bloquées ; `window.open` est remplacé pour **noter** les liens au lieu d'ouvrir un onglet.
  2. Ouvre https://www.ouikalendar.fr/, avance avec « Suivant/Précédent » jusqu'au bon mois (titre « décembre 2026 »).
  3. Repère les groupes : boutons dont le texte n'est pas un simple chiffre, rattachés à leur case `div.group` (jour = premier nombre de la case ; `data-outside-cell="true"` = jour du mois voisin).
  4. Ne garde que les groupes des jours demandés, clique dessus (clic JavaScript direct), attend la fiche (`[role=dialog]` contenant « Capitaine », 6 s max).
  5. Lit la fiche (capitaine, places, date, prix « €35,40 »), puis clique « Rejoindre le groupe sur Ouik » pour récupérer le lien `…/group/ord_…` (aucune page Ouik n'est ouverte, rien n'est envoyé). Le groupe est gardé même si le lien n'est pas trouvé.
  6. Si des fiches n'ont pas pu être lues : **seconde tentative**. Une lecture complète est gardée en mémoire 3 min par jour ; une lecture incomplète ne l'est jamais.
- **Statut renvoyé** (visible dans « Sites consultés ») : `ok v10 : N groupe(s) dans le mois, J sur tes jours, L fiche(s) lue(s), K lien(s)` + éventuellement `– problèmes : …` ; ou `ok (cache)`.
- **Surveillance** : entre 7h et 22h (heure de la VM), toutes les 2 h (et au démarrage), `vm_watch_dates` → pour chaque date surveillée, lecture puis `POST /search/watch-report`.

---

## 5. Surveillance et notifications

- **Protocole** : Web Push standard (VAPID). La clé publique est dans `web/config.js` et `app_config.vapid_public`, la clé privée seulement dans `app_config.vapid_private`. Envoi par `web-push` depuis le relais. Un abonnement expiré (réponse 404/410) désactive ses surveillances.
- **Décision** (`watchReport` dans le relais), pour chaque surveillance active de la date lue :
  - référence = le moins cher entre Holiski (+ 29 € sans abonnement) et le prix public ;
  - groupe absent de la lecture alors qu'il avait été vu → « a disparu » (une fois) ;
  - places < skieurs → « presque complet » (une fois) ;
  - inscrits + skieurs ≥ 4 et prix < référence → « passe sous … ! » (une fois) ;
  - sinon, si le nombre d'inscrits a augmenté → « grossit : N inscrits » (avec le seuil) ;
  - la veille, à partir de 18h (heure de Paris), une seule fois : « Dernier jour pour rejoindre » si le groupe est passé devant, sinon « Demain : pars sur Holiski / le prix public » ;
  - la surveillance s'arrête après la date (`active = false`).
- L'état est stocké dans `watches.state` : `{seen, gone, full, members, now, cheaper, eve}`.
- Au clic sur une notification, le lien du groupe Ouik s'ouvre.

---

## 6. Base de données

Voir [`supabase/schema.sql`](../supabase/schema.sql) (script complet et commenté).

| Table | Rôle |
|---|---|
| `app_config` | Réglages : `fb_key_sha256` (empreinte de la clé VM), `vm_seen`, `vapid_public`, `vapid_private`. |
| `fb_posts` | Publications, dates et liens Ouik issus des lectures Facebook. |
| `fb_reads` | Journal des tentatives de lecture, conservé 60 jours. |
| `shared_links` | Groupes ajoutés à la main, rattachés à l'appareil (`owner`), privés sauf si `public`. Masqués après leur date. |
| `okal_groups` | Groupes vus sur Ouikalendar lors des recherches (lien, date), repris 7 jours dans le calendrier du mois. |
| `ouik_orders` | État des groupes Ouik déjà vérifiés (annulé, inscrits, prix, dates). Effacé 75 jours après la dernière lecture. |
| `devices`, `device_days` | Comptage des appareils : empreinte de l'identifiant anonyme, type d'appareil, prénom facultatif, première et dernière visite ; recherches par jour. Pas d'adresse IP. Effacés 6 mois après la dernière visite ou sur refus. |
| `vm_jobs` | File des lectures Ouikalendar (supprimées au bout d'un jour ; une demande non prise en 2 min est ignorée). |
| `watches` | Groupes surveillés. |

RLS activé partout sans politique : seul le relais (rôle service) lit et écrit. La VM n'accède qu'aux fonctions `vm_take_job`, `vm_finish_job`, `vm_watch_dates` et `vm_take_fb` (SECURITY DEFINER, clé vérifiée par sha256).

---

## 7. Sources de données

| Source | Accès | Remarque |
|---|---|---|
| API Ouik | `GET https://www.ouik-serrechevalier.ski/api/pricing/view/date?date=AAAA-MM-JJ&nbPerson=4..8&dayNumber=1` | Non officielle. Prix par personne et par jour en centimes (`pricing.price`), `currentPrice` = prix public. Pas de CORS (d'où le relais). |
| Holiski | Grille codée dans le relais (`HOLISKI`, relevée le 29/11/2026 sur holiskiserrechevalier.com, vérifiée le 15/12/2026) | À mettre à jour si les tarifs changent. Abonnement 29 € (23 € avec parrain). |
| Ouikalendar | Lu par la VM (navigateur invisible) | Site d'un particulier, aucune API, pas de lien direct vers une date. |
| Forum Skipass | Page des sujets de Serre Chevalier, sujets « ouik / forfait / groupe » (6 max) | Sujets dont le dernier message date d'avant 2026 ignorés. |
| Recherche web | API Brave Search (secret `BRAVE_API_KEY`), 3 requêtes, 8 pages lues max | Facebook exclu. |
| Groupes ajoutés à la main | Table `shared_links` | Partage Android, raccourci iPhone, formulaire « Ajouter un groupe Ouik reçu par message ». Chaque appareil voit les siens + ceux que d'autres ont choisi de montrer à tous. |
| Groupe Facebook public « Ouik Serre Chevalier » | Lecture sans connexion à Facebook par la VM ou Apify. Les sources partagent la liste des publications et évitent les doublons par URL. | Le relais vérifie les liens sur Ouik. Les messages datés sans lien sont accessibles par « Voir le message ». |

### Rotation Facebook et crédits Apify

Le relais v44 prend deux décisions successives. `fb_next_source` indique si la prochaine lecture est prévue sur la VM ou sur Apify. Quand c’est au tour d’Apify, `fb_next_apify` indique le compte à essayer en premier (`1` par défaut, puis `2`). Les deux valeurs sont dans `app_config`. La rotation se poursuit entre deux requêtes.

| Disponibilité | Lectures attendues en fonctionnement normal |
|---|---|
| VM et deux comptes | VM → Apify 1 → VM → Apify 2 |
| VM et un seul compte utilisable | VM → compte disponible → VM |
| VM indisponible | Les comptes utilisables prennent le relais à tour de rôle. |
| Aucun compte utilisable | La VM assure les lectures si elle répond. Sinon, le journal indique `aucune`. |

Le numéro annoncé est une **préférence**. Par exemple, avec `next = "apify"`, `nextAccount = 1` et le compte 1 en pause, le relais vérifie le compte 2 avant de lancer une lecture.

#### Quand le groupe est-il lu ?

- `pg_cron` appelle `fb_refresh_call()` puis `POST /search/fb-refresh`. Les horaires du schéma sont en UTC. En heure d’hiver à Paris, du jeudi au samedi, le relais est sollicité à 7 h 05 et à 13 h 05, puis toutes les heures de 17 h 05 à 22 h 05. Les autres jours, ils tombent à 12 h 05 et 17 h 05.
- Du jeudi au samedi, les créneaux de 7 h, 13 h et 18 h sont systématiques. Les créneaux supplémentaires sont sautés sans recherche depuis trois heures ni surveillance active pour les trois prochains jours. Les deux créneaux des autres jours sont systématiques en hiver.
- Une recherche sur `/search/vm` peut déclencher une lecture si la dernière réussite et la dernière tentative remontent toutes deux à au moins 20 minutes.
- La VM reçoit `fb_vm_request` via `vm_take_fb`, lit les publications récentes et répond sur `/search/fb-report`. Si Facebook demande une connexion, le lecteur v13b réessaie après 20 secondes. En cas d’échec signalé, le relais suspend la VM pour Facebook pendant 55 minutes et tente immédiatement Apify sur un créneau planifié.
- Apify exécute `apify/facebook-groups-scraper`. Une lecture normale demande au plus 30 publications avec `onlyPostsNewerThan`. Le verrou `fb_running` évite deux lancements simultanés. Il peut être repris après quatre minutes.

#### Comment le relais gère-t-il le crédit ?

1. Avant un lancement, le relais interroge `GET /v2/users/me/limits` avec la clé du compte envisagé. Si la clé est absente ou si la vérification échoue, il essaie l’autre compte.
2. Le seuil de mise en pause est `min(maxMonthlyUsageUsd, 5) − 0,30` USD, soit 4,70 USD pour un plafond de 5 USD. Le relais demande une limite de 0,25 USD par lancement. Ces contrôles ne garantissent pas la gratuité.
3. Quand le seuil est atteint ou que le lancement renvoie HTTP 402, le relais mémorise une échéance distincte dans `apify_out` ou `apify_out_2`. Il vérifie de nouveau le crédit au prochain tour après la fin du cycle, ou après une heure si la date manque. Une erreur 401 ou 403 fait essayer l’autre compte sans bloquer le premier pour tout le mois.
4. Si la réponse se perd après le lancement, le relais évite une seconde exécution potentiellement facturable. Les alertes administrateur sont limitées à une par type toutes les 12 heures. Les alertes de crédit sont envoyées par notification. L’encadré de l’appli signale notamment une VM en erreur ou une dernière lecture vieille de plus de 26 heures.

Pour activer les notifications administrateur, utiliser le paramètre `?alertes=<clé de la VM>` à l’ouverture de la PWA sur l’appareil prévu, puis toucher le bouton d’inscription. Cette URL contient un secret. Ne pas la partager ni la conserver dans l’historique.

#### Contrôle sans collecte

Envoyer `POST /search/fb-credits` avec les en-têtes du § 3 et la clé de planification dans le champ JSON `key`, depuis un environnement serveur de confiance. La réponse contient `vm.ok`, `next` et `accounts`. Examiner `accounts.one`, `accounts.two` et `accounts.nextAccount`. Une réponse HTTP 200 ne garantit pas que les deux comptes sont disponibles.

| Valeur | Interprétation |
|---|---|
| `ok: true` | La consultation du budget a réussi. `usage` et `max` sont en USD et `endAt` indique la fin du cycle. |
| `why: "budget"` | Compte en pause ou seuil atteint. La consommation peut être absente pendant la pause. |
| `why: "absent"` | Clé non configurée. C’est normal si un seul compte est prévu. |
| `why: "HTTP 401"` ou `"HTTP 403"` | Vérifier la validité et les droits du jeton concerné. |
| `why: "contrôle impossible"` ou `"budget inconnu"` | L’API est inaccessible ou sa réponse ne permet pas de confirmer le budget. |

#### Journal des lectures

Dans l’éditeur SQL Supabase, cette requête affiche les dernières tentatives sans accéder aux secrets.

```sql
select at at time zone 'Europe/Paris' as heure_paris,
       source, trigger, ok, posts, links, error
from public.fb_reads
order by at desc, id desc
limit 16;
```

Lire du bas vers le haut. Les lignes réussies portent `vm`, `apify1` ou `apify2`. Les anciennes lignes Apify portent `apify`. Un échec du contrôle de crédit peut créer une ligne en erreur avant une réussite sur l’autre compte. Un compte déjà en pause peut être sauté sans ligne supplémentaire. `fb_last` conserve le libellé générique `apify` pour la PWA.

---

## 8. Déployer une modification

### Appli (web/)

À chaque mise à jour fonctionnelle, y compris si seul le relais change, publier la version suivante de la PWA. Vérifier la version affichée, la date de Paris, `version.json`, les références JS/CSS et le cache dans les deux branches. Ajouter une entrée à l’historique. La numérotation Supabase reste indépendante.

**Le plus simple :** `./deploy-web.sh` (version suivante) ou `./deploy-web.sh N "message"`. Le script augmente le numéro de version partout (`VERSION` et `VERSION_DATE` dans `app.js`, `web/version.json`, `?v=N` dans `index.html` et `sw.js`, cache `serrecheap-vN`), commit et push sur `main`, puis publie `web/` sur `gh-pages`. Un push sur `main` seul ne publie **rien**.

Le numéro s'affiche à côté du titre (« v33 ») et en bas du mode d'emploi. À chaque ouverture, l'appli lit `version.json` sur le serveur : si la version publiée est plus récente, un bandeau « Nouvelle version vN disponible · Mettre à jour » apparaît (vide le cache et recharge).

À la main :
1. Modifier `web/…`. Si `app.js` ou `style.css` changent, **augmenter** `?v=N` dans `index.html` et dans `sw.js` (liste `SHELL`), et le nom du cache `serrecheap-vN` dans `sw.js`.
2. Commit sur `main`, puis copier le contenu de `web/` à la racine de la branche `gh-pages` :
   ```bash
   git worktree add /tmp/ghp gh-pages
   cd /tmp/ghp && git rm -rq . && cp -r ../chemin/du/depot/web/. ./
   git add -A && git commit -m "…" && git push origin gh-pages
   cd - && git worktree remove --force /tmp/ghp
   ```
3. GitHub Pages republie en ~1 min (Actions → « pages build and deployment »).

### Relais
1. Versionner le fichier complet `supabase/functions/search/index.ts` sur `main`. Conserver le commit de la version précédente pour un retour arrière.
2. Déployer ce fichier comme point d’entrée `index.ts` de la fonction `search`, avec `verify_jwt = true`. La v44 ne demande ni migration SQL ni publication sur `gh-pages`.
3. Comparer le fichier déployé au fichier du commit. Vérifier les crédits via `POST /search/fb-credits`, puis contrôler la prochaine lecture normale dans `fb_reads`.
4. Pour revenir à un seul compte, retirer le secret `APIFY_TOKEN_2`. Pour rétablir la version précédente du relais, redéployer son fichier complet avec la vérification JWT activée.

### Base
Changements de schéma : migration Supabase, puis reporter la modification dans `supabase/schema.sql`.

### VM
1. Modifier `vm/…`, augmenter `$Version` dans `install.ps1` (et le titre dans `install.bat`), commit et push sur `main`.
2. Sur la VM : double-clic sur `install.bat` (il récupère tout seul la dernière version).

---

## 9. Secrets et clés

| Secret | Où il est | Jamais dans |
|---|---|---|
| Clé de la VM `OUIKFINDER_KEY` | `C:\OuikFinder\vm\config.env` ; empreinte sha256 dans `app_config.fb_key_sha256` | le dépôt |
| Clé anon Supabase | `web/config.js`, `config.env` | — (publique par conception, protégée par RLS) |
| Clé VAPID privée | `app_config.vapid_private` | le dépôt, l'appli |
| Jeton Apify 1 | Valeur de `apify_token` dans `app_config` | le dépôt, la PWA, les journaux |
| Jeton Apify 2 (facultatif) | Supabase → Edge Functions → Secrets → `APIFY_TOKEN_2` | le dépôt, la PWA, la VM |
| Clé de planification | Valeur de `cron_secret` dans `app_config` | le dépôt, la PWA, les URL |
| Clé Brave Search | Secret d'Edge Function `BRAVE_API_KEY` | le dépôt |
| Clé service Supabase | Fournie automatiquement à la fonction (`SUPABASE_SERVICE_ROLE_KEY`) | partout ailleurs |

Pour plusieurs comptes personnels, obtenir l’[autorisation d’Apify (§ 4.3)](https://docs.apify.com/legal/general-terms-and-conditions). Les deux jetons doivent permettre de consulter les limites et de lancer l’acteur. Le relais envoie chaque jeton Apify dans l’en-tête `Authorization`.

Changer la clé de la VM : générer une nouvelle valeur, la mettre dans `config.env` sur la VM, mettre son sha256 dans `app_config.fb_key_sha256`, relancer `install.bat`.
Changer les clés VAPID : `npx web-push generate-vapid-keys`, mettre à jour `app_config` **et** `web/config.js` ; les surveillances existantes devront être refaites.

---

## 10. Dépannage

| Symptôme | Cause probable / vérification |
|---|---|
| « Ouikalendar : VM éteinte ou déconnectée » | La VM n'a pas appelé `vm_take_job` depuis plus de 2 min. Vérifier que la VM tourne, la tâche « OuikFinder », et `service.log`. |
| « VM trop lente (pas de réponse en 2 min) » | Ouikalendar très lent ou VM occupée (lecture de surveillance en cours). Relancer la recherche. |
| `ok v10 : 2 groupe(s) dans le mois, 1 sur tes jours, 0 fiche(s) lue(s) – problèmes : …` | La fiche ne s'ouvre pas : le site a peut-être changé. Le détail est dans le statut et dans `service.log`. |
| `… 0 sur tes jours – problèmes : cases lues : …` | Les groupes ne sont pas rattachés au bon jour : la structure du calendrier a changé (`div.group`, `data-outside-cell`). |
| « relais : erreur 400 … cle invalide » dans `service.log` | `OUIKFINDER_KEY` de `config.env` ne correspond pas à `fb_key_sha256`. |
| « Résultats partiels · Ouikalendar inaccessible » | La VM a reçu `ERR_NAME_NOT_RESOLVED`. Vérifier `Resolve-DnsName www.ouikalendar.fr` sur la VM, puis comparer avec un autre réseau. Les autres sources restent consultables. La prochaine recherche tente à nouveau Ouikalendar. |
| Prix Ouik absents (« la source Ouik n'a pas répondu ») | API Ouik lente ou modifiée. Tester l'URL de l'API dans un navigateur. |
| L'appli ne change pas après une mise à jour | Fermer complètement l'appli et la rouvrir ; vérifier que `?v=N` a bien été augmenté et que `gh-pages` a été republiée. |
| Pas de notification | Permission refusée dans le navigateur ; sur iPhone, appli non ouverte depuis l'écran d'accueil ; VM pas en v10 (pas de relecture). Les erreurs d'envoi sont dans les journaux de la fonction (`push <code>`). |
| « Surveillance impossible : demande incomplète » | Lien de groupe non reconnu ou navigateur sans abonnement push. |

Journaux : `C:\OuikFinder\vm\service.log` (VM) ; Supabase → Edge Functions → `search` → Logs (relais).

---

## 11. Limites connues

- L'API Ouik et Ouikalendar ne sont pas officielles : un changement de leur côté peut casser la lecture.
- La capacité d'un groupe est supposée être 8 places.
- La grille Holiski est figée au 29/11/2026, le tarif parrain (23 €) n'est pas proposé.
- Au-delà de 5 jours, le prix Ouik est extrapolé (Ouik vend jusqu'à 5 jours : il faut 2 groupes).
- Le groupe Facebook est lu par la VM et par Apify, sans compte : si Facebook change sa page ou bloque les visiteurs, la surveillance le signale (encadré Facebook de l'appli, notification à l'administrateur, table `fb_reads`). Les liens mis seulement en commentaire ne sont pas lus.
- La surveillance dépend de la VM : VM éteinte = pas de relecture (le rappel de la veille n'est envoyé que lors d'une relecture entre 18h et 22h).

---

## 12. Historique

| Date | Version | Changement |
|---|---|---|
| 21/12/2026 | appli v41 | Signale les résultats partiels si le lecteur ne résout pas l’adresse d’Ouikalendar. Les groupes des autres sources restent visibles. Relais v44 inchangé. |
| 21/12/2026 | relais Supabase v44 | Rotation de deux comptes Apify, budgets indépendants, contrôle sans collecte par `POST /search/fb-credits` et journal par compte. PWA v40 inchangée. |
| 19/12/2026 | lecteur v13b | Profil de visiteur conservé, nouvel essai après une demande de connexion et pause de 55 minutes. |
| 19/12/2026 | lecteur v13 + relais + appli | Quota gratuit Apify dépassé : le groupe Facebook est lu à tour de rôle par la VM (sans compte) et par Apify tant qu'il reste du crédit. Surveillance (table `fb_reads`, alertes dans l'appli et en notification, route `/search/fb-health`). |
| 15/12/2026 | appli v39 | Aide : bouton vers le site de Ouik pour créer un compte (pas d'adresse directe : fenêtre « Compte » → « J'y vais ! »). |
| 15/12/2026 | appli v38 | Aide : forfaits payés pour d'autres personnes (tous à activer), ancienne carte réutilisée (le forfait présent est effacé, CGV art. 6). |
| 15/12/2026 | appli v37 | Aide : activation du forfait Ouik (e-mail à la fermeture du groupe, SMS le matin du premier jour, QR code ou 23 chiffres, totems). Sources : aide « Activation du forfait » et CGV art. 6 et 7 de Ouik. |
| 15/12/2026 | appli v36 | Aide dans un panneau par-dessus le calendrier ; principe de Ouik et compte obligatoire expliqués (source : aide et CGV de Ouik, lues le 15/12/2026). |
| 15/12/2026 | appli v35 + relais | Annonces de logement du groupe Facebook écartées (`isLodgingAd`). Comptage anonyme des appareils (route `/search/visit`, tables `devices` et `device_days`), prénom facultatif, refus possible. Grille Holiski vérifiée : aucun écart. |
| 15/12/2026 | relais | Ouverture rapide : état des groupes Ouik gardé dans la table `ouik_orders` (commune à tous), seuls les groupes ouverts ou nouveaux sont relus en direct ; plus de limite de 80 liens. |
| 15/12/2026 | relais | Prix public de la fiche du jour et des surveillances : celui des jours de la sortie (avant : celui du premier jour chargé, faux autour d'un changement de tarif, ex. 54,50 € au lieu de 68 € le 19/12). |
| 28/11/2026 | — | Recherche des sources, API de prix Ouik, premières versions OuikFinder. |
| 29/11/2026 | lecteur v6 | VM sans tunnel : file `vm_jobs` interrogée par la VM (le pare-feu bloquait Cloudflare). Facebook abandonné. |
| 29/11/2026 | appli | Nouveau nom **SerreCheap**, nouvelle interface, « Disponible tout de suite » / « Pour payer encore moins », sites consultés. |
| 29/11/2026 | lecteur v7-v9b | Lecture des vrais boutons de groupe, lien Ouik récupéré au clic, prix « €35,40 », seulement les jours demandés, seconde tentative, pas de cache si lecture incomplète, diagnostic dans le statut. |
| 29/11/2026 | appli | Ouikalendar chargé à part (résultats en 3-5 s). |
| 29/11/2026 | appli | Groupes Ouik plus visibles : prix provisoire/confirmé, barre de suivi fixe, emplacements en attente, mise en avant des groupes trouvés. |
| 01/12/2026 | appli + relais | Nouvel écran : calendrier du mois (meilleur prix par jour, groupes ouverts, surveillés), réglages en pastilles, fiche du jour en bas d'écran, 🔔 et bouton +. Route `/search/month`, table `okal_groups`. Prix d'un groupe Ouik multi-jours corrigé (prix Ouik = total du pass). Lecture Facebook à la demande pendant les recherches et sans doublon de paiement. |
| 30/11/2026 | relais | Groupe Facebook public lu sans compte via Apify (pg_cron, plus souvent du jeudi au samedi), publications dans la table `fb_posts`. |
| 30/11/2026 | relais | Chaque groupe est vérifié sur l'API Ouik (`/api/orders/…`) : groupes annulés écartés, nombre réel d'inscrits, prix et date limite ; les groupes ajoutés à la main deviennent comparables et surveillables. |
| 30/11/2026 | lecteur v11b | Surveillance réparée (`vm_watch_dates` : colonne « ski_date » ambiguë, la relecture n'avait jamais tourné), groupes affichés en double par le calendrier lus une seule fois, restes de la version v12 (supervision, collecte Facebook) supprimés à l'installation. |
| 30/11/2026 | lecteur v11 + appli | Signe de vie de la VM et redémarrage automatique si une lecture se bloque. Groupes ajoutés à la main privés par défaut (par appareil), option « montrer aux autres », bouton Retirer, formulaire plus explicite. |
| 29/11/2026 | lecteur v10 | Prix d'un groupe selon son remplissage, seuil face à Holiski / prix public, abonnement Holiski, groupes de moins de 4 traités à part, surveillance avec notifications (relecture toutes les 2 h, rappel la veille). |
