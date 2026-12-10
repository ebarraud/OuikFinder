#!/usr/bin/env bash
# Publie l'appli (web/) avec un nouveau numéro de version.
#   ./deploy-web.sh            → version suivante (ex. 33 → 34)
#   ./deploy-web.sh 40         → version 40
# Met à jour : VERSION/VERSION_DATE dans app.js, version.json, les ?v= de index.html et sw.js,
# le nom du cache dans sw.js ; puis commit + push sur main et copie de web/ sur gh-pages.
set -euo pipefail
cd "$(dirname "$0")"
cur=$(sed -n 's/.*const VERSION = "\([0-9]*\)".*/\1/p' web/app.js)
new=${1:-$((cur + 1))}
today=$(TZ=Europe/Paris date +%F)
sed -i "s/const VERSION = \"$cur\", VERSION_DATE = \"[0-9-]*\"/const VERSION = \"$new\", VERSION_DATE = \"$today\"/" web/app.js
printf '{ "version": "%s", "date": "%s" }\n' "$new" "$today" > web/version.json
sed -i -E "s/app\.js\?v=[0-9]+/app.js?v=$new/; s/style\.css\?v=[0-9]+/style.css?v=$new/" web/index.html web/sw.js
sed -i -E "s/serrecheap-v[0-9]+/serrecheap-v$new/" web/sw.js
git add -A
git commit -qm "Appli v$new${2:+ : $2}" || true
git -c push.negotiate=true push -q origin main
tmp=$(mktemp -d)
git fetch -q --depth=1 origin gh-pages
git worktree add -q "$tmp" FETCH_HEAD
( cd "$tmp" && git rm -rq . && cp -r "$OLDPWD/web/." ./ && git add -A && git commit -qm "Appli v$new" && git push -q origin HEAD:gh-pages )
git worktree remove --force "$tmp"
echo "Appli v$new publiée (GitHub Pages republie en ~1 min)."
