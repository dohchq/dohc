param([int]$AppProcess, [string]$Target)
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$element = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]
if ($env:RUNNER_ENVIRONMENT -ne "github-hosted" -or (Test-Path -LiteralPath $Target)) { throw "Expected a fresh destination on a hosted runner" }
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class CopyDialog {
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string kind, string title);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint process);
 [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hwnd, uint relation);
}
"@
$until = (Get-Date).AddSeconds(18)
do {
  Start-Sleep -Milliseconds 300
  $hwnd = [CopyDialog]::FindWindow("#32770", "Save a copy")
} until ($hwnd -ne [IntPtr]::Zero -or (Get-Date) -gt $until)
if ($hwnd -eq [IntPtr]::Zero) { throw "Save a copy was not visible" }
[uint32]$processId=0
[uint32]$ownerId=0
[void][CopyDialog]::GetWindowThreadProcessId($hwnd,[ref]$processId)
[void][CopyDialog]::GetWindowThreadProcessId([CopyDialog]::GetWindow($hwnd,4),[ref]$ownerId)
if ($processId -ne $AppProcess -and $ownerId -ne $AppProcess) {throw "Not the test window ($processId, $ownerId vs $AppProcess)"}
$dialog=$element::FromHandle($hwnd)
function Find-DialogControl([string]$Id) {
  $dialog.FindFirst($scope::Descendants,[System.Windows.Automation.PropertyCondition]::new($element::AutomationIdProperty,$Id))
}
$editor=Find-DialogControl "1001"
if (!$editor) {
  $group=Find-DialogControl "FileNameControlHost"
  $editor=$group.FindFirst($scope::Descendants,[System.Windows.Automation.PropertyCondition]::new($element::ControlTypeProperty,[System.Windows.Automation.ControlType]::Edit))
}
$editor.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue($Target)
$button=Find-DialogControl "1"
$button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()