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
| `index.html` | Structure : formulaire, chargement, carte vedette, « Pour payer encore moins », autres options, groupes à rejoindre, calendrier ±7 j, tailles de groupe, sites consultés, ajout de lien, groupes surveillés. |
| `app.js` | Toute la logique (voir ci-dessous). Chargé avec `?v=N` pour forcer la mise à jour. |
| `style.css` | Styles (thème clair/sombre automatique). Chargé avec `?v=N`. |
| `config.js` | `api` (URL du relais), `anonKey` (clé publique Supabase, rôle anon), `vapidPublic` (clé publique des notifications). |
| `sw.js` | Service worker : cache « réseau d'abord » (nom `serrecheap-vN`), réception des notifications (`push`) et ouverture du lien au clic (`notificationclick`). |
| `share.html` | Cible du menu « Partager » d'Android (`share_target` du manifeste) et du raccourci iPhone : extrait le lien Ouik et l'envoie à `POST /search/share`. |
| `manifest.webmanifest` | Nom « SerreCheap », icônes, `share_target`. |

### Déroulé d'une recherche (`app.js`)

1. Deux appels lancés en même temps :
   - `GET {api}?date&days&skiers&vm=0` : prix + forums + web + invitations Facebook déjà vérifiées, **sans** Ouikalendar (3 à 5 s) → affichage immédiat ;
   - `GET {api}/vm?date&days` : Ouikalendar seul (15 à 60 s) → à l'arrivée, ses `links` et `options` sont fusionnés dans le résultat et tout est réaffiché ; la ligne Ouikalendar de « Sites consultés » prend le statut renvoyé par la VM. Une invitation identique est fusionnée par identifiant `ord_…` avec priorité aux détails Ouikalendar. Le bouton « Voir le post Facebook » reste disponible.
2. `render(j)` recalcule côté appli :
   - **Holiski** : `+29 €` si la case « J'ai déjà l'abonnement Holiski » n'est pas cochée (mémorisée dans `localStorage["serrecheap"]`).
   - **Groupes existants** (`kind: "join"`, champ `places`) : `inscrits = 8 − places`, `prix = taille(min(8, max(4, inscrits + skieurs)))`, `complet = taille(8)`, où `taille(n)` est le total par personne Ouik pour n personnes (`j.prices.groupSizes`, extrapolé si plus de 5 jours).
   - **Disponible tout de suite** : `public`, `holiski`, `ouik` si skieurs ≥ 4, `join` si assez de places **et** inscrits + skieurs ≥ 4. Le moins cher devient la carte vedette.
   - **Pour payer encore moins** :
     1. groupes `join` (assez de places) dont le prix complet est sous la vedette : seuil `need` = plus petite taille dont le prix est sous la vedette, skieurs manquants, jauge 8 cases, boutons « Rejoindre » et « Surveiller » ;
     2. options non disponibles moins chères que la vedette (`ouik` à créer, `ouik8`).
3. Une nouvelle recherche invalide la précédente (`searchId`) pour qu'un résultat Ouikalendar en retard ne s'affiche pas sur la mauvaise date.

### Surveillance côté appli
- « Surveiller » : demande la permission de notification, abonne le navigateur (`pushManager.subscribe` avec `vapidPublic`), puis `POST {api}/watch`. Les groupes surveillés sont gardés dans `localStorage["serrecheap-watch"]` et affichés dans la carte « Groupes surveillés » (boutons Ouvrir / Arrêter → `POST {api}/unwatch`).
- iPhone : `PushManager` n'existe que si l'appli est ouverte depuis l'écran d'accueil ; sinon un message l'explique.

---

## 3. Relais Supabase (Edge Function `search`)

Code : `supabase/functions/search/index.ts` (Deno/TypeScript). Dépendances : `npm:@supabase/supabase-js@2`, `npm:web-push@3.6.7`.

**Mode de déploiement** : la fonction déployée sur Supabase ne contient qu'une ligne qui importe ce fichier depuis GitHub **à un commit précis** (voir §8). Le code qui tourne est donc exactement celui du commit indiqué dans la fonction déployée.

### Routes

Toutes les routes demandent les en-têtes `Authorization: Bearer <anonKey>` et `apikey: <anonKey>`.

