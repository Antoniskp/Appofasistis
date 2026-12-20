param([switch]$Shortcut)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$framework = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$out = Join-Path $root '.runtime\desktop'
New-Item -ItemType Directory -Force -Path $out | Out-Null
$exe = Join-Path $out 'Appofasistis.exe'
$icon = Join-Path $out 'Appofasistis.ico'

# Match the monogram in the law reader.
Add-Type -AssemblyName System.Drawing
$bitmap = [Drawing.Bitmap]::new(64,64)
$graphics = [Drawing.Graphics]::FromImage($bitmap)
$graphics.Clear([Drawing.ColorTranslator]::FromHtml('#153e34'))
$graphics.TextRenderingHint = 'AntiAliasGridFit'
$font = [Drawing.Font]::new('Georgia', 36)
$graphics.DrawString('A.', $font, [Drawing.Brushes]::White, 1, 3)
$stream = [IO.File]::Create($icon)
try { [Drawing.Icon]::FromHandle($bitmap.GetHicon()).Save($stream) }
finally { $stream.Dispose(); $graphics.Dispose(); $bitmap.Dispose(); $font.Dispose() }

$source = Join-Path $root 'desktop\Panel.cs'
$xaml = Join-Path $root 'desktop\Panel.xaml'
$refs = @('PresentationCore', 'PresentationFramework', 'WindowsBase', 'System.Xaml', 'System.Web.Extensions',
    'System.Net.Http', 'System.Drawing', 'System.Windows.Forms') | ForEach-Object { "/r:$_.dll" }
& "$framework\csc.exe" /nologo /target:winexe /platform:x64 /optimize+ /codepage:65001 "/out:$exe" "/win32icon:$icon" "/resource:$xaml,Panel.xaml" "/lib:$framework\WPF" @refs $source
if ($LASTEXITCODE -ne 0) { throw 'Desktop build failed. If the panel is open, exit it from the tray before rebuilding.' }
Write-Host "Built $exe"
if ($Shortcut) {
    $shell = New-Object -ComObject WScript.Shell
    $path = Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Appofasistis.lnk'
    $link = $shell.CreateShortcut($path)
    if ((Test-Path -LiteralPath $path) -and $link.TargetPath -ne $exe) { throw "Another shortcut already exists at $path" }
    $link.TargetPath = $exe
    $link.WorkingDirectory = $root
    $link.Arguments = '--start'
    $link.IconLocation = "$exe,0"
    $link.Description = 'Appofasistis control panel'
    $link.Save()
    Write-Host "Created $path"
}
