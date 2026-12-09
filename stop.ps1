# Stop the lab environment. Your files, your key and the lab data are kept.
# To also throw the lab data away: .\stop.ps1 -Wipe
param([switch]$Wipe)
Set-Location $PSScriptRoot
if ($Wipe) {
    docker compose -f labs/stack/docker-compose.yml --profile showcase down --volumes
} else {
    docker compose -f labs/stack/docker-compose.yml --profile showcase stop
}