| Route | Entrée | Sortie |
|---|---|---|
| `GET /search` | `date=AAAA-MM-JJ`, `days` (1-6), `skiers` (1-20), `vm=0` (optionnel : ne pas attendre Ouikalendar) | `{query, options, consulted, prices, links, sources, generatedAt}` |
| `GET /search/vm` | `date`, `days` | `{status, links, options}` (Ouikalendar seul) |
| `POST /search/share` | `{url ou text, date?, note?}` | `{ok, link, skiDate}` ; enregistre dans `shared_links` (date trouvée dans le texte si absente) |
| `POST /search/watch` | `{sub, date, days, skiers, holiskiPass, ouikLink, captain}` | `{ok, id, pushed}` ; crée/réactive la surveillance (unique par navigateur + groupe) et envoie « Surveillance activée » |
| `POST /search/unwatch` | `{endpoint, ouikLink}` | `{ok}` ; `active = false` |
| `POST /search/facebook-report` | `{key, status, items}` (clé VM vérifiée par sha256) | `{ok}` ; index des invitations et état de la dernière collecte |
| `POST /search/watch-report` | `{key, date, items}` (appelé par la VM ; `key` = clé de la VM, vérifiée par sha256) | `{watches, sent}` |

### Format de `GET /search`

- `options[]` : façons d'acheter, prix **par personne pour tout le séjour** :
  `{kind, label, total, perDay, url, note}` avec `kind` =
  `public` (prix public), `holiski` (sans l'abonnement : l'appli l'ajoute), `ouik` (créer ton groupe à max(4, skieurs)), `ouik8` (groupe complet à 8), `join` (groupe existant : champs en plus `places`, `captain`, `listed` = prix affiché sur Ouikalendar).
  Un `join` n'est créé que si le groupe a un lien Ouik, tombe exactement sur la date, n'est pas « complet » et a un prix lisible.
- `prices` : `{ok, error, publicDay, yourSize, needMore, groupSizes[{persons, perDay, total}], nearby[{date, price}], cheapestNearby, organizeUrl}`.
- `links[]` : groupes à rejoindre `{source, page, ouikLink, snippet, dates, match}` ; `match` ∈ `exacte`, `proche` (≤ 3 jours), `même mois`, `inconnue`. Filtre `isGroupOffer` : on ne garde qu'un lien de groupe Ouik, une fiche Ouikalendar, un lien partagé, ou un message qui propose/cherche vraiment un groupe (mots « places », « rejoindre », « on est 3 », « je cherche »…). Les articles qui parlent seulement de Ouik sont écartés.
- Les invitations Facebook ajoutent `facebookPage` et `places`, confirmées sur Ouik. Elles sont affichées dans « Groupes à rejoindre ». La surveillance existante s'appuie sur Ouikalendar.
- `consulted[]` : toutes les sources interrogées `{group, name, url, status, found?, detail?}`.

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
| `install.ps1` | Installeur en 8 étapes, affiche sa version (`$Version`, actuelle : **v12**). |
| `ouikalendar_service.py` | Le lecteur (boucle infinie). |
| `facebook_collector.py` | Lecture optionnelle de Facebook et vérification des invitations sur Ouik. |
| `facebook-login.bat` | Ouverture manuelle du profil dédié à Facebook. |
| `start.bat` | Lance le superviseur avec sortie dans `service.log`. |
| `supervise.py` | Surveille et relance son propre processus de lecture. |
| `config.env.example` | Modèle de `config.env` (`OUIKFINDER_KEY`, `OUIKFINDER_ANON_KEY`). `config.env` n'est jamais dans le dépôt. |

### Étapes de `install.ps1`
1. Python 3.12 (installé si absent) · 2. téléchargement du dépôt (zip) vers `C:\OuikFinder\vm` + copie de `config.env` · 3. `pip install -r requirements.txt` (Playwright 1.49.1) · 4. `playwright install chromium` · 5. vérification du mode à connexion sortante · 6. affiche l'état de l'option Facebook · 7. tâche planifiée « OuikFinder » au démarrage (avec le mot de passe Windows) · 8. démarrage et attente de « relais OK » dans `service.log`.
L'installeur arrête d'abord l'ancienne version du lecteur OuikFinder. En cas d'erreur, il affiche le message et attend Entrée.

### Fonctionnement de `ouikalendar_service.py`
- **Boucle** : toutes les 4 s, `vm_take_job` (RPC Supabase, HTTPS sortant). Chaque appel met aussi à jour `vm_seen`.
- **Lecture d'une date** (`search` → `read_month`) :
  1. Chromium invisible (1400×1000, fr-FR), images et polices bloquées ; `window.open` est remplacé pour **noter** les liens au lieu d'ouvrir un onglet.
  2. Ouvre https://www.ouikalendar.fr/, avance avec « Suivant/Précédent » jusqu'au bon mois (titre « décembre 2026 »).
  3. Repère les groupes : boutons dont le texte n'est pas un simple chiffre, rattachés à leur case `div.group` (jour = premier nombre de la case ; `data-outside-cell="true"` = jour du mois voisin).
  4. Ne garde que les groupes des jours demandés, clique dessus (clic JavaScript direct), attend la fiche (`[role=dialog]` contenant « Capitaine », 6 s max).
  5. Lit la fiche (capitaine, places, date, prix « €35,40 »), puis clique « Rejoindre le groupe sur Ouik » pour récupérer le lien `…/group/ord_…` (aucune page Ouik n'est ouverte, rien n'est envoyé). Le groupe est gardé même si le lien n'est pas trouvé.
  6. Si des fiches n'ont pas pu être lues : **seconde tentative**. Une lecture complète est gardée en mémoire 3 min par jour ; une lecture incomplète ne l'est jamais.
- **Statut renvoyé** (visible dans « Sites consultés ») : `ok v10 : N groupe(s) dans le mois, J sur tes jours, L fiche(s) lue(s), K lien(s)` + éventuellement `– problèmes : …` ; ou `ok (cache)`.
- **Surveillance** : entre 7h et 22h (heure de la VM), toutes les 2 h (et au démarrage), `vm_watch_dates` → pour chaque date surveillée, lecture puis `POST /search/watch-report`.

### Supervision du lecteur Windows

La tâche planifiée « OuikFinder » lance `start.bat` au démarrage. Le superviseur contrôle son processus toutes les 15 secondes. Un arrêt du lecteur déclenche une relance après 30 secondes. En cas d’arrêts répétés, le délai double jusqu’à cinq minutes. Windows peut relancer le superviseur lui-même trois fois, avec cinq minutes d’intervalle.

Le lecteur horodate `service.heartbeat` à chaque passage dans la boucle et entre les dates surveillées. Au bout de 20 minutes sans progression, le superviseur arrête l’arbre de processus de son lecteur et le relance. Si Facebook est activé, `facebook.heartbeat` est mis à jour avant et après chaque collecte. Trois heures sans progression déclenchent une relance, sauf si `facebook.pause` existe. Un refus d’accès Facebook reste donc en pause jusqu’à intervention manuelle. Une indisponibilité du relais est gérée par la boucle du lecteur.

Les relances figurent dans `service.log`. Pour une maintenance volontaire, arrêter la tâche « OuikFinder » dans le Planificateur de tâches.

### Collecte Facebook optionnelle

- Meta exige une autorisation préalable pour accéder automatiquement aux publications. [Politique Meta](https://about.fb.com/news/2021/04/how-we-combat-scraping/)
- Le même installeur à deux fichiers accepte le `config.env` actuel. Après installation et avant d'activer la collecte, ouvrir `C:\OuikFinder\vm\facebook-login.bat` sous le même compte Windows que la tâche OuikFinder. Se connecter directement dans le navigateur ouvert, fermer ce dernier puis activer `FACEBOOK_ENABLED=1` dans le fichier d'installation `config.env`. Relancer `install.bat` pour copier la configuration et redémarrer le service. Le profil `facebook-profile` conserve la session localement.
- Le lecteur parcourt le fil « Nouvelles publications » sur les dix derniers jours. Il ouvre les aperçus Ouik quand le lien d'invitation n'est pas visible dans le texte, vérifie la date, la durée, les places et l'heure de clôture sur Ouik, puis transmet seulement ces champs, les URL et les horodatages. Une limite de défilement est réglable avec `FB_SCROLLS` (8 par défaut, 16 au maximum). Si la borne des dix jours n'a pas été atteinte ou si des vérifications ont échoué, la collecte est marquée `partiel`.
- Le lecteur traite un passage toutes les deux heures. Une demande de connexion, un contrôle de sécurité ou un blocage suspendent la collecte et créent `facebook.pause`. Le service Ouikalendar continue pendant cette pause. Après vérification manuelle du profil, retirer ce fichier et redémarrer le lecteur pour reprendre.
- Le relais conserve les dernières invitations vérifiées pendant trois heures au maximum et ignore toute invitation clôturée. La recherche vérifie la date de départ, la durée exacte et la capacité demandée. Le statut Facebook figure dans « Sites consultés ». Un résultat `partiel` complète le dernier index encore frais et remplace les entrées qui ont été revérifiées.
- Pour vérifier la couverture, comparer l'index au fil trié sur dix jours, avec des annonces directes, des aperçus et des doublons Ouikalendar. Le test exploratoire a retrouvé une invitation sur une le 29/11/2026. La stabilité de la session et la couverture du fil restent à mesurer sur plusieurs collectes.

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
| `app_config` | Réglages : `fb_key_sha256` (empreinte de la clé VM), `vm_seen`, `vapid_public`, `vapid_private`, `facebook_status`, `facebook_snapshot`. |
| `shared_links` | Liens Ouik partagés depuis le téléphone. |
| `vm_jobs` | File des lectures Ouikalendar (supprimées au bout d'un jour ; une demande non prise en 2 min est ignorée). |
| `watches` | Groupes surveillés. |

RLS activé partout sans politique : seul le relais (rôle service) lit et écrit. La VM n'accède qu'aux fonctions `vm_take_job`, `vm_finish_job`, `vm_watch_dates` (SECURITY DEFINER, clé vérifiée par sha256).

---

## 7. Sources de données

| Source | Accès | Remarque |
|---|---|---|
| API Ouik | `GET https://www.ouik-serrechevalier.ski/api/pricing/view/date?date=AAAA-MM-JJ&nbPerson=4..8&dayNumber=1` | Non officielle. Prix par personne et par jour en centimes (`pricing.price`), `currentPrice` = prix public. Pas de CORS (d'où le relais). |
| Holiski | Grille codée dans le relais (`HOLISKI`, relevée le 29/11/2026 sur holiskiserrechevalier.com) | À mettre à jour si les tarifs changent. Abonnement 29 € (23 € avec parrain). |
| Ouikalendar | Lu par la VM (navigateur invisible) | Site d'un particulier, aucune API, pas de lien direct vers une date. |
| Forum Skipass | Page des sujets de Serre Chevalier, sujets « ouik / forfait / groupe » (6 max) | Sujets dont le dernier message date d'avant 2026 ignorés. |
| Recherche web | API Brave Search (secret `BRAVE_API_KEY`), 3 requêtes, 8 pages lues max | Facebook exclu. |
| Liens partagés | Table `shared_links` | Partage Android, raccourci iPhone, case « Ajouter un lien ». |
| Facebook | Fil public du groupe, lecture optionnelle par le lecteur Windows | Derniers 10 jours, invitations vérifiées sur Ouik et indexées par le relais. |

---

## 8. Déployer une modification

### Appli (web/)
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
Changements de schéma : migration Supabase, puis reporter la modification dans `supabase/schema.sql`. L'index Facebook utilise les colonnes existantes de `app_config` et ne requiert aucune migration.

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
| Session Facebook | Profil Chromium dédié sur la machine du lecteur | le dépôt, Supabase, les journaux |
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
- La source Facebook peut être partielle, notamment en cas de limite de défilement, d'accès interrompu ou de changement de structure du fil. Les posts qui ne contiennent qu'une demande de groupe et les commentaires repliés sont hors périmètre.
- La surveillance dépend de la VM : VM éteinte = pas de relecture (le rappel de la veille n'est envoyé que lors d'une relecture entre 18h et 22h).

---

## 12. Historique

| Date | Version | Changement |
|---|---|---|
| 28/11/2026 | — | Recherche des sources, API de prix Ouik, premières versions OuikFinder. |
| 29/11/2026 | lecteur v6 | VM sans tunnel : file `vm_jobs` interrogée par la VM (le pare-feu bloquait Cloudflare). Facebook abandonné. |
| 29/11/2026 | appli | Nouveau nom **SerreCheap**, nouvelle interface, « Disponible tout de suite » / « Pour payer encore moins », sites consultés. |
| 29/11/2026 | lecteur v7-v9b | Lecture des vrais boutons de groupe, lien Ouik récupéré au clic, prix « €35,40 », seulement les jours demandés, seconde tentative, pas de cache si lecture incomplète, diagnostic dans le statut. |
| 29/11/2026 | appli | Ouikalendar chargé à part (résultats en 3-5 s). |
| 29/11/2026 | lecteur v10 | Prix d'un groupe selon son remplissage, seuil face à Holiski / prix public, abonnement Holiski, groupes de moins de 4 traités à part, surveillance avec notifications (relecture toutes les 2 h, rappel la veille). |
| 29/11/2026 | lecteur v11 | Index Facebook optionnel sur dix jours, validation sur Ouik et fusion avec Ouikalendar. |
| 29/11/2026 | lecteur v12 | Supervision du processus et relance en cas de blocage, respect de la pause Facebook. |
