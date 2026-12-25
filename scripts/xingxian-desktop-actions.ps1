# 星弦（dsh-xingxian）桌面 worker · 动作处理器（由 xingxian-desktop.ps1 在首个请求/自检时按需加载）
# 拆分目的：缩短 worker 冷启动 ready 时间；dot-source 后在主脚本作用域共享 $script: 变量与已加载 .NET 程序集。

function New-XxErr([string]$code, [string]$message, [string]$hint = '') {
  $e = New-Object System.Exception ($code + ': ' + $message)
  if ($hint) { $e.Data['hint'] = $hint }
  return $e
}

function Get-Arg($argsObj, [string]$name, $default = $null) {
  if ($null -eq $argsObj) { return $default }
  # 同时支持来自 JSON 的 PSCustomObject 与 worker 内部构造的 Hashtable/OrderedDictionary
  if ($argsObj -is [System.Collections.IDictionary]) {
    if (-not $argsObj.Contains($name)) { return $default }
    $v = $argsObj[$name]
    if ($null -eq $v) { return $default }
    return $v
  }
  $p = $argsObj.PSObject.Properties[$name]
  if ($null -eq $p) { return $default }
  if ($null -eq $p.Value) { return $default }
  return $p.Value
}

function Has-Arg($argsObj, [string]$name) {
  if ($null -eq $argsObj) { return $false }
  if ($argsObj -is [System.Collections.IDictionary]) {
    return ($argsObj.Contains($name) -and $null -ne $argsObj[$name])
  }
  $p = $argsObj.PSObject.Properties[$name]
  if ($null -eq $p) { return $false }
  return ($null -ne $p.Value)
}

function Apply-Ctx($ctx) {
  if ($null -eq $ctx) { return }
  if (Has-Arg $ctx 'mode') { $script:Ctx.mode = [string]$ctx.mode }
  if (Has-Arg $ctx 'hostPids') { $script:Ctx.hostPids = @($ctx.hostPids | ForEach-Object { [int]$_ }) }
  if (Has-Arg $ctx 'hostExe') { $script:Ctx.hostExe = [string]$ctx.hostExe }
  if (Has-Arg $ctx 'dataDir') { $script:Ctx.dataDir = [string]$ctx.dataDir }
  if (Has-Arg $ctx 'shotTtlMs') { $script:Ctx.shotTtlMs = [int]$ctx.shotTtlMs }
  if (Has-Arg $ctx 'failsafe') { $script:Ctx.failsafe = [bool]$ctx.failsafe }
  if (Has-Arg $ctx 'cornerPx') { $script:Ctx.cornerPx = [int]$ctx.cornerPx }
  if (Has-Arg $ctx 'ocrLanguage') { $script:Ctx.ocrLanguage = [string]$ctx.ocrLanguage }
  try { [Xx.InputEngine]::ConfigureFailsafe([bool]$script:Ctx.failsafe, [int]$script:Ctx.cornerPx) } catch { }
}

# ---------------------------------------------------------------------------
# 基础检查：宿主保护、遮挡、急停
# ---------------------------------------------------------------------------
function Test-HostProcess([int]$procId) {
  if ($procId -le 0) { return $false }
  if ($procId -eq $PID) { return $true }
  if ($script:Ctx.hostPids -contains $procId) { return $true }
  return $false
}

function Test-HostWindow([IntPtr]$hwnd) {
  if ($hwnd -eq [IntPtr]::Zero) { return $false }
  $procId = [uint32]0
  $null = [Xx.Native]::GetWindowThreadProcessId($hwnd, [ref]$procId)
  if (Test-HostProcess ([int]$procId)) { return $true }
  if ($script:Ctx.hostExe) {
    $path = [Xx.Native]::GetProcessPath($procId)
    if ($path -and ($path.ToLowerInvariant() -eq $script:Ctx.hostExe.ToLowerInvariant())) { return $true }
  }
  return $false
}

function Assert-NotHostWindow([IntPtr]$hwnd) {
  if (Test-HostWindow $hwnd) {
    throw (New-XxErr 'XX_SELF_PROTECTED' 'refusing to send input to the DSH host or Xingxian worker own window' 'target a different application window')
  }
}

