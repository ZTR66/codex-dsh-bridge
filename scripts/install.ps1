[CmdletBinding()]
param(
  [switch]$SkipBuild,
  [switch]$SkipCodex,
  [switch]$SkipPlugin,
  [switch]$SkipStart,
  [switch]$AdoptLegacyCodex,
  [string]$DshProfile,
  [string]$PluginTarball,
  [string]$CodexPath,
  [string]$DshPath
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
$options = @()
if ($SkipBuild) { $options += '--skip-build' }
if ($SkipCodex) { $options += '--skip-codex' }
if ($SkipPlugin) { $options += '--skip-plugin' }
if ($SkipStart) { $options += '--skip-start' }
if ($AdoptLegacyCodex) { $options += '--adopt-legacy-codex' }
if ($DshProfile) { $options += @('--dsh-profile', $DshProfile) }
if ($PluginTarball) { $options += @('--plugin-tarball', $PluginTarball) }
if ($CodexPath) { $options += @('--codex-path', $CodexPath) }
if ($DshPath) { $options += @('--dsh-path', $DshPath) }
Invoke-BridgeCommand -Action 'install' -Options $options
exit $BridgeExitCode
