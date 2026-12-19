# OuikFinder - installation complete du lecteur Ouikalendar sur la VM Windows
# Lance-le via install.bat (droits administrateur). Place config.env dans le meme dossier.

$ErrorActionPreference = "Stop"
# toute erreur inattendue s'affiche et attend Entree au lieu de fermer la fenetre
trap {
  Write-Host ""
  Write-Host "ERREUR inattendue : $_" -ForegroundColor Red
  Write-Host "Envoie ce message a Claude."
  Read-Host "Appuie sur Entree pour fermer"
  exit 1
}
# lance une commande externe sans que ses messages d'avancement soient pris pour des erreurs
function Run-Native([scriptblock]$cmd) {
  $prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
  & $cmd 2>&1 | ForEach-Object { "$_" } | Write-Host
  $code = $LASTEXITCODE
  $ErrorActionPreference = $prev
  return $code
}
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$Dest     = "C:\OuikFinder\vm"
$RepoZip  = "https://github.com/ebarraud/OuikFinder/archive/refs/heads/main.zip"
$PyUrl    = "https://www.python.org/ftp/python/3.12.8/python-3.12.8-amd64.exe"
$Here     = Split-Path -Parent $MyInvocation.MyCommand.Path
$TaskName = "OuikFinder"
$Version  = "v13b - 19/12/2026 - Facebook : profil de visiteur garde, nouvel essai si page de connexion"

function Step($n, $msg) { Write-Host ""; Write-Host "[$n/8] $msg" -ForegroundColor Cyan }
function Ok($msg)       { Write-Host "  OK  $msg" -ForegroundColor Green }
function Fail($msg)     { Write-Host ""; Write-Host "ERREUR : $msg" -ForegroundColor Red; Read-Host "Appuie sur Entree pour fermer"; exit 1 }
function Refresh-Path {
  $env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User")
}

# --- 0. verifications ---
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { Fail "lance install.bat (il demande les droits administrateur)." }
$cfg = Join-Path $Here "config.env"
if (-not (Test-Path $cfg)) {
  $alt = Join-Path $Here "config.env.txt"
  if (Test-Path $alt) { Rename-Item $alt "config.env"; } else { Fail "config.env introuvable a cote de install.bat." }
}
Write-Host "OuikFinder - installeur $Version" -ForegroundColor Magenta
Write-Host "Installation d'OuikFinder (lecteur Ouikalendar) dans $Dest" -ForegroundColor Yellow

# --- 0 bis. arret de l'ancienne version (sinon ses fichiers sont verrouilles) ---
Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -match 'ouikalendar_service|supervise|facebook_collector|fb_service|vm\\start\.bat|vm-facebook\\start\.bat' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Get-Process cloudflared -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep 2

# --- 1. Python ---
Step 1 "Python 3.12"
Refresh-Path
$py = Get-Command python -ErrorAction SilentlyContinue
$pyOk = $false
if ($py -and $py.Source -notlike "*WindowsApps*") {
  $v = & python --version 2>&1
  if ($v -match "Python 3\.(1[0-9])") { $pyOk = $true; Ok "deja installe ($v)" }
}
if (-not $pyOk) {
  $installer = Join-Path $env:TEMP "python-installer.exe"
  Write-Host "  telechargement de Python..."
  Invoke-WebRequest $PyUrl -OutFile $installer
  Write-Host "  installation (1 a 2 minutes)..."
  $p = Start-Process $installer -ArgumentList "/quiet InstallAllUsers=1 PrependPath=1 Include_test=0" -Wait -PassThru
  if ($p.ExitCode -ne 0) { Fail "installation de Python echouee (code $($p.ExitCode))." }
  Refresh-Path
  Ok (& python --version 2>&1)
}
$PythonExe = (Get-Command python).Source

# --- 2. fichiers du module ---
Step 2 "Fichiers du module"
$zip = Join-Path $env:TEMP "ouikfinder.zip"
$tmp = Join-Path $env:TEMP "ouikfinder-src"
Invoke-WebRequest $RepoZip -OutFile $zip
if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force }
Expand-Archive $zip -DestinationPath $tmp -Force
New-Item -ItemType Directory -Force -Path $Dest | Out-Null
Copy-Item (Join-Path $tmp "OuikFinder-main\vm\*") $Dest -Recurse -Force
# config.env : copie seulement si l'installeur est lance depuis un autre dossier que $Dest
$cfgDest = Join-Path $Dest "config.env"
if ((Resolve-Path $cfg).Path -ne [IO.Path]::GetFullPath($cfgDest)) { Copy-Item $cfg $cfgDest -Force }
$lu = Select-String -Path (Join-Path $Dest "ouikalendar_service.py") -Pattern 'lecteur Ouikalendar (v\d+\w*)' | Select-Object -First 1
$vlu = if ($lu) { $lu.Matches[0].Groups[1].Value } else { "?" }
Ok "copies dans $Dest (lecteur $vlu)"

