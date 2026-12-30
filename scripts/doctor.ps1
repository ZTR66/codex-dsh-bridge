[CmdletBinding()]
param(
  [switch]$SkipCodex,
  [switch]$SkipPlugin,
  [string]$DshProfile,
  [string]$CodexPath,
  [string]$DshPath
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
$options = @()
if ($SkipCodex) { $options += '--skip-codex' }
if ($SkipPlugin) { $options += '--skip-plugin' }
if ($DshProfile) { $options += @('--dsh-profile', $DshProfile) }
if ($CodexPath) { $options += @('--codex-path', $CodexPath) }
if ($DshPath) { $options += @('--dsh-path', $DshPath) }
Invoke-BridgeCommand -Action 'doctor' -Options $options
exit $BridgeExitCode
