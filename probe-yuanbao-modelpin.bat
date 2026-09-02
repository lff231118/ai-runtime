@echo off
setlocal enabledelayedexpansion
set MANAGED_NODE=C:\Users\xiaoz\.workbuddy\binaries\node\versions\22.22.2
set REPO=D:\vscodeworkefile\workbuddy\ai-runtime
set TSX=%REPO%\node_modules\.bin\tsx.cmd
set LOG=%TEMP%\airuntime-probe.log
set CODE=%TEMP%\airuntime-probe-code.txt

set PATH=%MANAGED_NODE%;%PATH%

REM make sure we run from the repo dir (relative src\cli\index.ts needs this)
cd /d %REPO%

REM enable modelPin dbg logs (BaseWebChatAdapter gates it on AIRUNTIME_DEBUG==='1')
set AIRUNTIME_DEBUG=1

REM 0) kill any process on :8787
echo ## killing any process on :8787
for /f "tokens=5" %%p in ('netstat -ano ^| findstr :8787 ^| findstr LISTENING') do (
  taskkill /PID %%p /F >nul 2>&1
  echo     killed pid %%p
)
timeout /t 2 >nul

REM 1) start serve (AIRUNTIME_DEBUG already set => modelPin dbg logs to stdout), capture to LOG
echo ## starting serve (managed node + tsx, live source; AIRUNTIME_DEBUG=1)
start "airuntime-serve" cmd /c "%TSX% src\cli\index.ts serve > %LOG% 2>&1"

REM 2) wait until server actually responds (poll /run; non-000 means up)
echo ## waiting for server ready (up to 90s)...
set READY=0
for /L %%i in (1,1,90) do (
  curl.exe -s --max-time 5 -o nul -w "%%{http_code}" http://127.0.0.1:8787/api/providers/yuanbao/run > %CODE% 2>nul
  set /p CODENOW=<%CODE%
  if not "!CODENOW!"=="" (
    if not "!CODENOW!"=="000" (
      set READY=1
      echo ## server ready after ~%%i s
      goto :ready
    )
  )
  timeout /t 1 >nul
)
:ready
if "!READY!"=="0" (
  echo [WARN] server did not come up. Dumping log:
  type %LOG%
  goto :end
)

REM 3) launch browser (visible window) via /api/control/start {"offscreen":false}
echo ## launching browser via /api/control/start {"offscreen":false}
echo {"offscreen":false} > %TEMP%\airuntime-ctrl.json
curl.exe -s -X POST http://127.0.0.1:8787/api/control/start -H "Content-Type: application/json" --data-binary "@%TEMP%\airuntime-ctrl.json"
echo.
timeout /t 6 >nul

REM 4) run one yuanbao /run (modelPin will attempt to pin fast-answer before send)
echo ## triggering yuanbao /run
echo {"prompt":"In two or three sentences, explain how an electric kettle boils water, with one everyday observation you can make at home."} > %TEMP%\airuntime-prompt.json
curl.exe -s --max-time 200 -X POST http://127.0.0.1:8787/api/providers/yuanbao/run -H "Content-Type: application/json" --data-binary "@%TEMP%\airuntime-prompt.json"
echo.
timeout /t 2 >nul

REM 5) dump forensic logs
echo.
echo ==================================================
echo === modelPin debug lines (core forensic output) ===
echo ==================================================
findstr /i "modelPin" %LOG%
echo.
echo === [run] / elapsed / truncated (corroboration) ===
findstr /i /c:"[run]" /c:"elapsed" /c:"truncated" %LOG%

echo.
echo ==================================================
echo === model-pin.log (UTF-8 权威取证，避开 GBK 截断) ===
echo ==================================================
if exist data\debug\model-pin.log ( type data\debug\model-pin.log ) else ( echo [WARN] data\debug\model-pin.log 不存在（pinModelTrace 未触发？） )

:end
echo.
echo ## done. serve still running in window "airuntime-serve". To stop: close that window or taskkill /PID (see netstat -ano ^| findstr :8787).
echo ## If modelPin lines above are empty, open the "airuntime-serve" window and copy the raw log, or: type %LOG%
