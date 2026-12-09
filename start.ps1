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
docker compose -f labs/stack/docker-compose.yml up -d --wait
if ($LASTEXITCODE -ne 0) {
    Write-Host "Something did not start. Run this script once more; if it fails again, show the output to the trainer." -ForegroundColor Red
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