function Get-ElementTopWindow($el) {
  if ($null -eq $el) { return [IntPtr]::Zero }
  try {
    $cur = $el
    for ($i = 0; $i -lt 32; $i++) {
      $h = [IntPtr]::Zero
      try { $h = [IntPtr]$cur.Current.NativeWindowHandle } catch { $h = [IntPtr]::Zero }
      if ($h -ne [IntPtr]::Zero) { return $h }
      $parent = $null
      try { $parent = [System.Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($cur) } catch { $parent = $null }
      if ($null -eq $parent) { break }
      try { if ($parent -eq [System.Windows.Automation.AutomationElement]::RootElement) { break } } catch { break }
      $cur = $parent
    }
  } catch { }
  return [IntPtr]::Zero
}

function Get-ElementProcessId($el) {
  try { return [int]$el.Current.ProcessId } catch { return 0 }
}

function Assert-ElementNotHost($el, [string]$elementId = '') {
  if ($null -eq $el) { return }
  $procId = Get-ElementProcessId $el
  if ($procId -gt 0 -and (Test-HostProcess $procId)) {
    throw (New-XxErr 'XX_SELF_PROTECTED' ("refusing to operate on UI element {0}: target belongs to the DSH host process" -f $elementId) 'target a different application window')
  }
  $top = Get-ElementTopWindow $el
  if ($top -ne [IntPtr]::Zero) { Assert-NotHostWindow $top }
}

function Get-CoveringAt([int]$x, [int]$y) {
  $covering = [Int64]0
  $title = ''
  $proc = ''
  $ok = [Xx.Capture]::CheckOcclusion([IntPtr]::Zero, $x, $y, [ref]$covering, [ref]$title, [ref]$proc)
  $h = [IntPtr]$covering
  $res = @{ hwnd = $covering; title = $title; process = $proc; host = $false; pid = 0 }
  if ($h -ne [IntPtr]::Zero) {
    $procId = [uint32]0
    $null = [Xx.Native]::GetWindowThreadProcessId($h, [ref]$procId)
    $res.pid = [int]$procId
    $res.host = Test-HostWindow $h
  }
  return $res
}

function Assert-PointTarget([int]$x, [int]$y, $targetHwnd, [bool]$allowOccluded = $false) {
  $vx = [Xx.Native]::VirtualScreenLeft(); $vy = [Xx.Native]::VirtualScreenTop()
  $vw = [Xx.Native]::VirtualScreenWidth(); $vh = [Xx.Native]::VirtualScreenHeight()
  if ($x -lt $vx -or $y -lt $vy -or $x -ge ($vx + $vw) -or $y -ge ($vy + $vh)) {
    throw (New-XxErr 'XX_INVALID_ARGUMENTS' ("point ({0},{1}) is outside the virtual desktop ({2},{3} {4}x{5})" -f $x, $y, $vx, $vy, $vw, $vh))
  }
  $root = [Xx.Native]::RootWindowAt($x, $y)
  if ($root -ne [IntPtr]::Zero) { Assert-NotHostWindow $root }
  $warnings = @()
  if ($null -ne $targetHwnd -and $targetHwnd -ne [IntPtr]::Zero) {
    Assert-NotHostWindow $targetHwnd
    $covering = [Int64]0; $title = ''; $proc = ''
    $isFree = [Xx.Capture]::CheckOcclusion($targetHwnd, $x, $y, [ref]$covering, [ref]$title, [ref]$proc)
    if (-not $isFree) {
      $ch = [IntPtr]$covering
      $cprocId = [uint32]0
      $null = [Xx.Native]::GetWindowThreadProcessId($ch, [ref]$cprocId)
      $info = @{ hwnd = $covering; title = $title; process = $proc; pid = [int]$cprocId }
      if (Test-HostWindow $ch) {
        throw (New-XxErr 'XX_SELF_PROTECTED' ("target point is covered by the DSH host window ({0})" -f $title) 'switch to the target window first')
      }
      if ($script:Ctx.mode -eq 'safe' -and -not $allowOccluded) {
        $err = New-XxErr 'XX_INPUT_OCCLUDED' ("target point ({0},{1}) is covered by window '{2}' ({3})" -f $x, $y, $title, $proc) 'activate the target window, move it, or switch mode to free in Xingxian settings'
        $err.Data['covering'] = $info
        throw $err
      }
      $warnings += ("point may be occluded by '{0}' ({1})" -f $title, $proc)
    }
  }
  return $warnings
}

# ---------------------------------------------------------------------------
# 窗口与元素
# ---------------------------------------------------------------------------
function ConvertTo-WinObj($w) {
  return @{
    hwnd = [Int64]$w.Hwnd
    title = [string]$w.Title
    className = [string]$w.ClassName
    pid = [int]$w.Pid
    processName = [string]$w.ProcessName
    processPath = [string]$w.ProcessPath
    rect = @{ left = [int]$w.Left; top = [int]$w.Top; right = [int]$w.Right; bottom = [int]$w.Bottom; width = [int]$w.Width; height = [int]$w.Height }
    visible = [bool]$w.Visible
    minimized = [bool]$w.Minimized
    maximized = [bool]$w.Maximized
    foreground = [bool]$w.Foreground
    responding = [bool]$w.Responding
    hasOwner = [bool]$w.HasOwner
    isHost = (Test-HostProcess ([int]$w.Pid))
  }
}

function Resolve-WindowTarget($argsObj) {
  $widRaw = Get-Arg $argsObj 'windowId' $null
  if ($null -ne $widRaw) {
    $h = [IntPtr][Int64]$widRaw
    if (-not [Xx.Native]::IsWindow($h)) { throw (New-XxErr 'XX_WINDOW_NOT_FOUND' ("windowId {0} is not a valid window" -f $widRaw)) }
    return $h
  }
  $title = [string](Get-Arg $argsObj 'title' '')
  $contains = [string](Get-Arg $argsObj 'titleContains' '')
  $procName = [string](Get-Arg $argsObj 'processName' '')
  $matchMode = [string](Get-Arg $argsObj 'titleMatch' 'contains')
  if (-not $title -and -not $contains -and -not $procName) {
    throw (New-XxErr 'XX_INVALID_ARGUMENTS' 'a window selector is required: windowId, title, titleContains, or processName')
  }
  $all = [Xx.Native]::ListWindows($true)
  $best = $null
  foreach ($w in $all) {
    if ($w.Hwnd -eq [IntPtr]::Zero) { continue }
    if (-not $w.Visible) { continue }
    if ([string]::IsNullOrEmpty($w.Title)) { continue }
    if ($procName -and ($w.ProcessName.ToLowerInvariant() -ne $procName.ToLowerInvariant()) -and ($w.ProcessName.ToLowerInvariant() -notlike ($procName.ToLowerInvariant() + '.exe'))) { continue }
    $t = [string]$w.Title
    if ($title) {
      if ($matchMode -eq 'exact') { if ($t -ne $title) { continue } }
      elseif ($matchMode -eq 'prefix') { if (-not $t.StartsWith($title, [System.StringComparison]::OrdinalIgnoreCase)) { continue } }
      else { if ($t.IndexOf($title, [System.StringComparison]::OrdinalIgnoreCase) -lt 0) { continue } }
    }
    if ($contains -and ($t.IndexOf($contains, [System.StringComparison]::OrdinalIgnoreCase) -lt 0)) { continue }
    if ($null -eq $best -or ($w.Foreground -and -not $best.Foreground)) { $best = $w }
    if ($w.Foreground) { break }
  }
  if ($null -eq $best) {
    throw (New-XxErr 'XX_WINDOW_NOT_FOUND' 'no visible window matches the selector' 'use list_windows to inspect candidates')
  }
  return [IntPtr]$best.Hwnd
}

function Resolve-Element([string]$elementId) {
  if (-not $elementId) { throw (New-XxErr 'XX_ELEMENT_NOT_FOUND' 'elementId is empty') }
  $el = [Xx.UiaEngine]::Resolve($elementId)
  if ($null -eq $el) {
    throw (New-XxErr 'XX_ELEMENT_STALE' ("element {0} is not in the current element cache" -f $elementId) 'call snapshot/accessibility_tree/find again to refresh element ids')
  }
  Assert-ElementNotHost $el $elementId
  return $el
}

function Get-ElementRect($el) {
  try {
    $r = $el.Current.BoundingRectangle
    if ($r.IsEmpty -or [double]::IsNaN($r.Left)) { return $null }
    return @{ left = [int][Math]::Round($r.Left); top = [int][Math]::Round($r.Top); right = [int][Math]::Round($r.Right); bottom = [int][Math]::Round($r.Bottom) }
  } catch { return $null }
}

function Get-ElementCenter($el, [string]$elementId) {
  $r = Get-ElementRect $el
  if ($null -eq $r -or $r.right -le $r.left -or $r.bottom -le $r.top) {
    throw (New-XxErr 'XX_ELEMENT_NOT_FOUND' ("element {0} has an empty bounding rectangle (offscreen?)" -f $elementId) 'scroll it into view or use coordinates')
  }
  return @{ x = [int](($r.left + $r.right) / 2); y = [int](($r.top + $r.bottom) / 2) }
}

function ConvertTo-NodeObj($n) {
  $obj = [ordered]@{
    id = [string]$n.Id
    depth = [int]$n.Depth
    role = [string]$n.Role
    name = [string]$n.Name
    rect = @([int]$n.Left, [int]$n.Top, [int]$n.Right, [int]$n.Bottom)
    enabled = [bool]$n.Enabled
    offscreen = [bool]$n.Offscreen
    focused = [bool]$n.Focused
    patterns = @($n.Patterns)
  }
  if ($n.AutomationId) { $obj['aid'] = [string]$n.AutomationId }
  if ($n.ClassName) { $obj['class'] = [string]$n.ClassName }
  if ($null -ne $n.Value -and $n.Value -ne '') { $obj['value'] = [string]$n.Value }
  if ($n.HelpText) { $obj['help'] = [string]$n.HelpText }
  if ($n.AcceleratorKey) { $obj['accel'] = [string]$n.AcceleratorKey }
  if ($n.Hwnd -ne 0) { $obj['hwnd'] = [int64]$n.Hwnd }
  if ($n.Pid -ne 0) { $obj['pid'] = [int]$n.Pid }
  if ($n.ProcessName) { $obj['proc'] = [string]$n.ProcessName }
  if ($n.HasChildren) { $obj['children'] = [int]$n.ChildCount }
  return $obj
}

function Get-NodeSignature($n) {
  return ("{0}|{1}|{2}|{3}|{4},{5},{6},{7}" -f $n.role, $n.name, $(if ($n.aid) { $n.aid } else { '' }), [int]$n.depth, $n.rect[0], $n.rect[1], $n.rect[2], $n.rect[3])
}

function Clear-XxTreeCache {
  $script:LastTree = $null
  $script:LastTreeKey = $null
  $script:LastTreeAt = $null
  $script:LastTreeForeground = $null
}

function Get-TreeData($argsObj, [bool]$forceRefresh = $false) {
  $maxNodes = [int](Get-Arg $argsObj 'maxNodes' 1000)
  $maxDepth = [int](Get-Arg $argsObj 'maxDepth' 8)
  $timeoutMs = [int](Get-Arg $argsObj 'treeTimeoutMs' 5000)
  if ($maxNodes -lt 1) { $maxNodes = 1 }; if ($maxNodes -gt 20000) { $maxNodes = 20000 }
  if ($maxDepth -lt 1) { $maxDepth = 1 }; if ($maxDepth -gt 32) { $maxDepth = 32 }
  if ($timeoutMs -lt 100) { $timeoutMs = 100 }; if ($timeoutMs -gt 30000) { $timeoutMs = 30000 }
  $foregroundOnly = [bool](Get-Arg $argsObj 'foregroundOnly' $false)
  $windowId = [int64](Get-Arg $argsObj 'windowId' 0)
  $refresh = [bool](Get-Arg $argsObj 'refresh' $false) -or $forceRefresh
  $key = "{0}|{1}|{2}|{3}|{4}" -f $maxNodes, $maxDepth, $timeoutMs, $foregroundOnly, $windowId
  $now = Get-Date
  $fgNow = [int64][Xx.Native]::GetForegroundWindow()
  $cacheOk = $false
  if (-not $refresh -and $null -ne $script:LastTree -and $script:LastTreeKey -eq $key) {
    $ageMs = ($now - $script:LastTreeAt).TotalMilliseconds
    # TTL 缩短到 600ms，并校验前台窗口未切换 / 指定窗口句柄仍有效，避免窗口切换后返回旧窗口树。
    if ($ageMs -ge 0 -and $ageMs -lt 600 -and $null -ne $script:LastTreeForeground -and [int64]$script:LastTreeForeground -eq $fgNow) {
      $cacheOk = $true
      if ($foregroundOnly -and [int64]$script:LastTree.stats.foregroundHwnd -ne $fgNow) { $cacheOk = $false }
      if ($windowId -gt 0) {
        if (-not [Xx.Native]::IsWindow([IntPtr]$windowId)) { $cacheOk = $false }
        elseif ([int64]$script:LastTree.stats.rootHwnd -ne $windowId) { $cacheOk = $false }
      }
    }
  }
  if ($cacheOk) {
    return @{ nodes = $script:LastTree.nodes; stats = $script:LastTree.stats; cacheHit = $true }
  }
  Clear-XxTreeCache
  $tree = [Xx.UiaEngine]::BuildTree($maxNodes, $maxDepth, $timeoutMs, $foregroundOnly, $windowId)
  $nodes = New-Object System.Collections.ArrayList
  $hiddenHostNodes = 0
  foreach ($n in $tree.Nodes) {
    $o = ConvertTo-NodeObj $n
    $isHostNode = [bool]$o['isHost']
    if (-not $isHostNode -and $o.Contains('pid')) { try { $isHostNode = Test-HostProcess ([int]$o['pid']) } catch { } }
    if (-not $isHostNode -and $o.Contains('hwnd')) { try { $isHostNode = Test-HostWindow ([IntPtr][int64]$o['hwnd']) } catch { } }
    if ($isHostNode) { $hiddenHostNodes++; continue }
    $o['sig'] = Get-NodeSignature $o
    $null = $nodes.Add($o)
  }
  $stats = [ordered]@{
    returned = $nodes.Count
    hiddenHostNodes = $hiddenHostNodes
    totalSeen = [int]$tree.TotalSeen
    truncated = [bool]$tree.Truncated
    timedOut = [bool]$tree.TimedOut
    durationMs = [int64]$tree.DurationMs
    generation = [int]$tree.Generation
    maxDepthReached = [int]$tree.MaxDepthReached
    foregroundHwnd = [int64]$tree.ForegroundHwnd
    rootHwnd = [int64]$tree.RootHwnd
    rootRole = [string]$tree.RootRole
    rootName = [string]$tree.RootName
  }
  $script:LastTree = @{
    nodes = $nodes
    stats = $stats
    meta = @{ maxNodes = $maxNodes; maxDepth = $maxDepth; timeoutMs = $timeoutMs; foregroundOnly = $foregroundOnly; windowId = $windowId }
  }
  $script:LastTreeKey = $key
  $script:LastTreeAt = $now
  $script:LastTreeForeground = $fgNow
  return @{ nodes = $nodes; stats = $stats; cacheHit = $false }
}

function Get-OcrEngineState {
  if ($null -ne $script:OcrState) { return $script:OcrState }
  $state = @{ available = $false; reason = ''; languages = @(); engineLanguage = '' }
  try {
    $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
    $langs = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages
    $list = @()
    foreach ($l in $langs) { $list += [string]$l.LanguageTag }
    $state.languages = $list
    if ($list.Count -gt 0) { $state.available = $true }
    $wanted = $script:Ctx.ocrLanguage
    $engine = $null
    if ($wanted) {
      try {
        $lang = New-Object Windows.Globalization.Language ($wanted)
        $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
      } catch { $engine = $null }
    }
    if ($null -eq $engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
    if ($null -ne $engine) {
      $script:OcrEngine = $engine
      $state.engineLanguage = [string]$engine.RecognizerLanguage.LanguageTag
      $state.available = $true
    } elseif ($state.available) {
      $state.reason = 'no OCR engine for requested/user language'
    } else {
      $state.reason = 'no OCR recognizer languages installed'
    }
  } catch {
    $state.available = $false
    $state.reason = 'WinRT OCR unavailable: ' + $_.Exception.Message
  }
  $script:OcrState = $state
  return $state
}

$script:WinRtAsTask = $null
function Invoke-WinRtAwait($op, [Type]$resultType) {
  if ($null -eq $script:WinRtAsTask) {
    $null = Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $methods = [System.WindowsRuntimeSystemExtensions].GetMethods()
    foreach ($m in $methods) {
      if ($m.Name -eq 'AsTask' -and $m.GetParameters().Count -eq 1 -and $m.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1') {
        $script:WinRtAsTask = $m
        break
      }
    }
  }
  $key = $resultType.FullName
  $asTask = $script:OcrAsTaskCache[$key]
  if ($null -eq $asTask) {
    $asTask = $script:WinRtAsTask.MakeGenericMethod($resultType)
    $script:OcrAsTaskCache[$key] = $asTask
  }
  $task = $asTask.Invoke($null, @($op))
  if (-not $task.Wait(20000)) { throw (New-XxErr 'XX_BACKEND_TIMEOUT' 'WinRT async operation timed out after 20000 ms') }
  return $task.Result
}

function Invoke-OcrOnBitmap([System.Drawing.Bitmap]$bmp, [int]$originX, [int]$originY, [double]$scaleFactor) {
  $state = Get-OcrEngineState
  if (-not $state.available) { throw (New-XxErr 'XX_OCR_UNAVAILABLE' ("Windows OCR unavailable: " + $state.reason) 'install a Windows OCR language pack or use screenshot/vision instead') }
  $null = [Windows.Storage.StorageFile, Windows.Foundation, ContentType = WindowsRuntime]
  $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime]
  $null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Foundation, ContentType = WindowsRuntime]
  $ocrDir = Join-Path $script:Ctx.dataDir 'ocr'
  if (-not (Test-Path -LiteralPath $ocrDir)) { $null = New-Item -ItemType Directory -Path $ocrDir -Force }
  # BMP 落盘比 PNG 编码快很多（OCR 临时文件随后即删），WinRT BitmapDecoder 原生支持 BMP。
  $tmpPath = Join-Path $ocrDir ("ocr-{0}-{1}.bmp" -f $PID, [Guid]::NewGuid().ToString('N').Substring(0, 10))
  $bmp.Save($tmpPath, [System.Drawing.Imaging.ImageFormat]::Bmp)
  try {
    $sf = Invoke-WinRtAwait ([Windows.Storage.StorageFile]::GetFileFromPathAsync($tmpPath)) ([Windows.Storage.StorageFile])
    $stream = Invoke-WinRtAwait ($sf.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
    try {
      $decoder = Invoke-WinRtAwait ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
      $sbmp = Invoke-WinRtAwait ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
      # 复用已缓存/已预热的 OCR 引擎，避免每次调用重新创建识别器
      $engine = $script:OcrEngine
      if ($null -eq $engine) {
        $wanted = $script:Ctx.ocrLanguage
        if ($wanted) {
          try { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage((New-Object Windows.Globalization.Language ($wanted))) } catch { $engine = $null }
        }
        if ($null -eq $engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
        if ($null -ne $engine) { $script:OcrEngine = $engine }
      }
      if ($null -eq $engine) { throw (New-XxErr 'XX_OCR_UNAVAILABLE' 'no OCR engine available for user language') }
      $ocrResult = Invoke-WinRtAwait ($engine.RecognizeAsync($sbmp)) ([Windows.Media.Ocr.OcrResult])
      $lines = New-Object System.Collections.ArrayList
      foreach ($line in $ocrResult.Lines) {
        $words = New-Object System.Collections.ArrayList
        $minL = [double]::MaxValue; $minT = [double]::MaxValue; $maxR = 0.0; $maxB = 0.0
        foreach ($word in $line.Words) {
          $wr = $word.BoundingRect
          $wx = $originX + $wr.X / $scaleFactor
          $wy = $originY + $wr.Y / $scaleFactor
          $ww = $wr.Width / $scaleFactor
          $wh = $wr.Height / $scaleFactor
          $null = $words.Add(@{ text = [string]$word.Text; left = [Math]::Round($wx, 1); top = [Math]::Round($wy, 1); right = [Math]::Round($wx + $ww, 1); bottom = [Math]::Round($wy + $wh, 1) })
          if ($wx -lt $minL) { $minL = $wx }
          if ($wy -lt $minT) { $minT = $wy }
          if (($wx + $ww) -gt $maxR) { $maxR = $wx + $ww }
          if (($wy + $wh) -gt $maxB) { $maxB = $wy + $wh }
        }
        if ($words.Count -eq 0) { continue }
        $null = $lines.Add(@{ text = [string]$line.Text; left = [Math]::Round($minL, 1); top = [Math]::Round($minT, 1); right = [Math]::Round($maxR, 1); bottom = [Math]::Round($maxB, 1); words = $words })
      }
      return @{ lines = $lines; language = [string]$engine.RecognizerLanguage.LanguageTag; imageWidth = [int]$bmp.Width; imageHeight = [int]$bmp.Height }
    } finally {
      try { $stream.Dispose() } catch { }
    }
  } finally {
    try { Remove-Item -LiteralPath $tmpPath -Force -ErrorAction SilentlyContinue } catch { }
  }
}

function Get-RegionFromArgs($argsObj, [int]$vw, [int]$vh, [int]$vx, [int]$vy) {
  $region = @{ x = $vx; y = $vy; width = $vw; height = $vh; source = 'virtual-screen' }
  if (Has-Arg $argsObj 'windowId') {
    $h = [IntPtr][Int64]$argsObj.windowId
    if (-not [Xx.Native]::IsWindow($h)) { throw (New-XxErr 'XX_WINDOW_NOT_FOUND' 'windowId is not valid') }
    $r = [Xx.Native]::GetWindowBounds($h)
    $region = @{ x = [int]$r.Left; y = [int]$r.Top; width = [int]($r.Right - $r.Left); height = [int]($r.Bottom - $r.Top); source = 'window'; windowId = [int64]$argsObj.windowId }
  } elseif (Has-Arg $argsObj 'monitor') {
    $idx = [int]$argsObj.monitor
    $mons = [Xx.Native]::GetMonitors()
    if ($idx -lt 0 -or $idx -ge $mons.Count) { throw (New-XxErr 'XX_INVALID_ARGUMENTS' ("monitor index {0} out of range (0-{1})" -f $idx, ($mons.Count - 1))) }
    $m = $mons[$idx]
    $region = @{ x = [int]$m.Left; y = [int]$m.Top; width = [int]($m.Right - $m.Left); height = [int]($m.Bottom - $m.Top); source = 'monitor'; monitor = $idx }
  } elseif ((Has-Arg $argsObj 'x') -and (Has-Arg $argsObj 'y') -and (Has-Arg $argsObj 'width') -and (Has-Arg $argsObj 'height')) {
    $region = @{ x = [int]$argsObj.x; y = [int]$argsObj.y; width = [int]$argsObj.width; height = [int]$argsObj.height; source = 'rect' }
  }
  if ($region.width -le 0 -or $region.height -le 0) { throw (New-XxErr 'XX_INVALID_ARGUMENTS' 'capture region has non-positive size (window minimized?)') }
  return $region
}

function Sweep-OldShots {
  $now = Get-Date
  if (($now - $script:SweptAt).TotalMinutes -lt 5) { return }
  $script:SweptAt = $now
  $dir = Join-Path $script:Ctx.dataDir 'shots'
  if (-not (Test-Path -LiteralPath $dir)) { return }
  $ttl = [int]$script:Ctx.shotTtlMs
  if ($ttl -le 0) { return }
  try {
    Get-ChildItem -LiteralPath $dir -File -ErrorAction SilentlyContinue | ForEach-Object {
      if (($now - $_.LastWriteTime).TotalMilliseconds -gt $ttl) { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }
    }
  } catch { }
}

function Get-ScreenshotData($argsObj, [bool]$annotateDefault = $false, [bool]$dataDefault = $true) {
  Sweep-OldShots
  $vx = [Xx.Native]::VirtualScreenLeft(); $vy = [Xx.Native]::VirtualScreenTop()
  $vw = [Xx.Native]::VirtualScreenWidth(); $vh = [Xx.Native]::VirtualScreenHeight()
  $format = [string](Get-Arg $argsObj 'format' 'png')
  $quality = [int](Get-Arg $argsObj 'quality' 85)
  $maxWidth = [int](Get-Arg $argsObj 'maxWidth' 0)
  $zoom = [double](Get-Arg $argsObj 'zoom' 1)
  if ($zoom -lt 1) { $zoom = 1 }; if ($zoom -gt 6) { $zoom = 6 }
  $includeData = [bool](Get-Arg $argsObj 'includeData' $dataDefault)
  $annotate = [bool](Get-Arg $argsObj 'annotate' $annotateDefault)
  $method = 'screen'
  $blank = $false
  $blackRatio = 0.0
  $uniq = 0
  $originX = 0; $originY = 0
  $bmp = $null
  $occlusionHint = $null
  if (Has-Arg $argsObj 'windowId') {
    $h = [IntPtr][Int64]$argsObj.windowId
    if (-not [Xx.Native]::IsWindow($h)) { throw (New-XxErr 'XX_WINDOW_NOT_FOUND' 'windowId is not valid') }
    $info = $null
    $bmp = [Xx.Capture]::CaptureWindow($h, [ref]$info)
    $method = [string]$info.Method
    $blank = [bool]$info.BlankFrame
    $blackRatio = [double]$info.BlackRatio
    $uniq = [int]$info.UniqueSamples
    $originX = [int]$info.X; $originY = [int]$info.Y
    if (-not [Xx.Native]::IsForegroundWindow($h)) {
      $occlusionHint = 'target window is not foreground; PrintWindow used when possible, screen-crop may include covering windows'
    }
  } else {
    $region = Get-RegionFromArgs $argsObj $vw $vh $vx $vy
    if ($zoom -gt 1 -and $region.source -ne 'rect') {
      # 对 Monitor/整屏放大：取中心区域
      $zw = [Math]::Max(40, [int]($region.width / $zoom)); $zh = [Math]::Max(40, [int]($region.height / $zoom))
      $region.x = $region.x + [int](($region.width - $zw) / 2); $region.y = $region.y + [int](($region.height - $zh) / 2)
      $region.width = $zw; $region.height = $zh
    }
    $bmp = [Xx.Capture]::CaptureScreenRect([int]$region.x, [int]$region.y, [int]$region.width, [int]$region.height)
    $originX = [int]$region.x; $originY = [int]$region.y
    [double]$br = 0.0; $uq = 0
    [Xx.Capture]::Analyze($bmp, [ref]$br, [ref]$uq)
    $blackRatio = $br; $uniq = $uq
    $blank = ($br -gt 0.985 -or $uq -le 2)
    $method = 'screen'
  }
  try {
    $cur = $bmp
    $scale = 1.0
    if ($zoom -gt 1 -or $maxWidth -gt 0) {
      $next = [Xx.Capture]::ResizeBitmap($cur, $maxWidth, $zoom, $false)
      $scale = $next.Width / [double]$cur.Width
      if (-not [object]::ReferenceEquals($next, $cur)) { $cur.Dispose() }
      $cur = $next
    }
    if ($annotate) {
      $boxes = New-Object System.Collections.Generic.List[Xx.AnnotationBox]
      $tree = Get-TreeData @{ maxNodes = 400; maxDepth = 12; treeTimeoutMs = 2500; foregroundOnly = $false } $false
      $idx = 0
      foreach ($n in $tree.nodes) {
        if ($idx -ge 60) { break }
        $interactive = $false
        foreach ($p in $n.patterns) { if ($p -in @('invoke', 'value', 'toggle', 'select', 'expand', 'range', 'scroll')) { $interactive = $true; break } }
        if ($n.role -in @('Button', 'Edit', 'CheckBox', 'RadioButton', 'ComboBox', 'ListItem', 'MenuItem', 'TabItem', 'Hyperlink', 'Slider', 'TreeItem', 'Spinner')) { $interactive = $true }
        if (-not $interactive) { continue }
        if ($n.rect[2] -le $n.rect[0] -or $n.rect[3] -le $n.rect[1]) { continue }
        $box = New-Object Xx.AnnotationBox
        $box.X = [int]$n.rect[0]; $box.Y = [int]$n.rect[1]; $box.Width = [int]($n.rect[2] - $n.rect[0]); $box.Height = [int]($n.rect[3] - $n.rect[1])
        $box.Label = ("{0} {1}" -f $n.id, $n.role)
        $boxes.Add($box)
        $idx++
      }
      $ann = [Xx.Capture]::Annotate($cur, $boxes, $originX, $originY, [float]$scale)
      $cur.Dispose()
      $cur = $ann
    }
    $dir = Join-Path $script:Ctx.dataDir 'shots'
    if (-not (Test-Path -LiteralPath $dir)) { $null = New-Item -ItemType Directory -Path $dir -Force }
    $ext = 'png'
    if ($format -eq 'jpeg' -or $format -eq 'jpg') { $ext = 'jpg'; $format = 'jpeg' }
    $name = ("xx-{0}-{1}.{2}" -f (Get-Date -Format 'yyyyMMdd-HHmmss-fff'), ([Guid]::NewGuid().ToString('N').Substring(0, 6)), $ext)
    $path = Join-Path $dir $name
    [Xx.Capture]::SaveBitmap($cur, $path, $format, $quality)
    $bytes = [System.IO.File]::ReadAllBytes($path)
    $meta = [ordered]@{
      path = $path
      format = $format
      width = [int]$cur.Width
      height = [int]$cur.Height
      originX = $originX
      originY = $originY
      scale = [Math]::Round($scale, 4)
      bytes = [int64]$bytes.Length
      method = $method
      blankFrame = $blank
      blackRatio = [Math]::Round($blackRatio, 4)
      uniqueSamples = $uniq
    }
    if ($occlusionHint) { $meta.occlusionHint = $occlusionHint }
    $result = @{ meta = $meta }
    if ($includeData) {
      $result['base64'] = [Convert]::ToBase64String($bytes)
      $result['mimeType'] = $(if ($format -eq 'jpeg') { 'image/jpeg' } else { 'image/png' })
    }
    return $result
  } finally {
    if ($null -ne $bmp) { try { $bmp.Dispose() } catch { } }
  }
}

# ---------------------------------------------------------------------------
# Actions
# ---------------------------------------------------------------------------
function Invoke-Health($a) {
  $mons = [Xx.Native]::GetMonitors()
  $monList = @()
  foreach ($m in $mons) {
    $monList += @{
      index = [int]$m.Index; device = [string]$m.Device; primary = [bool]$m.Primary
      left = [int]$m.Left; top = [int]$m.Top; right = [int]$m.Right; bottom = [int]$m.Bottom
      width = [int]$m.Width; height = [int]$m.Height
      work = @{ left = [int]$m.WorkLeft; top = [int]$m.WorkTop; right = [int]$m.WorkRight; bottom = [int]$m.WorkBottom }
      dpiX = [int]$m.DpiX; dpiY = [int]$m.DpiY
    }
  }
  $cur = $null
  $pt = New-Object Xx.POINT
  if ([Xx.Native]::GetCursorPos([ref]$pt)) { $cur = @{ x = [int]$pt.X; y = [int]$pt.Y } }
  $fg = [Xx.Native]::GetForegroundWindow()
  $fgObj = $null
  if ($fg -ne [IntPtr]::Zero) {
    $w = [Xx.Native]::DescribeWindow($fg, $fg)
    $fgObj = ConvertTo-WinObj $w
  }
  # OCR 状态按需初始化：health 热路径不加载 WinRT OCR 元数据/引擎，首次 OCR 调用或
  # 已初始化后才报告详细状态，避免健康检查把 OCR 冷加载成本带入 worker 启动链路。
  $ocrInfo = @{ available = $false; initialized = $false; lazy = $true; languages = @(); engineLanguage = ''; reason = 'lazy-not-initialized' }
  if ($null -ne $script:OcrState) {
    $ocrInfo = @{ available = [bool]$script:OcrState.available; initialized = $true; lazy = $false; languages = @($script:OcrState.languages); engineLanguage = [string]$script:OcrState.engineLanguage; reason = [string]$script:OcrState.reason }
  }
  $uptime = [int64]((Get-Date) - $script:StartedAt).TotalMilliseconds
  $os = [System.Environment]::OSVersion.VersionString
  return @{
    ok = $true
    version = $script:PluginVersion
    pid = $PID
    architecture = $(if ([Environment]::Is64BitProcess) { 'x64' } else { 'x86' })
    dpiAwareness = $script:DpiMode
    os = $os
    uptimeMs = $uptime
    monitorCount = $monList.Count
    monitors = $monList
    virtualScreen = @{ left = [Xx.Native]::VirtualScreenLeft(); top = [Xx.Native]::VirtualScreenTop(); width = [Xx.Native]::VirtualScreenWidth(); height = [Xx.Native]::VirtualScreenHeight() }
    cursor = $cur
    foregroundWindow = $fgObj
    ocr = $ocrInfo
    failsafe = @{ enabled = [bool]$script:Ctx.failsafe; cornerPx = [int]$script:Ctx.cornerPx; stopRequested = [bool][Xx.InputEngine]::StopRequested; stopReason = [string][Xx.InputEngine]::StopReason }
    mode = [string]$script:Ctx.mode
    uiaAssemblies = @('UIAutomationClient', 'UIAutomationTypes', 'WindowsBase')
    inputLease = 'single-worker'
    cache = @{ treeCached = ($null -ne $script:LastTree); elementStoreSize = 'n/a' }
  }
}

function Invoke-ListWindows($a) {
  $limit = [int](Get-Arg $a 'limit' 50)
  if ($limit -lt 1) { $limit = 1 }; if ($limit -gt 500) { $limit = 500 }
  $includeHidden = [bool](Get-Arg $a 'includeHidden' $false)
  $includeMinimized = [bool](Get-Arg $a 'includeMinimized' $true)
  $filter = [string](Get-Arg $a 'filter' '')
  $all = [Xx.Native]::ListWindows($includeHidden)
  $out = New-Object System.Collections.ArrayList
  $total = 0
  foreach ($w in $all) {
    if (-not $includeMinimized -and $w.Minimized) { continue }
    if ($filter) {
      $hay = ([string]$w.Title + ' ' + [string]$w.ProcessName).ToLowerInvariant()
      if ($hay.IndexOf($filter.ToLowerInvariant(), [System.StringComparison]::Ordinal) -lt 0) { continue }
    }
    $total++
    if ($out.Count -ge $limit) { continue }
    $null = $out.Add((ConvertTo-WinObj $w))
  }
  return @{ windows = $out; totalMatched = $total; returned = $out.Count; truncated = ($total -gt $out.Count); foregroundHwnd = [int64][Xx.Native]::GetForegroundWindow() }
}

function Invoke-Tree($a, [bool]$withShot) {
  $tree = Get-TreeData $a $false
  $nodes = $tree.nodes
  $delta = [bool](Get-Arg $a 'delta' $false)
  $removed = 0
  if ($delta) {
    $prevSigs = $script:PrevSigs
    if ($null -eq $prevSigs) { $prevSigs = @{} }
    $newSigs = @{}
    foreach ($n in $nodes) {
      $s = $n.sig
      $newSigs[$s] = $true
      if ($prevSigs.ContainsKey($s)) { $n['isNew'] = $false } else { $n['isNew'] = $true }
    }
    foreach ($k in $prevSigs.Keys) { if (-not $newSigs.ContainsKey($k)) { $removed++ } }
    $script:PrevSigs = $newSigs
  }
  $result = @{ nodes = $nodes; stats = $tree.stats; cacheHit = [bool]$tree.cacheHit; delta = $delta; removedCount = $removed }
  if ($withShot) {
    $wantShot = [bool](Get-Arg $a 'includeScreenshot' $true)
    if ($wantShot) {
      $shotArgs = @{}
      if (Has-Arg $a 'windowId') { $shotArgs['windowId'] = $a.windowId }
      if (Has-Arg $a 'maxWidth') { $shotArgs['maxWidth'] = $a.maxWidth }
      if (Has-Arg $a 'annotate') { $shotArgs['annotate'] = [bool]$a.annotate }
      $shotArgs['includeData'] = $true
      $shot = Get-ScreenshotData $shotArgs ([bool](Get-Arg $a 'annotate' $false)) $true
      $result['screenshot'] = $shot
    }
  }
  return $result
}

function Invoke-Find($a) {
  $maxResults = [int](Get-Arg $a 'maxResults' 10)
  if ($maxResults -lt 1) { $maxResults = 1 }; if ($maxResults -gt 100) { $maxResults = 100 }
  $mode = [string](Get-Arg $a 'mode' 'auto')
  $crit = New-Object Xx.FindCriteria
  $crit.Text = [string](Get-Arg $a 'text' '')
  $crit.Name = [string](Get-Arg $a 'name' '')
  $crit.NameMatch = [string](Get-Arg $a 'nameMatch' 'contains')
  $crit.Role = [string](Get-Arg $a 'role' '')
  $crit.AutomationId = [string](Get-Arg $a 'automationId' '')
  $crit.ClassName = [string](Get-Arg $a 'className' '')
  $crit.ProcessName = [string](Get-Arg $a 'processName' '')
  $crit.IncludeOffscreen = [bool](Get-Arg $a 'includeOffscreen' $false)
  $crit.MaxResults = $maxResults
  $crit.TimeoutMs = [Math]::Max(500, [Math]::Min(30000, [int](Get-Arg $a 'timeoutMs' 5000)))
  $crit.LatestOnly = $true
  $winRaw = Get-Arg $a 'windowId' $null
  if ($null -ne $winRaw) { $crit.WindowId = [int]$winRaw }
  $started = Get-Date
  $results = New-Object System.Collections.ArrayList
  $channel = 'uia'
  if ($mode -ne 'ocr') {
    $maxNodes = [int](Get-Arg $a 'maxNodes' 3000)
    if ($maxNodes -lt 1) { $maxNodes = 1 }; if ($maxNodes -gt 20000) { $maxNodes = 20000 }
    $maxDepth = [int](Get-Arg $a 'maxDepth' 12)
    if ($maxDepth -lt 1) { $maxDepth = 1 }; if ($maxDepth -gt 32) { $maxDepth = 32 }
    $fgOnly = [bool](Get-Arg $a 'foregroundOnly' $false)
    $searchTimeoutMs = [Math]::Max(500, [Math]::Min(30000, [int](Get-Arg $a 'timeoutMs' 5000)))
    $treeTimeoutMs = [Math]::Max(100, [Math]::Min(30000, [int](Get-Arg $a 'treeTimeoutMs' $searchTimeoutMs)))
    $treeArgs = @{ maxNodes = $maxNodes; maxDepth = $maxDepth; treeTimeoutMs = $treeTimeoutMs; foregroundOnly = $fgOnly }
    if ($null -ne $winRaw) { $treeArgs['windowId'] = [int64]$winRaw }
    # 复用条件：现有树足够新、范围一致（当前前台窗口/指定窗口/整桌面）、深度与节点上限覆盖本次查找。
    # 命中 0 时不再无条件重建同一棵树（那会让无命中查找反复付出整树构建成本）。
    $forceTreeRefresh = [bool](Get-Arg $a 'refresh' $false)
    $reuseTree = $false
    if (-not $forceTreeRefresh -and $null -ne $script:LastTree) {
      $ageMs = ((Get-Date) - $script:LastTreeAt).TotalMilliseconds
      $lastMeta = $script:LastTree['meta']
      $lastStats = $script:LastTree['stats']
      if ($null -ne $lastMeta -and $ageMs -ge 0 -and $ageMs -lt 600) {
        $scopeOk = $false
        if ($null -ne $winRaw) { $scopeOk = ([int64]$lastMeta.windowId -eq [int64]$winRaw -and [Xx.Native]::IsWindow([IntPtr][int64]$winRaw)) }
        elseif ($fgOnly) {
          $fgNow = [int64][Xx.Native]::GetForegroundWindow()
          $scopeOk = ($lastMeta.foregroundOnly -and [int64]$lastStats.rootHwnd -ne 0 -and [int64]$lastStats.rootHwnd -eq [int64]$lastStats.foregroundHwnd -and [int64]$lastStats.rootHwnd -eq $fgNow)
        } else {
          $fgNow = [int64][Xx.Native]::GetForegroundWindow()
          $scopeOk = (-not $lastMeta.foregroundOnly -and [int64]$lastStats.rootHwnd -eq 0 -and $null -ne $script:LastTreeForeground -and [int64]$script:LastTreeForeground -eq $fgNow)
        }
        $depthOk = ([int]$lastMeta.maxDepth -ge $maxDepth)
        $nodesOk = ([int]$lastMeta.maxNodes -ge $maxNodes -or (-not [bool]$lastStats.truncated))
        if ($scopeOk -and $depthOk -and $nodesOk) { $reuseTree = $true }
      }
    }
    if (-not $reuseTree) {
      $null = Get-TreeData $treeArgs $true
    }
    $hits = [Xx.UiaEngine]::FindInStore($crit)
    foreach ($h in $hits) {
      $o = ConvertTo-NodeObj $h
      $hostHit = [bool]$o['isHost']
      if (-not $hostHit -and $o.Contains('pid')) { try { $hostHit = Test-HostProcess ([int]$o['pid']) } catch { } }
      if (-not $hostHit -and $o.Contains('hwnd')) { try { $hostHit = Test-HostWindow ([IntPtr][int64]$o['hwnd']) } catch { } }
      if ($hostHit) { continue }
      $o['rect'] = @($o.rect)
      $o['channel'] = 'uia'
      $null = $results.Add($o)
    }
    if ($results.Count -gt 0) { $channel = 'uia' } else { $channel = 'none' }
  }
  if ($results.Count -eq 0 -and ($mode -eq 'ocr' -or $mode -eq 'auto')) {
    $text = [string]$crit.Text
    if (-not $text) { $text = [string]$crit.Name }
    if ($text) {
      $vx = [Xx.Native]::VirtualScreenLeft(); $vy = [Xx.Native]::VirtualScreenTop()
      $vw = [Xx.Native]::VirtualScreenWidth(); $vh = [Xx.Native]::VirtualScreenHeight()
      $shot = @{}
      if ($null -ne $winRaw) { $shot['windowId'] = [int64]$winRaw }
      $region = Get-RegionFromArgs $shot $vw $vh $vx $vy
      $bmp = [Xx.Capture]::CaptureScreenRect([int]$region.x, [int]$region.y, [int]$region.width, [int]$region.height)
      try {
        $ocr = Invoke-OcrOnBitmap $bmp ([int]$region.x) ([int]$region.y) 1.0
        $needle = $text.ToLowerInvariant()
        foreach ($line in $ocr.lines) {
          if ($results.Count -ge $maxResults) { break }
          if ($line.text.ToLowerInvariant().Contains($needle)) {
            $null = $results.Add(@{ channel = 'ocr'; text = [string]$line.text; rect = @([int]$line.left, [int]$line.top, [int]$line.right, [int]$line.bottom); x = [int](($line.left + $line.right) / 2); y = [int](($line.top + $line.bottom) / 2) })
          }
        }
        if ($results.Count -gt 0) { $channel = 'ocr' }
      } catch {
        if ($channel -eq 'none') { $channel = 'none'; $script:LastFindOcrError = $_.Exception.Message }
      } finally { $bmp.Dispose() }
    }
  }
  $out = @{ results = $results; channel = $channel; count = $results.Count; elapsedMs = [int64]((Get-Date) - $started).TotalMilliseconds }
  if ($script:LastFindOcrError) { $out['ocrNote'] = $script:LastFindOcrError; $script:LastFindOcrError = $null }
  return $out
}

function Invoke-ElementInfo($a) {
  $el = $null
  $from = ''
  if (Has-Arg $a 'elementId') {
    $el = Resolve-Element ([string]$a.elementId)
    $from = 'elementId'
  } elseif ((Has-Arg $a 'x') -and (Has-Arg $a 'y')) {
    $el = [Xx.UiaEngine]::FromPoint([int]$a.x, [int]$a.y)
    if ($null -eq $el) { throw (New-XxErr 'XX_ELEMENT_NOT_FOUND' 'no UIA element at that point') }
    $from = 'point'
  } else {
    throw (New-XxErr 'XX_INVALID_ARGUMENTS' 'element_info needs elementId or x/y')
  }
  $n = [Xx.UiaEngine]::DescribeElement($el, 0)
  $o = ConvertTo-NodeObj $n
  $o['source'] = $from
  $r = Get-ElementRect $el
  $center = $null; $occl = $null; $clickable = $false
  if ($null -ne $r -and $r.right -gt $r.left -and $r.bottom -gt $r.top) {
    $cx = [int](($r.left + $r.right) / 2); $cy = [int](($r.top + $r.bottom) / 2)
    $center = @{ x = $cx; y = $cy }
    $covering = [Int64]0; $title = ''; $proc = ''
    $ok = [Xx.Capture]::CheckOcclusion([IntPtr]$n.Hwnd, $cx, $cy, [ref]$covering, [ref]$title, [ref]$proc)
    $occl = @{ covered = (-not $ok); coveringHwnd = $covering; coveringTitle = $title; coveringProcess = $proc }
    $clickable = ($ok -and $n.Enabled -and -not $n.Offscreen)
  }
  $o['center'] = $center
  $o['occlusion'] = $occl
  $o['clickable'] = $clickable
  if ([bool](Get-Arg $a 'includeChildren' $false)) {
    $kids = New-Object System.Collections.ArrayList
    try {
      $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
      $child = $walker.GetFirstChild($el)
      $guard = 0
      while ($null -ne $child -and $guard -lt 50) {
        $cn = [Xx.UiaEngine]::DescribeElement($child, 1)
        $null = $kids.Add((ConvertTo-NodeObj $cn))
        $child = $walker.GetNextSibling($child)
        $guard++
      }
    } catch { }
    $o['children'] = $kids
  }
  return $o
}

function Invoke-Ocr($a) {
  $vx = [Xx.Native]::VirtualScreenLeft(); $vy = [Xx.Native]::VirtualScreenTop()
  $vw = [Xx.Native]::VirtualScreenWidth(); $vh = [Xx.Native]::VirtualScreenHeight()
  $region = Get-RegionFromArgs $a $vw $vh $vx $vy
  $scale = [double](Get-Arg $a 'scale' 1)
  if ($scale -lt 1) { $scale = 1 }; if ($scale -gt 3) { $scale = 3 }
  $maxWidth = [int](Get-Arg $a 'maxWidth' 0)
  $maxLines = [int](Get-Arg $a 'maxLines' 200)
  $started = Get-Date
  $bmp = [Xx.Capture]::CaptureScreenRect([int]$region.x, [int]$region.y, [int]$region.width, [int]$region.height)
  try {
    $effectiveW = [int]$bmp.Width
    if ($maxWidth -gt 0 -and $effectiveW -gt $maxWidth) { $scale = [Math]::Min($scale, ($maxWidth / [double]$effectiveW)) }
    $work = $bmp; $scaleFactor = 1.0
    if ($scale -ne 1.0) {
      $work = [Xx.Capture]::ResizeBitmap($bmp, $maxWidth, $scale, $true)
      $scaleFactor = $work.Width / [double]$bmp.Width
    }
    try {
      $ocr = Invoke-OcrOnBitmap $work ([int]$region.x) ([int]$region.y) $scaleFactor
    } finally {
      if (-not [object]::ReferenceEquals($work, $bmp)) { $work.Dispose() }
    }
    $lines = @($ocr.lines)
    $truncated = $false
    if ($lines.Count -gt $maxLines) { $lines = $lines[0..($maxLines - 1)]; $truncated = $true }
    return @{ lines = $lines; lineCount = $lines.Count; truncated = $truncated; language = [string]$ocr.language; region = $region; scale = [Math]::Round($scaleFactor, 3); engine = 'Windows.Media.Ocr'; durationMs = [int64]((Get-Date) - $started).TotalMilliseconds }
  } finally { $bmp.Dispose() }
}

function Get-ClickPoint($a, [ref]$elementOut, [ref]$hwndOut) {
  $elementOut.Value = $null
  $hwndOut.Value = [IntPtr]::Zero
  if (Has-Arg $a 'elementId') {
    $el = Resolve-Element ([string]$a.elementId)
    $elementOut.Value = $el
    $c = Get-ElementCenter $el ([string]$a.elementId)
    $h = [IntPtr]0
    try { $h = [IntPtr]$el.Current.NativeWindowHandle } catch { $h = [IntPtr]::Zero }
    if ($h -ne [IntPtr]::Zero) { $hwndOut.Value = $h } else { $hwndOut.Value = [Xx.Native]::RootWindowAt($c.x, $c.y) }
    return $c
  }
  if ((Has-Arg $a 'x') -and (Has-Arg $a 'y')) {
    $c = @{ x = [int]$a.x; y = [int]$a.y }
    if ($null -ne (Get-Arg $a 'windowId' $null)) { $hwndOut.Value = [IntPtr][Int64]$a.windowId } else { $hwndOut.Value = [Xx.Native]::RootWindowAt($c.x, $c.y) }
    return $c
  }
  throw (New-XxErr 'XX_INVALID_ARGUMENTS' 'provide elementId or x/y')
}

function Invoke-Click($a, [bool]$forceDouble = $false) {
  $el = $null
  $targetHwnd = [IntPtr]::Zero
  $pt = Get-ClickPoint $a ([ref]$el) ([ref]$targetHwnd)
  if ($null -ne $el) { Assert-ElementNotHost $el ([string](Get-Arg $a 'elementId' '')) }
  if ($targetHwnd -ne [IntPtr]::Zero) { Assert-NotHostWindow $targetHwnd }
  $button = [string](Get-Arg $a 'button' 'left')
  $method = [string](Get-Arg $a 'method' 'auto')
  if ($forceDouble) { $method = $(if ($method -eq 'auto') { 'auto' } else { $method }) }
  $double = ($forceDouble -or [bool](Get-Arg $a 'double' $false))
  $count = [int](Get-Arg $a 'count' 1)
  if ($count -lt 1) { $count = 1 }; if ($count -gt 3) { $count = 3 }
  $modifiers = @(Get-Arg $a 'modifiers' @())
  $allowOccluded = [bool](Get-Arg $a 'allowOccluded' $false)
  $warnings = @()
  $used = ''
  $patterns = @()
  if ($null -ne $el) { $patterns = @([Xx.UiaEngine]::PatternsOf($el)) }
  # 1) UIA 模式
  if ($null -ne $el -and $button -eq 'left' -and $modifiers.Count -eq 0 -and -not $double -and $count -eq 1) {
    if ($method -eq 'auto' -or $method -eq 'uia') {
      $role = ''
      try { $role = [Xx.UiaEngine]::RoleOf($el) } catch { $role = '' }
      $canInvoke = ($patterns -contains 'invoke') -or ($patterns -contains 'toggle' -and $method -eq 'uia')
      if ($canInvoke) {
        try {
          $act = $(if ($patterns -contains 'invoke') { 'invoke' } else { 'toggle' })
          $msg = [Xx.UiaEngine]::PerformPattern($el, $act)
          return @{ ok = $true; method = ('uia-' + $act); detail = $msg; point = $pt; warnings = $warnings; role = $role }
        } catch {
          if ($method -eq 'uia') { throw (New-XxErr 'XX_BACKEND_ERROR' ('UIA pattern failed: ' + $_.Exception.Message)) }
          $warnings += 'uia pattern failed, falling back to point click'
        }
      } elseif ($method -eq 'uia') {
        throw (New-XxErr 'XX_BACKEND_ERROR' 'element has no Invoke/Toggle pattern; use click method=physical or invoke with matching action')
      }
    }
  }
  # 2) 后台 PostMessage
  if ($method -eq 'background' -or ($method -eq 'auto' -and $null -ne $el -and [bool](Get-Arg $a 'background' $false))) {
    $h = $targetHwnd
    if ($h -eq [IntPtr]::Zero) { $h = [Xx.Native]::RootWindowAt($pt.x, $pt.y) }
    if ($h -ne [IntPtr]::Zero) {
      Assert-NotHostWindow $h
      [Xx.InputEngine]::PostClick($h, $pt.x, $pt.y, $button, $double)
      return @{ ok = $true; method = 'postmessage'; point = $pt; hwnd = [int64]$h; warnings = $warnings }
    }
    if ($method -eq 'background') { throw (New-XxErr 'XX_BACKEND_ERROR' 'no target window handle for background click') }
  }
  # 3) 物理 SendInput
  $warnings += Assert-PointTarget $pt.x $pt.y $targetHwnd $allowOccluded
  $modVks = @()
  foreach ($m in $modifiers) {
    switch ($m.ToLowerInvariant()) {
      'ctrl' { $modVks += [uint16]0x11 }
      'shift' { $modVks += [uint16]0x10 }
      'alt' { $modVks += [uint16]0x12 }
      'win' { $modVks += [uint16]0x5B }
    }
  }
  [Xx.InputEngine]::CheckStop()
  [Xx.InputEngine]::Arm()
  try {
    foreach ($vk in $modVks) { [Xx.InputEngine]::KeyDown($vk); Start-Sleep -Milliseconds 10 }
    $times = $(if ($double) { 1 } else { $count })
    for ($i = 0; $i -lt $times; $i++) {
      [Xx.InputEngine]::ClickAt([int]$pt.x, [int]$pt.y, $button, $double, 35)
      if ($i + 1 -lt $times) { Start-Sleep -Milliseconds 90 }
    }
    $used = 'physical'
  } finally {
    foreach ($vk in $modVks) { try { [Xx.InputEngine]::KeyUp($vk) } catch { } }
    [Xx.InputEngine]::Disarm()
  }
  $res = @{ ok = $true; method = $used; point = $pt; warnings = $warnings; double = [bool]$double; count = $count }
  if ($targetHwnd -ne [IntPtr]::Zero) { $res['hwnd'] = [int64]$targetHwnd }
  if ($null -ne $el) { $res['patterns'] = $patterns }
  return $res
}

function Invoke-Move($a) {
  $el = $null; $h = [IntPtr]::Zero
  $pt = Get-ClickPoint $a ([ref]$el) ([ref]$h)
  if ($null -ne $el) { Assert-ElementNotHost $el ([string](Get-Arg $a 'elementId' '')) }
  $warnings = @()
  $warnings += Assert-PointTarget $pt.x $pt.y $h ([bool](Get-Arg $a 'allowOccluded' $false))
  $steps = [int](Get-Arg $a 'steps' 0)
  $durationMs = [int](Get-Arg $a 'durationMs' 0)
  if ($steps -lt 0) { $steps = 0 }; if ($steps -gt 100) { $steps = 100 }
  [Xx.InputEngine]::CheckStop()
  [Xx.InputEngine]::Arm()
  try {
    if ($steps -le 0 -or $durationMs -le 0) {
      [Xx.InputEngine]::MoveTo([int]$pt.x, [int]$pt.y)
    } else {
      $cur = New-Object Xx.POINT
      $null = [Xx.Native]::GetCursorPos([ref]$cur)
      $sx = [int]$cur.X; $sy = [int]$cur.Y
      $per = [Math]::Max(1, [int]($durationMs / $steps))
      for ($i = 1; $i -le $steps; $i++) {
        $t = $i / [double]$steps
        $cx = [int][Math]::Round($sx + ($pt.x - $sx) * $t)
        $cy = [int][Math]::Round($sy + ($pt.y - $sy) * $t)
        [Xx.InputEngine]::MoveTo($cx, $cy)
        Start-Sleep -Milliseconds $per
      }
    }
  } finally { [Xx.InputEngine]::Disarm() }
  return @{ ok = $true; point = $pt; steps = $steps; durationMs = $durationMs }
}

function Resolve-PointSpec($spec) {
  if ($null -eq $spec) { throw (New-XxErr 'XX_INVALID_ARGUMENTS' 'missing point specification') }
  if (Has-Arg $spec 'elementId') {
    $el = Resolve-Element ([string]$spec.elementId)
    $c = Get-ElementCenter $el ([string]$spec.elementId)
    $h = [IntPtr]0
    try { $h = [IntPtr]$el.Current.NativeWindowHandle } catch { }
    if ($h -eq [IntPtr]::Zero) { $h = [Xx.Native]::RootWindowAt($c.x, $c.y) }
    return @{ x = $c.x; y = $c.y; hwnd = $h }
  }
  if ((Has-Arg $spec 'x') -and (Has-Arg $spec 'y')) {
    return @{ x = [int]$spec.x; y = [int]$spec.y; hwnd = [Xx.Native]::RootWindowAt([int]$spec.x, [int]$spec.y) }
  }
  throw (New-XxErr 'XX_INVALID_ARGUMENTS' 'point needs elementId or x/y')
}

function Invoke-Drag($a) {
  $from = Resolve-PointSpec $a.from
  $to = Resolve-PointSpec $a.to
  $warnings = @()
  $warnings += Assert-PointTarget $from.x $from.y $from.hwnd $false
  $warnings += Assert-PointTarget $to.x $to.y $to.hwnd $false
  $button = [string](Get-Arg $a 'button' 'left')
  $steps = [int](Get-Arg $a 'steps' 16)
  $durationMs = [int](Get-Arg $a 'durationMs' 500)
  [Xx.InputEngine]::CheckStop()
  [Xx.InputEngine]::Arm()
  try {
    [Xx.InputEngine]::DragPath($from.x, $from.y, $to.x, $to.y, $button, $steps, $durationMs)
  } finally { [Xx.InputEngine]::Disarm() }
  return @{ ok = $true; from = @{ x = $from.x; y = $from.y }; to = @{ x = $to.x; y = $to.y }; steps = $steps; durationMs = $durationMs; warnings = $warnings }
}

function Invoke-Scroll($a) {
  $el = $null; $h = [IntPtr]::Zero
  $pt = $null
  if (Has-Arg $a 'elementId') {
    $el = Resolve-Element ([string]$a.elementId)
    $pt = Get-ElementCenter $el ([string]$a.elementId)
    try { $h = [IntPtr]$el.Current.NativeWindowHandle } catch { }
  } elseif ((Has-Arg $a 'x') -and (Has-Arg $a 'y')) {
    $pt = @{ x = [int]$a.x; y = [int]$a.y }
  } else {
    $cur = New-Object Xx.POINT
    $null = [Xx.Native]::GetCursorPos([ref]$cur)
    $pt = @{ x = [int]$cur.X; y = [int]$cur.Y }
  }
  if ($h -eq [IntPtr]::Zero) { $h = [Xx.Native]::RootWindowAt($pt.x, $pt.y) }
  $direction = [string](Get-Arg $a 'direction' 'down')
  $amount = [int](Get-Arg $a 'amount' 3)
  if ($amount -lt 1) { $amount = 1 }; if ($amount -gt 50) { $amount = 50 }
  $page = [bool](Get-Arg $a 'page' $false)
  $notches = $(if ($page) { $amount * 5 } else { $amount })
  $dy = 0; $dx = 0
  switch ($direction) {
    'up' { $dy = -$notches }
    'down' { $dy = $notches }
    'left' { $dx = -$notches }
    'right' { $dx = $notches }
    default { throw (New-XxErr 'XX_INVALID_ARGUMENTS' ("unknown scroll direction: {0}" -f $direction)) }
  }
  $warnings = @()
  $method = [string](Get-Arg $a 'method' 'auto')
  if ($method -eq 'uia' -and $null -ne $el) {
    try {
      $p = $null
      if ($el.TryGetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern, [ref]$p)) {
        $sp = [System.Windows.Automation.ScrollPattern]$p
        if ($direction -eq 'up' -or $direction -eq 'down') {
          if ($sp.Current.VerticallyScrollable) {
            $small = $sp.Current.SmallIncrement
            $delta = $dy * $small
            $np = [Math]::Max(0, [Math]::Min(100, $sp.Current.VerticalScrollPercent + $delta))
            $sp.SetScrollPercent(-1, $np)
            return @{ ok = $true; method = 'uia-scroll'; point = $pt; direction = $direction; amount = $amount }
          }
        } else {
          if ($sp.Current.HorizontallyScrollable) {
            $small = $sp.Current.HorizontalIncrement
            $delta = $dx * $small
            $np = [Math]::Max(0, [Math]::Min(100, $sp.Current.HorizontalScrollPercent + $delta))
            $sp.SetScrollPercent($np, -1)
            return @{ ok = $true; method = 'uia-scroll'; point = $pt; direction = $direction; amount = $amount }
          }
        }
      }
    } catch {
      if ($method -eq 'uia') { throw (New-XxErr 'XX_BACKEND_ERROR' ('UIA scroll failed: ' + $_.Exception.Message)) }
      $warnings += 'uia scroll unavailable, falling back to wheel'
    }
  }
  $warnings += Assert-PointTarget $pt.x $pt.y $h $false
  [Xx.InputEngine]::CheckStop()
  [Xx.InputEngine]::Arm()
  try { [Xx.InputEngine]::ScrollAt([int]$pt.x, [int]$pt.y, $dy, $dx) } finally { [Xx.InputEngine]::Disarm() }
  return @{ ok = $true; method = 'wheel'; point = $pt; direction = $direction; amount = $amount; notches = $notches; warnings = $warnings }
}

function Invoke-TypeText($a) {
  $text = [string](Get-Arg $a 'text' '')
  if ($text.Length -eq 0) { throw (New-XxErr 'XX_INVALID_ARGUMENTS' 'text is empty') }
  $method = [string](Get-Arg $a 'method' 'auto')
  $clear = [bool](Get-Arg $a 'clear' $false)
  $pressEnter = [bool](Get-Arg $a 'pressEnter' $false)
  $append = [bool](Get-Arg $a 'append' $false)
  $intervalMs = [int](Get-Arg $a 'intervalMs' 0)
  $el = $null
  if (Has-Arg $a 'elementId') { $el = Resolve-Element ([string]$a.elementId); Assert-ElementNotHost $el ([string]$a.elementId) }
  $patterns = @(); if ($null -ne $el) { $patterns = @([Xx.UiaEngine]::PatternsOf($el)) }
  if ($null -ne $el -and $method -in @('auto', 'uia-value') -and ($patterns -contains 'value')) {
    try {
      $newVal = $text
      if ($append) {
        $p = $null
        $old = ''
        if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$p)) { $old = [string]([System.Windows.Automation.ValuePattern]$p).Current.Value }
        if ($clear) { $old = '' }
        $newVal = $old + $text
      }
      $rb = $null
      $null = [Xx.UiaEngine]::SetValue($el, $newVal, [ref]$rb)
      if ($pressEnter) { [Xx.UiaEngine]::FocusElement($el) | Out-Null; [Xx.InputEngine]::PressNamedChord('Enter', 25, 1) }
      return @{ ok = $true; method = 'uia-value'; length = $text.Length; readBack = $rb; verified = ($rb -eq $newVal) }
    } catch {
      if ($method -eq 'uia-value') { throw (New-XxErr 'XX_BACKEND_ERROR' ('ValuePattern write failed: ' + $_.Exception.Message)) }
      $method = 'sendinput'
    }
  } elseif ($method -eq 'uia-value') {
    throw (New-XxErr 'XX_BACKEND_ERROR' 'target element does not support ValuePattern; use method=sendinput or clipboard')
  }
  if ($method -eq 'background') {
    $h = [IntPtr]::Zero
    if ($null -ne $el) { try { $h = [IntPtr]$el.Current.NativeWindowHandle } catch { } }
    if ($h -eq [IntPtr]::Zero -and (Has-Arg $a 'windowId')) { $h = [IntPtr][Int64]$a.windowId }
    if ($h -eq [IntPtr]::Zero) { $h = [Xx.Native]::GetForegroundWindow() }
    Assert-NotHostWindow $h
    $posted = [Xx.InputEngine]::PostText($h, $text)
    return @{ ok = $true; method = 'background'; posted = $posted; hwnd = [int64]$h; length = $text.Length }
  }
  # 需要聚焦目标
  if ($null -ne $el) {
    try { [Xx.UiaEngine]::FocusElement($el) | Out-Null; Start-Sleep -Milliseconds 60 } catch { }
  }
  if ($method -eq 'clipboard') {
    $oldClip = ''
    $hadClip = $false
    try { $oldClip = [Xx.Native]::GetClipboardText(); $hadClip = $true } catch { $hadClip = $false }
    try {
      if ($clear) { [Xx.InputEngine]::SuppressEscapeFor(100); [Xx.InputEngine]::PressNamedChord('Ctrl+A', 25, 1); Start-Sleep -Milliseconds 40; [Xx.InputEngine]::PressNamedChord('Delete', 25, 1) }
      if (-not [Xx.Native]::SetClipboardText($text)) { throw (New-XxErr 'XX_BACKEND_ERROR' 'could not write clipboard') }
      Start-Sleep -Milliseconds 60
      [Xx.InputEngine]::CheckStop()
      [Xx.InputEngine]::Arm()
      try {
        [Xx.InputEngine]::PressNamedChord('Ctrl+V', 25, 1)
        Start-Sleep -Milliseconds 120
        if ($pressEnter) { [Xx.InputEngine]::PressNamedChord('Enter', 25, 1) }
      } finally { [Xx.InputEngine]::Disarm() }
      return @{ ok = $true; method = 'clipboard'; length = $text.Length; clipboardRestored = $hadClip }
    } finally {
      try { if ($hadClip) { [Xx.Native]::SetClipboardText($oldClip) } else { [Xx.Native]::EmptyClipboardAll() | Out-Null } } catch { }
    }
  }
  # sendinput
  $warnings = @()
  $fg = [Xx.Native]::GetForegroundWindow()
  if ($fg -ne [IntPtr]::Zero) { Assert-NotHostWindow $fg }
  [Xx.InputEngine]::CheckStop()
  [Xx.InputEngine]::Arm()
  try {
    if ($clear) {
      [Xx.InputEngine]::PressNamedChord('Ctrl+A', 25, 1)
      Start-Sleep -Milliseconds 40
      [Xx.InputEngine]::PressNamedChord('Delete', 25, 1)
      Start-Sleep -Milliseconds 30
    }
    [Xx.InputEngine]::SendUnicodeText($text, $intervalMs)
    if ($pressEnter) { Start-Sleep -Milliseconds 40; [Xx.InputEngine]::PressNamedChord('Enter', 25, 1) }
  } finally { [Xx.InputEngine]::Disarm() }
  return @{ ok = $true; method = 'sendinput'; length = $text.Length; warnings = $warnings }
}

