# SerreCheap

Appli web installable (PWA) qui trouve **le forfait de ski le moins cher à Serre Chevalier pour un jour donné** : prix public, Holiski, Ouik (achat groupé) et groupes Ouik déjà ouverts à rejoindre.

**Appli : https://ebarraud.github.io/OuikFinder/**

- Documentation technique détaillée : [docs/technique.md](docs/technique.md)
- Schéma de la base : [supabase/schema.sql](supabase/schema.sql)

---

## Ce que fait l'appli

1. Tu choisis **la date**, **le nombre de jours** (1 à 6) et **le nombre de skieurs** (1 jour et 1 personne par défaut). Une case indique si tu as **déjà l'abonnement Holiski** de la saison.
2. En 3 à 5 secondes, elle affiche :
   - **Disponible tout de suite** : le moins cher de ce que tu peux acheter sans chercher d'autres skieurs (prix public, Holiski, groupe Ouik existant d'au moins 4 personnes une fois que tu l'as rejoint, ou ton propre groupe Ouik si vous êtes déjà 4).
   - **Pour payer encore moins** : ce qu'il faut faire pour descendre plus bas :
     - rejoindre un groupe existant et attendre qu'il grossisse (prix maintenant, prix s'il est complet à 8, seuil où il passe devant, jauge des places) ;
     - créer un groupe Ouik et trouver des skieurs.
   - **Autres options disponibles tout de suite**.
   - **Groupes à rejoindre** trouvés (Ouikalendar, Facebook, forums, web et liens partagés).
   - **Ouik autour de ta date** (±7 jours, touche un jour pour relancer), **Ouik selon la taille du groupe**, **Sites consultés** (tout ce qui a été interrogé, avec le résultat).
3. **Ouikalendar** est lu ensuite par la VM du bureau (≈ 15 à 60 s) : un bandeau indique la lecture en cours, et les groupes s'ajoutent à l'écran dès qu'ils arrivent.
4. **Surveiller** (bouton à côté d'un groupe à faire grossir) : l'appli t'envoie une notification
   - quand le groupe passe sous la meilleure option disponible tout de suite ;
   - quand il gagne des inscrits ;
   - s'il disparaît de Ouikalendar ou n'a plus assez de places ;
   - **la veille à partir de 18h** : « rejoins-le avant 22h59 » ou « pars sur Holiski / le prix public ».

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

- **Android (Chrome)** : ouvre l'adresse → menu ⋮ → « Installer l'application ». SerreCheap apparaît alors dans le menu « Partager » : partager un message qui contient un lien Ouik l'enregistre.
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
   ├─ Liens partagés (table shared_links)
   ├─ Invitations Facebook vérifiées (index avec l’URL du post d’origine)
   ├─ Ouikalendar → dépose une demande dans vm_jobs et attend la VM (2 min max)
   └─ Notifications Web Push (clés VAPID dans app_config)
          ▲
          │  HTTPS sortant uniquement (aucun port ouvert, pas de tunnel)
VM Windows du bureau – lecteur Ouikalendar (Python + Playwright/Chromium invisible)
   ├─ toutes les 4 s : vm_take_job → lit Ouikalendar → vm_finish_job
   ├─ toutes les 2 h (7h-22h) : vm_watch_dates → lit les dates surveillées → POST /search/watch-report
   └─ toutes les 2 h si activé : fil Facebook → vérification Ouik → POST /search/facebook-report
```

Le relais ne tourne que pendant une requête. La seule tâche périodique est celle de la VM.

## Dossiers

| Chemin | Contenu |
|---|---|
| `web/` | La PWA : `index.html`, `app.js`, `style.css`, `config.js` (URL du relais, clé anon, clé publique VAPID), `sw.js` (cache + notifications), `share.html` (réception des partages), `manifest.webmanifest`, `icons/`. Publiée telle quelle sur la branche `gh-pages`. |
| `supabase/functions/search/index.ts` | Le relais (tout le code serveur). |
| `supabase/schema.sql` | Tables, fonctions et règles de sécurité de la base. |
| `vm/` | Lecteurs Ouikalendar et Facebook pour Windows et leur installeur (`install.bat`, `install.ps1`, `ouikalendar_service.py`, `supervise.py`, `start.bat`, `requirements.txt`, `config.env.example`). |
| `docs/technique.md` | Fonctionnement détaillé, routes, formats, déploiement, dépannage, historique. |

## Installer / mettre à jour le lecteur sur la VM

1. Mets `install.bat` et ton `config.env` (modèle : `vm/config.env.example`) dans un même dossier sur la VM.
2. Double-clic sur `install.bat`, accepte la demande d'administrateur. Il télécharge toujours la dernière version de l'installeur depuis GitHub et affiche sa version (actuelle : **v12**).
3. Il installe Python 3.12, Playwright et Chromium, copie le module dans `C:\OuikFinder\vm`, crée la tâche planifiée « OuikFinder » au démarrage (demande ton mot de passe Windows), lance le service et attend « relais OK ».

Le superviseur Windows relance le lecteur en cas d’arrêt ou de blocage. Le journal `C:\OuikFinder\vm\service.log` indique la cause et la relance. Une pause de sécurité Facebook reste en place jusqu’à la vérification manuelle. Détails et dépannage : [docs/technique.md](docs/technique.md#4-lecteur-ouikalendar-vm-windows).

### Invitations Facebook

Dans **Groupes à rejoindre**, un résultat provenant de Facebook propose le bouton **Voir le post Facebook**. Quand la même invitation se trouve aussi dans Ouikalendar, une seule fiche affiche les deux sources. Les invitations Facebook sont vérifiées sur Ouik pour la date de début, la durée et le nombre de places.

L'installeur utilise toujours `install.bat` et `config.env`. La collecte Facebook est désactivée par défaut. Son activation requiert l'autorisation préalable de Meta et une connexion manuelle dans le navigateur isolé ouvert par `facebook-login.bat`. Les détails, les statuts de collecte et la procédure d'activation figurent dans la [documentation technique](docs/technique.md#collecte-facebook-optionnelle).
