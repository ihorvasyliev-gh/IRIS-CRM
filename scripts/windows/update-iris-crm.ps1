[CmdletBinding()]
param(
    [switch]$Install,
    [switch]$Uninstall,
    [switch]$Force,
    [switch]$Quiet,
    [string]$SourceDir = '',
    [string]$InstallRoot = (Join-Path $env:LOCALAPPDATA 'IRIS-CRM'),
    [string]$Repo = 'ihorvasyliev-gh/IRIS-CRM'
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor 12288
} catch {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
}

$TaskName = 'IRIS-CRM-AutoUpdate'
$StartupShortcutName = 'IRIS-CRM-AutoUpdate.lnk'
$ExtDir = Join-Path $InstallRoot 'extension'
$LogFile = Join-Path $InstallRoot 'updater.log'
$InstalledScript = Join-Path $InstallRoot 'update-iris-crm.ps1'
$SilentLauncher = Join-Path $InstallRoot 'run-update-silent.js'
$BaseDownloadUrl = "https://github.com/$Repo/releases/latest/download"
$WebHeaders = @{
    'User-Agent'    = 'IRIS-CRM-Updater/1.0'
    'Cache-Control' = 'no-cache'
}

function Write-Log {
    param([string]$Message)
    $stamp = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
    $line = "[$stamp] $Message"
    if (-not $Quiet) {
        Write-Host $Message
    }
    try {
        if (-not (Test-Path -LiteralPath $InstallRoot)) {
            [System.IO.Directory]::CreateDirectory($InstallRoot) | Out-Null
        }
        Add-Content -LiteralPath $LogFile -Value $line -Encoding UTF8
        $existing = @(Get-Content -LiteralPath $LogFile -ErrorAction SilentlyContinue)
        if ($existing.Count -gt 300) {
            $existing | Select-Object -Last 200 | Set-Content -LiteralPath $LogFile -Encoding UTF8
        }
    } catch {
        # Ignore log write errors so updater never fails because of logging.
    }
}

function Parse-VersionStrict {
    param([string]$Raw)
    if ([string]::IsNullOrWhiteSpace($Raw)) {
        return $null
    }
    $trimmed = $Raw.Trim()
    if ($trimmed -notmatch '^\d+\.\d+(?:\.\d+){0,2}$') {
        return $null
    }
    return [System.Version]::Parse($trimmed)
}

function Get-LocalManifestVersion {
    $manifestPath = Join-Path $ExtDir 'manifest.json'
    if (-not (Test-Path -LiteralPath $manifestPath)) {
        return $null
    }
    try {
        $raw = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8
        $obj = $raw | ConvertFrom-Json
        return Parse-VersionStrict ([string]$obj.version)
    } catch {
        return $null
    }
}

