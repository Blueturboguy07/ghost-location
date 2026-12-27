# Real desktop of the Windows runner: pictures with the native window buttons, real mouse and keys, the taskbar.
param([string]$cmd, [string]$a, [string]$b, [string]$c)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing, WindowsBase, UIAutomationClient, UIAutomationTypes
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class Mouse {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, uint d, UIntPtr e);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
'@
[void][Mouse]::SetProcessDPIAware()
function Click($x, $y, $right) {
  [void][Mouse]::SetCursorPos($x, $y); Start-Sleep -Milliseconds 300
  $d, $u = if ($right) { 8, 16 } else { 2, 4 }
  [Mouse]::mouse_event($d, 0, 0, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 80; [Mouse]::mouse_event($u, 0, 0, 0, [UIntPtr]::Zero)
}
function Find($name, $type) {
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  foreach ($top in $root.FindAll('Children', [System.Windows.Automation.Condition]::TrueCondition)) {
    foreach ($e in $top.FindAll('Descendants', [System.Windows.Automation.Condition]::TrueCondition)) {
      if ($e.Current.Name -like $name -and (!$type -or $top.Current.ClassName -like $type) -and $e.Current.BoundingRectangle.Width -gt 0) { return $e }
    }
  }
}
switch ($cmd) {
  'shot' {
    $r = [System.Windows.Forms.SystemInformation]::VirtualScreen
    $bmp = New-Object System.Drawing.Bitmap $r.Width, $r.Height
    [System.Drawing.Graphics]::FromImage($bmp).CopyFromScreen($r.X, $r.Y, 0, 0, $bmp.Size)
    $bmp.Save($a, [System.Drawing.Imaging.ImageFormat]::Png)
  }
  'click' { Click ([int]$a) ([int]$b) $false }
  'keys' { [System.Windows.Forms.SendKeys]::SendWait($a) }
  'find' { # name, class of the top window, 'left' | 'right' | ''
    $e = Find $a $b
    if (!$e) { 'none'; exit 0 }
    $r = $e.Current.BoundingRectangle
    "$($e.Current.Name) | $($e.Current.ControlType.ProgrammaticName) | $([int]$r.X),$([int]$r.Y),$([int]$r.Width),$([int]$r.Height)"
    if ($c) { Click ([int]($r.X + $r.Width / 2)) ([int]($r.Y + $r.Height / 2)) ($c -eq 'right') }
  }
  'scan' { # name, x, 'from-to': the first thing with this name on a vertical line, and a real click on it
    $from, $to = $c.Split('-') | ForEach-Object { [int]$_ }
    for ($y = $from; $y -lt $to; $y += 8) {
      try { $e = [System.Windows.Automation.AutomationElement]::FromPoint((New-Object System.Windows.Point ([int]$b), $y)) } catch { continue }
      if ($e.Current.Name -like $a) { "$($e.Current.Name) | $($e.Current.ControlType.ProgrammaticName) | $b,$y"; Click ([int]$b) ($y + 4) $false; exit 0 }
    }
    'none'
  }
  'env' { [Environment]::SetEnvironmentVariable($a, $b, 'User') }
  'taskbar' {
    $root = [System.Windows.Automation.AutomationElement]::RootElement
    foreach ($top in $root.FindAll('Children', [System.Windows.Automation.Condition]::TrueCondition)) {
      "TOP $($top.Current.ClassName) | $($top.Current.Name)"
      if ($top.Current.ClassName -eq 'Shell_TrayWnd') { foreach ($e in $top.FindAll('Descendants', [System.Windows.Automation.Condition]::TrueCondition)) { "  $($e.Current.ClassName) | $($e.Current.Name)" } }
    }
  }
  'ids' {
    Get-StartApps | Where-Object { $_.Name -like '*Ghost*' } | ForEach-Object { "start menu: $($_.Name) = $($_.AppID)" }
    Get-ChildItem "$env:APPDATA\Microsoft\Windows\Recent\CustomDestinations" -Filter *.customDestinations-ms -ErrorAction SilentlyContinue | ForEach-Object {
      $t = [System.Text.Encoding]::Unicode.GetString([System.IO.File]::ReadAllBytes($_.FullName)) + [System.Text.Encoding]::Unicode.GetString([System.IO.File]::ReadAllBytes($_.FullName)[1..999999])
      "jump list: $($_.Name) report=$($t.Contains('--report-a-bug')) title=$($t.Contains('Report a Bug'))"
    }
  }
}
