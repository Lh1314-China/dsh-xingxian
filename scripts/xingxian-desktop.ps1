<#
星弦（dsh-xingxian）桌面 worker · Windows PowerShell 5.1 常驻后端
- 协议：stdin 每行一个 JSON 请求 {"id":N,"action":"...","args":{...},"ctx":{...}}
        stdout 每行一个 JSON 响应 {"id":N,"ok":true,"result":{...}} / {"id":N,"ok":false,"error":{code,message,hint}}
- 启动后先输出一行 {"event":"ready","pid":...,"version":"0.2.1"}
- 一次性模式：-Action <name>，stdin 读一个 JSON 参数对象并输出结果
#>
param(
  [switch]$Persistent,
  [string]$Action = '',
  [switch]$SelfTest
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'
$script:ProfileStart = [System.Diagnostics.Stopwatch]::StartNew()
function Write-XxStartupLog([string]$msg) {
  if ($env:XX_STARTUP_PROFILE -eq '1') { try { [Console]::Error.WriteLine(("[xx-startup] t={0}ms {1}" -f $script:ProfileStart.ElapsedMilliseconds, $msg)) } catch { } }
}
Write-XxStartupLog 'script-entered'
try {
  # 仅在控制台代码页非 UTF-8 时设置，避免在本机/Node 宿主已为 65001 时白花 60ms 系统调用
  if ([Console]::OutputEncoding.CodePage -ne 65001 -or [Console]::InputEncoding.CodePage -ne 65001) {
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    if ([Console]::OutputEncoding.CodePage -ne 65001) { [Console]::OutputEncoding = $utf8NoBom }
    if ([Console]::InputEncoding.CodePage -ne 65001) { [Console]::InputEncoding = $utf8NoBom }
  }
} catch { }
Write-XxStartupLog 'encoding-set'

$script:PluginVersion = '0.2.1'
$script:StartedAt = [DateTime]::Now
$script:ScriptDir = $PSScriptRoot
if (-not $script:ScriptDir) { $script:ScriptDir = [System.IO.Path]::GetDirectoryName($MyInvocation.MyCommand.Path) }
$script:CsDir = [System.IO.Path]::Combine($script:ScriptDir, 'cs')
$script:Ctx = @{
  mode = 'safe'
  hostPids = @()
  hostExe = ''
  dataDir = [System.IO.Path]::Combine([string]$env:LOCALAPPDATA, 'dsh-xingxian')
  shotTtlMs = 1800000
  failsafe = $true
  cornerPx = 6
  ocrLanguage = ''
  hostPorts = @()
}
$script:LastTree = $null
$script:LastTreeKey = ''
$script:LastTreeAt = [DateTime]::MinValue
$script:OcrState = $null
$script:OcrEngine = $null
$script:OcrAsTaskCache = @{}
$script:DpiMode = 'none'
$script:SweptAt = [DateTime]::MinValue
Write-XxStartupLog 'vars-ready'

function Initialize-XxAssemblies {
  Write-XxStartupLog 'initialize-assemblies-enter'
  # 直接 Assembly.Load 代替 5 次 Add-Type -AssemblyName（避免 PS cmdlet 模块首次加载/解析开销）
  $asmNames = @(
    'System.Drawing, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a',
    'UIAutomationClient, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35',
    'UIAutomationTypes, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35',
    'WindowsBase, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35',
    'System.Core, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089'
  )
  foreach ($an in $asmNames) {
    try { $null = [System.Reflection.Assembly]::Load($an) } catch { $short = ($an -split ',')[0]; try { $null = Add-Type -AssemblyName $short } catch { } }
  }
  Write-XxStartupLog 'assemblies-loaded'
  $files = @(
    ([System.IO.Path]::Combine($script:CsDir, 'XxNative.cs')),
    ([System.IO.Path]::Combine($script:CsDir, 'XxUia.cs')),
    ([System.IO.Path]::Combine($script:CsDir, 'XxCapture.cs')),
    ([System.IO.Path]::Combine($script:CsDir, 'XxInput.cs'))
  )
  foreach ($f in $files) { if (-not [System.IO.File]::Exists($f)) { throw "missing C# source: $f" } }
  # 编译缓存优先放在稳定的用户级目录（与 XX_DATA_DIR 解耦）：临时数据根/独立 profile 启动也能秒级命中
  # 预编译 DLL，避免每次冷启动重新调用 Add-Type 编译 C#。可用 XX_WORKER_CACHE_DIR 显式覆盖。
  # 先用“文件长度+mtime+CLR 版本”签名查清单；命中则跳过 4 个源码文件的 SHA256 读取（约省 70ms）。
  $sharedCacheDir = ''
  try {
    if ($env:XX_WORKER_CACHE_DIR) { $sharedCacheDir = [string]$env:XX_WORKER_CACHE_DIR }
    elseif ($env:LOCALAPPDATA) { $sharedCacheDir = [System.IO.Path]::Combine([string]$env:LOCALAPPDATA, 'dsh-xingxian\worker-compile-cache') }
  } catch { $sharedCacheDir = '' }
  $dataCacheDir = ''
  if ($env:XX_DATA_DIR) { $dataCacheDir = [System.IO.Path]::Combine([string]$env:XX_DATA_DIR, 'worker-compile-cache') }
  $candidateDirs = @()
  if ($sharedCacheDir) { $candidateDirs += $sharedCacheDir }
  if ($dataCacheDir -and ($dataCacheDir -ne $sharedCacheDir)) { $candidateDirs += $dataCacheDir }
  $sigSb = New-Object System.Text.StringBuilder
  [void]$sigSb.Append($PSVersionTable.CLRVersion.ToString())
  foreach ($f in $files) {
    $fi = New-Object System.IO.FileInfo($f)
    [void]$sigSb.Append('|').Append($fi.Length.ToString()).Append(':').Append($fi.LastWriteTimeUtc.Ticks.ToString())
  }
  $filesSig = $sigSb.ToString()
  $hashText = ''
  foreach ($dir in $candidateDirs) {
    $mp = [System.IO.Path]::Combine($dir, 'xx-worker-current.txt')
    if ([System.IO.File]::Exists($mp)) {
      try {
        $ml = [System.IO.File]::ReadAllLines($mp)
        if ($ml.Length -ge 2 -and $ml[0] -eq $filesSig -and $ml[1].Length -eq 64) { $hashText = $ml[1]; break }
      } catch { }
    }
  }
  if (-not $hashText) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
      $sb = New-Object System.Text.StringBuilder
      [void]$sb.Append($PSVersionTable.CLRVersion.ToString())
      foreach ($f in $files) {
        $bytes = [System.IO.File]::ReadAllBytes($f)
        $digest = [System.BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '')
        [void]$sb.Append('|').Append($digest)
      }
      $hashText = [System.BitConverter]::ToString($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($sb.ToString()))).Replace('-', '').ToLowerInvariant()
      if ($candidateDirs.Count -gt 0) {
        try {
          [void][System.IO.Directory]::CreateDirectory($candidateDirs[0])
          [System.IO.File]::WriteAllText([System.IO.Path]::Combine($candidateDirs[0], 'xx-worker-current.txt'), $filesSig + "`n" + $hashText)
        } catch { }
      }
    } catch { $hashText = '' } finally { if ($sha) { $sha.Dispose() } }
  }
  Write-XxStartupLog 'source-hashed'
  $loadedFromCache = $false
  if ($hashText) {
    foreach ($dir in $candidateDirs) {
      $cand = [System.IO.Path]::Combine($dir, ("xx-worker-$hashText.dll"))
      if (-not [System.IO.File]::Exists($cand)) { continue }
      try {
        $asm = [System.Reflection.Assembly]::LoadFrom($cand)
        if ($asm.GetType('Xx.Native', $false) -and $asm.GetType('Xx.InputEngine', $false)) { $loadedFromCache = $true; break }
      } catch { $loadedFromCache = $false }
    }
  }
  if (-not $loadedFromCache) {
    # 仅在缓存未命中需要真正编译时才解析程序集引用路径（热启动不触碰这些类型字面量）
    $rawRefs = @(
      [System.Windows.Automation.AutomationElement].Assembly.Location,
      [System.Windows.Automation.AutomationPattern].Assembly.Location,
      [System.Windows.Rect].Assembly.Location,
      [System.Drawing.Bitmap].Assembly.Location,
      [System.Linq.Enumerable].Assembly.Location
    )
    $refs = @()
    foreach ($r in $rawRefs) { if ($r -and ($refs -notcontains $r)) { $refs += $r } }
    $compiled = $false
    if ($hashText) {
      foreach ($dir in $candidateDirs) {
        try {
          $null = New-Item -ItemType Directory -Force -Path $dir -ErrorAction Stop
          $cacheDll = [System.IO.Path]::Combine($dir, ("xx-worker-$hashText.dll"))
          if ([System.IO.File]::Exists($cacheDll)) {
            try {
              $asmTry = [System.Reflection.Assembly]::LoadFrom($cacheDll)
              if ($asmTry.GetType('Xx.Native', $false) -and $asmTry.GetType('Xx.InputEngine', $false)) { $compiled = $true; break }
            } catch { }
          }
          $tmpDll = Join-Path $dir ("xx-worker-$hashText-" + $PID + '.tmp.dll')
          if (Test-Path -LiteralPath $tmpDll) { Remove-Item -LiteralPath $tmpDll -Force -ErrorAction SilentlyContinue }
          Add-Type -Path $files -ReferencedAssemblies $refs -OutputAssembly $tmpDll -OutputType Library -ErrorAction Stop
          if (Test-Path -LiteralPath $cacheDll) {
            try { Move-Item -LiteralPath $tmpDll -Destination $cacheDll -Force -ErrorAction Stop } catch {
              [System.Reflection.Assembly]::LoadFrom($tmpDll) | Out-Null
              $compiled = $true
              break
            }
          } else {
            Move-Item -LiteralPath $tmpDll -Destination $cacheDll -Force -ErrorAction Stop
          }
          $asm2 = [System.Reflection.Assembly]::LoadFrom($cacheDll)
          if ($asm2.GetType('Xx.Native', $false) -and $asm2.GetType('Xx.InputEngine', $false)) { $compiled = $true; break }
        } catch { $compiled = $false }
      }
    }
    if (-not $compiled) {
      Add-Type -Path $files -ReferencedAssemblies $refs -ErrorAction Stop
    }
  }
  Write-XxStartupLog ("module-loaded fromCache=" + $loadedFromCache)
  $script:DpiMode = [Xx.Native]::InitDpi()
  Write-XxStartupLog 'dpi-init-done'
  [Xx.InputEngine]::StartMonitor()
  Write-XxStartupLog 'monitor-started'
}

