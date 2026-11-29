# SerreCheap

Appli (PWA) pour trouver le forfait le moins cher à Serre Chevalier pour un jour donné (Ouik, Holiski, groupes à rejoindre, prix public) : tu entres la date, le nombre de jours et le nombre de skieurs, elle affiche en direct le prix Ouik, les jours les moins chers autour, et les groupes / liens trouvés.

**Appli :** https://ebarraud.github.io/OuikFinder/

## Architecture

```
Téléphone (PWA, GitHub Pages)
   │  « Chercher »
   ▼
Relais Supabase (Edge Function « search », projet ouik-serre-che)
   ├─ API de prix Ouik (calendrier par taille de groupe)
   ├─ Forum Skipass Serre Chevalier
   ├─ Recherche web Brave (optionnelle, secret BRAVE_API_KEY)
   ├─ Liens partagés depuis le téléphone (table shared_links)
   └─ Lecteur Ouikalendar sur la VM du bureau (la VM vient chercher les demandes en HTTPS, table vm_jobs)
```

Rien ne tourne en tâche de fond : le relais ne travaille que pendant une recherche.

## Dossiers

| Dossier | Contenu |
|---|---|
| `web/` | La PWA (publiée sur la branche `gh-pages`) |
| `supabase/functions/search/` | Le relais |
| `vm/` | Le lecteur Ouikalendar pour la VM Windows |

## Installer l'appli sur le téléphone

- **Android (Chrome)** : ouvre l'adresse de l'appli → menu ⋮ → « Installer l'application ». OuikFinder apparaît ensuite dans le menu « Partager » : partage un post Facebook qui contient un lien Ouik, il est enregistré.
- **iPhone (Safari)** : ouvre l'adresse → bouton Partager → « Sur l'écran d'accueil ».
  Pour partager un lien depuis Facebook : appli **Raccourcis** → nouveau raccourci → « Afficher dans la feuille de partage » (types : URL, texte) → action « Ouvrir les URL » avec
  `https://ebarraud.github.io/OuikFinder/share.html?text=` suivi de la variable *Entrée du raccourci* (encodée avec l'action « Encoder en URL »). Nomme-le « SerreCheap ».

## Lecteur Ouikalendar sur la VM Windows

Ouikalendar (https://www.ouikalendar.fr/) est le calendrier où le groupe Facebook « Ouik Serre Chevalier » invite à déposer les liens de groupes. Il ne s'affiche que dans un navigateur : la VM l'ouvre en mode invisible, comme un visiteur (sans connexion), va au mois de la recherche, ouvre la fiche de chaque groupe et renvoie ceux qui tombent sur les jours demandés (date, places, prix, capitaine, lien Ouik). Une lecture par mois toutes les 10 minutes au maximum.

### Installation

1. Mets `install.bat` (dossier `vm`) et ton `config.env` dans un même dossier sur la VM.
2. Double-clic sur `install.bat` et accepte la demande d'administrateur.
3. Le script installe Python, Playwright et Chromium, télécharge le module dans `C:\OuikFinder\vm`, demande ton mot de passe Windows pour la tâche de démarrage, puis lance et teste le service.

La VM n'ouvre aucun port : toutes les 4 secondes, elle demande au relais s'il y a une recherche en attente (fonction `vm_take_job`), la traite et renvoie le résultat (`vm_finish_job`). Ça fonctionne derrière un pare-feu d'entreprise.

Journal : `C:\OuikFinder\vm\service.log`.

Le groupe Facebook n'est pas lu automatiquement (Facebook bloque les navigateurs pilotés) : pour un lien vu sur Facebook, utilise « Partager » vers SerreCheap ou la case « Ajouter un lien ».

## Recherche web (optionnelle)

Crée une clé gratuite sur https://brave.com/search/api/ puis ajoute-la comme secret `BRAVE_API_KEY` dans Supabase → Edge Functions → Secrets.

## API de prix Ouik

`GET https://www.ouik-serrechevalier.ski/api/pricing/view/date?date=AAAA-MM-JJ&nbPerson=4..8&dayNumber=1` — prix par personne et par jour (centimes) pour chaque date à partir de `date`. API non officielle : elle peut changer.
