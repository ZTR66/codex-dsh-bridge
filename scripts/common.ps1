function Invoke-BridgeCommand {
  param([string]$Action, [string[]]$Options)
  $PSNativeCommandUseErrorActionPreference = $false
  $node = Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1
  & $node.Source (Join-Path $PSScriptRoot 'manage.mjs') $Action @Options
  $script:BridgeExitCode = $LASTEXITCODE
}
