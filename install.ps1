# One-command installer for Local Studio Use (Windows PowerShell).
#
#   irm https://raw.githubusercontent.com/Students-of-Local/local-studio-use/main/install.ps1 | iex
#
# Parameters (when run as a script):
#   -ReleaseDir <path>   Install from an already-downloaded release folder
#   -Version <tag>       Install a specific GitHub release tag (e.g. browser-v1.4.1)
#   -NoAgents            Skip wiring coding agents
#   -SkipAttestation     Skip `gh attestation verify` (SHA256SUMS is still checked)

param(
	[string]$ReleaseDir = "",
	[string]$Version = "",
	[switch]$NoAgents,
	[switch]$SkipAttestation
)

$ErrorActionPreference = "Stop"
$Repo = if ($env:LOCAL_STUDIO_REPO) { $env:LOCAL_STUDIO_REPO } else { "Students-of-Local/local-studio-use" }
$ApiBase = if ($env:LOCAL_STUDIO_API_BASE) { $env:LOCAL_STUDIO_API_BASE } else { "https://api.github.com" }
$Arch = if ([System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture -eq [System.Runtime.InteropServices.Architecture]::Arm64) { "arm64" } else { "x64" }
$PlatformTag = "win-$Arch"

function Verify-ReleaseSum {
	param([string]$Dir, [string]$FileName)
	$SumsPath = Join-Path $Dir "SHA256SUMS"
	if (-not (Test-Path $SumsPath)) { throw "Missing SHA256SUMS in $Dir" }
	$Expected = $null
	foreach ($Line in Get-Content $SumsPath) {
		if ($Line -match '^([0-9a-fA-F]{64})\s+\*?(.+)$' -and $Matches[2].Trim() -eq $FileName) {
			$Expected = $Matches[1].ToLowerInvariant()
			break
		}
	}
	if (-not $Expected) { throw "$FileName is not listed in SHA256SUMS" }
	$Actual = (Get-FileHash -Algorithm SHA256 (Join-Path $Dir $FileName)).Hash.ToLowerInvariant()
	if ($Actual -ne $Expected) { throw "SHA-256 mismatch for $FileName (got $Actual, want $Expected)" }
}

function Install-FromReleaseDir {
	param([string]$Dir, [string]$TmpRoot)
	$Archives = @(Get-ChildItem -Path $Dir -Filter "local-studio-browser-*-$PlatformTag.zip" -File)
	if ($Archives.Count -ne 1) { throw "Expected one $PlatformTag archive in $Dir, found $($Archives.Count)" }
	$Archive = $Archives[0]
	Verify-ReleaseSum -Dir $Dir -FileName $Archive.Name
	Write-Host "Verified $($Archive.Name) against SHA256SUMS."

	$Boot = Join-Path $TmpRoot "boot"
	Expand-Archive -Path $Archive.FullName -DestinationPath $Boot -Force
	$Exe = Get-ChildItem -Path $Boot -Filter "local-studio-browser.exe" -Recurse -File | Select-Object -First 1
	if (-not $Exe) { throw "Archive did not contain local-studio-browser.exe" }

	$Args = @("install", "--release", $Dir)
	if ($SkipAttestation) { $Args += "--skip-attestation" }
	& $Exe.FullName @Args
	if ($LASTEXITCODE -ne 0) { throw "local-studio-browser install failed (exit $LASTEXITCODE)" }
}

$Tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("local-studio-install-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $Tmp -Force | Out-Null

try {
	Write-Host "Installing Local Studio Use ($PlatformTag)..."
	if ($ReleaseDir) {
		Install-FromReleaseDir -Dir $ReleaseDir -TmpRoot $Tmp
	} else {
		$Url = if ($Version) { "$ApiBase/repos/$Repo/releases/tags/$Version" } else { "$ApiBase/repos/$Repo/releases?per_page=10" }
		$Releases = @()
		try {
			$Resp = Invoke-RestMethod -Uri $Url -Headers @{ Accept = "application/vnd.github+json" }
			$Releases = if ($Resp -is [array]) { $Resp } else { @($Resp) }
		} catch {
			$Releases = @()
		}

		$Asset = $null
		$SumsAsset = $null
		foreach ($Rel in $Releases) {
			$Match = $Rel.assets | Where-Object { $_.name -match "^local-studio-browser-\d+\.\d+\.\d+-$PlatformTag\.zip$" } | Select-Object -First 1
			$Sums = $Rel.assets | Where-Object { $_.name -eq "SHA256SUMS" } | Select-Object -First 1
			if ($Match -and $Sums) { $Asset = $Match; $SumsAsset = $Sums; break }
		}

		if (-not $Asset) {
			Write-Host "No prebuilt $PlatformTag release is published on $Repo yet."
			Write-Host "Build from source in Git Bash or WSL:"
			Write-Host "  git clone https://github.com/$Repo && cd local-studio-use"
			Write-Host "  ./scripts/setup-siblings.sh && npm run build && (cd cli && npm run build && npm link)"
			Write-Host "  local-studio-browser setup"
			exit 1
		}

		$Dl = Join-Path $Tmp "release"
		New-Item -ItemType Directory -Path $Dl -Force | Out-Null
		Write-Host "Downloading $($Asset.name) from $Repo..."
		Invoke-WebRequest -Uri $SumsAsset.browser_download_url -OutFile (Join-Path $Dl "SHA256SUMS")
		Invoke-WebRequest -Uri $Asset.browser_download_url -OutFile (Join-Path $Dl $Asset.name)
		Install-FromReleaseDir -Dir $Dl -TmpRoot $Tmp
	}

	$InstalledExe = Join-Path $env:LOCALAPPDATA "Local Studio Browser\release\local-studio-browser.exe"
	if (-not $NoAgents -and (Test-Path $InstalledExe)) {
		Write-Host ""
		Write-Host "Configuring detected coding agents..."
		& $InstalledExe setup --agents --yes
	}

	$ExtDir = Join-Path $env:LOCALAPPDATA "Local Studio Browser\extension"
	Write-Host ""
	Write-Host "Installed Local Studio Use."
	Write-Host "Load the extension once in Chrome/Brave/Edge:"
	Write-Host "  1. Open chrome://extensions and turn on Developer mode."
	Write-Host "  2. Click Load unpacked and pick: $ExtDir"
	Write-Host "Check everything anytime with: local-studio-browser doctor"
} finally {
	Remove-Item -Path $Tmp -Recurse -Force -ErrorAction SilentlyContinue
}
