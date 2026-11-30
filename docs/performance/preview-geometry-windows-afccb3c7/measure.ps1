param([Parameter(Mandatory)][string]$Root)
$ErrorActionPreference = "Stop"
$data = Get-Content -Raw -LiteralPath (Join-Path $Root provenance.json) | ConvertFrom-Json
$env:BENCH_BASE_IMAGE = $data.A.image
foreach ($arm in "A","B") {
    $stage = $data.$arm
    $tree = docker --context desktop-linux image inspect $stage.image --format '{{index .Config.Labels "nsgfw.source-tree"}}'
    if ($LASTEXITCODE -ne 0 -or $tree -ne $stage.tree) {throw "$arm image tree mismatch"}
    & "$PSScriptRoot/gates.ps1" (Join-Path $Root "gates-$arm.json")
    $path = Join-Path $Root "arm-$arm"
    if (Get-ChildItem -LiteralPath $path -Directory -Filter "full-*") {throw "$arm already ran"}
    python (Join-Path $path run.py) full $stage.image
    $rc = $LASTEXITCODE
    $run = @(Get-ChildItem -LiteralPath $path -Directory -Filter "full-*")
    if ($run.Count -ne 1 -or $rc -notin 0,1) {throw "$arm runner exit $rc"}
    $dir = $run[0].FullName
    foreach ($file in "client","reference") {
        $log = Join-Path $dir "$file.log"
        if (!(Test-Path -LiteralPath $log)) {throw "$arm $file missing"}
    }
    $refs = @(Select-String -SimpleMatch '"phase":"reference"' -Path (Join-Path $dir reference.log))
    $outcome = @(Get-Content (Join-Path $dir client.log) | Where-Object {$_ -match '"samples":20'} |
        ForEach-Object {($_ -split ' ',2)[1] | ConvertFrom-Json})
    $refState = (Get-Content (Join-Path $dir state-reference.log) -Raw)
    if ($refs.Count -ne 24 -or $outcome.Count -ne 1 -or $outcome[0].errors -ne 0 -or
        $outcome[0].timeouts -ne 0 -or $refState -notmatch '"ExitCode":0' -or
        (Test-Path -LiteralPath (Join-Path $dir pressure.json)) -or
        (Test-Path -LiteralPath (Join-Path $dir probe-failure.txt))) {throw "$arm evidence incomplete"}
    Write-Output "$arm 20 REST samples, 24 reference records, SLO passed=$($outcome[0].passed)"
}