function Invoke-Keypress($a) {
  $keys = [string](Get-Arg $a 'keys' '')
  $thenKeys = @(Get-Arg $a 'thenKeys' @())
  $holdMs = [int](Get-Arg $a 'holdMs' 30)
  $repeat = [int](Get-Arg $a 'repeat' 1)
  if ($holdMs -lt 0) { $holdMs = 0 }; if ($holdMs -gt 10000) { $holdMs = 10000 }
  if ($repeat -lt 1) { $repeat = 1 }; if ($repeat -gt 50) { $repeat = 50 }
  $method = [string](Get-Arg $a 'method' 'sendinput')
  $chords = @()
  if ($keys) { $chords += $keys }
  foreach ($k in $thenKeys) { if ($k) { $chords += [string]$k } }
  if ($chords.Count -eq 0) { throw (New-XxErr 'XX_INVALID_ARGUMENTS' 'keypress requires keys or thenKeys') }
  if ($method -eq 'postmessage') {
    $h = [IntPtr]::Zero
    if (Has-Arg $a 'windowId') { $h = [IntPtr][Int64]$a.windowId }
    if ($h -eq [IntPtr]::Zero) { $h = [Xx.Native]::GetForegroundWindow() }
    Assert-NotHostWindow $h
    $posted = 0
    foreach ($chord in $chords) {
      $vks = [Xx.InputEngine]::ParseChord($chord)
      foreach ($vk in $vks) { $posted += [Xx.InputEngine]::PostKey($h, [int]$vk, $holdMs) }
    }
    return @{ ok = $true; method = 'postmessage'; chords = $chords; posted = $posted; hwnd = [int64]$h }
  }
  $fg = [Xx.Native]::GetForegroundWindow()
  if ($fg -ne [IntPtr]::Zero) { Assert-NotHostWindow $fg }
  [Xx.InputEngine]::CheckStop()
  [Xx.InputEngine]::Arm()
  try {
    foreach ($chord in $chords) {
      # "text:abc" 形式支持直接输入文本序列
      if ($chord.StartsWith('text:')) {
        [Xx.InputEngine]::SendUnicodeText($chord.Substring(5), 0)
        continue
      }
      [Xx.InputEngine]::PressNamedChord($chord, $holdMs, $repeat)
      Start-Sleep -Milliseconds 20
    }
  } finally { [Xx.InputEngine]::Disarm() }
  return @{ ok = $true; method = 'sendinput'; chords = $chords; holdMs = $holdMs; repeat = $repeat }
}

