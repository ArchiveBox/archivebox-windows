param([switch]$CheckCapture)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms, System.Drawing
$desktop = [Windows.Automation.AutomationElement]::RootElement
$tree = [Windows.Automation.TreeScope]::Descendants
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
$folder = Join-Path $env:LOCALAPPDATA 'ArchiveBox/Server/data'
$root = "$folder/archive/users"
$credentials = Join-Path $env:RUNNER_TEMP 'archivebox.xml'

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
    # Track physical pages separately from Windows commit charge. Reserving
    # the guest address space and touching those pages have different costs.
    $vm = Get-Process -Name node -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq "$PWD\dist\win-x64\node.exe" }
    if ($vm) {
        Write-Host ("$name VM working set {0:N0} MiB, peak {1:N0} MiB, private {2:N0} MiB" -f ($vm.WorkingSet64/1MB), ($vm.PeakWorkingSet64/1MB), ($vm.PrivateMemorySize64/1MB))
    }
    $area = [Windows.Forms.Screen]::PrimaryScreen.Bounds
    $bitmap = New-Object Drawing.Bitmap($area.Width, $area.Height)
    $graphics = [Drawing.Graphics]::FromImage($bitmap)
    $graphics.CopyFromScreen($area.Location, [Drawing.Point]::Empty, $area.Size)
    $bitmap.Save("$PWD/screenshots/$name.png")
    $graphics.Dispose()
    $bitmap.Dispose()
}
function Show-Page($name) {
    $condition = New-Object Windows.Automation.PropertyCondition(
        [Windows.Automation.AutomationElement]::NameProperty, "ArchiveBox gallery $name")
    $deadline = [DateTime]::UtcNow.AddSeconds(60)
    while (!$window.FindFirst($tree,$condition)) {
        if ([DateTime]::UtcNow -gt $deadline) {
            $documents = New-Object Windows.Automation.PropertyCondition(
                [Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Document)
            $window.FindAll($tree,$documents) | ForEach-Object { Write-Host "Document:" $_.Current.Name }
            throw "Could not display $name"
        }
        Start-Sleep -Milliseconds 300
    }
    Save-Screen $name
}

if ($CheckCapture) {
    $process = Get-Process -Name ArchiveBox
    $session = Import-Clixml $credentials
    Remove-Item $credentials
    $origin = $session.UserName
    $headers = @{Authorization="Bearer $($session.GetNetworkCredential().Password)"}
    # Check both newly captured images as well as the restored gallery. The
    # snapshot export is written before Chromium has finished its hooks.
    do {
        $newImages = @(Get-ChildItem "$root/archivist/snapshots" -Recurse -File -Filter 'screenshot.png' |
            Where-Object { $_.Directory.Name -eq 'screenshot' -and $_.Length -gt 0 })
        $fresh = Invoke-RestMethod -Uri "${origin}api/v1/core/snapshots?limit=6" -Headers $headers
        $complete = @($fresh.items | Where-Object { $_.status -eq 'sealed' })
        Write-Host "$($complete.Count) sealed snapshots and $($newImages.Count) fresh screenshots"
        if ($complete.Count -eq 6) {
            if ($newImages.Count -ne 2) { throw 'Expected two new screenshots from Chromium' }
            break
        }
        Start-Sleep -Seconds 10
    } while ($true)
    Start-Process -FilePath 'dist/win-x64/ArchiveBox.exe' -ArgumentList 'settings' -Wait
    Invoke-Control 'Stop'
    $null = $process.WaitForExit(1000)
    $deadline = [DateTime]::UtcNow.AddSeconds(60)
    while (!(Find-Control 'Local').Current.IsEnabled -or (Find-Control 'Stop').Current.IsEnabled) {
        if ([DateTime]::UtcNow -gt $deadline) { throw 'Server did not stop' }
        Start-Sleep -Seconds 1
    }
    if ((Find-Control 'Connection').Current.Name -ne 'Disconnected') { throw 'Expected a disconnected client' }
    return
}

New-Item -ItemType Directory -Path screenshots | Out-Null
# MainWindow reads embedded.js once at construction. Attach the test driver
# to this invocation only, restoring the exact release file before setup.
$scriptPath = Resolve-Path 'dist/win-x64/embedded.js'
$original = [IO.File]::ReadAllBytes($scriptPath)
try {
    [IO.File]::AppendAllText($scriptPath, [IO.File]::ReadAllText("$PSScriptRoot/gallery.js"))
    $process = Start-Process -FilePath 'dist/win-x64/ArchiveBox.exe' -PassThru
    $null = Find-Control 'Local'
} finally {
    [IO.File]::WriteAllBytes($scriptPath, $original)
}
try {
    Start-Sleep -Seconds 1
    Save-Screen 'Welcome'
    Invoke-Control 'Local'
    (Find-Control 'Username').GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).SetValue('archivist')
    (Find-Control 'Password').SetFocus()
    $password = [guid]::NewGuid().ToString('N')
    [Windows.Forms.SendKeys]::SendWait($password)
    Invoke-Control 'Submit'
    $phase = $null
    $deadline = [DateTime]::UtcNow.AddMinutes(5)
    do {
        Start-Sleep -Seconds 3
        $state = (Find-Control 'Connection').Current.Name
        # Migrations, importing an existing archive and starting the HTTP
        # server are separate steps. Detect stalls within each one.
        $current = if ($state -eq 'Connected') { $state } else { (Find-Control 'Status').Current.Name }
        if ($phase -ne $current) {
            $phase = $current
            $deadline = [DateTime]::UtcNow.AddMinutes(5)
            Write-Host $phase
        }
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

    # Assert that the VM imported the full results, not just URL records.
    $login = @{username='archivist';password=$password} | ConvertTo-Json
    $auth = Invoke-RestMethod -Method Post -Uri "${origin}api/v1/auth/get_api_token" -ContentType 'application/json' -Body $login
    if (!$auth.success) { throw 'Could not sign in to the guest' }
    $headers = @{Authorization="Bearer $($auth.token)"}
    $snapshots = Invoke-RestMethod -Uri "${origin}api/v1/core/snapshots?limit=5" -Headers $headers
    if (@($snapshots.items | Where-Object { $_.status -eq 'sealed' }).Count -ne 4) { throw 'Expected four sealed snapshots' }
    $images = @(Get-ChildItem $root -Recurse -File -Filter 'screenshot.png' |
        Where-Object { $_.Directory.Name -eq 'screenshot' -and $_.Length -gt 0 })
    if ($images.Count -ne 4) { throw 'Missing screenshots in the Windows archive' }
    foreach ($file in 'forum.jsonl','archivewebpage.wacz') {
        if (!(Get-ChildItem $root -Recurse -File -Filter $file | Where-Object { $_.Length -gt 0 })) { throw "Missing $file" }
    }
    Invoke-Control 'Snapshots'
    Show-Page 'Snapshots'
    (Find-Control 'Search').GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).SetValue('pixel')
    (Find-Control 'Search').SetFocus()
    [Windows.Forms.SendKeys]::SendWait('{ENTER}')
    Show-Page 'Search'
    foreach ($screen in 'ForumDL','WACZ') {
        Invoke-Control 'Snapshots'
        Show-Page $screen
    }
    # Expand the output groups in the same snapshot the reader is viewing.
    $toggle = New-Object Windows.Automation.PropertyCondition(
        [Windows.Automation.AutomationElement]::NameProperty, 'Toggle saved outputs')
    # WebView2 exposes aria-expanded as ExpandCollapse, not Invoke.
    # Use the same physical mouse path as the Explorer import checks.
    $point = $window.FindFirst($tree,$toggle).GetClickablePoint()
    [void][DesktopDrag]::SetCursorPos($point.X,$point.Y)
    [DesktopDrag]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
    [DesktopDrag]::mouse_event(4,0,0,0,[UIntPtr]::Zero)
    [void][DesktopDrag]::SetCursorPos(0,0)
    Show-Page 'Outputs'
    Invoke-Control 'AIAgent'
    Show-Page 'Agent'

    # Verify a new crawl writes directly through to Explorer, with the same
    # unfiltered plugin selection as the app's Add URLs page.
    $links = @{urls=@('https://www.freebsd.org/releases/15.2R/relnotes/','https://archivebox.io/'); tag='software'} | ConvertTo-Json
    $crawl = Invoke-RestMethod -Method Post -Uri "${origin}api/v1/cli/add" -ContentType 'application/json' -Headers $headers -Body $links
    if (!$crawl.success -or $crawl.result.queued_urls.Count -ne 2) { throw 'Expected two queued URLs' }
    Invoke-Control 'Activity'
    $deadline = [DateTime]::UtcNow.AddMinutes(6)
    do {
        $written = @(Get-ChildItem "$root/archivist/snapshots" -Recurse -File -Filter 'index.jsonl' -ErrorAction SilentlyContinue |
            Where-Object { $_.Length -gt 0 })
        if ($written.Count -ge 1) { break }
        if ([DateTime]::UtcNow -gt $deadline) { throw 'Missing new Windows snapshot files' }
        Start-Sleep -Seconds 4
    } while ($true)
    Save-Screen 'Activity'
    # Let Actions preserve the desktop captures as soon as they are ready.
    # DPAPI protects the temporary token across steps on this same runner.
    $token = ConvertTo-SecureString $auth.token -AsPlainText -Force
    [pscredential]::new($origin,$token) | Export-Clixml $credentials
} catch {
    Save-Screen 'Failure'
    Get-EventLog -LogName Application -Source '.NET Runtime' -Newest 2 -ErrorAction SilentlyContinue | Format-List Message
    throw
}
