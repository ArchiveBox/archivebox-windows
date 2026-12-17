# Only install the development identity on a disposable Windows runner.
# The Store signs the production identity after certification.
$ErrorActionPreference = 'Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted') { throw 'Requires a GitHub-hosted desktop' }
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms
Add-AppxPackage -Path "$PWD/dist/ArchiveBox-Windows-x64.msix" -AllowUnsigned
$package = Get-AppxPackage -Name ArchiveBox.Windows
if (!$package -or $package.Status -ne 'Ok') { throw 'MSIX registration failed' }
$preferences = "$env:LOCALAPPDATA/ArchiveBox/settings.json"
try {
    # Launch through the package identity to exercise AppData virtualization.
    # Running the extracted EXE directly would bypass this Windows behavior.
    Start-Process explorer.exe -ArgumentList "shell:AppsFolder\$($package.PackageFamilyName)!ArchiveBox"
    $setup = New-Object Windows.Automation.PropertyCondition(
        [Windows.Automation.AutomationElement]::AutomationIdProperty, 'SetupRemote')
    $condition = New-Object Windows.Automation.PropertyCondition(
        [Windows.Automation.AutomationElement]::AutomationIdProperty, 'BackgroundMode')
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    do {
        Start-Sleep -Milliseconds 300
        $app = Get-Process ArchiveBox -ErrorAction SilentlyContinue
        if ($app -and $app.MainWindowHandle -ne [IntPtr]::Zero) {
            $window = [Windows.Automation.AutomationElement]::FromHandle($app.MainWindowHandle)
            $remote = $window.FindFirst([Windows.Automation.TreeScope]::Descendants, $setup)
        }
        if ([DateTime]::UtcNow -gt $deadline) { throw 'Packaged app did not show the setup screen' }
    } until ($remote)
    if ($app.Path -ne "$($package.InstallLocation)\ArchiveBox.exe") { throw 'Unexpected app location' }
    $remote.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
    do {
        Start-Sleep -Milliseconds 200
        $tray = $window.FindFirst([Windows.Automation.TreeScope]::Descendants, $condition)
        if ([DateTime]::UtcNow -gt $deadline) { throw 'Missing tray preference in settings' }
    } until ($tray)
    $tray.SetFocus()
    [Windows.Forms.SendKeys]::SendWait(' ')
    while (!(Test-Path $preferences)) {
        if ([DateTime]::UtcNow -gt $deadline) { throw 'Settings not visible outside the package' }
        Start-Sleep -Milliseconds 200
    }
    $app.CloseMainWindow() | Out-Null
    if (!$app.WaitForExit(10000)) { throw 'Packaged app did not close after disabling tray mode' }
    if ((Get-Content -Raw $preferences | ConvertFrom-Json).Tray -ne $false) { throw 'Missing preference' }
} finally {
    Remove-AppxPackage -Package $package.PackageFullName
}
if ((Get-AppxPackage -Name ArchiveBox.Windows) -or !(Test-Path $preferences)) {
    throw 'Uninstall must remove ArchiveBox and preserve user files'
}
