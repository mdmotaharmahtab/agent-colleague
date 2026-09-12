param(
  [Parameter(Position = 0)]
  [string]$CommandName = "status",

  [Parameter(Position = 1, ValueFromRemainingArguments = $true)]
  [string[]]$CommandArguments
)

$ErrorActionPreference = "Stop"

$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\.."))
$nodeBin = Join-Path $repoRoot ".tools\node-v22.23.2-win-x64"
$node = Join-Path $nodeBin "node.exe"
$npm = Join-Path $nodeBin "npm.cmd"
$browserTools = Join-Path $repoRoot "tools\browser"
$puppeteer = Join-Path $browserTools "node_modules\puppeteer-core"
$commands = @("start", "status", "screenshot", "operate", "prove", "stop", "test")

if (-not (Test-Path -LiteralPath $node -PathType Leaf) -or -not (Test-Path -LiteralPath $npm -PathType Leaf)) {
  [Console]::Error.WriteLine("Node 22 runtime is missing at $nodeBin")
  exit 1
}
if (-not (Test-Path -LiteralPath $puppeteer -PathType Container)) {
  [Console]::Error.WriteLine("Browser tool dependencies are missing. Install tools/browser/package-lock.json with Node 22.")
  exit 1
}
if ($commands -notcontains $CommandName) {
  [Console]::Error.WriteLine("Usage: scripts/browser/run.ps1 {start|status|screenshot|operate|prove|stop|test} [arguments]")
  exit 2
}

$env:Path = "$nodeBin;$env:Path"
& $npm --prefix $browserTools run $CommandName -- @CommandArguments
exit $LASTEXITCODE
