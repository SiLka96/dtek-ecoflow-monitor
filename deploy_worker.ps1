param(
    [string]$EnvFile = ".env",
    [string]$GhDispatchToken = ""
)

$ErrorActionPreference = "Stop"

foreach ($p in @("C:\Program Files\nodejs", "$env:LOCALAPPDATA\Programs\gh\bin")) {
    if ((Test-Path $p) -and -not ($env:Path -split ";" | Where-Object { $_ -eq $p })) {
        $env:Path = "$p;$env:Path"
    }
}
$winRootsPem = "C:\Users\RudenkoVyacI\.gemini\antigravity\brain\7f1abbe0-45ee-4e11-958e-3bd979e4053a\scratch\win_roots.pem"
if (-not $env:NODE_EXTRA_CA_CERTS -and (Test-Path $winRootsPem)) {
    $env:NODE_EXTRA_CA_CERTS = $winRootsPem
}

$repoRoot = $PSScriptRoot
$envPath = Join-Path $repoRoot $EnvFile
if (-not (Test-Path $envPath)) {
    throw "Env file not found: $envPath"
}

$vars = @{}
foreach ($line in Get-Content $envPath) {
    $trimmed = $line.Trim()
    if (-not $trimmed -or $trimmed.StartsWith("#")) { continue }
    $idx = $trimmed.IndexOf("=")
    if ($idx -lt 1) { continue }
    $key = $trimmed.Substring(0, $idx).Trim()
    $val = $trimmed.Substring($idx + 1).Trim()
    if ($val) { $vars[$key] = $val }
}

if (-not $vars["GIST_TOKEN"]) {
    $ghTok = (& gh auth token 2>$null)
    if ($ghTok) { $vars["GIST_TOKEN"] = $ghTok.Trim() }
}

if ($GhDispatchToken) {
    $vars["GH_DISPATCH_TOKEN"] = $GhDispatchToken.Trim()
} elseif (-not $vars["GH_DISPATCH_TOKEN"]) {
    $sec = Read-Host -AsSecureString "Enter GH_DISPATCH_TOKEN (Fine-Grained PAT with Contents: Read & write on SiLka96/dtek-ecoflow-monitor)"
    $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
    try {
        $entered = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
    } finally {
        [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
    if ($entered) { $vars["GH_DISPATCH_TOKEN"] = $entered.Trim() }
}

if (-not $vars["WEBHOOK_SECRET"]) {
    $bytes = New-Object byte[] 32
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $vars["WEBHOOK_SECRET"] = ([System.BitConverter]::ToString($bytes) -replace "-", "").ToLowerInvariant()
    Add-Content -Path $envPath -Value "`nWEBHOOK_SECRET=$($vars['WEBHOOK_SECRET'])"
    Write-Host "Generated WEBHOOK_SECRET and saved to .env"
}

$workerDir = Join-Path $repoRoot "worker"
Push-Location $workerDir
try {
    $wrangler = Join-Path $workerDir "node_modules\.bin\wrangler.cmd"
    if (-not (Test-Path $wrangler)) {
        npm.cmd install --no-audit --no-fund
    }

    $whoamiOut = (& $wrangler whoami 2>&1 | Out-String)
    if ($LASTEXITCODE -ne 0 -or $whoamiOut -match "not authenticated") {
        Write-Host "Opening browser for Cloudflare login..."
        & $wrangler login
        if ($LASTEXITCODE -ne 0) { throw "wrangler login failed with exit code $LASTEXITCODE" }
    }

    $requiredSecrets = @(
        "TELEGRAM_BOT_TOKEN",
        "TELEGRAM_CHAT_ID",
        "WEBHOOK_SECRET",
        "GIST_ID",
        "GIST_TOKEN",
        "GH_DISPATCH_TOKEN"
    )
    $optionalSecrets = @(
        "ECOFLOW_ACCESS_KEY",
        "ECOFLOW_SECRET_KEY",
        "ECOFLOW_SN",
        "ECOFLOW_AUTO_CONTROL",
        "OUKITEL_EMAIL",
        "OUKITEL_PASSWORD",
        "OUKITEL_REGION",
        "OUKITEL_AUTO_CONTROL"
    )

    foreach ($k in ($requiredSecrets + $optionalSecrets)) {
        if ($vars.ContainsKey($k) -and $vars[$k]) {
            $vars[$k] | & $wrangler secret put $k
            if ($LASTEXITCODE -ne 0) { throw "wrangler secret put $k failed with exit code $LASTEXITCODE" }
            Write-Host "  [Worker] $k uploaded"
        }
    }

    Write-Host "Deploying Cloudflare Worker..."
    $deployOut = & $wrangler deploy 2>&1 | Out-String
    Write-Host $deployOut
    if ($LASTEXITCODE -ne 0) { throw "wrangler deploy failed with exit code $LASTEXITCODE" }
    if ($deployOut -match "(https://[a-zA-Z0-9._-]+\.workers\.dev)") {
        $workerUrl = $matches[1]
    } else {
        throw "Could not parse *.workers.dev URL from wrangler deploy output."
    }
} finally {
    Pop-Location
}

Write-Host "Registering Telegram Webhook -> $workerUrl"
$botToken = $vars["TELEGRAM_BOT_TOKEN"]
$payload = @{
    url = $workerUrl
    secret_token = $vars["WEBHOOK_SECRET"]
    allowed_updates = @("message", "callback_query")
} | ConvertTo-Json -Compress

$resp = Invoke-RestMethod -Uri "https://api.telegram.org/bot$botToken/setWebhook" -Method Post -ContentType "application/json" -Body $payload
Write-Host "setWebhook result: $($resp | ConvertTo-Json -Compress)"
