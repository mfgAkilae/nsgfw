param([Parameter(Mandatory)][string]$Destination)
$ErrorActionPreference = "Stop"
$mem = Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory
$drives = Get-PSDrive C,E
$vm = (wsl -d docker-desktop -- grep MemAvailable /proc/meminfo) -split '\s+'
$engine = (docker --context desktop-linux info --format '{{.CgroupVersion}} {{.NCPU}} {{.MemTotal}} {{.OSType}}') -split '\s+'
$sample = [ordered]@{
    utc = [DateTime]::UtcNow.ToString("o")
    hostAvailableMiB = $mem.AvailableMBytes
    commitFreeBytes = $mem.CommitLimit - $mem.CommittedBytes
    cFreeBytes = $drives[0].Free
    eFreeBytes = $drives[1].Free
    vmAvailableKiB = [long]$vm[1]
    engine = $engine
}
$sample | ConvertTo-Json | Set-Content -Encoding utf8 -LiteralPath $Destination
if ($mem.AvailableMBytes -lt 24576 -or $sample.commitFreeBytes -lt 24GB -or
    ($drives | Where-Object Free -lt 12GB) -or $sample.vmAvailableKiB -lt 25165824 -or
    $engine[0] -ne "2" -or [int]$engine[1] -lt 8 -or [long]$engine[2] -lt 24GB -or
    $engine[3] -ne "linux") { throw "Windows or Docker Desktop headroom gate failed" }