function Invoke-Focus($a) {
  if (Has-Arg $a 'elementId') {
    $el = Resolve-Element ([string]$a.elementId)
    Assert-ElementNotHost $el ([string]$a.elementId)
    $ok = [Xx.UiaEngine]::FocusElement($el)
    $pt = Get-ElementCenter $el ([string]$a.elementId)
    $h = [Xx.Native]::RootWindowAt($pt.x, $pt.y)
    return @{ ok = [bool]$ok; target = 'element'; elementId = [string]$a.elementId; windowHwnd = [int64]$h }
  }
  $h = Resolve-WindowTarget $a
  Assert-NotHostWindow $h
  $ok = [Xx.Native]::ActivateWindow($h)
  $w = [Xx.Native]::DescribeWindow($h, [Xx.Native]::GetForegroundWindow())
  return @{ ok = [bool]$ok; target = 'window'; window = (ConvertTo-WinObj $w) }
}

function Invoke-Pattern($a) {
  $el = Resolve-Element ([string]$a.elementId)
  Assert-ElementNotHost $el ([string]$a.elementId)
  $action = [string](Get-Arg $a 'action' 'invoke')
  $arg = [string](Get-Arg $a 'value' '')
  if (Has-Arg $a 'rangeValue') { $rv = Get-Arg $a 'rangeValue' $null; if ($null -ne $rv -and [string]$rv -ne '') { $arg = [string]$rv } }
  $msg = [Xx.UiaEngine]::PerformPattern($el, $action, $arg)
  return @{ ok = $true; elementId = [string]$a.elementId; action = $action; detail = $msg }
}