$script:LoadXxActions = {
  if (-not $script:HandlersLoaded) {
    $actionsPath = [System.IO.Path]::Combine($script:ScriptDir, 'xingxian-desktop-actions.ps1')
    if (-not [System.IO.File]::Exists($actionsPath)) { throw "missing worker actions file: $actionsPath" }
    . $actionsPath
    $script:HandlersLoaded = $true
    Write-XxStartupLog 'actions-loaded'
  }
}

function Write-JsonLine([string]$line) {
  [Console]::Out.WriteLine($line)
  [Console]::Out.Flush()
}

# ---------------------------------------------------------------------------
# 入口
# ---------------------------------------------------------------------------
Write-XxStartupLog 'functions-defined'
try {
  Write-XxStartupLog 'initialize-call-enter'
  Initialize-XxAssemblies
} catch {
  [Console]::Error.WriteLine('xingxian-desktop: failed to initialize assemblies: ' + $_.Exception.Message)
  exit 2
}

if ($SelfTest) {
  . $script:LoadXxActions
  $null = Get-OcrEngineState
  $h = Invoke-Health @{}
  Write-Output (@{ ok = $true; selfTest = $true; version = $script:PluginVersion; pid = $PID; dpiAwareness = $h.dpiAwareness; monitorCount = $h.monitorCount; ocrAvailable = $h.ocr.available } | ConvertTo-Json -Depth 8 -Compress)
  exit 0
}

