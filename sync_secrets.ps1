param(
    [string]$EnvFile = ".env"
)

$ErrorActionPreference = "Stop"

foreach ($p in @("C:\Program Files\Git\cmd", "C:\Program Files\nodejs", "$env:LOCALAPPDATA\Programs\gh\bin")) {
    if ((Test-Path $p) -and -not ($env:Path -split ";" | Where-Object { $_ -eq $p })) {
        $env:Path = "$p;$env:Path"
    }
}
$winRootsPem = "C:\Users\RudenkoVyacI\.gemini\antigravity\brain\7f1abbe0-45ee-4e11-958e-3bd979e4053a\scratch\win_roots.pem"
if (-not $env:NODE_EXTRA_CA_CERTS -and (Test-Path $winRootsPem)) {
    $env:NODE_EXTRA_CA_CERTS = $winRootsPem
}

if (-not (Test-Path $EnvFile)) {
    throw "Env file not found: $EnvFile"
}

$vars = @{}
foreach ($line in Get-Content $EnvFile) {
    $trimmed = $line.Trim()
    if (-not $trimmed -or $trimmed.StartsWith("#")) { continue }
    $idx = $trimmed.IndexOf("=")
    if ($idx -lt 1) { continue }
    $key = $trimmed.Substring(0, $idx).Trim()
    $val = $trimmed.Substring($idx + 1).Trim()
    if ($val) {
        $vars[$key] = $val
    }
}

$stationKeys = @(
    "ECOFLOW_ACCESS_KEY",
    "ECOFLOW_SECRET_KEY",
    "ECOFLOW_SN",
    "ECOFLOW_AUTO_CONTROL",
    "ECOFLOW_SURVIVAL_AC_OFF",
    "OUKITEL_EMAIL",
    "OUKITEL_PASSWORD",
    "OUKITEL_REGION",
    "OUKITEL_AUTO_CONTROL"
)

$workerExtraKeys = @(
    "ECOFLOW_ACCESS_KEY",
    "ECOFLOW_SECRET_KEY",
    "ECOFLOW_SN",
    "ECOFLOW_AUTO_CONTROL",
    "OUKITEL_EMAIL",
    "OUKITEL_PASSWORD",
    "OUKITEL_REGION",
    "OUKITEL_AUTO_CONTROL"
)

Write-Host "Syncing station secrets to GitHub Actions..."
foreach ($k in $stationKeys) {
    if ($vars.ContainsKey($k)) {
        $vars[$k] | gh secret set $k
        if ($LASTEXITCODE -ne 0) { throw "gh secret set $k failed with exit code $LASTEXITCODE" }
        Write-Host "  [GitHub] $k updated"
    }
}

Write-Host "Syncing station secrets to Cloudflare Worker..."
Push-Location (Join-Path $PSScriptRoot "worker")
try {
    $wranglerBin = Join-Path (Get-Location) "node_modules\.bin\wrangler.cmd"
    if (-not (Test-Path $wranglerBin)) { $wranglerBin = "npx.cmd" }
    foreach ($k in $workerExtraKeys) {
        if ($vars.ContainsKey($k)) {
            if ($wranglerBin -eq "npx.cmd") {
                $vars[$k] | npx.cmd wrangler secret put $k
            } else {
                $vars[$k] | & $wranglerBin secret put $k
            }
            if ($LASTEXITCODE -ne 0) { throw "wrangler secret put $k failed with exit code $LASTEXITCODE" }
            Write-Host "  [Worker] $k updated"
        }
    }
} finally {
    Pop-Location
}

Write-Host "Done! Station Zero-Touch mode will activate on the next check or button press."
