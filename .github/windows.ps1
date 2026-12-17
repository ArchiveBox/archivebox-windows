$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms, System.Drawing
$desktop = [Windows.Automation.AutomationElement]::RootElement
$tree = [Windows.Automation.TreeScope]::Descendants
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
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
    $password = [guid]::NewGuid().ToString('N')
    [Windows.Forms.SendKeys]::SendWait($password)
    Invoke-Control 'Submit'
    $deadline = [DateTime]::UtcNow.AddMinutes(5)
    do {
        Start-Sleep -Seconds 3
        $state = (Find-Control 'Connection').Current.Name
        Write-Host $state
        if ($state -eq 'Connected' -and (Test-Path "$folder/index.sqlite3")) { break }
        if ([DateTime]::UtcNow -gt $deadline) { throw 'Local connection failed' }
    } while ($true)
    Start-Sleep -Seconds 10
    if (!(Test-Path "$folder/archive/users")) { throw 'Missing Windows archive' }
    Start-Process -FilePath 'dist/win-x64/ArchiveBox.exe' -ArgumentList 'settings' -Wait
    $origin = (Find-Control 'CurrentAddress').Current.Name
    if ($origin -notmatch '^http://127[.]0[.]0[.]1:[0-9]+/$') { throw 'Expected a local server' }
    Start-Sleep -Seconds 1
    Save-Screen 'Settings'

    Invoke-Control 'Snapshots'
    Start-Sleep -Seconds 10
    . "$PSScriptRoot/drop.ps1"

    # Populate this installation through its real API and capture live output.
    # Never publish the temporary password, API key or browser profile.
    $login = @{username='archivist';password=$password} | ConvertTo-Json
    $auth = Invoke-RestMethod -Method Post -Uri "${origin}api/v1/auth/get_api_token" -ContentType 'application/json' -Body $login
    if (!$auth.success) { throw 'Could not sign in to the guest' }
    $headers = @{Authorization="Bearer $($auth.token)"}
    $linksToSave = @{urls=@('https://archivebox.io/', 'https://www.freebsd.org/'); tag='software'; plugins='title,screenshot,favicon'} | ConvertTo-Json
    $crawl = Invoke-RestMethod -Method Post -Uri "${origin}api/v1/cli/add" -ContentType 'application/json' -Headers $headers -Body $linksToSave
    if (!$crawl.success -or $crawl.result.queued_urls.Count -ne 2) { throw 'Expected two queued URLs' }
    Invoke-Control 'Activity'
    Start-Sleep -Seconds 12
    Save-Screen 'Activity'
    Invoke-Control 'AIAgent'
    Start-Sleep -Seconds 16
    Save-Screen 'Agent'
    $deadline = [DateTime]::UtcNow.AddMinutes(6)
    do {
        $images = @(Get-ChildItem "$folder/archive/users/archivist/snapshots" -Recurse -File -Filter '*.png' -ErrorAction SilentlyContinue |
            Where-Object { $_.Directory.Name -eq 'screenshot' -and $_.Length -gt 0 })
        if ($images.Count -ge 2) { break }
        if ([DateTime]::UtcNow -gt $deadline) { throw 'Expected screenshot files in the Windows archive' }
        Start-Sleep -Seconds 4
    } while ($true)
    Invoke-Control 'Snapshots'
    Start-Sleep -Seconds 12
    Save-Screen 'Snapshots'
    (Find-Control 'Search').GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).SetValue('freebsd')
    (Find-Control 'Search').SetFocus()
    [Windows.Forms.SendKeys]::SendWait('{ENTER}')
    Start-Sleep -Seconds 12
    Save-Screen 'Search'
    Start-Process -FilePath 'dist/win-x64/ArchiveBox.exe' -ArgumentList 'settings' -Wait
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
