param([switch]$Test)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$project = Split-Path -Parent $PSScriptRoot
$version = '1.0.3537.50'
$sha = '5EA526BBD728ADDA0DA4D31219267E96460494A427E4894C4E09D9F320F4B9AA'
$name = "microsoft.web.webview2.$version.nupkg"
$cache = Join-Path $project '.cache'
$bin = Join-Path $project 'browser-bin'
New-Item -ItemType Directory -Path $cache,$bin -Force | Out-Null
$package = Join-Path $cache $name
if (!(Test-Path -LiteralPath $package)) {
    Invoke-WebRequest "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$version/$name" -OutFile $package
}
if ((Get-FileHash -LiteralPath $package -Algorithm SHA256).Hash -ne $sha) { throw "WebView2 SDK 校验失败 $package" }
$archive = [IO.Compression.ZipFile]::OpenRead($package)
try {
    foreach ($path in @('LICENSE.txt','NOTICE.txt','lib/net462/Microsoft.Web.WebView2.Core.dll',
        'lib/net462/Microsoft.Web.WebView2.WinForms.dll','runtimes/win-x64/native/WebView2Loader.dll')) {
        $entry = $archive.GetEntry($path)
        [IO.Compression.ZipFileExtensions]::ExtractToFile($entry,(Join-Path $bin $entry.Name),$true)
    }
} finally { $archive.Dispose() }

$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$arguments = @('/nologo','/platform:x64','/codepage:65001','/optimize+','/warnaserror+',
    '/r:System.Windows.Forms.dll','/r:System.Drawing.dll','/r:System.Web.Extensions.dll',
    "/r:$bin\Microsoft.Web.WebView2.Core.dll","/r:$bin\Microsoft.Web.WebView2.WinForms.dll", "/utf8output")
& $compiler @arguments /target:winexe "/out:$bin\JumpServerBrowser.exe" "$project\browser\Browser.cs"
if ($LASTEXITCODE -ne 0) { throw '编译 WebView2 窗口失败' }
if ($Test) {
    $testDir = Join-Path $cache 'browser-tests'
    New-Item -ItemType Directory -Path $testDir -Force | Out-Null
    Get-ChildItem $bin -Filter '*.dll' | Copy-Item -Destination $testDir -Force
    & $compiler @arguments /target:exe /main:BrowserTests "/out:$testDir\BrowserTests.exe" "$project\browser\Browser.cs" "$project\tests\BrowserTests.cs"
    if ($LASTEXITCODE -ne 0) { throw '编译浏览器测试失败' }
    & "$testDir\BrowserTests.exe"
    if ($LASTEXITCODE -ne 0) { throw '浏览器集成测试失败' }
}
