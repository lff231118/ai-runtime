# probe-yuanbao-modelpin.ps1
# PURPOSE: run one yuanbao /run under headed + AIRUNTIME_DEBUG=1, capture modelPin dbg logs.
# USAGE:   powershell -ExecutionPolicy Bypass -File D:\vscodeworkefile\workbuddy\ai-runtime\probe-yuanbao-modelpin.ps1
# SAFE: observation only; does NOT modify code or commit. serve stays in background afterwards.

$ErrorActionPreference = 'Stop'
$MANAGED_NODE = 'C:\Users\xiaoz\.workbuddy\binaries\node\versions\22.22.2'
$REPO         = 'D:\vscodeworkefile\workbuddy\ai-runtime'
$SCRIPT       = 'src\cli\index.ts'
$LOG          = "$env:TEMP\airuntime-probe.log"
$ERRLOG       = "$env:TEMP\airuntime-probe.err"
$TSX          = "$REPO\node_modules\.bin\tsx.cmd"

# make child tsx/serve use the managed node
$env:PATH = "$MANAGED_NODE;$env:PATH"

# 0) clear old logs + kill any process on :8787
Remove-Item $LOG, $ERRLOG -ErrorAction SilentlyContinue
Write-Host '## killing any process on :8787'
netstat -ano | findstr :8787 | ForEach-Object {
  $l = $_.Trim()
  if ($l -match '^\s*TCP.*:8787\s+.*LISTENING\s+(\d+)\s*$') {
    $oldPid = $Matches[1]
    if ($oldPid -match '^\d+$') {
      try { Stop-Process -Id $oldPid -Force -ErrorAction Stop; Write-Host "    killed pid $oldPid" }
      catch { Write-Host "    warn: could not kill pid $oldPid : $_" }
    }
  }
}

# 1) start serve (--debug sets AIRUNTIME_DEBUG=1 -> modelPin dbg logs go to stdout)
Write-Host '## starting serve --debug (managed node + tsx, live source, AIRUNTIME_DEBUG=1)'
$serve = Start-Process -FilePath $TSX -ArgumentList "$SCRIPT serve --debug" `
  -WorkingDirectory $REPO -WindowStyle Hidden `
  -RedirectStandardOutput $LOG -RedirectStandardError $ERRLOG -PassThru
Write-Host "    serve PID = $($serve.Id)"

# 2) wait for startup diagnose line (confirms 180s cap + process up)
Write-Host '## waiting for startup diagnose line (up to 30s)...'
$started = $false
for ($i = 0; $i -lt 60; $i++) {
  if (Test-Path $LOG) {
    $line = Get-Content $LOG -Tail 1 -ErrorAction SilentlyContinue
    if ($line -match 'resolved hardCapMs') {
      Write-Host "    $line"
      if ($line -match '180000') { Write-Host '    [OK] A confirmed: default hard-cap = 180s' }
      $started = $true; break
    }
  }
  Start-Sleep -Seconds 1
}
if (-not $started) { Write-Host '    [WARN] startup line not seen; proceeding anyway' }

# 3) launch browser (visible window, offscreen:false)
Write-Host '## launching browser (visible window) via /api/control/start {"offscreen":false}'
$ctrlBody = "$env:TEMP\airuntime-ctrl.json"
[System.IO.File]::WriteAllText($ctrlBody, '{"offscreen":false}', [System.Text.Encoding]::UTF8)
curl.exe -s -X POST http://127.0.0.1:8787/api/control/start -H 'Content-Type: application/json' --data-binary "@$ctrlBody"
Write-Host ''
Start-Sleep -Seconds 6

# 4) run one yuanbao /run (UTF-8 file delivery avoids PowerShell->curl Chinese mojibake)
Write-Host '## triggering yuanbao /run (modelPin will attempt to pin fast-answer before send)'
$promptBody = "$env:TEMP\airuntime-prompt.json"
$promptJson = '{"prompt":"In two or three sentences, explain how an electric kettle boils water, with one everyday observation you can make at home."}'
[System.IO.File]::WriteAllText($promptBody, $promptJson, [System.Text.Encoding]::UTF8)
$resp = curl.exe -s --max-time 200 -X POST http://127.0.0.1:8787/api/providers/yuanbao/run `
  -H 'Content-Type: application/json' --data-binary "@$promptBody"
Write-Host "    /run response: $resp"
Start-Sleep -Seconds 1

# 5) extract modelPin forensic logs (core output of this probe)
Write-Host ''
Write-Host '=================================================='
Write-Host '=== modelPin debug lines (core forensic output) ==='
Write-Host '=================================================='
if (Test-Path $LOG) {
  Get-Content $LOG -Encoding UTF8 | Select-String 'modelPin' | ForEach-Object { Write-Host "    $($_.Line)" }
  Write-Host ''
  Write-Host '=== [run] / elapsed / truncated (corroboration) ==='
  Get-Content $LOG -Encoding UTF8 | Select-String '\[run\]|elapsed|truncated' | ForEach-Object { Write-Host "    $($_.Line)" }
} else {
  Write-Host "    [ERR] log file not found: $LOG"
}

Write-Host ''
Write-Host "## done. serve still running in background (PID $($serve.Id))."
Write-Host '    To stop it later:  netstat -ano | findstr :8787   then   taskkill /PID (the pid) /F'
Write-Host ''
Write-Host 'Please paste the whole "modelPin debug lines" block back.'
Write-Host 'Focus on:'
Write-Host '  - candidate node count = N, and each node tag/class/active/text'
Write-Host '  - whether current trigger text is "expert mode"'
Write-Host '  - whether log says "attempted switch FROM X TO fast-answer" or "switch failed"'
Write-Host '  - whether task-mode pill shows [active] warning'
