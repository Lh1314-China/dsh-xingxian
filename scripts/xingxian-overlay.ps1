param(
  [string]$StateFile = '',
  [int]$Width = 340,
  [int]$Height = 120,
  [switch]$SelfTest
)

$ErrorActionPreference = 'Stop'

function Read-OverlayState {
  param([string]$Path)
  if (-not $Path -or -not (Test-Path -LiteralPath $Path)) { return $null }
  try {
    $raw = [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8)
    if (-not $raw.Trim()) { return $null }
    return ($raw | ConvertFrom-Json)
  } catch { return $null }
}

if ($SelfTest) {
  $sample = @{ visible = $true; mode = 'working'; hint = '自检'; currentTask = @{ title = '自检任务'; percent = 42 }; runningCount = 1 } | ConvertTo-Json -Compress
  $parsed = $sample | ConvertFrom-Json
  $ok = ($parsed.mode -eq 'working') -and ($parsed.currentTask.percent -eq 42)
  $typeOk = $true
  try { Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing } catch { $typeOk = $false }
  [pscustomobject]@{ ok = ($ok -and $typeOk); winforms = $typeOk; mode = $parsed.mode; percent = $parsed.currentTask.percent } | ConvertTo-Json -Compress
  exit 0
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$form = New-Object System.Windows.Forms.Form
$form.FormBorderStyle = 'FixedToolWindow'
$form.StartPosition = 'Manual'
$form.TopMost = $true
$form.ShowInTaskbar = $false
$form.MinimizeBox = $false
$form.MaximizeBox = $false
$form.Width = [Math]::Max(240, [Math]::Min(800, $Width))
$form.Height = [Math]::Max(80, [Math]::Min(400, $Height))
$screen = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$form.Location = New-Object System.Drawing.Point(([Math]::Max(0, $screen.Right - $form.Width - 24)), ([Math]::Max(0, $screen.Bottom - $form.Height - 24)))
$form.BackColor = [System.Drawing.Color]::FromArgb(28, 32, 44)
$form.ForeColor = [System.Drawing.Color]::White

$titleLabel = New-Object System.Windows.Forms.Label
$titleLabel.Left = 12; $titleLabel.Top = 8; $titleLabel.Width = $form.Width - 24; $titleLabel.Height = 22
$titleLabel.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 10, [System.Drawing.FontStyle]::Bold)
$titleLabel.Text = '星弦 · 待机'
$form.Controls.Add($titleLabel)

$hintLabel = New-Object System.Windows.Forms.Label
$hintLabel.Left = 12; $hintLabel.Top = 32; $hintLabel.Width = $form.Width - 24; $hintLabel.Height = 34
$hintLabel.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 9)
$hintLabel.Text = ''
$form.Controls.Add($hintLabel)

$progress = New-Object System.Windows.Forms.ProgressBar
$progress.Left = 12; $progress.Top = 70; $progress.Width = $form.Width - 24; $progress.Height = 14
$progress.Minimum = 0; $progress.Maximum = 100
$form.Controls.Add($progress)

$statusLabel = New-Object System.Windows.Forms.Label
$statusLabel.Left = 12; $statusLabel.Top = 88; $statusLabel.Width = $form.Width - 24; $statusLabel.Height = 20
$statusLabel.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 8)
$statusLabel.Text = '只读指示器 · 不接收输入'
$form.Controls.Add($statusLabel)

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 400
$timer.Add_Tick({
  $state = Read-OverlayState -Path $StateFile
  if ($null -eq $state -or $state.visible -eq $false) {
    $timer.Stop()
    $form.Close()
    return
  }
  $mode = [string]$state.mode
  if ($mode -eq 'emergency') {
    $form.BackColor = [System.Drawing.Color]::FromArgb(120, 24, 24)
    $titleLabel.Text = '星弦 · 急停中'
  } elseif ($mode -eq 'soft-paused') {
    $form.BackColor = [System.Drawing.Color]::FromArgb(96, 72, 16)
    $titleLabel.Text = '星弦 · 软暂停'
  } elseif ($mode -eq 'working') {
    $form.BackColor = [System.Drawing.Color]::FromArgb(28, 32, 44)
    $titleLabel.Text = '星弦 · 执行中'
  } else {
    $form.BackColor = [System.Drawing.Color]::FromArgb(28, 32, 44)
    $titleLabel.Text = '星弦 · 待机'
  }
  $title = [string]$state.hint
  if ($state.currentTask -and $state.currentTask.title) { $title = [string]$state.currentTask.title }
  $hintLabel.Text = if ($title.Length -gt 60) { $title.Substring(0, 60) } else { $title }
  $pct = 0
  if ($state.currentTask -and $null -ne $state.currentTask.percent) { $pct = [int]$state.currentTask.percent }
  $pct = [Math]::Max(0, [Math]::Min(100, $pct))
  $progress.Value = $pct
  $running = 0
  if ($null -ne $state.runningCount) { $running = [int]$state.runningCount }
  $statusLabel.Text = ('任务 {0} · {1}% · 只读指示器' -f $running, $pct)
})
$timer.Start()
[void]$form.ShowDialog()
$timer.Stop()
$timer.Dispose()
$form.Dispose()