function Invoke-SetValue($a) {
  $el = Resolve-Element ([string]$a.elementId)
  Assert-ElementNotHost $el ([string]$a.elementId)
  $value = [string](Get-Arg $a 'value' '')
  $verify = [bool](Get-Arg $a 'verify' $true)
  $rb = $null
  $null = [Xx.UiaEngine]::SetValue($el, $value, [ref]$rb)
  $verified = ($null -ne $rb -and $rb -eq $value)
  return @{ ok = $true; elementId = [string]$a.elementId; valueLength = $value.Length; verified = $verified; readBack = $rb; verifyRequested = $verify }
}

function Invoke-ActivateWindow($a) {
  $h = Resolve-WindowTarget $a
  Assert-NotHostWindow $h
  $ok = [Xx.Native]::ActivateWindow($h)
  Start-Sleep -Milliseconds 80
  $w = [Xx.Native]::DescribeWindow($h, [Xx.Native]::GetForegroundWindow())
  return @{ ok = $true; activated = [bool]$ok; window = (ConvertTo-WinObj $w) }
}

function Invoke-MoveWindow($a) {
  $h = Resolve-WindowTarget $a
  Assert-NotHostWindow $h
  $action = [string](Get-Arg $a 'action' 'move')
  $r = [Xx.Native]::GetWindowBounds($h)
  $x = [int]$r.Left; $y = [int]$r.Top; $w = [int]($r.Right - $r.Left); $hgt = [int]($r.Bottom - $r.Top)
  switch ($action) {
    'move' {
      if (Has-Arg $a 'x') { $x = [int]$a.x }
      if (Has-Arg $a 'y') { $y = [int]$a.y }
      if (-not [Xx.Native]::SetWindowPos($h, [IntPtr]::Zero, $x, $y, 0, 0, 0x0001 -bor 0x0004 -bor 0x0010)) { throw (New-XxErr 'XX_BACKEND_ERROR' 'SetWindowPos move failed') }
    }
    'resize' {
      if (Has-Arg $a 'width') { $w = [int]$a.width }
      if (Has-Arg $a 'height') { $hgt = [int]$a.height }
      if (-not [Xx.Native]::SetWindowPos($h, [IntPtr]::Zero, 0, 0, $w, $hgt, 0x0002 -bor 0x0004 -bor 0x0010)) { throw (New-XxErr 'XX_BACKEND_ERROR' 'SetWindowPos resize failed') }
    }
    'setRect' {
      if (Has-Arg $a 'x') { $x = [int]$a.x }
      if (Has-Arg $a 'y') { $y = [int]$a.y }
      if (Has-Arg $a 'width') { $w = [int]$a.width }
      if (Has-Arg $a 'height') { $hgt = [int]$a.height }
      if (-not [Xx.Native]::SetWindowPos($h, [IntPtr]::Zero, $x, $y, $w, $hgt, 0x0004 -bor 0x0010)) { throw (New-XxErr 'XX_BACKEND_ERROR' 'SetWindowPos setRect failed') }
    }
    'maximize' { $null = [Xx.Native]::ShowWindow($h, 3) }
    'minimize' { $null = [Xx.Native]::ShowWindow($h, 6) }
    'restore' { $null = [Xx.Native]::ShowWindow($h, 9) }
    default { throw (New-XxErr 'XX_INVALID_ARGUMENTS' ("unknown move_window action: {0}" -f $action)) }
  }
  Start-Sleep -Milliseconds 60
  $after = [Xx.Native]::GetWindowBounds($h)
  return @{ ok = $true; action = $action; hwnd = [int64]$h; rect = @{ left = [int]$after.Left; top = [int]$after.Top; right = [int]$after.Right; bottom = [int]$after.Bottom; width = [int]($after.Right - $after.Left); height = [int]($after.Bottom - $after.Top) } }
}

