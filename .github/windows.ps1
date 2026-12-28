param([ValidateSet('Gallery','Capture','Stop')][string]$Stage = 'Gallery')
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms, System.Drawing
$desktop = [Windows.Automation.AutomationElement]::RootElement
$tree = [Windows.Automation.TreeScope]::Descendants
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
$folder = Join-Path $env:LOCALAPPDATA 'ArchiveBox/Server/data'
$root = "$folder/archive/users"
$credentials = Join-Path $env:RUNNER_TEMP 'archivebox.xml'
$urls = @('https://www.freebsd.org/releases/15.2R/relnotes/', 'https://archivebox.io/')
if ($env:ARCHIVEBOX_TEST_URL) {
    $article = [uri]$env:ARCHIVEBOX_TEST_URL
    if ($article.Scheme -ne 'https' -or !$article.Host -or $article.UserInfo) { throw 'Expected a public HTTPS URL' }
    $urls = @($env:ARCHIVEBOX_TEST_URL)
}
$expected = 4 + $urls.Count

function Read-IndexLines($path) {
    # ReadLines denies concurrent writes on Windows. The guest may be
    # appending a hook result or replacing the index while we inspect it.
    $share = [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete
    $stream = [IO.File]::Open($path, [IO.FileMode]::Open, [IO.FileAccess]::Read, $share)
    try {
        $reader = [IO.StreamReader]::new($stream)
        try {
            $text = $reader.ReadToEnd()
            # The newline terminates a JSONL record. A partial append will
            # appear in the next progress sample once the writer finishes.
            $text.Substring(0, $text.LastIndexOf("`n") + 1) -split "\r?\n"
        } finally { $reader.Dispose() }
    } finally { $stream.Dispose() }
}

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
    # Opening Settings can also start a short-lived network status process.
    $vm = Get-Process -Name node -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq "$PWD\dist\win-x64\node.exe" } |
        Sort-Object WorkingSet64 -Descending | Select-Object -First 1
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
function Show-Page($name, $screenshot = $name) {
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
    Save-Screen $screenshot
}

