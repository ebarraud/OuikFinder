"""Ouvre un navigateur visible pour te connecter UNE fois à Facebook sur la VM.
La session est gardée dans le dossier chrome-profile (à ne jamais partager)."""

from pathlib import Path
from playwright.sync_api import sync_playwright

PROFILE = str(Path(__file__).resolve().parent / "chrome-profile")

with sync_playwright() as p:
    ctx = p.chromium.launch_persistent_context(PROFILE, headless=False, locale="fr-FR")
    page = ctx.new_page()
    page.goto("https://www.facebook.com/groups/484792575772143/")
    input("Connecte-toi à Facebook dans la fenêtre, vérifie que tu vois le groupe Ouik, puis appuie sur Entrée ici… ")
    ctx.close()
print("Session enregistrée. Tu peux lancer start.bat.")
