# SerreCheap

Appli web installable (PWA) qui trouve **le forfait de ski le moins cher à Serre Chevalier pour un jour donné** : prix public, Holiski, Ouik (achat groupé) et groupes Ouik déjà ouverts à rejoindre.

**Appli : https://ebarraud.github.io/OuikFinder/**

- Documentation technique détaillée : [docs/technique.md](docs/technique.md)
- [Rotation Facebook et contrôle des crédits Apify](docs/technique.md#rotation-facebook-et-crédits-apify)
- Schéma de la base : [supabase/schema.sql](supabase/schema.sql)

---

## Ce que fait l'appli

1. **Le calendrier du mois** s'ouvre directement : chaque case donne **le meilleur prix disponible tout de suite** ce jour-là (prix public, Holiski, groupe Ouik ouvert qu'on peut rejoindre, ou ton propre groupe si vous êtes 4 et plus), un point vert **● N** quand des groupes Ouik sont ouverts, un anneau orange si tu surveilles un groupe ce jour-là. Les jours les moins chers sont en vert.
2. **Les réglages** tiennent en une ligne de pastilles : nombre de **jours** (1 à 6), de **skieurs**, et **abonnement Holiski** (sinon les 29 € sont comptés). Le calendrier se recalcule aussitôt.
3. **Toucher un jour** ouvre sa **fiche en bas de l'écran** (on la tire vers le haut pour l'agrandir ; pour un autre jour, on le touche dans le calendrier) :
   - **Disponible tout de suite** : le moins cher, « provisoire » tant que les groupes Ouik sont en lecture, puis « confirmé » ;
   - **Pour payer encore moins** : groupes à faire grossir (prix maintenant, prix complet, seuil, jauge, Rejoindre / Surveiller) et groupe à créer ;
   - **Groupes à rejoindre** de ce jour (les autres dates sont repliées), avec l'état de la lecture Facebook ;
   - repliés : Ouik selon la taille du groupe, sources consultées.
4. La **🔔** de l'en-tête liste les groupes surveillés ; le bouton **+** ajoute un groupe reçu par message.
5. À l'ouverture, l'appli se place sur le **prochain samedi** (ou la dernière date consultée).
6. Le bouton **?** de l'en-tête ouvre le **mode d'emploi**, affiché tout seul au premier lancement.

### Règles de calcul (à connaître pour lire les résultats)

| Sujet | Règle |
|---|---|
| Prix affichés | Par personne, pour toute la durée choisie. |
| Prix public | `currentPrice` renvoyé par l'API Ouik (68 € en début de saison, 54,50 € relevé le 29/11/2026 pour le 5/12). |
| Holiski | Grille adulte 18-64 ans relevée le 29/11/2026 (codée dans le relais) **+ 29 € d'abonnement** si la case n'est pas cochée (23 € avec un parrain, non pris en compte). |
| Ouik | Prix par personne selon la taille du groupe (4 à 8), en direct depuis l'API Ouik. Au-delà de 5 jours, le prix est extrapolé (Ouik vend jusqu'à 5 jours). |
| Groupe existant | Un groupe Ouik compte **8 places** : inscrits = 8 − places libres. Ton prix = prix Ouik pour (inscrits + tes skieurs), au minimum 4. |
| Prix final | Sur Ouik, tout le monde paie **le prix final** du groupe : rejoindre tôt ne coûte rien de plus si le groupe grossit. |
| Moins de 4 | Ouik demande au moins 4 personnes : un groupe qui n'atteint pas 4 même avec toi n'est **pas** « disponible tout de suite », il apparaît dans « Pour payer encore moins ». |
| Échéance | Commander sur Ouik au plus tard **la veille avant 22h59**. |

---

## Installer l'appli sur le téléphone

- **Android (Chrome)** : ouvre l'adresse → menu ⋮ → « Installer l'application ». SerreCheap apparaît alors dans le menu « Partager » : partager un message qui contient un lien Ouik ouvre le formulaire d'ajout.
- **iPhone (Safari)** : ouvre l'adresse → Partager → « Sur l'écran d'accueil ». **Les notifications ne marchent que si l'appli est ouverte depuis l'icône de l'écran d'accueil** (iOS 16.4 ou plus).
  Pour partager un lien depuis une autre appli : appli **Raccourcis** → nouveau raccourci → « Afficher dans la feuille de partage » (types : URL, texte) → « Encoder en URL » l'entrée → « Ouvrir les URL » avec `https://ebarraud.github.io/OuikFinder/share.html?text=` suivi du résultat. Nomme-le « SerreCheap ».
- **Mise à jour** : fermer complètement l'appli puis la rouvrir (le service worker charge la nouvelle version).

---

