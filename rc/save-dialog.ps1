param([int]$AppProcess, [string]$Target)
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$element = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]
$byProcess = [System.Windows.Automation.PropertyCondition]::new($element::ProcessIdProperty,$AppProcess)
$byClass = [System.Windows.Automation.PropertyCondition]::new($element::ClassNameProperty,"#32770")
$filter = [System.Windows.Automation.AndCondition]::new($byProcess,$byClass)
$until = (Get-Date).AddSeconds(18)
do {
  Start-Sleep -Milliseconds 300
  $dialog = $element::RootElement.FindFirst($scope::Children,$filter)
} until ($dialog -or (Get-Date) -gt $until)
if (!$dialog) { throw "Save dialog did not open" }
function Find-DialogControl([string]$Id) {
  $dialog.FindFirst($scope::Descendants,[System.Windows.Automation.PropertyCondition]::new($element::AutomationIdProperty,$Id))
}
$editor=Find-DialogControl "1001"
$editor.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue($Target)
$button=Find-DialogControl "1"
$button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