if ($Stage -eq 'Capture') {
    $process = Get-Process -Name ArchiveBox
    $session = Import-Clixml $credentials
    Remove-Item $credentials
    $origin = $session.UserName
    $headers = @{Authorization="Bearer $($session.GetNetworkCredential().Password)"}

    # Check the tray workflow while the crawl runs. A hidden WPF
    # window must leave the original session and server running.
    Invoke-Control 'AddURLs'
    if (!$process.CloseMainWindow()) { throw 'Could not close ArchiveBox to the tray' }
    $process.Refresh()
    $last = ''
    $progress = [Diagnostics.Stopwatch]::StartNew()
    $scan = [Diagnostics.Stopwatch]::StartNew()
    $latencies = @()
    do {
        if ($process.HasExited) { throw 'ArchiveBox quit during capture' }
        # Sample seal time to within one poll for the single-URL benchmark.
        # Keep the full Windows directory walk at its normal cadence.
        $request = [Diagnostics.Stopwatch]::StartNew()
        $fresh = Invoke-RestMethod -Uri "${origin}api/v1/core/snapshots?limit=$expected" -Headers $headers -TimeoutSec 60
        $latencies += $request.ElapsedMilliseconds
        $complete = @($fresh.items | Where-Object { $_.status -eq 'sealed' })
        if ($env:ARCHIVEBOX_TEST_URL -and $last -and $complete.Count -ne $expected -and $scan.Elapsed.TotalSeconds -lt 10) {
            Start-Sleep -Seconds 1
            continue
        }
        $scan.Restart()
        # During cleanup a noresults hook's empty directory can disappear
        # between enumerating its parent and descending into it. Count the
        # remaining files for progress, but require a full walk at seal.
        $files = @(Get-ChildItem "$root/archivist/snapshots" -Recurse -File -ErrorVariable scanErrors -ErrorAction SilentlyContinue |
            Where-Object { $_.Length -gt 0 })
        foreach ($failure in $scanErrors) {
            if ($complete.Count -eq $expected -or $failure.Exception -isnot [IO.DirectoryNotFoundException] -or
                !(Test-Path -LiteralPath "$root/archivist/snapshots" -PathType Container)) { throw $failure }
        }
        $newImages = @($files | Where-Object { $_.Name -eq 'screenshot.png' -and $_.Directory.Name -eq 'screenshot' })
        # A full crawl is sequential under memory pressure. Only new task
        # results, changed snapshot state or newly written files count as
        # progress. A responsive health endpoint alone proves none of these.
        $states = foreach ($item in ($fresh.items | Sort-Object id)) {
            "$($item.status)/$($item.num_archiveresults)"
        }
        $current = "$($complete.Count) sealed, $($newImages.Count) Chromium images, $($files.Count) files, results: $states"
        if ($last -ne $current) {
            Write-Host $current
            $last = $current
            $progress.Restart()
        }
        if ($complete.Count -eq $expected) {
            # GetTimestamp uses the Windows performance counter across the
            # gallery and capture processes. Include all setup after Add.
            $ticks = [Diagnostics.Stopwatch]::GetTimestamp() - [long]$env:ARCHIVEBOX_ADD_START
            $elapsed = [math]::Round($ticks / [Diagnostics.Stopwatch]::Frequency, 1)
            $sorted = @($latencies | Sort-Object)
            Write-Host "Add to observed seal: $elapsed s for $($urls.Count) URL(s)"
            foreach ($p in 50,95,100) {
                $rank = [int][math]::Ceiling($sorted.Count * $p / 100) - 1
                Write-Host "Snapshots API p${p}: $($sorted[$rank]) ms ($($sorted.Count) samples)"
            }
            foreach ($index in Get-ChildItem "$root/archivist/snapshots/*/*/*/index.jsonl") {
                # Report the browser hooks for each URL. A sealed snapshot
                # can still contain a failed navigation or screenshot.
                Write-Host $index.Directory.Parent.Name
                $missingHashes = !(Test-Path -LiteralPath (Join-Path $index.Directory.FullName 'hashes/hashes.json'))
                foreach ($line in (Read-IndexLines $index.FullName)) {
                    # A killed hook can leave ArchiveResult.output_str empty.
                    # Read its diagnostic stream without dumping its environment.
                    if (($missingHashes -or $newImages.Count -ne $urls.Count) -and $line -match '"type":\s*"Process"') {
                        # A snapshot can seal before screenshot starts. Include
                        # timings for preceding hooks without exposing the
                        # process environment, arguments or captured HTML.
                        $processRecord = $line | ConvertFrom-Json
                        Write-Host $processRecord.hook_name $processRecord.exit_code $processRecord.started_at $processRecord.ended_at
                    }
                    if ($line -match '"hook_name":\s*"on_Snapshot__(30_chrome_navigate|51_screenshot)"' -and $line -match '"type":\s*"Process"') {
                        $hook = $line | ConvertFrom-Json
                        if ($hook.type -eq 'Process') {
                            Write-Host $hook.hook_name $hook.exit_code $hook.started_at $hook.ended_at $hook.stderr
                        }
                    }
                    if ($line -notmatch '^\{"snapshot_id":\s*"[^"]+",\s*"plugin":\s*"(chrome|screenshot)"' -or $line -notmatch '"type":\s*"ArchiveResult"') { continue }
                    $result = $line | ConvertFrom-Json
                    Write-Host $result.hook_name $result.status $result.output_str
                }
            }
            $process.Refresh()
            if ($process.HasExited -or $process.MainWindowHandle -ne [IntPtr]::Zero) { throw 'ArchiveBox did not stay in the tray' }
            if ($newImages.Count -ne $urls.Count) { throw 'Expected a new Chromium screenshot for every URL' }
            foreach ($image in $newImages) {
                $png = [Drawing.Bitmap]::new($image.FullName)
                try {
                    if ($png.Width -ne 1440 -or $png.Height -ne 900) { throw 'Invalid Chromium screenshot dimensions' }
                    Write-Host "Decoded $($png.Width)x$($png.Height) screenshot"
                } finally { $png.Dispose() }
                $index = Join-Path $image.Directory.Parent.FullName 'index.jsonl'
                if (!(Test-Path $index) -or !(Get-Item $index).Length) { throw "Missing $index" }
            }
            break
        }
        if ($progress.Elapsed.TotalMinutes -ge 6) { throw "No crawl progress for six minutes. $current" }
        if ($env:ARCHIVEBOX_TEST_URL) { Start-Sleep -Seconds 1 }
        else { Start-Sleep -Seconds 10 }
    } while ($true)
    return
}