# --- 3. dependances Python ---
Step 3 "Dependances Python"
$null = Run-Native { & $PythonExe -m pip install --upgrade pip --quiet --disable-pip-version-check }
$code = Run-Native { & $PythonExe -m pip install -r (Join-Path $Dest "requirements.txt") --quiet --disable-pip-version-check }
if ($code -ne 0) { Fail "pip install a echoue (code $code)." }
Ok "playwright installe"

# --- 4. navigateur Chromium ---
Step 4 "Navigateur Chromium (environ 150 Mo)"
$code = Run-Native { & $PythonExe -m playwright install chromium }
if ($code -ne 0) { Fail "installation de Chromium echouee (code $code)." }
Ok "Chromium pret"

# --- 5. plus de tunnel : la VM va chercher les demandes elle-meme ---
Step 5 "Connexion au relais (sans tunnel)"
$cf = Join-Path $Dest "cloudflared.exe"
if (Test-Path $cf) { Remove-Item $cf -Force -ErrorAction SilentlyContinue }
Ok "aucun port ni tunnel necessaire"

# --- 6. nettoyage de l'ancien module Facebook ---
Step 6 "Nettoyage"
if (Test-Path "C:\OuikFinder\vm-facebook") { Remove-Item "C:\OuikFinder\vm-facebook" -Recurse -Force -ErrorAction SilentlyContinue }
# restes d'une version v12 essayee puis annulee (supervision, collecte Facebook)
foreach ($f in "supervise.py","facebook_collector.py","facebook-login.bat") { $p = Join-Path "C:\OuikFinder\vm" $f; if (Test-Path $p) { Remove-Item $p -Force -ErrorAction SilentlyContinue } }
Ok "ancien module Facebook supprime (s'il existait)"

# --- 7. tache de demarrage automatique ---
Step 7 "Demarrage automatique"
$user = "$env:USERDOMAIN\$env:USERNAME"
Write-Host "  Windows a besoin du mot de passe de $user pour lancer le service au demarrage, meme sans session ouverte."
$cred = Get-Credential -UserName $user -Message "Mot de passe Windows de $user (pour la tache OuikFinder)"
$action   = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c `"$Dest\start.bat`"" -WorkingDirectory $Dest
$trigger  = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 5) -StartWhenAvailable
Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
  -User $cred.UserName -Password $cred.GetNetworkCredential().Password -RunLevel Limited | Out-Null
Ok "tache '$TaskName' creee (au demarrage de la VM)"

# --- 8. lancement et test ---
Step 8 "Lancement et test"
# arrete l'ancienne version si elle tourne encore (tache, python, cloudflared)
Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -match 'ouikalendar_service|supervise|facebook_collector|fb_service|vm\\start\.bat|vm-facebook\\start\.bat' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Get-Process cloudflared -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep 3
$log = Join-Path $Dest "service.log"
if (Test-Path $log) { Remove-Item $log -Force -ErrorAction SilentlyContinue }
Start-ScheduledTask -TaskName $TaskName
Write-Host "  attente de la connexion au relais (jusqu'a 90 s)..."
$okRun = $false
for ($i = 0; $i -lt 45; $i++) {
  Start-Sleep 2
  if (Test-Path $log) {
    $content = Get-Content $log -Raw -ErrorAction SilentlyContinue
    if ($content -match 'relais OK') { $okRun = $true; break }
    if ($content -match "cle invalide|Traceback") { break }
  }
}
Write-Host ""
if ($okRun) {
  Write-Host "TERMINE : le lecteur Ouikalendar tourne et est relie a l'appli." -ForegroundColor Green
  Write-Host "Lance une recherche sur ton telephone : la ligne 'Ouikalendar' doit afficher 'ok'."
} else {
  Write-Host "Le service ne s'est pas annonce. Dernieres lignes du journal :" -ForegroundColor Red
  if (Test-Path $log) { Get-Content $log -Tail 15 } else { Write-Host "(pas de journal)" }
  Write-Host "Envoie ces lignes a Claude."
}
Write-Host ""
Write-Host "Journal : $log"
Read-Host "Appuie sur Entree pour fermer"
