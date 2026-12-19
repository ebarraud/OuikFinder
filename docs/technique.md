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

**Mode de déploiement** : la fonction déployée sur Supabase ne contient qu'une ligne qui importe ce fichier depuis GitHub **à un commit précis** (voir §8). Le code qui tourne est donc exactement celui du commit indiqué dans la fonction déployée.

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
| `install.ps1` | Installeur en 8 étapes, affiche sa version (`$Version`, actuelle : **v11b – 30/11/2026 09h15**). |
| `ouikalendar_service.py` | Le lecteur (boucle infinie). |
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
| `shared_links` | Groupes ajoutés à la main, rattachés à l'appareil (`owner`), privés sauf si `public`. Masqués après leur date. |
| `okal_groups` | Groupes vus sur Ouikalendar lors des recherches (lien, date), repris 7 jours dans le calendrier du mois. |
| `ouik_orders` | État des groupes Ouik déjà vérifiés (annulé, inscrits, prix, dates). Effacé 75 jours après la dernière lecture. |
| `devices`, `device_days` | Comptage des appareils : empreinte de l'identifiant anonyme, type d'appareil, prénom facultatif, première et dernière visite ; recherches par jour. Pas d'adresse IP. Effacés 6 mois après la dernière visite ou sur refus. |
| `vm_jobs` | File des lectures Ouikalendar (supprimées au bout d'un jour ; une demande non prise en 2 min est ignorée). |
| `watches` | Groupes surveillés. |

RLS activé partout sans politique : seul le relais (rôle service) lit et écrit. La VM n'accède qu'aux fonctions `vm_take_job`, `vm_finish_job`, `vm_watch_dates` (SECURITY DEFINER, clé vérifiée par sha256).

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
| Groupe Facebook « Ouik Serre Chevalier » (public, 12,7 K membres) | Lu **sans compte**, comme un visiteur, **à tour de rôle par la VM du bureau** (gratuit, `vm/facebook_reader.py`, navigateur invisible sans profil) **et par Apify** (`apify/facebook-groups-scraper`, clé `apify_token`) tant qu'il reste du crédit Apify. Planification pg_cron inchangée : jeudi, vendredi, samedi à 7h, 13h, 17h-22h ; les autres jours à 12h et 17h (créneaux non repères sautés sans recherche depuis 3 h ni groupe surveillé dans les 3 jours). `fb_refresh_call()` → `POST /search/fb-refresh` → `fbRead()` choisit la source (`fb_next_source` alterne « vm » / « apify ») : **VM** → demande déposée (`fb_vm_request`), prise par la VM via `vm_take_fb` (avec les publications des 4 derniers jours déjà connues), lecture du fil jusqu'à retomber sur 3 publications connues (30 défilements, 2 min 30 au plus), envoi sur `POST /search/fb-report` (clé de la VM) ; **Apify** → publications parues depuis la plus récente déjà lue (filtre `onlyPostsNewerThan`, 30 au plus). Une publication déjà lue par l'autre source (même lien) n'est pas ajoutée deux fois. Crédit Apify : API `users/me/limits` du compte, arrêt à 0,30 $ de la limite ou dès une erreur de quota, jusqu'à la fin du cycle (`apify_out`). **Lecture à la demande** pendant une recherche (route `/search/vm`) si la dernière lecture et la dernière tentative ont plus de 20 min, même alternance. **Surveillance** : chaque lecture est notée dans `fb_reads` (source, nouvelles publications, erreur). VM bloquée par Facebook ou en erreur → pause de 55 min (nouvel essai au créneau suivant) ; en cas de page de connexion, la VM refait un essai 20 s plus tard avant d'abandonner ; profil de navigateur sans compte gardé dans `vm/fb-profile` ; dans les deux cas Apify lit tout de suite à sa place sur un créneau. Alertes (affichées dans l'encadré Facebook de l'appli et envoyées en notification à l'administrateur, une par type toutes les 12 h) : VM bloquée, VM en erreur, VM éteinte, groupe non lu depuis 26 h, crédit Apify épuisé. Pour recevoir les alertes : ouvrir une fois `https://ebarraud.github.io/OuikFinder/?alertes=<clé de la VM>` et toucher le bouton. État détaillé : `GET /search/fb-health?key=<clé de la VM>`. Coût Apify : ≈ 0,005 à 0,007 $ par nouvelle publication ; en décembre 2026 le groupe publiait ≈ 30 messages par jour (jusqu'à 90 le vendredi), ce qui dépassait les 5 $ gratuits avec Apify seul. | Les liens Ouik trouvés sont vérifiés sur Ouik comme les autres ; les messages datés sans lien (« on est 4 pour le 20 janvier ») apparaissent dans « Groupes à rejoindre » avec « Voir le message ». Lecture sans compte : jugée conforme aux conditions de Meta par la justice américaine (Meta c. Bright Data, 2024). |

---

## 8. Déployer une modification

### Appli (web/)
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
1. Modifier `supabase/functions/search/index.ts`, commit et push sur `main`.
2. Redéployer la fonction `search` (outil Supabase ou CLI) avec **un seul fichier** `index.ts` :
   ```ts
   // SerreCheap – le code du relais est dans le dépôt GitHub (version figée par son identifiant de commit)
   import "https://raw.githubusercontent.com/ebarraud/OuikFinder/<COMMIT>/supabase/functions/search/index.ts";
   ```
   `verify_jwt` = true. Remplacer `<COMMIT>` par l'identifiant complet du commit à mettre en ligne.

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
| Clé Brave Search | Secret d'Edge Function `BRAVE_API_KEY` | le dépôt |
| Clé service Supabase | Fournie automatiquement à la fonction (`SUPABASE_SERVICE_ROLE_KEY`) | partout ailleurs |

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