if ($Stage -eq 'Stop') {
    $process = Get-Process -Name ArchiveBox
    $vm = Get-Process -Name node | Where-Object { $_.Path -eq "$PWD\dist\win-x64\node.exe" }
    if (!$vm) { throw 'Expected a running local VM' }
    # Keep a handle open so .NET can read the exit code after node exits.
    $null = $vm.Handle
    Start-Process -FilePath 'dist/win-x64/ArchiveBox.exe' -ArgumentList 'settings' -Wait
    # A new collection has now been running through the real crawl.
    # Only an explicit export may create or replace a Windows SQLite file.
    $index = [IO.Path]::GetFullPath((Join-Path $folder 'index.sqlite3'))
    if (Test-Path $index) { throw 'Unexpected automatic index export' }
    Invoke-Control 'ExportIndex'
    $export = Find-Control 'ExportState'
    $deadline = [DateTime]::UtcNow.AddSeconds(60)
    while ($export.Current.Name -ne "Exported $index") {
        if ($export.Current.Name -like 'Could not export*') { throw $export.Current.Name }
        if ([DateTime]::UtcNow -gt $deadline) { throw 'Index export did not finish' }
        Start-Sleep -Milliseconds 300
    }
    $written = (Get-Item $index).LastWriteTimeUtc
    $stop = Find-Control 'Stop'
    $stop.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
    if (!$vm.WaitForExit(60000) -or $vm.ExitCode -ne 0) {
        $window = [Windows.Automation.AutomationElement]::FromHandle($process.MainWindowHandle)
        $logButton = $window.FindFirst($tree,[Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::NameProperty, 'Server log'))
        if ($logButton) {
            $logButton.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
            $log = (Find-Control 'Log').GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value
            $log.Split([char]10) | Where-Object { $_ -match '^(ArchiveBox shutdown|Server exit|sync:|umount:|Linux exited)' } | Write-Host
        }
        & "$PWD/dist/win-x64/node.exe" "$PSScriptRoot/verify-index.mjs" $index
        throw "Unclean VM shutdown ($($vm.ExitCode))"
    }
    # The Stop button disappears from the automation tree after shutdown.
    # Check its original handle as well as the process and connection.
    $deadline = [DateTime]::UtcNow.AddSeconds(60)
    while (!(Find-Control 'Local').Current.IsEnabled -or $stop.Current.IsEnabled) {
        if ([DateTime]::UtcNow -gt $deadline) { throw 'Server did not stop' }
        Start-Sleep -Seconds 1
    }
    if ((Find-Control 'Connection').Current.Name -ne 'Disconnected') { throw 'Expected a disconnected client' }
    if ((Get-Item $index).LastWriteTimeUtc -ne $written) { throw 'Server shutdown replaced the exported index' }
    & "$PWD/dist/win-x64/node.exe" "$PSScriptRoot/verify-index.mjs" $index
    if ($LASTEXITCODE) { throw 'Invalid Windows index export' }
    return
}

