param(
    [Parameter(Mandatory = $true)][string] $Bindist,
    [string] $Cabal = 'cabal'
)

$ErrorActionPreference = 'Stop'
$root = Get-Item -LiteralPath $Bindist
if (-not $root.PSIsContainer -or ($root.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Use a dedicated, freshly extracted GHC distribution, not a link or shared installation.'
}
$compiler = @(Get-ChildItem -LiteralPath (Join-Path $root.FullName 'bin') -File |
    Where-Object { $_.Name -match '^ghc-[0-9]+(\.[0-9]+)+\.exe$' })
if ($compiler.Count -ne 1) { throw 'Expected one versioned ghc executable in the Windows bindist.' }
$version = $compiler[0].BaseName.Substring(4)
$pkg = Join-Path $root.FullName "bin\ghc-pkg-$version.exe"
if (-not (Test-Path -LiteralPath $pkg -PathType Leaf)) { throw 'The bindist is missing the matching ghc-pkg.' }
$store = Join-Path $root.FullName 'pi-deps'
$cabalExe = (Get-Command -Name $Cabal -CommandType Application).Source
$project = Join-Path ([IO.Path]::GetTempPath()) ('pi-codemode-deps-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $project | Out-Null
Push-Location -LiteralPath $project
try {
    @'
cabal-version: 2.4
name: pi-codemode-deps
version: 0.0.0
build-type: Simple
library
  exposed-modules: PiCodemodeDeps
  default-language: Haskell2010
  build-depends: base, aeson ==2.2.3.0
'@ | Set-Content -LiteralPath 'pi-codemode-deps.cabal' -Encoding Ascii
    'module PiCodemodeDeps where' | Set-Content -LiteralPath 'PiCodemodeDeps.hs' -Encoding Ascii
    & $cabalExe update
    if ($LASTEXITCODE) { throw 'Cabal could not update the package index.' }
    & $cabalExe "--store-dir=$store" build --only-dependencies "--with-compiler=$($compiler[0].FullName)" "--with-hc-pkg=$pkg" `
        --disable-optimization --disable-documentation --disable-shared -j1 --index-state=2025-10-01T00:00:00Z
    if ($LASTEXITCODE) { throw 'Cabal could not build the private Aeson package store.' }
    $entries = @(Get-ChildItem -LiteralPath $store -Directory | Where-Object {
        $_.Name -match ('^ghc-' + [Regex]::Escape($version) + '(-[a-f0-9]+)?$') -and
        @(Get-ChildItem -Path (Join-Path $_.FullName 'package.db\aeson-*.conf') -File).Count -gt 0
    })
    if ($entries.Count -ne 1) { throw 'Expected exactly one matching Aeson package database in pi-deps.' }
    $entry = $entries[0]
    $storeDb = Join-Path $entry.FullName 'package.db'
    $bridge = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\haskell\Pi\Codemode.hs')).Path
    $build = Join-Path ([IO.Path]::GetTempPath()) ('pi-codemode-bridge-' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $build | Out-Null
    try {
        $libDir = Join-Path $root.FullName 'lib'
        & $compiler[0].FullName "-B$libDir" -v0 -no-user-package-db -package-env - "-package-db" $storeDb -package aeson -this-unit-id pi-codemode-0.1.0 -c $bridge -outputdir $build
        if ($LASTEXITCODE) { throw 'GHC could not compile Pi.Codemode for the prepared runtime.' }
        $hi = @(Get-ChildItem -LiteralPath $build -Recurse -Filter 'Codemode.hi' -File)
        $obj = @(Get-ChildItem -LiteralPath $build -Recurse -Filter 'Codemode.o' -File)
        if ($hi.Count -ne 1 -or $obj.Count -ne 1) { throw 'Expected compiled Pi.Codemode interface and object files.' }
        $pkgDir = Join-Path $entry.FullName 'pi-codemode-0.1.0'
        if (Test-Path -LiteralPath $pkgDir) { Remove-Item -LiteralPath $pkgDir -Recurse -Force }
        $modDir = Join-Path $pkgDir 'Pi'
        New-Item -ItemType Directory -Force -Path $modDir | Out-Null
        Copy-Item -LiteralPath $hi[0].FullName -Destination (Join-Path $modDir 'Codemode.hi')
        Copy-Item -LiteralPath $obj[0].FullName -Destination (Join-Path $modDir 'Codemode.o')
        $ar = Join-Path $root.FullName 'mingw\bin\ar.exe'
        if (-not (Test-Path -LiteralPath $ar -PathType Leaf)) { throw 'The bindist is missing mingw\bin\ar.exe.' }
        & $ar -rcs (Join-Path $pkgDir 'libHSpi-codemode-0.1.0.a') (Join-Path $modDir 'Codemode.o')
        if ($LASTEXITCODE) { throw 'ar could not archive the Pi.Codemode package.' }
        function PackageId([string] $name, [bool] $inStore) {
            $id = if ($inStore) {
                (& $pkg "--package-db=$storeDb" field $name id --simple-output 2>$null | Out-String).Trim()
            } else {
                (& $pkg field $name id --simple-output 2>$null | Out-String).Trim()
            }
            if ($LASTEXITCODE -or -not $id) { throw "Could not resolve the $name package id." }
            return $id
        }
        $depends = @(
            '    ' + (PackageId 'base' $false),
            '    ' + (PackageId 'aeson' $true),
            '    ' + (PackageId 'text' $false),
            '    ' + (PackageId 'bytestring' $false)
        )
        $slash = $pkgDir.Replace('\', '/')
        $conf = @(
            'name: pi-codemode', 'version: 0.1.0', 'visibility: public', 'id: pi-codemode-0.1.0', 'key: pi-codemode-0.1.0',
            'exposed: True', 'exposed-modules: Pi.Codemode',
            "import-dirs: $slash", "library-dirs: $slash", "library-dirs-static: $slash", "dynamic-library-dirs: $slash",
            'hs-libraries: HSpi-codemode-0.1.0', 'depends:'
        ) + $depends + @('')
        [IO.File]::WriteAllText((Join-Path $storeDb 'pi-codemode-0.1.0.conf'), ($conf -join "`n"), (New-Object Text.UTF8Encoding($false)))
        & $pkg "--package-db=$storeDb" recache
        if ($LASTEXITCODE) { throw 'ghc-pkg could not refresh the prepared package database.' }
    } finally {
        Remove-Item -LiteralPath $build -Recurse -Force -ErrorAction SilentlyContinue
    }
    $json = @{version = $version; store = $entry.Name; bridge = 'pi-codemode-0.1.0'} | ConvertTo-Json -Compress
    [IO.File]::WriteAllText((Join-Path $root.FullName '.pi-codemode-windows.json'), $json, (New-Object Text.UTF8Encoding($false)))
    Write-Host ("Set PI_HASKELL_WINDOWS_RUNTIME to " + $root.FullName + " before starting Pi from an interactive desktop.")
} finally {
    Pop-Location
    Remove-Item -LiteralPath $project -Force -Recurse
}
