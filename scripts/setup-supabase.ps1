# Connects the backend to a Supabase project: tests the password, updates the local
# .env (keeping a backup), then copies each value for Vercel to the clipboard in turn.
# Secrets are typed hidden and are never printed.
param(
  [string]$ProjectRef = 'drsdygwwryszgrbsmnnp',
  [string]$PoolerHost = 'aws-1-eu-west-1.pooler.supabase.com',
  [string]$EnvFile = (Join-Path $PSScriptRoot '..\.env'),
  [Security.SecureString]$Password,
  [Security.SecureString]$ServiceKey,
  [switch]$SkipConnectionTest,
  [switch]$NoClipboard
)
$ErrorActionPreference = 'Stop'
function ConvertTo-Plain([Security.SecureString]$Value) { (New-Object Net.NetworkCredential('', $Value)).Password }

if (-not (Test-Path $EnvFile)) { Write-Host "Cannot find $EnvFile" -ForegroundColor Red; exit 1 }
if (-not $Password) { $Password = Read-Host 'Database password of the NEW Supabase project (hidden)' -AsSecureString }
$plain = ConvertTo-Plain $Password
if (-not $plain) { Write-Host 'No password entered. Nothing was changed.' -ForegroundColor Red; exit 1 }
$url = 'postgresql://postgres.{0}:{1}@{2}:5432/postgres?uselibpqcompat=true&sslmode=require' -f $ProjectRef, [Uri]::EscapeDataString($plain), $PoolerHost

if (-not $SkipConnectionTest) {
  Write-Host 'Testing the connection...'
  $env:SETUP_DATABASE_URL = $url
  Push-Location (Join-Path $PSScriptRoot '..')
  try {
    node -e "const {Client}=require('pg');const c=new Client({connectionString:process.env.SETUP_DATABASE_URL,connectionTimeoutMillis:20000});c.on('error',()=>{});c.connect().then(()=>c.query('select 1')).then(()=>{console.log('Connected.');process.exit(0)},e=>{console.log('Connection failed: '+e.message);process.exit(1)})"
    $connected = $LASTEXITCODE -eq 0
  } finally { Pop-Location; Remove-Item Env:SETUP_DATABASE_URL }
  if (-not $connected) {
    Write-Host 'Nothing was changed. Check the password, or reset it in Supabase: Project Settings > Database.' -ForegroundColor Red
    exit 1
  }
}

# Reuse the storage key when .env already has one saved for this project.
$current = [IO.File]::ReadAllLines((Resolve-Path $EnvFile).Path)
if (-not $ServiceKey -and $current -contains "SUPABASE_URL=https://$ProjectRef.supabase.co") {
  $saved = $current | Where-Object { $_ -match '^SUPABASE_SERVICE_ROLE_KEY=(sb_secret_|eyJ).+' } | Select-Object -First 1
  if ($saved) { $ServiceKey = ConvertTo-SecureString $saved.Substring('SUPABASE_SERVICE_ROLE_KEY='.Length) -AsPlainText -Force; Write-Host 'Using the storage key already saved in .env.' }
}
if (-not $ServiceKey) { $ServiceKey = Read-Host 'service_role key of the NEW project, from Project Settings > API Keys (hidden)' -AsSecureString }
$key = (ConvertTo-Plain $ServiceKey).Trim()
if (-not $key) { Write-Host 'No service_role key entered. Nothing was changed.' -ForegroundColor Red; exit 1 }

$updates = [ordered]@{ DATABASE_URL = $url; SUPABASE_URL = "https://$ProjectRef.supabase.co"; SUPABASE_SERVICE_ROLE_KEY = $key }
$EnvFile = (Resolve-Path $EnvFile).Path
$lines = [Collections.Generic.List[string]][IO.File]::ReadAllLines($EnvFile)
foreach ($name in $updates.Keys) {
  $index = $lines.FindIndex([Predicate[string]]{ param($line) $line.StartsWith("$name=") })
  if ($index -ge 0) { $lines[$index] = "$name=$($updates[$name])" } else { $lines.Add("$name=$($updates[$name])") }
}
Copy-Item $EnvFile "$EnvFile.previous" -Force
[IO.File]::WriteAllLines($EnvFile, $lines, (New-Object Text.UTF8Encoding($false)))
Write-Host 'Local .env updated. The old one is saved as .env.previous.' -ForegroundColor Green
if ($NoClipboard) { exit 0 }

Write-Host "`nIn Vercel > sos-erp-backend > Settings > Environment Variables, set these $($updates.Count) variables."
$step = 0
foreach ($name in $updates.Keys) {
  $step++
  Set-Clipboard $updates[$name]
  Write-Host "`n[$step/$($updates.Count)] $name" -ForegroundColor Cyan
  Read-Host 'Its value is on your clipboard. Paste it in Vercel and Save, then press Enter here' | Out-Null
}
Set-Clipboard ' '
Write-Host "`nAll values copied. Now redeploy the backend." -ForegroundColor Green
