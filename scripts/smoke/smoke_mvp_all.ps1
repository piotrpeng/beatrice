# One-shot MVP automated acceptance (no Electron UI).
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $Root

function Run-Step($Name, $Cmd) {
  Write-Host "==> $Name"
  Invoke-Expression $Cmd
  if ($LASTEXITCODE -ne 0) { throw "failed: $Name exit=$LASTEXITCODE" }
}

Run-Step "server smoke_fs" "python server/tests/smoke_fs.py"
Run-Step "product mode C1/C2/C7" "node scripts/smoke/smoke_awb_product_mode.mjs"
Run-Step "phase5 hardening" "python scripts/smoke/smoke_awb_hardening.py"
Run-Step "admin api" "python scripts/smoke/smoke_admin_api.py"

$BridgesExercised = $true

if ($env:AWB_SMOKE_SERVER_URL -and $env:AWB_SMOKE_TOKEN) {
  Run-Step "ccmgr bridge" "node scripts/smoke/smoke_awb_ccmgr_bridge.mjs $env:AWB_SMOKE_SERVER_URL $env:AWB_SMOKE_TOKEN"
} else {
  Write-Host "!! NOT EXERCISED: ccmgr bridge needs AWB_SMOKE_SERVER_URL + AWB_SMOKE_TOKEN"
  $BridgesExercised = $false
}

if ($env:AWB_SMOKE_SERVER_URL -and $env:AWB_SMOKE_TOKEN) {
  Run-Step "codex bridge" "node scripts/smoke/smoke_awb_codex_bridge.mjs $env:AWB_SMOKE_SERVER_URL $env:AWB_SMOKE_TOKEN"
} else {
  Write-Host "!! NOT EXERCISED: codex bridge needs AWB_SMOKE_SERVER_URL + AWB_SMOKE_TOKEN"
  $BridgesExercised = $false
}

if (-not $BridgesExercised) {
  Write-Host "!! 桥接 smoke 未全部跑到，不打印 SMOKE_MVP_ALL_OK（设置 AWB_SMOKE_SERVER_URL + AWB_SMOKE_TOKEN 后重跑）"
  exit 1
}

Write-Host "SMOKE_MVP_ALL_OK"
