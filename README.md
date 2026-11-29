# OuikFinder

Appli (PWA) pour trouver le forfait **Ouik** le moins cher à Serre Chevalier : tu entres la date, le nombre de jours et le nombre de skieurs, elle affiche en direct le prix Ouik, les jours les moins chers autour, et les groupes / liens trouvés.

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
   └─ Module Facebook sur la VM du bureau (via tunnel Cloudflare)
```

Rien ne tourne en tâche de fond : le relais ne travaille que pendant une recherche.

## Dossiers

| Dossier | Contenu |
|---|---|
| `web/` | La PWA (publiée sur la branche `gh-pages`) |
| `supabase/functions/search/` | Le relais |
| `vm-facebook/` | Le module Facebook pour la VM Windows |

## Installer l'appli sur le téléphone

- **Android (Chrome)** : ouvre l'adresse de l'appli → menu ⋮ → « Installer l'application ». OuikFinder apparaît ensuite dans le menu « Partager » : partage un post Facebook qui contient un lien Ouik, il est enregistré.
- **iPhone (Safari)** : ouvre l'adresse → bouton Partager → « Sur l'écran d'accueil ».
  Pour partager un lien depuis Facebook : appli **Raccourcis** → nouveau raccourci → « Afficher dans la feuille de partage » (types : URL, texte) → action « Ouvrir les URL » avec
  `https://ebarraud.github.io/OuikFinder/share.html?text=` suivi de la variable *Entrée du raccourci* (encodée avec l'action « Encoder en URL »). Nomme-le « OuikFinder ».

## Module Facebook sur la VM Windows

### Installation automatique (recommandée)

1. Mets `install.bat` (dossier `vm-facebook`) et ton `config.env` dans un même dossier sur la VM.
2. Double-clic sur `install.bat` et accepte la demande d'administrateur.
3. Le script installe Python et Chromium, télécharge le module et cloudflared dans `C:\OuikFinder\vm-facebook`, ouvre une fenêtre pour te connecter à Facebook, demande ton mot de passe Windows pour la tâche de démarrage, puis lance et teste le service.

Journal du service : `C:\OuikFinder\vm-facebook\service.log`.

### Installation manuelle

1. Installe **Python 3.12** (cocher « Add python.exe to PATH »).
2. Copie le dossier `vm-facebook` sur la VM, par exemple dans `C:\OuikFinder\vm-facebook`.
3. Dans ce dossier, ouvre un terminal et lance :
   ```
   pip install -r requirements.txt
   python -m playwright install chromium
   ```
4. Télécharge `cloudflared-windows-amd64.exe` depuis https://github.com/cloudflare/cloudflared/releases/latest , renomme-le `cloudflared.exe` et mets-le dans le dossier.
5. Copie `config.env.example` en `config.env` et colle la clé OUIKFINDER_KEY reçue.
6. Connexion Facebook (une seule fois) : `python login.py`, connecte-toi dans la fenêtre, vérifie que tu vois le groupe, puis Entrée.
7. Lancement : double-clic sur `start.bat`. Pour un démarrage automatique : Planificateur de tâches → « Au démarrage de l'ordinateur » → programme `start.bat`, cocher « Exécuter même si l'utilisateur n'est pas connecté ».

Le service lit le groupe au maximum une fois toutes les 5 minutes et ne fait aucune action sur Facebook. C'est tout de même contraire aux conditions de Facebook : en cas de vérification demandée par Facebook, relance `login.py`.

## Recherche web (optionnelle)

Crée une clé gratuite sur https://brave.com/search/api/ puis ajoute-la comme secret `BRAVE_API_KEY` dans Supabase → Edge Functions → Secrets.

## API de prix Ouik

`GET https://www.ouik-serrechevalier.ski/api/pricing/view/date?date=AAAA-MM-JJ&nbPerson=4..8&dayNumber=1` — prix par personne et par jour (centimes) pour chaque date à partir de `date`. API non officielle : elle peut changer.
