$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms, System.Drawing
$desktop = [Windows.Automation.AutomationElement]::RootElement
$tree = [Windows.Automation.TreeScope]::Descendants
$process = Start-Process -FilePath 'dist/win-x64/ArchiveBox.exe' -PassThru
$folder = Join-Path $env:LOCALAPPDATA 'ArchiveBox/Server/data'
New-Item -ItemType Directory -Path screenshots | Out-Null

function Find-Control($id, $seconds = 20) {
    $condition = New-Object Windows.Automation.AndCondition(
        (New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ProcessIdProperty, $process.Id)),
        (New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::AutomationIdProperty, $id)))
    $deadline = [DateTime]::UtcNow.AddSeconds($seconds)
    do {
        if ($process.HasExited) { throw "ArchiveBox exited with code $($process.ExitCode)" }
        $control = $desktop.FindFirst($tree, $condition)
        if ($control) { return $control }
        Start-Sleep -Milliseconds 500
    } while ([DateTime]::UtcNow -lt $deadline)
    throw "Could not find $id"
}
function Invoke-Control($id) {
    (Find-Control $id).GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
}
function Save-Screen($name) {
    $area = [Windows.Forms.Screen]::PrimaryScreen.Bounds
    $bitmap = New-Object Drawing.Bitmap($area.Width, $area.Height)
    $graphics = [Drawing.Graphics]::FromImage($bitmap)
    $graphics.CopyFromScreen($area.Location, [Drawing.Point]::Empty, $area.Size)
    $bitmap.Save("$PWD/screenshots/$name.png")
    $graphics.Dispose()
    $bitmap.Dispose()
}
try {
    $null = Find-Control 'Local'
    Start-Sleep -Seconds 1
    Save-Screen 'Welcome'
    Invoke-Control 'Local'
    (Find-Control 'Username').GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).SetValue('archivist')
    (Find-Control 'Password').SetFocus()
    [Windows.Forms.SendKeys]::SendWait([guid]::NewGuid().ToString('N'))
    Invoke-Control 'Submit'
    $deadline = [DateTime]::UtcNow.AddMinutes(5)
    do {
        Start-Sleep -Seconds 3
        $state = (Find-Control 'Connection').Current.Name
        Write-Host $state
        if ($state -like '*archivist*' -and (Test-Path "$folder/index.sqlite3")) { break }
        if ([DateTime]::UtcNow -gt $deadline) { throw 'Local connection failed' }
    } while ($true)
    Start-Sleep -Seconds 10
    Save-Screen 'Snapshots'
    if (!(Test-Path "$folder/archive/users")) { throw 'Missing Windows archive' }
    . "$PSScriptRoot/drop.ps1"
    Invoke-Control 'Activity'
    Start-Sleep -Seconds 10
    Save-Screen 'Activity'
    Invoke-Control 'AIAgent'
    Start-Sleep -Seconds 12
    Save-Screen 'Agent'
    Start-Process -FilePath 'dist/win-x64/ArchiveBox.exe' -ArgumentList 'settings' -Wait
    Start-Sleep -Seconds 1
    Save-Screen 'Settings'
    Invoke-Control 'Stop'
    $null = $process.WaitForExit(1000)
    $deadline = [DateTime]::UtcNow.AddSeconds(60)
    while (!(Find-Control 'Local').Current.IsEnabled -or (Find-Control 'Stop').Current.IsEnabled) {
        if ([DateTime]::UtcNow -gt $deadline) { throw 'Server did not stop' }
        Start-Sleep -Seconds 1
    }
    if ((Find-Control 'Connection').Current.Name -ne 'Disconnected') { throw 'Expected a disconnected client' }
} catch {
    Save-Screen 'Failure'
    Get-EventLog -LogName Application -Source '.NET Runtime' -Newest 2 -ErrorAction SilentlyContinue | Format-List Message
    throw
}
