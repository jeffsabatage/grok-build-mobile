# Bring a Grok session up on this PC.
# Focus the window that already has it, or open a visible grok for it.
# Hidden bridge children (agent --no-leader stdio) are not a window and are left alone.
param(
  [Parameter(Mandatory = $true)][string]$SessionId,
  [Parameter(Mandatory = $true)][string]$Cwd,
  [ValidateSet('resume', 'new')][string]$Mode = 'resume',
  [string]$Prompt = '',
  [string]$Title = '',
  [string]$GrokBin = '',
  [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
if ($SessionId -notmatch '^[0-9a-f-]{16,80}$') { throw "bad session id" }
if (-not $GrokBin) { $GrokBin = Join-Path $env:USERPROFILE '.grok\bin\grok.exe' }
if (-not (Test-Path -LiteralPath $GrokBin)) { throw "grok not found" }
if (-not (Test-Path -LiteralPath $Cwd)) { $Cwd = $env:USERPROFILE }

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class GrokShow {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("kernel32.dll")] public static extern bool AttachConsole(uint dwProcessId);
  [DllImport("kernel32.dll")] public static extern bool FreeConsole();
  [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
}
"@

function Get-LeasePid([string]$id) {
  $file = Join-Path $env:USERPROFILE ".grok\agent-host\session-leases\$id.lock"
  if (-not (Test-Path -LiteralPath $file)) { return 0 }
  try {
    $line = Get-Content -LiteralPath $file -TotalCount 1 -ErrorAction Stop
    $n = 0
    if ([int]::TryParse([string]$line, [ref]$n) -and $n -gt 0) { return $n }
  } catch { }
  return 0
}

function Get-Proc([int]$procId) {
  if ($procId -le 0) { return $null }
  return Get-CimInstance Win32_Process -Filter "ProcessId = $procId" -ErrorAction SilentlyContinue
}

function Test-InteractiveGrok($proc) {
  if (-not $proc) { return $false }
  if ($proc.Name -ne 'grok.exe') { return $false }
  $cmd = [string]$proc.CommandLine
  if ($cmd -match 'agent\s+leader') { return $false }
  if ($cmd -match '--no-leader') { return $false }
  return $true
}

function Find-SessionProcess([string]$id) {
  $procs = @(Get-CimInstance Win32_Process -Filter "Name = 'grok.exe'" -ErrorAction SilentlyContinue)
  foreach ($proc in $procs) {
    if (-not (Test-InteractiveGrok $proc)) { continue }
    $cmd = [string]$proc.CommandLine
    if ($cmd -like "*$id*") { return $proc }
  }
  $lease = Get-LeasePid $id
  $holder = Get-Proc $lease
  if (Test-InteractiveGrok $holder) { return $holder }
  return $null
}

function Get-WindowHandle([int]$procId) {
  $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
  if ($proc -and $proc.MainWindowHandle -ne [IntPtr]::Zero) { return $proc.MainWindowHandle }
  $attached = $false
  try {
    if ([GrokShow]::AttachConsole([uint32]$procId)) {
      $attached = $true
      $hwnd = [GrokShow]::GetConsoleWindow()
      if ($hwnd -ne [IntPtr]::Zero) { return $hwnd }
    }
  } catch { }
  finally {
    if ($attached) { try { [GrokShow]::FreeConsole() | Out-Null } catch { } }
  }
  $cur = $procId
  for ($i = 0; $i -lt 6; $i++) {
    $info = Get-Proc $cur
    if (-not $info) { break }
    $parent = [int]$info.ParentProcessId
    if ($parent -le 0) { break }
    $win = Get-Process -Id $parent -ErrorAction SilentlyContinue
    if ($win -and $win.MainWindowHandle -ne [IntPtr]::Zero) { return $win.MainWindowHandle }
    $cur = $parent
  }
  return [IntPtr]::Zero
}

function Find-TerminalHandle([string]$title) {
  $want = $title.Trim()
  $wins = @(Get-Process -Name WindowsTerminal -ErrorAction SilentlyContinue)
  foreach ($w in $wins) {
    if ($w.MainWindowHandle -eq [IntPtr]::Zero) { continue }
    $label = [string]$w.MainWindowTitle
    if ($want -and $label.StartsWith($want)) { return $w.MainWindowHandle }
  }
  $grokWins = @($wins | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero -and $_.MainWindowTitle -match 'grok' })
  if ($grokWins.Count -eq 1) { return $grokWins[0].MainWindowHandle }
  return [IntPtr]::Zero
}

function Show-Handle([IntPtr]$hwnd) {
  if ($hwnd -eq [IntPtr]::Zero) { return $false }
  if ([GrokShow]::IsIconic($hwnd)) { [GrokShow]::ShowWindow($hwnd, 9) | Out-Null }
  else { [GrokShow]::ShowWindow($hwnd, 5) | Out-Null }
  [GrokShow]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero) | Out-Null
  $ok = [GrokShow]::SetForegroundWindow($hwnd)
  [GrokShow]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero) | Out-Null
  return [bool]$ok
}

$existing = Find-SessionProcess $SessionId
if ($existing) {
  $hwnd = Get-WindowHandle ([int]$existing.ProcessId)
  if ($hwnd -eq [IntPtr]::Zero) { $hwnd = Find-TerminalHandle $Title }
  if ($DryRun) {
    Write-Output ("ok focus pid={0}" -f $existing.ProcessId)
    exit 0
  }
  if (Show-Handle $hwnd) {
    Write-Output ("ok focused pid={0}" -f $existing.ProcessId)
    exit 0
  }
  Write-Output ("ok open pid={0} no-window" -f $existing.ProcessId)
  exit 0
}

$lease = Get-LeasePid $SessionId
$holder = Get-Proc $lease
if ($holder) {
  $cmd = [string]$holder.CommandLine
  $hidden = $holder.Name -eq 'grok.exe' -and $cmd -match '--no-leader'
  if (-not $hidden) {
    Write-Output ("ok held pid={0}" -f $holder.ProcessId)
    exit 0
  }
  # The phone bridge owns the chat with no window. Let go of it so a visible
  # grok can open the same session. Never stop a grok the user can already see.
  if ($DryRun) {
    Write-Output ("ok release pid={0}" -f $holder.ProcessId)
    exit 0
  }
  try { Stop-Process -Id $holder.ProcessId -Force -ErrorAction Stop } catch { }
  Start-Sleep -Milliseconds 400
}

$prompt = ($Prompt -replace '[\r\n]+', ' ').Trim()
if ($prompt.Length -gt 1500) { $prompt = $prompt.Substring(0, 1500) }
$argList = if ($Mode -eq 'new') { @('-s', $SessionId) } else { @('--resume', $SessionId) }
if ($prompt) { $argList += $prompt }
if ($DryRun) {
  Write-Output ("ok launch mode={0} cwd={1}" -f $Mode, $Cwd)
  exit 0
}
$proc = Start-Process -FilePath $GrokBin -WorkingDirectory $Cwd -ArgumentList $argList -WindowStyle Normal -PassThru
Start-Sleep -Milliseconds 700
$hwnd = Get-WindowHandle ([int]$proc.Id)
if ($hwnd -eq [IntPtr]::Zero) { $hwnd = Find-TerminalHandle $Title }
Show-Handle $hwnd | Out-Null
Write-Output ("ok launched pid={0} mode={1}" -f $proc.Id, $Mode)
exit 0
