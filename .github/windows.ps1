$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms, System.Drawing
$desktop = [Windows.Automation.AutomationElement]::RootElement
$tree = [Windows.Automation.TreeScope]::Descendants
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility --remote-debugging-port=9222'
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
    node "$PSScriptRoot/gallery.mjs" $name $origin
    if ($LASTEXITCODE) { throw "Could not display $name" }
    Save-Screen $name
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
    function Save-Links($urls, $plugins) {
        $linksToSave = @{urls=@($urls); tag='hn'; plugins=$plugins} | ConvertTo-Json
        $crawl = Invoke-RestMethod -Method Post -Uri "${origin}api/v1/cli/add" -ContentType 'application/json' -Headers $headers -Body $linksToSave
        if (!$crawl.success -or $crawl.result.queued_urls.Count -ne $urls.Count) { throw 'Unexpected crawl queue' }
    }

    # Pin the articles we picked from Hacker News so a new top story can't
    # silently replace the Windows gallery or the UI assertions on the next build.
    $articles = @(
        'https://www.fast.ai/posts/2026-12-09-problem-finding/'
        'https://www.standingpad.org/posts/2026/12/reflections-on-xkcd-s-internet-friends/'
        'https://news.ycombinator.com/item?id=50900902'
        'https://www.jonashietala.se/blog/2026/12/14/pixel_art_for_an_incompetent_artist/'
    )
    $root = "$folder/archive/users/archivist/snapshots"
    # Run one browser crawl at a time so each plugin gets its own extension
    # profile and the same CPU budget it receives when launched interactively.
    function Capture($urls, $plugins, $total) {
        Save-Links $urls $plugins
        if ($total -eq 2) {
            Invoke-Control 'Activity'
            Start-Sleep -Seconds 12
            Save-Screen 'Activity'
        }
        $deadline = [DateTime]::UtcNow.AddMinutes(6)
        do {
            $images = @(Get-ChildItem $root -Recurse -File -Filter 'screenshot.png' -ErrorAction SilentlyContinue |
                Where-Object { $_.Directory.Name -eq 'screenshot' -and $_.Length -gt 0 })
            $snapshots = Invoke-RestMethod -Uri "${origin}api/v1/core/snapshots?limit=5" -Headers $headers
            $sealed = @($snapshots.items | Where-Object { $_.status -eq 'sealed' })
            Write-Host "Sealed $($sealed.Count) of $total, $($images.Count) screenshots"
            if ($sealed.Count -eq $total) {
                if ($images.Count -ne $total) { throw 'Missing screenshot in the Windows archive' }
                break
            }
            if ([DateTime]::UtcNow -gt $deadline) { throw 'Expected a sealed snapshot for each article' }
            Start-Sleep -Seconds 5
        } while ($true)
    }
    Capture $articles[0..1] 'title,screenshot,favicon' 2
    Capture @($articles[2]) 'forumdl,title,screenshot' 3
    Capture @($articles[3]) 'archivewebpage,title,screenshot' 4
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
    Invoke-Control 'AIAgent'
    Show-Page 'Agent'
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
