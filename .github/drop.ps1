# Exercise the actual Explorer -> WebView2 OLE drag path, including the
# transition from the Snapshots list to the unsent Add URLs form.
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DesktopDrag {
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
    [DllImport("user32.dll")] static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
    // WebView2 passes accelerators from the browser process to WPF. Hold
    // Control through the key press, as a user does on a physical keyboard.
    public static void Ctrl(char key) {
        keybd_event(0x11, 0, 0, UIntPtr.Zero);
        try {
            keybd_event((byte)key, 0, 0, UIntPtr.Zero);
            System.Threading.Thread.Sleep(100);
        } finally {
            keybd_event((byte)key, 0, 2, UIntPtr.Zero);
            keybd_event(0x11, 0, 2, UIntPtr.Zero);
        }
    }
    [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr hwnd, int x, int y, int width, int height, bool repaint);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int command);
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
Write-Host "Opening Reading list in Explorer"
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

function Import-TextFile($basename, $expected, $screenshot) {
    # Leave the right-hand part of the real document exposed under Explorer.
    [void][DesktopDrag]::ShowWindow($handle, 9)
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
    Write-Host "Dragging $basename.txt from Explorer"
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
    [void][DesktopDrag]::ShowWindow($handle, 6)
    [void][DesktopDrag]::SetForegroundWindow($process.MainWindowHandle)
    # WebView2 runs in a separate process. Traverse from the window without a
    # process filter and read the field directly, independent of keyboard focus.
    $edits = New-Object Windows.Automation.PropertyCondition(
        [Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Edit)
    $counter = New-Object Windows.Automation.PropertyCondition(
        [Windows.Automation.AutomationElement]::NameProperty, "$($expected.Count) URLs detected")
    Write-Host "Checking the dropped URLs in WebView2"
    $deadline = [DateTime]::UtcNow.AddSeconds(45)
    do {
        Start-Sleep -Milliseconds 500
        $fields = $window.FindAll($tree, $edits)
        $editor = $fields | Where-Object {
            $_.Current.AutomationId -eq 'id_url' -or $_.Current.Name -match '^URLs:?$'
        } | Select-Object -First 1
        if ($editor -and $window.FindFirst($tree, $counter)) {
            $pattern = $null
            if ($editor.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) {
                $actual = $pattern.Current.Value
            } else {
                $actual = $editor.GetCurrentPattern([Windows.Automation.TextPattern]::Pattern).DocumentRange.GetText(-1)
            }
            if (($actual.Trim() -replace "\r","") -ceq ($expected -join "`n")) { break }
        }
        if ([DateTime]::UtcNow -gt $deadline) {
            Write-Host "URL field value:" $actual "Count visible:" ([bool]$window.FindFirst($tree, $counter))
            $fields | ForEach-Object { Write-Host "Edit:" $_.Current.Name $_.Current.AutomationId }
            throw "Unexpected URL field or count after dragging $basename.txt"
        }
    } while ($true)
    Write-Host "Imported $basename.txt with $($expected.Count) URLs in the form"
    Save-Screen $screenshot
}

try {
    Import-TextFile 'Bookmarks' @($first,$second) 'Import'
    Import-TextFile 'News' @($first,$second,$third) 'Add'
} finally {
    $explorer.Quit()
}
