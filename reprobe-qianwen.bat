@echo off
setlocal enabledelayedexpansion
set MANAGED_NODE=C:\Users\xiaoz\.workbuddy\binaries\node\versions\22.22.2
set REPO=D:\vscodeworkefile\workbuddy\ai-runtime
set TSX=%REPO%\node_modules\.bin\tsx.cmd
set PATH=%MANAGED_NODE%;%PATH%

cd /d %REPO%

set SCEN=%1
if "%SCEN%"=="" set SCEN=a5
if not "%SCEN%"=="baseline" if not "%SCEN%"=="a1" if not "%SCEN%"=="a2" if not "%SCEN%"=="m1" if not "%SCEN%"=="a5" (
  echo [WARN] unknown scenario "%SCEN%", defaulting to a5
  set SCEN=a5
)

REM dedicated probe port -- avoids the stale 8787 serve left by earlier runs
set PROBE_PORT=8790
set AIRUNTIME_DEBUG=1
set AIRUNTIME_HTTP_PORT=%PROBE_PORT%

REM unique prompt per scenario (no reuse -- each run gets a BRAND-NEW question, NOT reused from yuanbao probe)
if "%SCEN%"=="baseline" set RUNPROMPT=In two or three sentences, explain why the daytime sky looks blue, with one everyday observation you can make at home.
if "%SCEN%"=="a1" set RUNPROMPT=In two or three sentences, explain how a microwave oven heats food, with one everyday observation you can make at home.
if "%SCEN%"=="a2" set RUNPROMPT=In two or three sentences, explain why iron rusts when left outdoors, with one everyday observation you can make at home.
if "%SCEN%"=="a5" set RUNPROMPT=In two or three sentences, explain what a seed needs in order to sprout, with one everyday observation you can make at home.
if "%SCEN%"=="m1" set RUNPROMPT=In two or three sentences, explain why ice floats on water, with one simple observation you can make using a glass at home.

REM fresh per-scenario log (no cross-run contamination)
set LOG=%TEMP%\airuntime-probe.%SCEN%.log

REM 0) inject modelPin for scenario (backs up qianwen.ts first)
echo ## injecting modelPin for scenario=%SCEN%
node %REPO%\reprobe-qianwen-modelpin.cjs inject %SCEN%
if errorlevel 1 goto :restore

REM 1) make sure PROBE_PORT is free (kill any stale serve on it)
echo ## clearing port %PROBE_PORT%
for /f "tokens=5" %%p in ('netstat -ano ^| findstr :%PROBE_PORT% ^| findstr LISTENING') do (
  taskkill /PID %%p /F >nul 2>&1
  echo     killed pid %%p on %PROBE_PORT%
)
timeout /t 2 >nul

REM 2) start serve on PROBE_PORT (AIRUNTIME_DEBUG=1), capture to fresh LOG
echo ## starting serve on port %PROBE_PORT% (AIRUNTIME_DEBUG=1)
start "airuntime-serve" cmd /c "%TSX% src\cli\index.ts serve --port %PROBE_PORT% > "%LOG%" 2>&1"

REM 3) wait until /api/health returns 200 (real readiness, ~10-30s for tsx compile)
echo ## waiting for server ready (up to 120s)...
set READY=0
for /L %%i in (1,1,120) do (
  set CODE=000
  for /f "delims=" %%c in ('curl.exe -s --max-time 5 -o nul -w "%%{http_code}" http://127.0.0.1:%PROBE_PORT%/api/health') do set CODE=%%c
  if "!CODE!"=="200" (
    set READY=1
    echo ## server ready after ~%%i s
    goto :ready
  )
  timeout /t 1 >nul
)
:ready
if "!READY!"=="0" (
  echo [WARN] server did not come up. Dumping log:
  type "%LOG%"
  goto :restore
)

REM 4) launch browser (visible window) via /api/control/start
echo ## launching browser via /api/control/start {"offscreen":false}
echo {"offscreen":false} > %TEMP%\airuntime-ctrl.json
curl.exe -s -X POST http://127.0.0.1:%PROBE_PORT%/api/control/start -H "Content-Type: application/json" --data-binary "@%TEMP%\airuntime-ctrl.json"
echo.
timeout /t 6 >nul

REM 5) run one qianwen /run (modelPin will attempt to pin before send)
echo ## triggering qianwen /run (scenario=%SCEN%)
echo {"prompt":"%RUNPROMPT%"} > %TEMP%\airuntime-prompt.json
curl.exe -s --max-time 200 -X POST http://127.0.0.1:%PROBE_PORT%/api/providers/qianwen/run -H "Content-Type: application/json" --data-binary "@%TEMP%\airuntime-prompt.json"
echo.
timeout /t 2 >nul

REM 6) save NEW model-pin lines to per-scenario file
node %REPO%\reprobe-qianwen-modelpin.cjs save %SCEN%

REM 7) stop the serve we started (cleanup probe port)
echo ## stopping probe serve (cleanup port %PROBE_PORT%)
for /f "tokens=5" %%p in ('netstat -ano ^| findstr :%PROBE_PORT% ^| findstr LISTENING') do ( taskkill /PID %%p /F >nul 2>&1 )
timeout /t 1 >nul

:restore
echo ## restoring qianwen.ts to factory default
node %REPO%\reprobe-qianwen-modelpin.cjs restore

echo.
echo ## done. scenario=%SCEN%. New model-pin log: data\debug\model-pin.%SCEN%.log
echo.
echo === modelPin debug lines (THIS run, extracted to UTF-8 file) ===
node %REPO%\reprobe-qianwen-modelpin.cjs dbg %SCEN%
echo.
echo === model-pin.%SCEN%.log (UTF-8 forensic, pinModelTrace output) ===
if exist data\debug\model-pin.%SCEN%.log ( type data\debug\model-pin.%SCEN%.log ) else ( echo [WARN] not found )

echo.
echo ## cleaning any stale 8787 serve (so future GUI uses fresh working-tree code)
for /f "tokens=5" %%p in ('netstat -ano ^| findstr :8787 ^| findstr LISTENING') do ( taskkill /PID %%p /F >nul 2>&1 & echo     killed stale pid %%p on 8787 )
