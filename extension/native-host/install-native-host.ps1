# 星弦 Native Messaging 宿主安装（需用户手动执行）
# 本脚本只写当前用户 HKCU 注册表并生成 native-host.json；不会自动运行，也不会修改系统级设置。
param(
  [string]$DataRoot = "",
  [int]$BridgePort = 0,
  [string]$BridgeToken = ""
)
$ErrorActionPreference = "Stop"
# 数据根解析与 Host 的 mcp/paths.mjs resolveDataRoot 保持同一顺序：
# XX_DATA_DIR → DSH_HOME\dsh-xingxian → LOCALAPPDATA\dsh-xingxian → ~\.dsh\dsh-xingxian
# 也可显式传 -DataRoot 覆盖；避免 Host 在 DSH_HOME/XX_DATA_DIR 下生成 native-host.json、脚本却写到 LOCALAPPDATA 的错位。
if (-not $DataRoot) {
  if ($env:XX_DATA_DIR -and $env:XX_DATA_DIR.Trim()) { $DataRoot = $env:XX_DATA_DIR.Trim() }
  elseif ($env:DSH_HOME -and $env:DSH_HOME.Trim()) { $DataRoot = Join-Path $env:DSH_HOME.Trim() "dsh-xingxian" }
  elseif ($env:LOCALAPPDATA -and $env:LOCALAPPDATA.Trim()) { $DataRoot = Join-Path $env:LOCALAPPDATA.Trim() "dsh-xingxian" }
  else { $DataRoot = Join-Path (Join-Path $HOME ".dsh") "dsh-xingxian" }
}
$DataRoot = [System.IO.Path]::GetFullPath($DataRoot)
$pluginRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$hostScript = Join-Path $PSScriptRoot "xingxian-native-host.mjs"
if (-not (Test-Path -LiteralPath $hostScript)) { throw "native host script not found: $hostScript" }
$node = (Get-Command node -ErrorAction Stop).Source
$extDir = Join-Path $DataRoot "browser-ext"
New-Item -ItemType Directory -Force -Path $extDir | Out-Null
$wrapper = Join-Path $extDir "xingxian-native-host.cmd"
$hostConfig = Join-Path $extDir "native-host.json"
$content = "@echo off`r`n`"$node`" `"$hostScript`" --config=`"$hostConfig`" %*`r`n"
# 不用 Set-Content -Encoding utf8：Windows PowerShell 5.1 会写 UTF-8 BOM，浏览器解析 Native Messaging 清单/配置时可能拒绝。
[System.IO.File]::WriteAllText($wrapper, $content, [System.Text.Encoding]::ASCII)
if (-not (Test-Path -LiteralPath $hostConfig)) {
  if (-not $BridgeToken) {
    $bytes = New-Object byte[] 32
    # PS5.1/.NET Framework 没有 RandomNumberGenerator.Fill（那是 .NET Core/PS7 API）；用 Create()/GetBytes。
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    $BridgeToken = [Convert]::ToBase64String($bytes)
  }
  $cfg = @{
    extensionId = "imfpbfoondjdpaejgeepilmmkijgjgkn"
    bridgeHost = "127.0.0.1"
    bridgePort = $BridgePort
    bridgeToken = $BridgeToken
    secretFile = "native-secret.txt"
  } | ConvertTo-Json -Depth 4
  [System.IO.File]::WriteAllText($hostConfig, $cfg, (New-Object System.Text.UTF8Encoding($false)))
} else {
  Write-Output "keep existing host config: $hostConfig"
}
$manifestDir = Join-Path $extDir "NativeMessagingHosts"
New-Item -ItemType Directory -Force -Path $manifestDir | Out-Null
$manifestPath = Join-Path $manifestDir "com.xingxian.bridge.json"
$manifest = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot "com.xingxian.bridge.json") -Encoding UTF8 | ConvertFrom-Json
$manifest.path = $wrapper
[System.IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json -Depth 5), (New-Object System.Text.UTF8Encoding($false)))
$regKey = "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.xingxian.bridge"
New-Item -Path $regKey -Force | Out-Null
Set-ItemProperty -Path $regKey -Name "(Default)" -Value $manifestPath
Write-Output "installed native host manifest: $manifestPath"
Write-Output "host config: $hostConfig (bridgePort=$BridgePort)"
Write-Output "先通过星弦 Host POST /dsh-xingxian/api/extension/start 生成 $hostConfig（含 port/token），再运行本脚本注册 current-user NativeMessagingHosts。"