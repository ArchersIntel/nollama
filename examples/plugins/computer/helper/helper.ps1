# Long-running helper for the Nollama "computer" plugin.
# Reads one JSON request per line on stdin, writes one JSON response per line on stdout.
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false

Add-Type -AssemblyName System.Windows.Forms, System.Drawing, UIAutomationClient, UIAutomationTypes, WindowsBase, System.Web.Extensions

$refs = @(
  [System.Windows.Forms.Form].Assembly.Location,
  [System.Drawing.Bitmap].Assembly.Location,
  [System.Windows.Automation.AutomationElement].Assembly.Location,
  [System.Windows.Automation.ControlType].Assembly.Location,
  [System.Windows.Rect].Assembly.Location,
  [System.Web.Script.Serialization.JavaScriptSerializer].Assembly.Location
)
$source = Get-Content -Raw -Encoding UTF8 -Path (Join-Path $PSScriptRoot 'NollamaPc.cs')
Add-Type -TypeDefinition $source -ReferencedAssemblies $refs

[NollamaPc]::Init()
[Console]::Out.WriteLine('{"ready":true}')
[Console]::Out.Flush()

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Trim().Length -eq 0) { continue }
  [Console]::Out.WriteLine([NollamaPc]::Handle($line))
  [Console]::Out.Flush()
}
