# The hosted console starts at 1024x768. Choose an actual supported desktop
# mode before starting WPF so the Store gets native pixels and text.
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class Display {
    [StructLayout(LayoutKind.Explicit, Size=220)]
    public struct DEVMODE {
        [FieldOffset(68)] public ushort dmSize;
        [FieldOffset(72)] public uint dmFields;
        [FieldOffset(172)] public uint dmPelsWidth;
        [FieldOffset(176)] public uint dmPelsHeight;
    }

    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern bool EnumDisplaySettings(string device, int index, ref DEVMODE mode);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern int ChangeDisplaySettings(ref DEVMODE mode, uint flags);

    public static void SetResolution() {
        DEVMODE mode = new DEVMODE();
        mode.dmSize = (ushort)Marshal.SizeOf(mode);
        DEVMODE selected = mode;
        for (int i = 0; EnumDisplaySettings(null, i, ref mode); i++) {
            if (mode.dmPelsWidth < 1366 || mode.dmPelsHeight < 768) continue;
            // Prefer a close fit for the native 1240x820 window.
            if (selected.dmPelsWidth == 0 ||
                Math.Abs((int)mode.dmPelsWidth-1440) + Math.Abs((int)mode.dmPelsHeight-900) <
                Math.Abs((int)selected.dmPelsWidth-1440) + Math.Abs((int)selected.dmPelsHeight-900))
                selected = mode;
        }
        if (selected.dmPelsWidth == 0) throw new Exception("No Store-compatible display mode");
        selected.dmFields = 0x80000 | 0x100000; // DM_PELSWIDTH | DM_PELSHEIGHT
        int result = ChangeDisplaySettings(ref selected, 0);
        if (result != 0) throw new Exception("Display mode change failed: " + result);
        Console.WriteLine("Desktop: {0} x {1}", selected.dmPelsWidth, selected.dmPelsHeight);
    }
}
'@
[Display]::SetResolution()
(New-Object -ComObject Shell.Application).MinimizeAll()