New-Item -ItemType Directory -Path screenshots | Out-Null
# Use the same desktop and the same verified images for Pages and the Store.
. "$PSScriptRoot/display.ps1"
# MainWindow reads embedded.js once at construction. Attach the test driver
# to this invocation only, restoring the exact release file before setup.
$scriptPath = Resolve-Path 'dist/win-x64/embedded.js'
$original = [IO.File]::ReadAllBytes($scriptPath)
try {
    [IO.File]::AppendAllText($scriptPath, [IO.File]::ReadAllText("$PSScriptRoot/gallery.js"))
    $process = Start-Process -FilePath 'dist/win-x64/ArchiveBox.exe' -WindowStyle Maximized -PassThru
    $null = Find-Control 'SetupLocal'
} finally {
    [IO.File]::WriteAllBytes($scriptPath, $original)
}
try {
    Start-Sleep -Seconds 1
    Save-Screen 'Welcome'
    # The sidebar survives WPF switching from Settings to WebView2. Hold
    # its actual control instead of walking the desktop while Edge starts.
    $connection = Find-Control 'Connection'
    $status = Find-Control 'Status'
    Invoke-Control 'SetupRemote'
    $null = Find-Control 'Address'
    Invoke-Control 'BackToSetup'
    Invoke-Control 'SetupLocal'
    (Find-Control 'Username').GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).SetValue('archivist')
    (Find-Control 'Password').SetFocus()
    $password = [guid]::NewGuid().ToString('N')
    [Windows.Forms.SendKeys]::SendWait($password)
    Invoke-Control 'Submit'
    $phase = $null
    $deadline = [DateTime]::UtcNow.AddMinutes(5)
    do {
        Start-Sleep -Seconds 3
        if ($process.HasExited) { throw 'ArchiveBox exited during startup' }
        $state = $connection.Current.Name
        # Migrations, importing an existing archive and starting the HTTP
        # server are separate steps. Detect stalls within each one.
        $current = if ($state -eq 'Connected') { $state } else { $status.Current.Name }
        if ($phase -ne $current) {
            $phase = $current
            $deadline = [DateTime]::UtcNow.AddMinutes(5)
            Write-Host $phase
        }
        Write-Host $state
        if ($current -like '*exited*' -or $current -like '*failed*' -or $current -like '*Command failed*') {
            throw "Local server failed: $current"
        }
        if ($state -eq 'Connected') {
            if (Test-Path "$folder/index.sqlite3") { throw 'Unexpected startup index export' }
            $wsl = Test-Path "$folder/../WSL/ext4.vhdx" -PathType Leaf
            $unkernel = Test-Path "$folder/../archivebox.img" -PathType Leaf
            if ($wsl -eq $unkernel) { throw 'Expected exactly one VM disk' }
            $engine = if ($wsl) { 'WSL' } else { 'Unkernel' }
            Write-Host "Verified $engine collection disk"
            if ($env:ARCHIVEBOX_EXPECT_VM -and $engine -ne $env:ARCHIVEBOX_EXPECT_VM) {
                throw "Expected $env:ARCHIVEBOX_EXPECT_VM, got $engine"
            }
            break
        }
        if ([DateTime]::UtcNow -gt $deadline) { throw 'Local connection failed' }
    } while ($true)
    $process.Refresh()
    $window = [Windows.Automation.AutomationElement]::FromHandle($process.MainWindowHandle)
    Show-Page 'Startup' 'Snapshots'
    if (!(Test-Path "$folder/archive/users")) { throw 'Missing Windows archive' }
    Start-Process -FilePath 'dist/win-x64/ArchiveBox.exe' -ArgumentList 'settings' -Wait
    $origin = (Find-Control 'CurrentAddress').Current.Name
    if ($origin -notmatch '^http://archivebox[.]localhost:[0-9]+/$') { throw 'Expected a local server' }
    Start-Sleep -Seconds 1
    if ((Find-Control 'Any').GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern).Current.ToggleState -ne [Windows.Automation.ToggleState]::Off) {
        throw 'Sharing on all interfaces must be opt-in.'
    }
    $tailnet = Find-Control 'Tailnet'
    $expected = if ($tailnet.Current.IsEnabled) { [Windows.Automation.ToggleState]::On } else { [Windows.Automation.ToggleState]::Off }
    if ($tailnet.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern).Current.ToggleState -ne $expected) {
        throw 'Expected Tailnet sharing by default when connected.'
    }
    if ((Find-Control 'Custom').GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern).Current.ToggleState -ne [Windows.Automation.ToggleState]::Off) {
        throw 'Custom sharing must be opt-in.'
    }
    Save-Screen 'Settings'

    Invoke-Control 'Snapshots'
    Show-Page 'Snapshots'
    . "$PSScriptRoot/drop.ps1"

    # PowerShell uses the Windows resolver outside WebView2. Use the
    # same loopback transport as the native client for the REST checks.
    $origin = $origin.Replace('archivebox.localhost', '127.0.0.1')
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
    if (!(Get-ChildItem $root -Recurse -File -Filter '*.jsonld' |
        Where-Object { $_.Directory.Name -eq 'forumdl' -and $_.Length -gt 0 })) { throw "Missing forum-dl discussion" }
    if (!(Get-ChildItem $root -Recurse -File -Filter 'archivewebpage.wacz' |
        Where-Object { $_.Length -gt 0 })) { throw "Missing archivewebpage.wacz" }
    Invoke-Control 'Snapshots'
    Show-Page 'Snapshots'
    # Use the real divider beside WebView2. An overlapping browser HWND can
    # swallow mouse input even when UI Automation reports a visible splitter.
    $divider = Find-Control 'SidebarSplitter'
    $point = $divider.GetClickablePoint()
    [void][DesktopDrag]::SetCursorPos($point.X,$point.Y)
    [DesktopDrag]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
    try {
        foreach ($dx in 12,24,36,48,60) {
            Start-Sleep -Milliseconds 80
            [void][DesktopDrag]::SetCursorPos(($point.X+$dx),$point.Y)
        }
    } finally {
        [DesktopDrag]::mouse_event(4,0,0,0,[UIntPtr]::Zero)
    }
    Start-Sleep -Milliseconds 300
    $wide = $divider.Current.BoundingRectangle.Left
    if ($wide -le $point.X) { throw 'Dragging did not widen the sidebar' }
    $divider.SetFocus()
    [Windows.Forms.SendKeys]::SendWait('{LEFT}')
    Start-Sleep -Milliseconds 300
    $adjusted = $divider.Current.BoundingRectangle.Left
    if ($adjusted -ge $wide) { throw 'Left arrow did not resize the sidebar' }
    Save-Screen 'Resized'
    Invoke-Control 'SidebarToggle'
    Start-Sleep -Milliseconds 300
    if ((Find-Control 'SidebarToggle').Current.Name -notlike 'Show sidebar*') { throw 'Sidebar did not collapse' }
    Save-Screen 'Collapsed'
    Invoke-Control 'SidebarToggle'
    Start-Sleep -Milliseconds 300
    if ((Find-Control 'SidebarSplitter').Current.BoundingRectangle.Left -ne $adjusted) { throw 'Sidebar width changed when reopened' }
    [void][DesktopDrag]::SetCursorPos(0,0)
    # Move from the native toolbar into Edge Find, then back from WebView2.
    # Sending actual keys catches a browser Save dialog stealing Ctrl+S.
    $search = Find-Control 'Search'
    $search.SetFocus()
    [DesktopDrag]::Ctrl('F')
    $deadline = [DateTime]::UtcNow.AddSeconds(10)
    while ($search.Current.HasKeyboardFocus) {
        if ([DateTime]::UtcNow -gt $deadline) { throw 'Find did not leave Search Archive' }
        Start-Sleep -Milliseconds 100
    }
    [Windows.Forms.SendKeys]::SendWait('pixel')
    Start-Sleep -Milliseconds 500
    Save-Screen 'Find'
    # Exercise Ctrl+S from the actual page editor. Edge reports focus on
    # a transient pane as its Find popup closes.
    [Windows.Forms.SendKeys]::SendWait('{ESC}')
    # The search landmark and its editor share the same accessible name.
    $editor = $window.FindFirst($tree, [Windows.Automation.AndCondition]::new(
        [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, 'Search snapshots'),
        [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::IsKeyboardFocusableProperty, $true)))
    $editor.SetFocus()
    $deadline = [DateTime]::UtcNow.AddSeconds(10)
    while (!$editor.Current.HasKeyboardFocus) {
        if ([DateTime]::UtcNow -gt $deadline) { throw 'Could not focus Search snapshots' }
        Start-Sleep -Milliseconds 100
    }
    [DesktopDrag]::Ctrl('S')
    $deadline = [DateTime]::UtcNow.AddSeconds(10)
    while (!$search.Current.HasKeyboardFocus) {
        if ([DateTime]::UtcNow -gt $deadline) { throw 'Ctrl+S did not focus Search Archive' }
        Start-Sleep -Milliseconds 100
    }
    [Windows.Forms.SendKeys]::SendWait('pixel{ENTER}')
    Show-Page 'Search'
    foreach ($screen in 'ForumDL','WACZ') {
        Invoke-Control 'Snapshots'
        Show-Page $screen
    }
    # Expand the output groups in the same snapshot the reader is viewing.
    $toggle = New-Object Windows.Automation.PropertyCondition(
        [Windows.Automation.AutomationElement]::NameProperty, 'Toggle saved outputs')
    # The nested replay can reclaim focus between SetFocus and Enter.
    # WebView2 exposes the disclosure's aria-expanded state directly.
    $disclosure = $window.FindFirst($tree,$toggle).GetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern)
    if ($disclosure.Current.ExpandCollapseState -ne [Windows.Automation.ExpandCollapseState]::Collapsed) {
        throw 'Expected collapsed saved outputs beside the WACZ replay'
    }
    $disclosure.Expand()
    Show-Page 'Outputs'
    Invoke-Control 'AIAgent'
    Show-Page 'Agent'
    # Leave the agent's live session before launching the local browser.
    [DesktopDrag]::Ctrl('N')
    Show-Page 'NewURLs'

    # Verify a new crawl writes directly through to Explorer, with the same
    # unfiltered plugin selection as the app's Add URLs page.
    $links = @{urls=$urls; tag='software'} | ConvertTo-Json
    $started = [Diagnostics.Stopwatch]::GetTimestamp()
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $crawl = Invoke-RestMethod -Method Post -Uri "${origin}api/v1/cli/add" -ContentType 'application/json' -Headers $headers -Body $links
    Write-Host "Add accepted: $($timer.ElapsedMilliseconds) ms"
    if (!$crawl.success -or $crawl.result.queued_urls.Count -ne $urls.Count) { throw 'Expected all URLs to be queued' }
    "ARCHIVEBOX_ADD_START=$started" | Out-File -FilePath $env:GITHUB_ENV -Encoding utf8 -Append
    # A snapshot can get its first file while Chrome is still preparing
    # extensions. Record that time independently of the extension check.
    $firstWrite = $null
    $setupFiles = 0
    $deadline = [DateTime]::UtcNow.AddMinutes(6)
    do {
        $written = @(Get-ChildItem "$root/archivist/snapshots" -Recurse -File -ErrorAction SilentlyContinue |
            Where-Object { $_.Length -gt 0 })
        if ($written.Count -ge 1 -and $null -eq $firstWrite) { $firstWrite = $timer.ElapsedMilliseconds }
        # The browser profile and extensions are prepared at crawl scope
        # before the first snapshot. Count only new nonempty setup outputs.
        $setup = @(Get-ChildItem "$root/archivist/crawls" -Recurse -File -ErrorAction SilentlyContinue |
            Where-Object { $_.Length -gt 0 })
        $selection = @($setup | Where-Object { $_.Name -eq 'archivewebpage.extension.json' })
        if ($written.Count -ge 1 -and $selection.Count -ge 1) { break }
        if ($setup.Count -gt $setupFiles) {
            $recent = $setup | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
            Write-Host $recent.Directory.Name $recent.Name
            $setupFiles = $setup.Count
            Write-Host "Crawl setup wrote $setupFiles files"
            $deadline = [DateTime]::UtcNow.AddMinutes(6)
        }
        foreach ($index in Get-ChildItem "$root/archivist/crawls/*/*/*/index.jsonl" -ErrorAction SilentlyContinue) {
            foreach ($record in (Read-IndexLines $index.FullName)) {
                if ($record -notmatch '"status":\s*"failed"') { continue }
                $hook = $record | ConvertFrom-Json
                if ($hook.type -eq 'Process' -and $hook.plugin -eq 'chrome' -and $hook.status -eq 'failed') {
                    throw "Chromium setup failed: $($hook.hook_name) $($hook.stderr)"
                }
            }
        }
        if ([DateTime]::UtcNow -gt $deadline) {
            throw "Expected snapshot files and ArchiveWeb.page selection, found $($written.Count) files and $($selection.Count) selections"
        }
        Start-Sleep -Seconds 4
    } while ($true)
    Write-Host "Add URLs to first Windows snapshot file: $firstWrite ms"
    # A successful capture alone can't tell whether the VM prepared a new
    # copy in the persona directory. Check the actual path Chrome was given.
    if ($selection.Count -ne 1) { throw 'Expected one ArchiveWeb.page selection for the fresh crawl' }
    $extension = Get-Content -Raw -LiteralPath $selection[0].FullName | ConvertFrom-Json
    if ($extension.unpacked_path -cnotmatch '^/opt/archivebox/lib/chromewebstore/\.archivewebpage/[^/]+$') {
        throw "Crawl did not use the bundled ArchiveWeb.page extension: $($extension.unpacked_path)"
    }
    Write-Host "Using bundled extension $($extension.unpacked_path)"
    $activity = [Diagnostics.Stopwatch]::StartNew()
    Invoke-Control 'ProgressPanel'
    Show-Page 'Activity'
    Write-Host "Activity open and rendered: $($activity.ElapsedMilliseconds) ms"
    # Let Actions preserve the desktop captures as soon as they are ready.
    # DPAPI protects the temporary token across steps on this same runner.
    $token = ConvertTo-SecureString $auth.token -AsPlainText -Force
    [pscredential]::new($origin,$token) | Export-Clixml $credentials
} catch {
    Save-Screen 'Failure'
    if ($phase -and $phase -ne 'Connected') {
        $window = [Windows.Automation.AutomationElement]::FromHandle($process.MainWindowHandle)
        $logButton = $window.FindFirst($tree,[Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::NameProperty, 'Server log'))
        if ($logButton) {
            $logButton.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
            $log = (Find-Control 'Log').GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value
            $log.Split([char]10) | Select-Object -Last 15 | ForEach-Object { Write-Host $_.Replace($password,'***') }
        }
    }
    Get-EventLog -LogName Application -Source '.NET Runtime' -Newest 2 -ErrorAction SilentlyContinue | Format-List Message
    throw
}