function Invoke-CloseWindow($a) {
  $h = Resolve-WindowTarget $a
  Assert-NotHostWindow $h
  $force = [bool](Get-Arg $a 'force' $false)
  $w = [Xx.Native]::DescribeWindow($h, [Xx.Native]::GetForegroundWindow())
  if ($force) {
    try { Stop-Process -Id ([int]$w.Pid) -Force -ErrorAction Stop; return @{ ok = $true; method = 'terminate'; closed = $true; pid = [int]$w.Pid; title = [string]$w.Title } }
    catch { throw (New-XxErr 'XX_BACKEND_ERROR' ('failed to terminate process: ' + $_.Exception.Message)) }
  }
  $sent = [Xx.Native]::CloseWindowByHandle($h)
  Start-Sleep -Milliseconds 120
  $alive = [Xx.Native]::IsWindow($h)
  return @{ ok = $true; method = 'wm_close'; sent = [bool]$sent; stillOpen = [bool]$alive; hwnd = [int64]$h; title = [string]$w.Title }
}

function Invoke-LaunchApp($a) {
  $path = [string](Get-Arg $a 'path' '')
  if (-not $path) { throw (New-XxErr 'XX_INVALID_ARGUMENTS' 'path is required') }
  $argList = @(Get-Arg $a 'args' @())
  $cwd = [string](Get-Arg $a 'cwd' '')
  $waitForWindow = [bool](Get-Arg $a 'waitForWindow' $false)
  $timeoutMs = [int](Get-Arg $a 'timeoutMs' 10000)
  if ($timeoutMs -lt 1000) { $timeoutMs = 1000 }; if ($timeoutMs -gt 60000) { $timeoutMs = 60000 }
  $show = [string](Get-Arg $a 'showWindow' 'normal')
  $style = 'Normal'
  switch ($show) { 'maximized' { $style = 'Maximized' }; 'minimized' { $style = 'Minimized' }; 'hidden' { $style = 'Hidden' } }
  $before = @{}
  foreach ($w in [Xx.Native]::ListWindows($true)) { $before[[int64]$w.Hwnd] = $true }
  $sp = @{ FilePath = $path; PassThru = $true; WindowStyle = $style }
  if ($argList.Count -gt 0) { $sp['ArgumentList'] = $argList }
  if ($cwd) { $sp['WorkingDirectory'] = $cwd }
  try { $proc = Start-Process @sp } catch { throw (New-XxErr 'XX_BACKEND_ERROR' ('start failed: ' + $_.Exception.Message)) }
  $result = @{ ok = $true; pid = [int]$proc.Id; path = $path; argCount = $argList.Count }
  if ($waitForWindow) {
    $deadline = (Get-Date).AddMilliseconds($timeoutMs)
    $found = $null
    while ((Get-Date) -lt $deadline) {
      Start-Sleep -Milliseconds 150
      foreach ($w in [Xx.Native]::ListWindows($false)) {
        if (-not $before.ContainsKey([int64]$w.Hwnd) -and $w.Visible -and -not [string]::IsNullOrEmpty($w.Title)) { $found = $w; break }
      }
      if ($null -ne $found) { break }
    }
    if ($null -ne $found) { $result['window'] = ConvertTo-WinObj $found; $result['windowFound'] = $true } else { $result['windowFound'] = $false }
  }
  return $result
}