## Architecture (vue d'ensemble)

```
Téléphone / PC (PWA – GitHub Pages, branche gh-pages)
   │  1. GET /search?…&vm=0  (rapide : prix, forums, web)
   │  2. GET /search/vm?…    (lent : Ouikalendar, ajouté à l'écran quand il arrive)
   │  3. POST /search/watch  (surveiller un groupe → notifications push)
   ▼
Relais Supabase – Edge Function « search » (projet ouik-serre-che)
   ├─ API de prix Ouik (calendrier par taille de groupe 4 à 8)
   ├─ Grille Holiski (codée)
   ├─ Forum Skipass Serre Chevalier
   ├─ Recherche web Brave (secret BRAVE_API_KEY)
   ├─ Groupe Facebook public, lu à tour de rôle par la VM et Apify (un ou deux comptes)
   ├─ Liens partagés (table shared_links)
   ├─ Ouikalendar → dépose une demande dans vm_jobs et attend la VM (2 min max)
   └─ Notifications Web Push (clés VAPID dans app_config)
          ▲
          │  HTTPS sortant uniquement (aucun port ouvert, pas de tunnel)
VM Windows du bureau – lecteur Ouikalendar (Python + Playwright/Chromium invisible)
   ├─ toutes les 4 s : vm_take_job → lit Ouikalendar → vm_finish_job
   ├─ sur demande du relais : vm_take_fb → lit le groupe Facebook sans compte → POST /search/fb-report
   └─ toutes les 2 h (7h-22h) : vm_watch_dates → lit les dates surveillées → POST /search/watch-report
```

Le relais traite les requêtes de l’appli, de la VM et du planificateur `pg_cron`. Ce dernier déclenche aussi des lectures Facebook quand l’appli est fermée.

### Lecture Facebook avec le relais v44

Quand les deux comptes sont disponibles, le cycle habituel est **VM → Apify 1 → VM → Apify 2**. Si un compte manque de crédit, le relais poursuit avec l’autre. Si les deux sont indisponibles, seule la VM peut lire le groupe. La fréquence des lectures reste inchangée.

La première clé reste dans `app_config` sous `apify_token`. La seconde est facultative et se configure dans les secrets Supabase sous `APIFY_TOKEN_2`. Pour plusieurs comptes personnels, il faut [l’accord d’Apify (§ 4.3)](https://docs.apify.com/legal/general-terms-and-conditions). Ne jamais publier les clés.

La version 44 concerne uniquement la fonction Supabase `search`. L’appli v41 affiche « Apify » pour les deux comptes et signale les résultats partiels quand l’adresse d’Ouikalendar est introuvable. Le [journal des lectures](docs/technique.md#journal-des-lectures) distingue les deux comptes.

## Dossiers

| Chemin | Contenu |
|---|---|
| `web/` | La PWA : `index.html`, `app.js`, `style.css`, `config.js` (URL du relais, clé anon, clé publique VAPID), `sw.js` (cache + notifications), `share.html` (réception des partages), `manifest.webmanifest`, `icons/`. Publiée telle quelle sur la branche `gh-pages`. |
| `supabase/functions/search/index.ts` | Le relais (tout le code serveur). |
| `supabase/schema.sql` | Tables, fonctions et règles de sécurité de la base. |
| `vm/` | Lecteur Ouikalendar pour la VM Windows et son installeur (`install.bat`, `install.ps1`, `ouikalendar_service.py`, `start.bat`, `requirements.txt`, `config.env.example`). |
| `docs/technique.md` | Fonctionnement détaillé, routes, formats, déploiement, dépannage, historique. |

## Installer / mettre à jour le lecteur sur la VM

1. Mets `install.bat` et ton `config.env` (modèle : `vm/config.env.example`) dans un même dossier sur la VM.
2. Double-clic sur `install.bat`, accepte la demande d'administrateur. Il télécharge toujours la dernière version de l'installeur depuis GitHub et affiche sa version (actuelle : **v13b – 19/12/2026**).
3. Il installe Python 3.12, Playwright et Chromium, copie le module dans `C:\OuikFinder\vm`, crée la tâche planifiée « OuikFinder » au démarrage (demande ton mot de passe Windows), lance le service et attend « relais OK ».

Journal : `C:\OuikFinder\vm\service.log`. Détails et dépannage : [docs/technique.md](docs/technique.md#4-lecteur-ouikalendar-vm-windows).

Pour un lien reçu ailleurs (WhatsApp, SMS, autre groupe), utilise « Partager » vers SerreCheap ou « Ajouter un groupe Ouik reçu par message ». Ces groupes sont **privés par défaut** (visibles seulement sur ton appareil) ; tu peux choisir de les montrer à tous.
