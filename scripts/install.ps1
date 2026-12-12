#Requires -Version 5.1
param(
    [Parameter(Mandatory=$true, Position=0)][string]$ExtractedForkPackage,
    [Parameter(Mandatory=$true, Position=1)][string]$Version,
    [Parameter(Mandatory=$true, Position=2)][string]$BunBinary
)
$ErrorActionPreference = 'Stop'
$node = Get-Command node -CommandType Application -ErrorAction Stop
$major = & $node.Source -p 'process.versions.node.split(String.fromCharCode(46))[0]'
if ($LASTEXITCODE -ne 0 -or [int]$major -lt 18) { throw 'Node.js 18+ is required' }
& $node.Source (Join-Path $PSScriptRoot 'install-fork-package.mjs') $ExtractedForkPackage $Version $BunBinary
exit $LASTEXITCODE
