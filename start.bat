@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
if defined PHYMATHIA_PORT (
    set PORT=%PHYMATHIA_PORT%
) else (
    set PORT=5050
)
set VENV_DIR=.venv-windows
set PY=%VENV_DIR%\Scripts\python.exe
set DEPS_MARKER=%VENV_DIR%\.deps_installed
set URL=http://127.0.0.1:%PORT%

set NEED_INSTALL=1
if exist "%PY%" if exist "%DEPS_MARKER%" (
    for /f "usebackq delims=" %%H in (`"%PY%" -c "import hashlib;print(hashlib.sha256(open('pyproject.toml','rb').read()).hexdigest())" 2^>nul`) do set CUR_HASH=%%H
    set /p SAVED_HASH=<"%DEPS_MARKER%"
)
if defined CUR_HASH if defined SAVED_HASH if "%CUR_HASH%"=="%SAVED_HASH%" (
    set NEED_INSTALL=0
)

if "%NEED_INSTALL%"=="1" (
    echo 正在准备 Python 依赖（首次运行或依赖变更需联网，可能需要几分钟）...
    if not exist "%PY%" (
        where py >nul 2>nul
        if errorlevel 1 (
            python -m venv "%VENV_DIR%"
        ) else (
            py -3 -m venv "%VENV_DIR%"
        )
        if errorlevel 1 (
            echo 创建虚拟环境失败：请确认已安装 Python 3.11+。
            pause
            exit /b 1
        )
    )
    "%PY%" -m pip install --upgrade pip
    "%PY%" -m pip install .
    if errorlevel 1 (
        echo 依赖安装失败，请检查网络后重试。
        pause
        exit /b 1
    )
    "%PY%" -c "import hashlib,pathlib;pathlib.Path(r'%DEPS_MARKER%').write_text(hashlib.sha256(open('pyproject.toml','rb').read()).hexdigest(),encoding='utf-8')"
)

rem 轮询 /health，服务真正就绪后再打开浏览器（最多等 60 秒，避免先开页面后起服务）
start /min powershell -NoProfile -WindowStyle Hidden -Command "for($i=0;$i -lt 60;$i++){try{$null = Invoke-WebRequest -UseBasicParsing -TimeoutSec 1 'http://127.0.0.1:%PORT%/health'; Start-Process '%URL%'; break}catch{Start-Sleep -Seconds 1}}"

echo PhyMathia 启动中: %URL%
echo 关闭本窗口即停止服务
"%PY%" src\main.py -p %PORT%
echo.
echo 服务已停止（若属意外退出，请截屏上方报错信息）
pause
