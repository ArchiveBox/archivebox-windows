param([Parameter(Mandatory)][version]$Version, [switch]$Store)
$ErrorActionPreference = 'Stop'
if ($Version.Major -lt 1 -or $Version.Revision -ne 0) { throw 'MSIX versions must start above zero and end in .0' }
$root = (Resolve-Path 'dist/win-x64').Path
$sdk = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\10.*\x64\makeappx.exe" |
    Sort-Object { [version]$_.Directory.Parent.Name } -Descending | Select-Object -First 1
if (!$sdk) { throw 'Windows SDK MakeAppx is required' }
[xml]$manifest = Get-Content -Raw "$PSScriptRoot/AppxManifest.xml"
$manifest.Package.Identity.Version = $Version.ToString()
if ($Store) {
    # Never submit using the local package identity. These values are assigned
    # to a reserved product, independently of the Authenticode certificate.
    foreach ($key in 'WINDOWS_PACKAGE_NAME','WINDOWS_PUBLISHER','WINDOWS_PUBLISHER_DISPLAY_NAME') {
        if (![Environment]::GetEnvironmentVariable($key)) { throw "Missing Partner Center setting $key" }
    }
    $manifest.Package.Identity.Name = $env:WINDOWS_PACKAGE_NAME
    $manifest.Package.Identity.Publisher = $env:WINDOWS_PUBLISHER
    $manifest.Package.Properties.PublisherDisplayName = $env:WINDOWS_PUBLISHER_DISPLAY_NAME
} else {
    # Windows reserves this OID for unsigned test installations. Such a
    # package can never replace a user's signed Store installation.
    $manifest.Package.Identity.Publisher += ', OID.2.25.311729368913984317654407730594956997722=1'
}
$manifest.Save("$root/AppxManifest.xml")
Add-Type -AssemblyName System.Drawing
$assets = New-Item -ItemType Directory -Path "$root/Assets"
$icon = [Drawing.Image]::FromFile("$PWD/ArchiveBox.png")
try {
    foreach ($size in 44,50,150) {
        $name = if ($size -eq 50) { 'StoreLogo' } else { "Square${size}x${size}Logo" }
        $bitmap = [Drawing.Bitmap]::new($icon,$size,$size)
        try { $bitmap.Save("$assets/$name.png", [Drawing.Imaging.ImageFormat]::Png) }
        finally { $bitmap.Dispose() }
    }
} finally { $icon.Dispose() }
$file = "$PWD/dist/ArchiveBox-Windows-x64.msix"
& $sdk.FullName pack /o /d $root /p $file
if ($LASTEXITCODE) { throw 'MSIX validation failed' }
# Unpack with the Windows SDK to catch any missing or changed VM runtime files.
$extract = Join-Path $env:RUNNER_TEMP 'unpacked'
& $sdk.FullName unpack /o /p $file /d $extract
if ($LASTEXITCODE) { throw 'Unable to unpack MSIX' }
foreach ($item in Get-ChildItem $root -File -Recurse) {
    $relative = [IO.Path]::GetRelativePath($root,$item.FullName)
    if ((Get-FileHash -LiteralPath $item.FullName).Hash -ne (Get-FileHash -LiteralPath "$extract/$relative").Hash) {
        throw "MSIX changed $relative"
    }
}
