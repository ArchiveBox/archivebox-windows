# Exercise the actual Explorer -> WebView2 OLE drag path, including the
# transition from the Snapshots list to the unsent Add URLs form.
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DesktopDrag {
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
    [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr hwnd, int x, int y, int width, int height, bool repaint);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
}
'@

$process.Refresh()
$window = [Windows.Automation.AutomationElement]::FromHandle($process.MainWindowHandle)
$bounds = $window.Current.BoundingRectangle
$links = Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Reading list'
New-Item -ItemType Directory -Path $links | Out-Null
$first = 'https://www.freebsd.org/releases/15.2R/relnotes/'
$second = 'https://archivebox.io/'
$third = 'https://news.ycombinator.com/'
Set-Content "$links/Bookmarks.txt" -Encoding Ascii -Value @($first,$second)
Set-Content "$links/News.txt" -Encoding Ascii -Value $third
Start-Process explorer.exe -ArgumentList ('"' + $links + '"')
$shell = New-Object -ComObject Shell.Application
$deadline = [DateTime]::UtcNow.AddSeconds(20)
do {
    $explorer = $shell.Windows() | Where-Object { $_.Document.Folder.Self.Path -eq $links } | Select-Object -First 1
    if ([DateTime]::UtcNow -gt $deadline) { throw 'Explorer did not open the Reading list' }
    Start-Sleep -Milliseconds 300
} until ($explorer)
$handle = [IntPtr]::new($explorer.HWND)
$source = [Windows.Automation.AutomationElement]::FromHandle($handle)
$items = New-Object Windows.Automation.PropertyCondition(
    [Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::ListItem)

function Import-TextFile($basename, $expected) {
    # Leave the right-hand part of the real document exposed under Explorer.
    [void][DesktopDrag]::MoveWindow($handle, 0, 60, 540, 520, $true)
    [void][DesktopDrag]::SetForegroundWindow($handle)
    $deadline = [DateTime]::UtcNow.AddSeconds(15)
    do {
        Start-Sleep -Milliseconds 300
        $file = $source.FindAll($tree, $items) | Where-Object {
            [IO.Path]::GetFileNameWithoutExtension($_.Current.Name) -eq $basename
        } | Select-Object -First 1
        if ([DateTime]::UtcNow -gt $deadline) { throw "Explorer: missing $basename.txt" }
    } until ($file)
    $start = $file.GetClickablePoint()
    $dx = $bounds.Right - 145 - $start.X
    $dy = $bounds.Top + $bounds.Height * 0.55 - $start.Y
    [void][DesktopDrag]::SetCursorPos($start.X, $start.Y)
    Start-Sleep -Milliseconds 200
    [DesktopDrag]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
    try {
        for ($step = 1; $step -le 30; $step++) {
            [void][DesktopDrag]::SetCursorPos($start.X + $dx * $step / 30, $start.Y + $dy * $step / 30)
            Start-Sleep -Milliseconds 30
        }
        Start-Sleep -Milliseconds 350
    } finally {
        [DesktopDrag]::mouse_event(4,0,0,0,[UIntPtr]::Zero)
    }
    [void][DesktopDrag]::SetForegroundWindow($process.MainWindowHandle)
    # The importer focuses its editable URL field. Read what the user can
    # copy, not the source file on disk or a value injected into the page.
    $deadline = [DateTime]::UtcNow.AddSeconds(45)
    do {
        Start-Sleep -Milliseconds 800
        [Windows.Forms.Clipboard]::Clear()
        [Windows.Forms.SendKeys]::SendWait('^a^c')
        Start-Sleep -Milliseconds 250
        $actual = [Windows.Forms.Clipboard]::GetText().Trim() -replace "\r",""
        if ($actual -ceq ($expected -join "`n")) { break }
        if ([DateTime]::UtcNow -gt $deadline) { throw "Unexpected URL field after dragging $basename.txt" }
    } while ($true)
    Write-Host "Imported $basename.txt with $($expected.Count) URLs in the form"
    [Windows.Forms.SendKeys]::SendWait('{RIGHT}')
}

try {
    Import-TextFile 'Bookmarks' @($first,$second)
    Import-TextFile 'News' @($first,$second,$third)
} finally {
    $explorer.Quit()
}
Start-Sleep -Seconds 1
Save-Screen 'Add'
