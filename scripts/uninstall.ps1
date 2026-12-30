[CmdletBinding()]
param(
  [switch]$PurgeData,
  [switch]$KeepCodexSkill,
  [switch]$DesktopRemoved,
  [string]$DshProfile,
  [string]$CodexPath,
  [string]$DshPath
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
$options = @()
if ($PurgeData) { $options += '--purge-data' }
if ($KeepCodexSkill) { $options += '--keep-codex-skill' }
if ($DesktopRemoved) { $options += '--desktop-removed' }
if ($DshProfile) { $options += @('--dsh-profile', $DshProfile) }
if ($CodexPath) { $options += @('--codex-path', $CodexPath) }
if ($DshPath) { $options += @('--dsh-path', $DshPath) }
Invoke-BridgeCommand -Action 'uninstall' -Options $options
exit $BridgeExitCode
