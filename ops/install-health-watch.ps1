param([switch]$Update)
$ErrorActionPreference = 'Stop'
$taskName = 'TradePulse-Health-Watch'
$folder = 'E:\Codex\TradePulse\.tmp\health-watch'
if (!$Update -and (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue)) { throw 'Monitor already registered' }
$node = (Get-Command node.exe).Source
New-Item -ItemType Directory -Force -Path $folder | Out-Null
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'health-watch.mjs') -Destination $folder
$network = {
  $settings = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
  if ($settings.ProxyEnable -and $settings.ProxyServer -match '^(?:http://)?(?:127\.0\.0\.1|localhost):([0-9]{1,5})$') {
    $env:HTTPS_PROXY = 'http://127.0.0.1:' + $Matches[1]
  }
}
$command = "& { $network }; & '$node' '$folder\health-watch.mjs' poll '$folder'; exit `$LASTEXITCODE"
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -Command `"$command`""
if ($Update) {
  Set-ScheduledTask -TaskName $taskName -Action $action | Select-Object TaskName,State
  return
}
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddSeconds(20) -RepetitionInterval (New-TimeSpan -Minutes 5)
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 4)
$principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal | Select-Object TaskName,State
