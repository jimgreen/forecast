param(
    [string]$Python = "",
    [ValidateSet("streamable-http", "sse", "stdio")]
    [string]$Transport = "streamable-http",
    [string]$BindHost = "",
    [int]$Port = 0,
    [string]$Workspace = "",
    [string]$Runtime = "",
    [string]$Scene = "",
    [ValidateSet("DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL")]
    [string]$LogLevel = "WARNING",
    [switch]$Stateful,
    [switch]$SseResponse,
    [switch]$Foreground
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$Launcher = Join-Path $Root "scripts\run_mcp_server.py"

# 优先使用本地 .venv\Scripts\python.exe，缺失时回退系统 python
if (-not $Python) {
    $VenvPy = Join-Path $Root ".venv\Scripts\python.exe"
    if (Test-Path -LiteralPath $VenvPy) {
        $Python = $VenvPy
    } else {
        $Python = "python"
    }
}
$PythonExe = (Get-Command $Python -ErrorAction Stop).Source

$RunArgs = @("-X", "utf8", $Launcher, "--transport", $Transport, "--log-level", $LogLevel)
if ($Workspace) { $RunArgs += @("--workspace", $Workspace) }
if ($Runtime) { $RunArgs += @("--runtime", $Runtime) }
if ($Scene) { $RunArgs += @("--scene", $Scene) }
if ($Stateful) { $RunArgs += "--stateful" }
if ($SseResponse) { $RunArgs += "--sse-response" }

# stdio 模式严禁转后台，且严禁向 stdout 打印任何干扰 JSON-RPC 通信的文本
if ($Transport -eq "stdio") {
    Push-Location $Root
    try {
        & $PythonExe @RunArgs
        exit $LASTEXITCODE
    } finally {
        Pop-Location
    }
}

# HTTP/SSE 模式未显式指定主机/端口时，从 config.py 读取默认值
if (-not $BindHost -or $Port -le 0) {
    $cfgJson = & $PythonExe -X utf8 -c "import json, sys; sys.path.insert(0, r'$Root'); import config; print(json.dumps({'host': config.get_host(), 'port': config.get_port('mcp')}))"
    if ($LASTEXITCODE -eq 0 -and $cfgJson) {
        $cfg = $cfgJson | ConvertFrom-Json
        if (-not $BindHost) { $BindHost = [string]$cfg.host }
        if ($Port -le 0) { $Port = [int]$cfg.port }
    } else {
        if (-not $BindHost) { $BindHost = "127.0.0.1" }
        if ($Port -le 0) { $Port = 18766 }
    }
}

$ProbeHost = if ($BindHost -in @("0.0.0.0", "::", "[::]")) { "127.0.0.1" } else { $BindHost }
$EndpointUrl = "http://$ProbeHost`:$Port/mcp"
$RunArgs += @("--host", $BindHost, "--port", "$Port")

$listener = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
if ($listener.Count -gt 0) {
    $existing = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $listener[0].OwningProcess) -ErrorAction SilentlyContinue
    if ($existing -and ($existing.CommandLine -like "*run_mcp_server.py*" -or $existing.CommandLine -like "*forecast_pipeline.mcp_server*")) {
        Write-Host "Forecast MCP 服务已在运行: $EndpointUrl (PID=$($existing.ProcessId))"
        exit 0
    }
    throw "端口 $Port 已被其他服务占用"
}

if ($Foreground) {
    $RunArgs += "--foreground"
    Write-Host "正在前台启动 Forecast MCP 服务 ($Transport): $EndpointUrl (Ctrl+C 停止)"
} else {
    $RunArgs += "--daemon"
}

Push-Location $Root
try {
    & $PythonExe @RunArgs
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