function Invoke-Clipboard($a) {
  $action = [string](Get-Arg $a 'action' 'get')
  switch ($action) {
    'get' {
      $text = [Xx.Native]::GetClipboardText()
      return @{ ok = $true; action = 'get'; text = $text; length = $text.Length }
    }
    'set' {
      $text = [string](Get-Arg $a 'text' '')
      $ok = [Xx.Native]::SetClipboardText($text)
      if (-not $ok) { throw (New-XxErr 'XX_BACKEND_ERROR' 'clipboard write failed') }
      $read = ''
      try { $read = [Xx.Native]::GetClipboardText() } catch { }
      return @{ ok = $true; action = 'set'; length = $text.Length; verified = ($read -eq $text) }
    }
    'clear' {
      $ok = [Xx.Native]::EmptyClipboardAll()
      return @{ ok = $true; action = 'clear'; cleared = [bool]$ok }
    }
    default { throw (New-XxErr 'XX_INVALID_ARGUMENTS' ("unknown clipboard action: {0}" -f $action)) }
  }
}

function Invoke-WaitFor($a) {
  $cond = [string](Get-Arg $a 'condition' '')
  $timeoutMs = [int](Get-Arg $a 'timeoutMs' 10000)
  if ($timeoutMs -lt 100) { $timeoutMs = 100 }; if ($timeoutMs -gt 60000) { $timeoutMs = 60000 }
  $intervalMs = [int](Get-Arg $a 'intervalMs' 250)
  if ($intervalMs -lt 100) { $intervalMs = 100 }; if ($intervalMs -gt 2000) { $intervalMs = 2000 }
  $wantVisible = [bool](Get-Arg $a 'visible' $true)
  $started = Get-Date
  $deadline = $started.AddMilliseconds($timeoutMs)
  $detail = $null
  $met = $false
  $stableHash = $null
  $stableSince = $null
  $stableMs = [int](Get-Arg $a 'stableMs' 800)
  while ($true) {
    $matchNow = $false
    switch ($cond) {
      'window' {
        try {
          $h = Resolve-WindowTarget $a
          $matchNow = $true
          $w = [Xx.Native]::DescribeWindow($h, [Xx.Native]::GetForegroundWindow())
          $detail = ConvertTo-WinObj $w
        } catch { $matchNow = $false }
      }
      'process' {
        $pn = [string](Get-Arg $a 'processName' '')
        if ($pn) {
          $procs = @(Get-Process -Name ([System.IO.Path]::GetFileNameWithoutExtension($pn)) -ErrorAction SilentlyContinue)
          if ($procs.Count -gt 0) { $matchNow = $true; $detail = @{ pid = [int]$procs[0].Id; name = [string]$procs[0].ProcessName } }
        }
      }
      'element' {
        $text = [string](Get-Arg $a 'text' '')
        $role = [string](Get-Arg $a 'role' '')
        $winId = [int64](Get-Arg $a 'windowId' 0)
        $fgOnly = [bool](Get-Arg $a 'foregroundOnly' $false)
        $tArgs = @{ maxNodes = 2500; maxDepth = 12; treeTimeoutMs = 3500; foregroundOnly = $fgOnly }
        if ($winId -gt 0) { $tArgs['windowId'] = $winId }
        $null = Get-TreeData $tArgs $true
        $crit = New-Object Xx.FindCriteria
        $crit.Text = $text
        $crit.Role = $role
        $crit.MaxResults = 3
        $crit.IncludeOffscreen = $false
        if ($winId -gt 0) { $crit.WindowId = [int]$winId }
        $hits = @([Xx.UiaEngine]::FindInStore($crit))
        if ($hits.Count -gt 0) { $matchNow = $true; $detail = @(ConvertTo-NodeObj $hits[0])[0] }
      }
      'text' {
        $text = [string](Get-Arg $a 'text' '')
        $vx = [Xx.Native]::VirtualScreenLeft(); $vy = [Xx.Native]::VirtualScreenTop()
        $vw = [Xx.Native]::VirtualScreenWidth(); $vh = [Xx.Native]::VirtualScreenHeight()
        $regArgs = @{}
        if (Has-Arg $a 'windowId') { $regArgs['windowId'] = [int64]$a.windowId }
        $region = Get-RegionFromArgs $regArgs $vw $vh $vx $vy
        $bmp = [Xx.Capture]::CaptureScreenRect([int]$region.x, [int]$region.y, [int]$region.width, [int]$region.height)
        try {
          $ocr = Invoke-OcrOnBitmap $bmp ([int]$region.x) ([int]$region.y) 1.0
          foreach ($line in $ocr.lines) {
            if ($text -and $line.text.ToLowerInvariant().Contains($text.ToLowerInvariant())) {
              $matchNow = $true
              $detail = @{ text = [string]$line.text; rect = @([int]$line.left, [int]$line.top, [int]$line.right, [int]$line.bottom) }
              break
            }
          }
        } finally { $bmp.Dispose() }
      }
      'stable' {
        $vx = [Xx.Native]::VirtualScreenLeft(); $vy = [Xx.Native]::VirtualScreenTop()
        $vw = [Xx.Native]::VirtualScreenWidth(); $vh = [Xx.Native]::VirtualScreenHeight()
        $regArgs = @{}
        if (Has-Arg $a 'windowId') { $regArgs['windowId'] = [int64]$a.windowId }
        $region = Get-RegionFromArgs $regArgs $vw $vh $vx $vy
        $bmp = [Xx.Capture]::CaptureScreenRect([int]$region.x, [int]$region.y, [int]$region.width, [int]$region.height)
        try {
          $small = [Xx.Capture]::ResizeBitmap($bmp, 64, 1, $false)
          try {
            $ms = New-Object System.IO.MemoryStream
            $small.Save($ms, [System.Drawing.Imaging.ImageFormat]::Bmp)
            $hash = [Convert]::ToBase64String([System.Security.Cryptography.SHA1]::Create().ComputeHash($ms.ToArray()))
          } finally { $small.Dispose() }
        } finally { $bmp.Dispose() }
        $now = Get-Date
        if ($hash -eq $stableHash) {
          if ($null -eq $stableSince) { $stableSince = $now }
          if ((($now - $stableSince).TotalMilliseconds) -ge $stableMs) { $matchNow = $true; $detail = @{ stableForMs = [int](($now - $stableSince).TotalMilliseconds) } }
        } else {
          $stableHash = $hash; $stableSince = $now
        }
      }
      default { throw (New-XxErr 'XX_INVALID_ARGUMENTS' ("unknown wait_for condition: {0}" -f $cond)) }
    }
    if ([bool]$matchNow -ne $wantVisible) { $met = $true; break }
    if ((Get-Date) -ge $deadline) { break }
    Start-Sleep -Milliseconds $intervalMs
  }
  return @{ ok = $true; condition = $cond; met = [bool]$met; elapsedMs = [int64]((Get-Date) - $started).TotalMilliseconds; detail = $detail }
}

