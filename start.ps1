param(
    [string]$Python = "",
    [string]$BindHost = "",
    [int]$Port = 0,
    [string]$Workspace = "",
    [string]$Runtime = "",
    [string]$Scene = "",
    [switch]$Foreground
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path

if (-not $Python) {
    $VenvPy = Join-Path $Root ".venv\Scripts\python.exe"
    if (Test-Path -LiteralPath $VenvPy) {
        $Python = $VenvPy
    } else {
        $Python = "python"
    }
}

# 未显式指定主机/端口时统一从 config.py 读取默认值
if (-not $BindHost -or $Port -le 0) {
    $cfgJson = & $Python -X utf8 -c "import json, sys; sys.path.insert(0, r'$Root'); import config; print(json.dumps({'host': config.get_host(), 'port': config.get_port('web')}))"
    if ($LASTEXITCODE -eq 0 -and $cfgJson) {
        $cfg = $cfgJson | ConvertFrom-Json
        if (-not $BindHost) { $BindHost = [string]$cfg.host }
        if ($Port -le 0) { $Port = [int]$cfg.port }
    } else {
        if (-not $BindHost) { $BindHost = "127.0.0.1" }
        if ($Port -le 0) { $Port = 18765 }
    }
}

$ProbeHost = if ($BindHost -in @("0.0.0.0", "::", "[::]")) { "127.0.0.1" } else { $BindHost }
$HealthUrl = "http://$ProbeHost`:$Port/api/health"

$LogDir = Join-Path $Root "logs"
if (-not (Test-Path -LiteralPath $LogDir)) {
    New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
}
$PidFile = Join-Path $LogDir "forecast_web.pid"

try {
    $resp = Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 2
    if ($resp.status -eq "ok" -or $resp.ok -eq $true -or $resp.port -eq $Port) {
        $listener = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
        if ($listener.Count -gt 0) {
            Set-Content -LiteralPath $PidFile -Value "$($listener[0].OwningProcess)" -Encoding Ascii
        }
        Write-Host "Forecast 预测平台服务已在运行: http://$ProbeHost`:$Port/"
        exit 0
    }
    throw "端口 $Port 已被其他服务占用"
} catch {
    if ($_.Exception.Message -like "*占用*") { throw }
}

$Entry = Join-Path $Root "scripts\serve_web.py"
$baseArgs = @("-X", "utf8", $Entry, "--foreground", "--host", $BindHost, "--port", "$Port")
if ($Workspace) { $baseArgs += @("--workspace", $Workspace) }
if ($Runtime) { $baseArgs += @("--runtime", $Runtime) }
if ($Scene) { $baseArgs += @("--scene", $Scene) }

if ($Foreground) {
    Write-Host "正在前台启动 Forecast 预测平台服务: http://$ProbeHost`:$Port/ (Ctrl+C 停止)"
    Push-Location $Root
    try {
        & $Python @baseArgs
        exit $LASTEXITCODE
    } finally {
        Pop-Location
    }
}

$OutLog = Join-Path $LogDir "forecast_web.stdout.log"
$ErrLog = Join-Path $LogDir "forecast_web.stderr.log"

$proc = Start-Process -FilePath $Python `
    -ArgumentList $baseArgs `
    -WorkingDirectory $Root `
    -WindowStyle Hidden `
    -RedirectStandardOutput $OutLog `
    -RedirectStandardError $ErrLog `
    -PassThru

for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Milliseconds 300
    if ($proc.HasExited) {
        $errText = if (Test-Path -LiteralPath $ErrLog) { Get-Content -LiteralPath $ErrLog -Raw -ErrorAction SilentlyContinue } else { "" }
        throw "Forecast 服务启动失败 (退出码 $($proc.ExitCode)): $errText"
    }
    try {
        $resp = Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 2
        if ($resp.status -eq "ok" -or $resp.ok -eq $true -or $resp.port -eq $Port) {
            Set-Content -LiteralPath $PidFile -Value "$($proc.Id)" -Encoding Ascii
            Write-Host "Forecast 预测平台服务启动成功: http://$ProbeHost`:$Port/ (PID=$($proc.Id)，已脱离后台运行)"
            Write-Host "日志: $OutLog"
            exit 0
        }
    } catch {}
}

if (-not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
throw "Forecast 服务启动超时，请检查日志: $ErrLog"