if (-not $Persistent -and $Action) {
  . $script:LoadXxActions
  $raw = [Console]::In.ReadToEnd()
  $argsObj = @{}
  if ($raw -and $raw.Trim()) { $parsed = $raw | ConvertFrom-Json; if ($parsed.PSObject.Properties['args']) { $argsObj = $parsed.args } else { $argsObj = $parsed } }
  try {
    $res = Invoke-XxAction $Action $argsObj
    Write-Output (@{ id = 1; ok = $true; result = $res } | ConvertTo-Json -Depth 30 -Compress)
    exit 0
  } catch {
    $eo = ConvertTo-ErrorObject $_
    Write-Output (@{ id = 1; ok = $false; error = $eo } | ConvertTo-Json -Depth 12 -Compress)
    exit 1
  }
}

Write-JsonLine (@{ event = 'ready'; pid = $PID; version = $script:PluginVersion; dpiAwareness = $script:DpiMode } | ConvertTo-Json -Compress)
Write-XxStartupLog 'ready-emitted'
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $line = $line.Trim()
  if (-not $line) { continue }
  $req = $null
  try { $req = $line | ConvertFrom-Json } catch {
    Write-JsonLine (@{ id = $null; ok = $false; error = @{ code = 'XX_INVALID_ARGUMENTS'; message = ('invalid JSON request: ' + $_.Exception.Message) } } | ConvertTo-Json -Depth 8 -Compress)
    continue
  }
  $reqId = $req.id
  $action = [string]$req.action
  if ($action -eq 'shutdown') {
    Write-JsonLine (@{ id = $reqId; ok = $true; result = @{ ok = $true; shuttingDown = $true } } | ConvertTo-Json -Depth 6 -Compress)
    break
  }
  try {
    . $script:LoadXxActions
    Apply-Ctx $req.ctx
    $argsObj = $null
    if ($req.PSObject.Properties['args']) { $argsObj = $req.args }
    $res = Invoke-XxAction $action $argsObj
    Write-JsonLine (@{ id = $reqId; ok = $true; result = $res } | ConvertTo-Json -Depth 30 -Compress)
  } catch {
    $eo = ConvertTo-ErrorObject $_
    Write-JsonLine (@{ id = $reqId; ok = $false; error = $eo } | ConvertTo-Json -Depth 12 -Compress)
  }
}
try { [Xx.InputEngine]::StopMonitor() } catch { }
exit 0