function Invoke-UserGuide($a) {
  $mode = [string](Get-Arg $a 'mode' 'point')
  $prompt = [string](Get-Arg $a 'prompt' '请用真实鼠标指向目标位置（Esc 取消）')
  $seconds = [int](Get-Arg $a 'seconds' 15)
  if ($seconds -lt 1) { $seconds = 1 }; if ($seconds -gt 60) { $seconds = 60 }
  $null = Add-Type -AssemblyName System.Windows.Forms
  $form = New-Object System.Windows.Forms.Form
  $form.FormBorderStyle = 'None'
  $form.StartPosition = 'Manual'
  $form.TopMost = $true
  $form.ShowInTaskbar = $false
  $form.BackColor = [System.Drawing.Color]::FromArgb(20, 24, 38)
  $form.Opacity = 0.92
  $form.Size = New-Object System.Drawing.Size(460, 44)
  $screen = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $form.Location = New-Object System.Drawing.Point(([int](($screen.Width - 460) / 2)), 40)
  $lbl = New-Object System.Windows.Forms.Label
  $lbl.Text = $prompt
  $lbl.ForeColor = [System.Drawing.Color]::White
  $lbl.Dock = 'Fill'
  $lbl.TextAlign = 'MiddleCenter'
  $lbl.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 10)
  $form.Controls.Add($lbl)
  $form.Show()
  $form.Refresh()
  $deadline = (Get-Date).AddSeconds($seconds)
  $startPoint = $null
  $result = @{ ok = $true; completed = $false; mode = $mode; cancelled = $false }
  try {
    while ((Get-Date) -lt $deadline) {
      [System.Windows.Forms.Application]::DoEvents()
      if (([Xx.Native]::GetAsyncKeyState(0x1B) -band 0x8000) -ne 0) { $result.cancelled = $true; break }
      $down = (([Xx.Native]::GetAsyncKeyState(0x01) -band 0x8000) -ne 0)
      if ($mode -eq 'point') {
        if ($down) {
          $pt = New-Object Xx.POINT
          $null = [Xx.Native]::GetCursorPos([ref]$pt)
          $result['point'] = @{ x = [int]$pt.X; y = [int]$pt.Y }
          $result.completed = $true
          break
        }
      } elseif ($mode -eq 'click') {
        if ($down) {
          $pt = New-Object Xx.POINT
          $null = [Xx.Native]::GetCursorPos([ref]$pt)
          $result['point'] = @{ x = [int]$pt.X; y = [int]$pt.Y }
          $result.completed = $true
          # 等待释放
          while ((([Xx.Native]::GetAsyncKeyState(0x01) -band 0x8000) -ne 0) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 20 }
          break
        }
      } elseif ($mode -eq 'drag') {
        if ($down -and $null -eq $startPoint) {
          $pt = New-Object Xx.POINT
          $null = [Xx.Native]::GetCursorPos([ref]$pt)
          $startPoint = @{ x = [int]$pt.X; y = [int]$pt.Y }
        } elseif (-not $down -and $null -ne $startPoint) {
          $pt = New-Object Xx.POINT
          $null = [Xx.Native]::GetCursorPos([ref]$pt)
          $result['from'] = $startPoint
          $result['to'] = @{ x = [int]$pt.X; y = [int]$pt.Y }
          $result.completed = $true
          break
        }
      }
      Start-Sleep -Milliseconds 25
    }
  } finally {
    try { $form.Close(); $form.Dispose() } catch { }
  }
  if (-not $result.completed -and -not $result.cancelled) { $result['timedOut'] = $true }
  return $result
}

function Invoke-XxAction([string]$name, $a) {
  $readOnlyActions = @('health', 'list_windows', 'accessibility_tree', 'snapshot', 'find', 'element_info', 'ocr', 'screenshot', 'wait_for', 'user_guide', 'dpi_check')
  try {
    switch ($name) {
      'health' { return Invoke-Health $a }
      'list_windows' { return Invoke-ListWindows $a }
      'accessibility_tree' { return Invoke-Tree $a $false }
      'snapshot' { return Invoke-Tree $a $true }
      'find' { return Invoke-Find $a }
      'element_info' { return Invoke-ElementInfo $a }
      'ocr' { return Invoke-Ocr $a }
      'screenshot' { return Get-ScreenshotData $a $false $true }
      'wait_for' { return Invoke-WaitFor $a }
      'click' { return Invoke-Click $a $false }
      'double_click' { return Invoke-Click $a $true }
      'move' { return Invoke-Move $a }
      'drag' { return Invoke-Drag $a }
      'scroll' { return Invoke-Scroll $a }
      'type_text' { return Invoke-TypeText $a }
      'keypress' { return Invoke-Keypress $a }
      'focus' { return Invoke-Focus $a }
      'invoke' { return Invoke-Pattern $a }
      'set_value' { return Invoke-SetValue $a }
      'activate_window' { return Invoke-ActivateWindow $a }
      'move_window' { return Invoke-MoveWindow $a }
      'close_window' { return Invoke-CloseWindow $a }
      'launch_app' { return Invoke-LaunchApp $a }
      'clipboard' { return Invoke-Clipboard $a }
      'user_guide' { return Invoke-UserGuide $a }
      'release_input' {
        [Xx.InputEngine]::ReleaseAllPressed()
        [Xx.InputEngine]::Disarm()
        [Xx.InputEngine]::ResetStop()
        return @{ ok = $true; released = $true; stopRequested = [bool][Xx.InputEngine]::StopRequested }
      }
      'dpi_check' {
        return @{ dpiAwareness = $script:DpiMode; monitors = @([Xx.Native]::GetMonitors() | ForEach-Object { @{ index = $_.Index; dpiX = $_.DpiX; dpiY = $_.DpiY; left = $_.Left; top = $_.Top; right = $_.Right; bottom = $_.Bottom; primary = $_.Primary } }) }
      }
      default { throw (New-XxErr 'XX_UNKNOWN_ACTION' ("unknown worker action: {0}" -f $name)) }
    }
  } finally {
    if ($readOnlyActions -notcontains $name) { Clear-XxTreeCache }
  }
}

function ConvertTo-ErrorObject($err) {
  $msg = $err.Exception.Message
  $code = 'XX_BACKEND_ERROR'
  if ($msg -match '^(XX_[A-Z_]+):\s*(.*)$') { $code = $Matches[1]; $msg = $Matches[2] }
  if ($err.Exception -is [Xx.EmergencyStopException]) { $code = 'XX_EMERGENCY_STOP' }
  $obj = @{ code = $code; message = [string]$msg }
  if ($err.Exception.Data.Contains('hint')) { $obj['hint'] = [string]$err.Exception.Data['hint'] }
  if ($err.Exception.Data.Contains('covering')) { $obj['details'] = $err.Exception.Data['covering'] }
  return $obj
}