function Copy-BundledConfig {
    if ([string]::IsNullOrWhiteSpace($SourceDir)) {
        return
    }
    $cleanSource = $SourceDir.TrimEnd('\', '/')
    $directConfig = Join-Path $cleanSource 'config.js'
    $targetConfig = Join-Path $ExtDir 'config.js'

    if (Test-Path -LiteralPath $directConfig -PathType Leaf) {
        [System.IO.Directory]::CreateDirectory($ExtDir) | Out-Null
        Copy-Item -LiteralPath $directConfig -Destination $targetConfig -Force
        Write-Log "Copied config.js from installer folder to $targetConfig."
        return
    }

    $repoConfig = Join-Path $cleanSource '..\..\extension\config.js'
    if ((Test-Path -LiteralPath $repoConfig -PathType Leaf) -and (-not (Test-Path -LiteralPath $targetConfig))) {
        [System.IO.Directory]::CreateDirectory($ExtDir) | Out-Null
        Copy-Item -LiteralPath $repoConfig -Destination $targetConfig -Force
        Write-Log "Copied config.js from repository extension folder to $targetConfig."
    }
}

function Write-HelperBatchFiles {
    $updateCmdPath = Join-Path $InstallRoot 'Update Now.cmd'
    $updateCmd = @(
        '@echo off',
        'setlocal',
        'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0update-iris-crm.ps1"',
        'echo.',
        'pause'
    ) -join "`r`n"
    [System.IO.File]::WriteAllText($updateCmdPath, "$updateCmd`r`n", [System.Text.Encoding]::ASCII)

    $uninstallCmdPath = Join-Path $InstallRoot 'Uninstall.cmd'
    $uninstallCmd = @(
        '@echo off',
        'setlocal',
        'cd /d "%TEMP%"',
        'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%LOCALAPPDATA%\IRIS-CRM\update-iris-crm.ps1" -Uninstall',
        'echo.',
        'pause'
    ) -join "`r`n"
    [System.IO.File]::WriteAllText($uninstallCmdPath, "$uninstallCmd`r`n", [System.Text.Encoding]::ASCII)

    # GUI-subsystem JScript launcher so PowerShell starts with SW_HIDE (0) and never flashes a console window.
    $silentJs = @(
        'var fso = new ActiveXObject("Scripting.FileSystemObject");',
        'var dir = fso.GetParentFolderName(WScript.ScriptFullName);',
        'var ps1 = fso.BuildPath(dir, "update-iris-crm.ps1");',
        'if (!fso.FileExists(ps1)) {',
        '  WScript.Quit(0);',
        '}',
        'var shell = new ActiveXObject("WScript.Shell");',
        'var psExe = shell.ExpandEnvironmentStrings("%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");',
        'var cmd = ''"'' + psExe + ''" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "'' + ps1 + ''" -Quiet'';',
        'var code = shell.Run(cmd, 0, true);',
        'WScript.Quit(code);'
    ) -join "`r`n"
    [System.IO.File]::WriteAllText($SilentLauncher, "$silentJs`r`n", [System.Text.Encoding]::ASCII)
}

function Test-SilentWScript {
    $wscriptExe = Join-Path $env:SystemRoot 'System32\wscript.exe'
    if (-not (Test-Path -LiteralPath $wscriptExe -PathType Leaf)) {
        return $false
    }
    $probe = Join-Path $InstallRoot '.wscript-probe.js'
    try {
        [System.IO.File]::WriteAllText($probe, "WScript.Quit(0);`r`n", [System.Text.Encoding]::ASCII)
        $proc = Start-Process -FilePath $wscriptExe -ArgumentList "//B //Nologo //E:JScript `"$probe`"" -PassThru -WindowStyle Hidden
        $null = $proc.Handle
        if (-not $proc.WaitForExit(10000)) {
            try { $proc.Kill() } catch { }
            return $false
        }
        return ($proc.ExitCode -eq 0)
    } catch {
        return $false
    } finally {
        Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue
    }
}

function Register-AutoUpdateSchedule {
    $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $psArgs = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$InstalledScript`" -Quiet"
    $wscriptExe = Join-Path $env:SystemRoot 'System32\wscript.exe'
    $useSilentWScript = Test-SilentWScript

    if ($useSilentWScript) {
        $taskExe = $wscriptExe
        $taskArgs = "//B //Nologo //E:JScript `"$SilentLauncher`""
    } else {
        $taskExe = $psExe
        $taskArgs = $psArgs
    }

    # Method 1: Windows Scheduled Task via PowerShell cmdlets (no admin rights required).
    try {
        $userId = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
        $action = New-ScheduledTaskAction -Execute $taskExe -Argument $taskArgs
        $triggerLogon = New-ScheduledTaskTrigger -AtLogOn -User $userId
        $triggerLogon.Delay = 'PT1M'

        if ($useSilentWScript) {
            $triggerHourly = New-ScheduledTaskTrigger -Once -At (Get-Date).AddHours(1) `
                -RepetitionInterval (New-TimeSpan -Hours 1) `
                -RepetitionDuration (New-TimeSpan -Days 3650)
            $triggers = @($triggerLogon, $triggerHourly)
            $scheduleLabel = 'ScheduledTask (silent, at logon + every hour)'
        } else {
            # If Windows Script Host is disabled, only run at sign-in so a console window never pops up during work.
            $triggers = @($triggerLogon)
            $scheduleLabel = 'ScheduledTask (at Windows sign-in only)'
        }

        $principal = New-ScheduledTaskPrincipal -UserId $userId -LogonType Interactive -RunLevel Limited
        $settings = New-ScheduledTaskSettingsSet `
            -AllowStartIfOnBatteries `
            -DontStopIfGoingOnBatteries `
            -StartWhenAvailable `
            -ExecutionTimeLimit (New-TimeSpan -Minutes 5) `
            -MultipleInstances IgnoreNew

        Register-ScheduledTask `
            -TaskName $TaskName `
            -Action $action `
            -Trigger $triggers `
            -Principal $principal `
            -Settings $settings `
            -Description 'Automatically checks GitHub Releases and updates the CRM -> IRIS browser extension.' `
            -Force | Out-Null

        Write-Log "Scheduled Task '$TaskName' registered ($scheduleLabel)."
        return $scheduleLabel
    } catch {
        Write-Log "Register-ScheduledTask unavailable ($($_.Exception.Message)); trying schtasks fallback."
    }

    # Method 2: schtasks.exe fallback.
    try {
        if ($useSilentWScript) {
            $tr = '\"' + $wscriptExe + '\" //B //Nologo //E:JScript \"' + $SilentLauncher + '\"'
            $out = & schtasks.exe /Create /TN $TaskName /SC HOURLY /MO 1 /TR $tr /F 2>&1
            $scheduleLabel = 'Schtasks (silent, every hour)'
        } else {
            $tr = '\"' + $psExe + '\" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File \"' + $InstalledScript + '\" -Quiet'
            $out = & schtasks.exe /Create /TN $TaskName /SC ONLOGON /TR $tr /F 2>&1
            $scheduleLabel = 'Schtasks (at Windows sign-in only)'
        }
        if ($LASTEXITCODE -eq 0) {
            Write-Log "Scheduled Task '$TaskName' registered via schtasks ($scheduleLabel)."
            return $scheduleLabel
        }
        Write-Log "schtasks fallback failed: $out"
    } catch {
        Write-Log "schtasks fallback failed ($($_.Exception.Message)); trying Startup shortcut fallback."
    }

    # Method 3: Startup folder shortcut fallback (runs at every Windows sign-in).
    $startupDir = [Environment]::GetFolderPath('Startup')
    $lnkPath = Join-Path $startupDir $StartupShortcutName
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut($lnkPath)
    $shortcut.TargetPath = $taskExe
    $shortcut.Arguments = $taskArgs
    $shortcut.WorkingDirectory = $InstallRoot
    $shortcut.WindowStyle = 7
    $shortcut.Description = 'Auto-update CRM -> IRIS browser extension on sign-in'
    $shortcut.Save()
    Write-Log "Startup shortcut created at $lnkPath (checks on every Windows sign-in)."
    return 'StartupShortcut (at Windows sign-in)'
}

function Remove-AutoUpdateSchedule {
    $removedAny = $false

    try {
        $existingTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        if ($existingTask) {
            Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
            Write-Log "Removed Scheduled Task '$TaskName'."
            $removedAny = $true
        }
    } catch {
        try {
            & schtasks.exe /Delete /TN $TaskName /F *> $null
            if ($LASTEXITCODE -eq 0) {
                Write-Log "Removed Scheduled Task '$TaskName'."
                $removedAny = $true
            }
        } catch {
            # Ignore if task does not exist.
        }
    }

    $startupDir = [Environment]::GetFolderPath('Startup')
    $lnkPath = Join-Path $startupDir $StartupShortcutName
    if (Test-Path -LiteralPath $lnkPath) {
        Remove-Item -LiteralPath $lnkPath -Force
        Write-Log "Removed Startup shortcut $lnkPath."
        $removedAny = $true
    }

    if (-not $removedAny) {
        Write-Log "No background update task or Startup shortcut was found."
    }
}

function Copy-FileWithRetry {
    param(
        [string]$Source,
        [string]$Destination,
        [int]$Attempts = 3
    )
    for ($i = 1; $i -le $Attempts; $i++) {
        try {
            [System.IO.File]::Copy($Source, $Destination, $true)
            return
        } catch {
            if ($i -eq $Attempts) {
                throw
            }
            Start-Sleep -Milliseconds (150 * $i)
        }
    }
}

function Sync-ExtensionDirectory {
    param(
        [string]$ExtractDir,
        [string]$TargetDir
    )

    [System.IO.Directory]::CreateDirectory($TargetDir) | Out-Null

    $extractPrefix = $ExtractDir.TrimEnd('\') + '\'
    $targetPrefix = $TargetDir.TrimEnd('\') + '\'
    $newRelPaths = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)

    $extractedFiles = Get-ChildItem -LiteralPath $ExtractDir -Recurse -File
    foreach ($file in $extractedFiles) {
        $rel = $file.FullName.Substring($extractPrefix.Length)
        if ($rel -ieq 'config.js') {
            continue
        }
        [void]$newRelPaths.Add($rel)
        if ($rel -ieq 'manifest.json') {
            continue
        }
        $dest = Join-Path $TargetDir $rel
        $destParent = [System.IO.Path]::GetDirectoryName($dest)
        if (-not (Test-Path -LiteralPath $destParent)) {
            [System.IO.Directory]::CreateDirectory($destParent) | Out-Null
        }
        Copy-FileWithRetry -Source $file.FullName -Destination $dest
    }

    # Remove stale files that were deleted in the new release, while preserving config.js and manifest.json.
    $existingFiles = Get-ChildItem -LiteralPath $TargetDir -Recurse -File
    foreach ($file in $existingFiles) {
        $rel = $file.FullName.Substring($targetPrefix.Length)
        if (($rel -ieq 'config.js') -or ($rel -ieq 'manifest.json')) {
            continue
        }
        if (-not $newRelPaths.Contains($rel)) {
            Remove-Item -LiteralPath $file.FullName -Force -ErrorAction SilentlyContinue
        }
    }

    # Prune empty stale directories deepest-first.
    $existingDirs = Get-ChildItem -LiteralPath $TargetDir -Recurse -Directory |
        Sort-Object { $_.FullName.Length } -Descending
    foreach ($dir in $existingDirs) {
        $children = @(Get-ChildItem -LiteralPath $dir.FullName -Force -ErrorAction SilentlyContinue)
        if ($children.Count -eq 0) {
            Remove-Item -LiteralPath $dir.FullName -Force -ErrorAction SilentlyContinue
        }
    }

    # Write manifest.json LAST so Chrome/Edge never reloads a half-copied update.
    $srcManifest = Join-Path $ExtractDir 'manifest.json'
    $dstManifest = Join-Path $TargetDir 'manifest.json'
    Copy-FileWithRetry -Source $srcManifest -Destination $dstManifest
}

function Invoke-ExtensionUpdate {
    $tmpRoot = Join-Path $InstallRoot 'tmp'
    $runTmp = Join-Path $tmpRoot ([Guid]::NewGuid().ToString('N'))
    [System.IO.Directory]::CreateDirectory($runTmp) | Out-Null

    try {
        $metaUrl = "$BaseDownloadUrl/version.json"
        $metaPath = Join-Path $runTmp 'version.json'

        try {
            Invoke-WebRequest -Uri $metaUrl -OutFile $metaPath -UseBasicParsing -TimeoutSec 20 -Headers $WebHeaders
        } catch {
            $statusCode = $null
            if ($_.Exception.Response -and $_.Exception.Response.StatusCode) {
                $statusCode = [int]$_.Exception.Response.StatusCode
            }
            if ($statusCode -eq 404) {
                throw "No GitHub Release with version.json found at $metaUrl yet."
            }
            throw "Could not check for updates at $metaUrl ($($_.Exception.Message))."
        }

        $meta = (Get-Content -LiteralPath $metaPath -Raw -Encoding UTF8) | ConvertFrom-Json
        $remoteVersion = Parse-VersionStrict ([string]$meta.version)
        if (-not $remoteVersion) {
            throw "Invalid version in remote version.json: '$($meta.version)'."
        }

        $expectedSha = ([string]$meta.sha256).Trim().ToLowerInvariant()
        if ($expectedSha -notmatch '^[0-9a-f]{64}$') {
            throw "Invalid sha256 in remote version.json."
        }

        $asset = [string]$meta.asset
        if ($asset -notmatch '^[A-Za-z0-9._-]+\.zip$') {
            throw "Invalid asset filename in remote version.json: '$asset'."
        }

        $localVersion = Get-LocalManifestVersion
        if ($localVersion -and (-not $Force) -and ($remoteVersion -le $localVersion)) {
            Write-Log "CRM -> IRIS is already up to date (v$localVersion)."
            return @{ Status = 'up-to-date'; Version = $localVersion.ToString() }
        }

        $fromLabel = if ($localVersion) { "v$localVersion" } else { 'fresh install' }
        Write-Log "Downloading CRM -> IRIS v$($meta.version) ($fromLabel)..."

        $zipUrl = "$BaseDownloadUrl/$asset"
        $zipPath = Join-Path $runTmp $asset
        Invoke-WebRequest -Uri $zipUrl -OutFile $zipPath -UseBasicParsing -TimeoutSec 60 -Headers $WebHeaders

        $actualSha = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actualSha -ne $expectedSha) {
            throw "SHA-256 checksum mismatch for $asset (expected $expectedSha, got $actualSha)."
        }

        $extractDir = Join-Path $runTmp 'extracted'
        [System.IO.Directory]::CreateDirectory($extractDir) | Out-Null

        Add-Type -AssemblyName System.IO.Compression.FileSystem
        [System.IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $extractDir)

        $extractedManifestPath = Join-Path $extractDir 'manifest.json'
        if (-not (Test-Path -LiteralPath $extractedManifestPath)) {
            throw "Downloaded archive is missing manifest.json."
        }
        $extractedManifest = (Get-Content -LiteralPath $extractedManifestPath -Raw -Encoding UTF8) | ConvertFrom-Json
        if ([string]$extractedManifest.version -ne [string]$meta.version) {
            throw "Archive manifest version ($($extractedManifest.version)) does not match version.json ($($meta.version))."
        }

        $extractedConfig = Join-Path $extractDir 'config.js'
        if (Test-Path -LiteralPath $extractedConfig) {
            Remove-Item -LiteralPath $extractedConfig -Force
        }

        Sync-ExtensionDirectory -ExtractDir $extractDir -TargetDir $ExtDir
        Write-Log "Updated CRM -> IRIS to v$($meta.version) in $ExtDir."
        return @{ Status = 'updated'; Version = [string]$meta.version }
    } finally {
        if (Test-Path -LiteralPath $runTmp) {
            Remove-Item -LiteralPath $runTmp -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

function Copy-PathToClipboard {
    param([string]$Text)
    try {
        Set-Clipboard -Value $Text -ErrorAction Stop
        return $true
    } catch {
        try {
            $Text | & clip.exe
            return ($LASTEXITCODE -eq 0)
        } catch {
            return $false
        }
    }
}

function Invoke-Install {
    [System.IO.Directory]::CreateDirectory($InstallRoot) | Out-Null
    [System.IO.Directory]::CreateDirectory($ExtDir) | Out-Null

    if ($PSCommandPath -and ($PSCommandPath -ine $InstalledScript)) {
        Copy-Item -LiteralPath $PSCommandPath -Destination $InstalledScript -Force
    }

    Write-HelperBatchFiles
    Copy-BundledConfig

    $result = Invoke-ExtensionUpdate
    $scheduleMode = Register-AutoUpdateSchedule
    $copied = Copy-PathToClipboard -Text $ExtDir

    Write-Host ''
    Write-Host '============================================================'
    Write-Host "  CRM -> IRIS v$($result.Version) is ready! Auto-updates enabled."
    Write-Host '============================================================'
    Write-Host ''
    if ($copied) {
        Write-Host 'Extension folder (already copied to your clipboard):'
    } else {
        Write-Host 'Extension folder:'
    }
    Write-Host "  $ExtDir"
    Write-Host ''
    Write-Host 'One-time browser setup (Chrome or Microsoft Edge):'
    Write-Host '  1. Open  chrome://extensions  (or  edge://extensions)'
    Write-Host '  2. Turn ON "Developer mode"'
    Write-Host '  3. Click "Load unpacked"'
    Write-Host '  4. Press Ctrl+V in the folder box -> Enter -> Select Folder'
    Write-Host '  5. Pin "CRM -> IRIS" on the browser toolbar'
    Write-Host ''
    Write-Host "Auto-update method: $scheduleMode"
    Write-Host 'Future updates download automatically in the background.'
    Write-Host 'Chrome/Edge picks them up on restart or via the Update button in the panel.'
    Write-Host ''
    Write-Host "Manual check or uninstall anytime in: $InstallRoot"
}

function Invoke-Uninstall {
    Remove-AutoUpdateSchedule
    Write-Host ''
    Write-Host 'Background auto-updates for CRM -> IRIS have been disabled.'
    if (Test-Path -LiteralPath $InstallRoot) {
        Write-Host ''
        $answer = Read-Host "Also delete $InstallRoot (including extension files and config.js)? [y/N]"
        if ($answer -match '^(y|yes)$') {
            Set-Location -LiteralPath $env:TEMP
            Remove-Item -LiteralPath $InstallRoot -Recurse -Force
            Write-Host "Deleted $InstallRoot."
            Write-Host 'Remember to remove "CRM -> IRIS" from chrome://extensions or edge://extensions.'
        } else {
            Write-Host "Kept files in $InstallRoot."
        }
    }
}

$mutex = New-Object System.Threading.Mutex($false, 'Local\IRIS-CRM-Extension-Updater')
$hasLock = $false
try {
    try {
        $hasLock = $mutex.WaitOne(0)
    } catch [System.Threading.AbandonedMutexException] {
        $hasLock = $true
    }

    if (-not $hasLock) {
        Write-Log 'Another IRIS-CRM updater instance is already running; skipping.'
        exit 0
    }

    if ($Uninstall) {
        Invoke-Uninstall
    } elseif ($Install) {
        Invoke-Install
    } else {
        Invoke-ExtensionUpdate | Out-Null
    }
} catch {
    Write-Log "ERROR: $($_.Exception.Message)"
    if (-not $Quiet) {
        exit 1
    }
} finally {
    if ($hasLock) {
        $mutex.ReleaseMutex()
    }
    $mutex.Dispose()
}
