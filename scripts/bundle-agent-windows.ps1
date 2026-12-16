# Builds the self-contained Windows local agent executable used by the RCC
# desktop installer: bundles local-agent/main.js (with ws, shared/*, and the
# Claude Code hook scripts as SEA subcommands) into one CommonJS file and wraps
# it with the Node SEA (single executable application) machinery.
#
# Run from the repository root on Windows (GitHub Actions windows-latest does):
#   pwsh scripts/bundle-agent-windows.ps1
# Output: src-tauri/bin/rcc-agent.exe  (picked up by Tauri as an external binary)
param(
  [string]$NodeExe = $(Get-Command node | Select-Object -ExpandProperty Source),
  [string]$OutDir = "src-tauri/bin"
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
New-Item -ItemType Directory -Force -Path build | Out-Null

Write-Host "1/4 Bundling local-agent with esbuild (CommonJS for SEA)..."
npx esbuild local-agent/main.js --bundle --platform=node --format=cjs --target=node22 `
  --outfile=build/rcc-agent-bundle.cjs `
  --define:import.meta.url='"file:///rcc/"' `
  --external:@anthropic-ai/claude-agent-sdk
if ($LASTEXITCODE -ne 0) { throw "esbuild failed" }
node --check build/rcc-agent-bundle.cjs
if ($LASTEXITCODE -ne 0) { throw "bundle syntax check failed" }

Write-Host "2/4 Creating SEA blob..."
$seaConfig = @{
  main = "build/rcc-agent-bundle.cjs"
  output = "build/rcc-agent-prep.blob"
  disableExperimentalSEAWarning = $true
  useSnapshot = $false
  useCodeCache = $false
} | ConvertTo-Json
Set-Content -Path build/sea-config.json -Value $seaConfig -Encoding UTF8
node --experimental-sea-config build/sea-config.json
if ($LASTEXITCODE -ne 0) { throw "sea blob failed" }

Write-Host "3/4 Copying node.exe and injecting blob..."
$target = Join-Path $OutDir "rcc-agent.exe"
Copy-Item $NodeExe $target -Force
npx postject $target NODE_SEA_BLOB build/rcc-agent-prep.blob --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2
if ($LASTEXITCODE -ne 0) { throw "postject failed" }

Write-Host "4/4 Smoke test and Tauri externalBin naming..."
$help = & $target --help 2>&1 | Out-String
if ($help -notmatch 'RCC local agent') { throw "rcc-agent.exe did not print help: $help" }
# Tauri externalBin expects <name>-<target-triple>.exe in the bin directory.
$triple = "x86_64-pc-windows-msvc"
if ($env:CARGO_BUILD_TARGET) { $triple = $env:CARGO_BUILD_TARGET }
Copy-Item $target (Join-Path $OutDir "rcc-agent-$triple.exe") -Force
Write-Host "Done: $target (and rcc-agent-$triple.exe)"
Get-Item $target | Select-Object FullName, Length
