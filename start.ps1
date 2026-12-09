# Start the whole lab environment. Run it again any time; it only starts what is not running.
$ErrorActionPreference = "Continue"
Set-Location $PSScriptRoot

docker info 2>&1 | Out-Null
if ($LASTEXITCODE -ne 0) {
    Write-Host "Docker is not running. Start Docker Desktop, wait until it says it is running, and try again." -ForegroundColor Red
    exit 1
}

$port = 8800
if (Test-Path "labs/stack/.env") {
    $m = Select-String -Path "labs/stack/.env" -Pattern '^LAB_PORTAL_PORT=(\d+)' | Select-Object -Last 1
    if ($m) { $port = $m.Matches[0].Groups[1].Value }
}

Write-Host "Starting the lab environment. The first time this downloads and builds everything,"
Write-Host "which takes 10 to 20 minutes. After that it takes about a minute."
Write-Host ""
# A download that breaks halfway (a flaky connection, a VPN, a proxy) is the usual reason a start
# fails. What was downloaded is kept, so trying again continues where it stopped.
$ok = $false
foreach ($attempt in 1..4) {
    docker compose -f labs/stack/docker-compose.yml up -d --wait
    if ($LASTEXITCODE -eq 0) { $ok = $true; break }
    if ($attempt -lt 4) {
        Write-Host ""
        Write-Host "That attempt stopped halfway (often a broken download). Trying again in 10 seconds: attempt $($attempt + 1) of 4." -ForegroundColor Yellow
        Start-Sleep -Seconds 10
    }
}
if (-not $ok) {
    Write-Host ""
    Write-Host "It still does not start. If the errors mention pulling or a download: check your connection," -ForegroundColor Red
    Write-Host "switch off VPN, and run this script again. Otherwise show the output to the trainer." -ForegroundColor Red
    exit 1
}

Write-Host ""
Write-Host "  The lab environment is running."
Write-Host ""
Write-Host "      http://localhost:$port" -ForegroundColor Green
Write-Host ""
Write-Host "  Open that address in your browser. Everything else happens there."
Write-Host "  To stop: .\stop.ps1   (your work and your data are kept)"
Start-Process "http://localhost:$port"
