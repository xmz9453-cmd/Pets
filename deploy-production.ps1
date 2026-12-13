[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[0-9a-fA-F]{40}$')]
    [string]$ExpectedCommit,
    [switch]$WebControl,
    [ValidatePattern('^[A-Za-z0-9._-]{1,64}@[A-Za-z0-9.-]{1,253}$')]
    [string]$SshTarget = 'zhe@175.183.34.91',
    [ValidateRange(1, 65535)]
    [int]$SshPort = 22,
    [ValidateNotNullOrEmpty()]
    [string]$SshKeyPath = (Join-Path $HOME '.ssh\pets3_production'),
    [ValidatePattern('^/[A-Za-z0-9._/-]+$')]
    [string]$ProductionRoot = '/home/zhe/pets',
    [ValidatePattern('^/[A-Za-z0-9._/-]+$')]
    [string]$StateFile = '/home/zhe/pets-deploy-state/deployment.state',
    [ValidatePattern('^/[A-Za-z0-9._/-]+$')]
    [string]$BackupDirectory = '/home/zhe/pets-backups',
    [ValidatePattern('^https?://[A-Za-z0-9.-]+(?::\d{1,5})?/?$')]
    [string]$SiteUrl = 'http://175.183.34.91/',
    [ValidateRange(1, 65535)]
    [int]$PublicPort = 80,
    [ValidateRange(1, 65535)]
    [int]$BackendPort = 3001,
    [ValidateRange(1, 65535)]
    [int]$FrontendPort = 3000,
    [ValidatePattern('^https?://[A-Za-z0-9.-]+(?::\d{1,5})?(,https?://[A-Za-z0-9.-]+(?::\d{1,5})?)*$')]
    [string]$AllowedOrigins = 'http://175.183.34.91',
    [ValidatePattern('^[A-Za-z0-9.-]{1,253}$')]
    [string]$HostKeyAlias = '175.183.34.91',
    [ValidateNotNullOrEmpty()]
    [string]$KnownHostsFile = (Join-Path $HOME '.ssh\known_hosts')
)

$ErrorActionPreference = 'Stop'

$script:RepositoryRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$script:SshPath = Join-Path $env:WINDIR 'System32\OpenSSH\ssh.exe'
$script:SshKey = $SshKeyPath
$script:SshTarget = $SshTarget
$script:SshPort = $SshPort
$script:ProductionRoot = $ProductionRoot
$script:StateFile = $StateFile
$script:StateDirectory = $StateFile.Substring(0, $StateFile.LastIndexOf('/'))
$script:BackupDirectory = $BackupDirectory
$script:SiteUrl = $SiteUrl.TrimEnd('/')
$script:PublicPort = $PublicPort
$script:BackendPort = $BackendPort
$script:FrontendPort = $FrontendPort
$script:AllowedOrigins = $AllowedOrigins
$script:HostKeyAlias = $HostKeyAlias
$script:KnownHostsFile = $KnownHostsFile
$script:ExpectedRemoteUrl = 'https://github.com/xmz9453-cmd/Pets.git'
$script:WebRemoteMutationStarted = $false
$script:DeploymentPhase = 'preflight'
$script:DeploymentFinalState = $null

function Write-DeploymentMessage {
    param([AllowEmptyString()][string]$Message)
    [Console]::Out.WriteLine($Message)
}

function Read-DeploymentAuthorization {
    param(
        [Parameter(Mandatory = $true)][string]$Kind,
        [Parameter(Mandatory = $true)][string]$Message,
        [Parameter(Mandatory = $true)][string]$ExpectedValue,
        [string]$PromptCommit = $ExpectedCommit
    )

    if (-not $WebControl) {
        return Read-Host $Message
    }

    $authorizationEvent = [pscustomobject]@{
        type = $Kind
        message = $Message
        expectedCommit = $PromptCommit.ToLowerInvariant()
    } | ConvertTo-Json -Compress
    [Console]::Out.WriteLine("OPS_PROMPT:$authorizationEvent")
    [Console]::Out.Flush()
    $response = [Console]::In.ReadLine()
    if ($null -eq $response) {
        throw 'Web management confirmation input was closed.'
    }
    if ($response -cne $ExpectedValue) {
        throw 'The web management confirmation did not match the required value.'
    }
    return $response
}

function Write-DeploymentResultEvent {
    param(
        [Parameter(Mandatory = $true)][string]$Type,
        [bool]$RemoteMutationStarted = $false
    )
    if (-not $WebControl) { return }
    $resultEvent = [pscustomobject]@{
        type = $Type
        status = if ($Type -eq 'deployment-complete') { 'SUCCESS' } else { $null }
        commit = $ExpectedCommit.ToLowerInvariant()
        deploymentState = if ($Type -eq 'deployment-complete' -and $script:DeploymentFinalState) {
            [pscustomobject]@{
                status = $script:DeploymentFinalState['status']
                commit = $script:DeploymentFinalState['commit']
                verification = $script:DeploymentFinalState['verification']
                timestamp = $script:DeploymentFinalState['timestamp']
                verifiedAt = $script:DeploymentFinalState['verified_at']
            }
        } else { $null }
        remoteMutationStarted = $RemoteMutationStarted
        phase = $script:DeploymentPhase
    } | ConvertTo-Json -Compress
    [Console]::Out.WriteLine("OPS_RESULT:$resultEvent")
    [Console]::Out.Flush()
}

function Invoke-Git {
    param([Parameter(Mandatory = $true)][string[]]$Arguments)

    $output = & git.exe -C $script:RepositoryRoot @Arguments 2>&1
    $exitCode = $LASTEXITCODE
    if ($exitCode -ne 0) {
        $detail = ($output | ForEach-Object { "$_" }) -join "`n"
        throw "Git command failed with exit code ${exitCode}: git $($Arguments -join ' ')`n$detail"
    }

    return (($output | ForEach-Object { "$_" }) -join "`n").Trim()
}

function Get-GitHubMasterSha {
    $output = Invoke-Git -Arguments @('ls-remote', '--exit-code', 'origin', 'refs/heads/master')
    $lines = @($output -split "`n" | Where-Object { $_.Trim().Length -gt 0 })
    if ($lines.Count -ne 1 -or $lines[0] -notmatch '^([0-9a-fA-F]{40})\s+refs/heads/master$') {
        throw 'Could not uniquely determine GitHub origin/master SHA.'
    }

    return $Matches[1].ToLowerInvariant()
}

function ConvertTo-WindowsProcessArgument {
    param([Parameter(Mandatory = $true)][AllowEmptyString()][string]$Value)

    if ($Value.Length -gt 0 -and $Value -notmatch '[\s"]') {
        return $Value
    }

    $builder = New-Object System.Text.StringBuilder
    [void]$builder.Append('"')
    $slashes = 0
    foreach ($character in $Value.ToCharArray()) {
        if ($character -eq [char]92) {
            $slashes++
            continue
        }
        if ($character -eq '"') {
            [void]$builder.Append(('\' * (2 * $slashes + 1)))
            [void]$builder.Append('"')
            $slashes = 0
            continue
        }
        if ($slashes -gt 0) {
            [void]$builder.Append(('\' * $slashes))
            $slashes = 0
        }
        [void]$builder.Append($character)
    }
    if ($slashes -gt 0) {
        [void]$builder.Append(('\' * (2 * $slashes)))
    }
    [void]$builder.Append('"')
    return $builder.ToString()
}

function Invoke-ReadOnlySsh {
    param(
        [Parameter(Mandatory = $true)][string]$RemoteCommand,
        [ValidateRange(1, 300)][int]$TimeoutSeconds = 45
    )

    $arguments = @(
        '-T', '-i', $script:SshKey,
        '-p', [string]$script:SshPort,
        '-o', 'IdentitiesOnly=yes',
        '-o', 'StrictHostKeyChecking=yes',
        '-o', "HostKeyAlias=$script:HostKeyAlias",
        '-o', "UserKnownHostsFile=`"$script:KnownHostsFile`"",
        '-o', 'BatchMode=yes',
        '-o', 'ConnectTimeout=15',
        '-o', 'ConnectionAttempts=1',
        '-o', 'ServerAliveInterval=10',
        '-o', 'ServerAliveCountMax=2',
        $script:SshTarget, $RemoteCommand
    )
    $startInfo = New-Object System.Diagnostics.ProcessStartInfo
    $startInfo.FileName = $script:SshPath
    $startInfo.Arguments = (($arguments | ForEach-Object {
        ConvertTo-WindowsProcessArgument -Value ([string]$_)
    }) -join ' ')
    $startInfo.WorkingDirectory = $script:RepositoryRoot
    $startInfo.UseShellExecute = $false
    $startInfo.CreateNoWindow = $true
    $startInfo.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
    $startInfo.RedirectStandardOutput = $true
    $startInfo.RedirectStandardError = $true
    $process = New-Object System.Diagnostics.Process
    $processStarted = $false
    $process.StartInfo = $startInfo
    try {
        if (-not $process.Start()) {
        $processStarted = $true
            throw 'Could not start the read-only SSH preflight process.'
        }
        $stdoutTask = $process.StandardOutput.ReadToEndAsync()
        $stderrTask = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
            try {
                $process.Kill()
                if (-not $process.WaitForExit(5000)) {
                    throw 'Read-only SSH preflight timed out and the local SSH process could not be stopped.'
                }
            } catch {
                throw 'Read-only SSH preflight timed out and the local SSH process could not be stopped.'
            }
            throw "Read-only SSH preflight timed out after $TimeoutSeconds seconds; deployment was not started."
        }
        if (-not $stdoutTask.Wait(3000) -or -not $stderrTask.Wait(3000)) {
            throw 'Read-only SSH preflight ended but its output could not be collected.'
        }
        if ($process.ExitCode -ne 0) {
            throw "Read-only SSH command failed with exit code $($process.ExitCode)."
        }
        return @($stdoutTask.Result -split "`r?`n" | Where-Object { $_.Length -gt 0 })
    } finally {
        if (-not $processStarted -or $process.HasExited) {
            $process.Dispose()
        }
    }
}

function Test-ProductionSshAuthentication {
    $output = & $script:SshPath -T -i $script:SshKey `
        -p $script:SshPort `
        -o IdentitiesOnly=yes `
        -o StrictHostKeyChecking=yes `
        -o "HostKeyAlias=$script:HostKeyAlias" `
        -o "UserKnownHostsFile=`"$script:KnownHostsFile`"" `
        -o BatchMode=yes `
        -o ConnectTimeout=15 `
        -o ServerAliveInterval=15 `
        -o ServerAliveCountMax=2 `
        $script:SshTarget ':' 2>&1
    $exitCode = $LASTEXITCODE
    if ($exitCode -ne 0) {
        $diagnostic = ($output | ForEach-Object { "$_" }) -join "`n"
        if ($diagnostic -match '(?im)Permission denied \(publickey(?:,password)?\)') {
            throw "SSH 伺服器拒絕了管理中心設定的部署金鑰；正式部署尚未開始。請管理者核對對應公鑰是否已授權給 $($script:SshTarget.Split('@')[0]) 帳號，或改用已授權的正確私鑰。"
        }
        throw "Production SSH key authentication preflight failed with exit code $exitCode; deployment was not authorized or started."
    }
}

function Test-ProductionDeploymentTarget {
    param([Parameter(Mandatory = $true)][string]$ExpectedSha)

    if ($ExpectedSha -cnotmatch '^[0-9a-f]{40}$') {
        throw 'Expected deployment SHA is invalid; deployment was not started.'
    }

    $quotedProductionRoot = "'" + $script:ProductionRoot + "'"
    $quotedRemoteUrl = "'" + $script:ExpectedRemoteUrl + "'"
    $quotedDeployScript = "'" + $script:ProductionRoot + "/deploy/deploy.sh'"
    $remoteCommand = 'cd ' + $quotedProductionRoot + ' || exit 1; remote_url=$(git remote get-url origin) || exit 1; if [ "$remote_url" != ' + $quotedRemoteUrl + ' ]; then echo ''Production origin URL mismatch; refusing deployment.'' >&2; exit 41; fi; if [ ! -f ' + $quotedDeployScript + ' ] || [ -L ' + $quotedDeployScript + ' ]; then echo ''Production deploy.sh is missing or unsafe; refusing deployment.'' >&2; exit 44; fi; printf ''%s\n'' ''PETS_DEPLOY_PREFLIGHT_READY'''
    $outputLines = Invoke-ReadOnlySsh -RemoteCommand $remoteCommand
    $readyMarkers = @($outputLines | Where-Object { $_ -ceq 'PETS_DEPLOY_PREFLIGHT_READY' })
    if ($readyMarkers.Count -ne 1) {
        throw 'Production target preflight did not return the required readiness marker; deployment was not started.'
    }
}
function Get-ProductionState {
    $remoteCommand = "if [ -L '$script:StateFile' ]; then echo 'Production deployment state is a symbolic link.' >&2; exit 45; elif [ -f '$script:StateFile' ]; then cat -- '$script:StateFile'; elif [ ! -e '$script:StateFile' ]; then printf '%s\n' PETS_DEPLOY_STATE_NONE; else echo 'Production deployment state is not a regular file.' >&2; exit 46; fi"
    $lines = @(Invoke-ReadOnlySsh -RemoteCommand $remoteCommand)
    if ($lines.Count -eq 1 -and $lines[0] -ceq 'PETS_DEPLOY_STATE_NONE') {
        return $null
    }
    $state = @{}
    $allowedFields = @('status', 'commit', 'previous_commit', 'timestamp', 'backup', 'verification', 'log_file', 'verified_at')

    foreach ($line in $lines) {
        if ($line -cnotmatch '^([a-z_]+)=(.*)$') {
            throw 'Production returned an invalid deployment state record.'
        }
        $field = $Matches[1]
        $value = $Matches[2]
        if ($field -cnotin $allowedFields) {
            throw "Production returned unknown state field '$field'."
        }
        if ($state.ContainsKey($field)) {
            throw "Production returned duplicate state field '$field'."
        }
        if ([string]::IsNullOrEmpty($value)) {
            throw "Production returned an empty value for '$field'."
        }
        $state[$field] = $value
    }

    foreach ($field in @('status', 'commit', 'previous_commit', 'timestamp', 'backup', 'verification', 'log_file')) {
        if (-not $state.ContainsKey($field)) {
            throw "Production deployment state is missing '$field'."
        }
    }

    if ($state['status'] -cnotin @('RUNNING', 'FAILED', 'DEPLOYED', 'SUCCESS')) {
        throw 'Production returned an invalid status value.'
    }
    if ($state['commit'] -cnotmatch '^(pending|NONE|[0-9a-fA-F]{40})$') {
        throw 'Production returned an invalid commit value.'
    }
    if ($state['previous_commit'] -cnotmatch '^(NONE|[0-9a-fA-F]{40})$') {
        throw 'Production returned an invalid previous_commit value.'
    }
    if ($state['timestamp'] -cnotmatch '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\+08:00$') {
        throw 'Production returned an invalid timestamp value.'
    }
    if ($state['backup'] -cnotmatch '^(pending|NONE|.+/pets_backup_[0-9]{8}_[0-9]{6}\.tar\.gz)$') {
        throw 'Production returned an invalid backup value.'
    }
    if ($state['verification'] -cnotmatch '^(pending|failed|PASS)$') {
        throw 'Production returned an invalid verification value.'
    }
    if ($state['log_file'] -cnotmatch '^.+/logs/deploy-[0-9]{8}-[0-9]{6}\.log$') {
        throw 'Production returned an invalid log_file value.'
    }
    if ($state['status'] -ceq 'SUCCESS') {
        if (-not $state.ContainsKey('verified_at') -or
            $state['verified_at'] -cnotmatch '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\+08:00$') {
            throw 'Production SUCCESS state is missing a valid verified_at value.'
        }
    }
    elseif ($state.ContainsKey('verified_at')) {
        throw 'Production returned verified_at for a state that is not SUCCESS.'
    }

    $hasCommitSha = $state['commit'] -cmatch '^[0-9a-fA-F]{40}$'
    $hasBackupFile = $state['backup'] -cmatch '^.+/pets_backup_[0-9]{8}_[0-9]{6}\.tar\.gz$'
    $validCombination = switch ($state['status']) {
        'RUNNING' { $state['verification'] -ceq 'pending' -and ($state['commit'] -ceq 'pending' -or $hasCommitSha) -and ($state['backup'] -ceq 'pending' -or $hasBackupFile) }
        'FAILED' { $state['verification'] -ceq 'failed' -and ($state['commit'] -ceq 'NONE' -or $hasCommitSha) -and ($state['backup'] -ceq 'NONE' -or $state['backup'] -ceq 'pending' -or $hasBackupFile) }
        'DEPLOYED' { $state['verification'] -ceq 'pending' -and $hasCommitSha -and $hasBackupFile }
        'SUCCESS' { $state['verification'] -ceq 'PASS' -and $hasCommitSha -and $hasBackupFile }
    }
    if (-not $validCombination) {
        throw 'Production returned an invalid combination of deployment state values.'
    }

    return $state
}

function Assert-ProductionState {
    param(
        [Parameter(Mandatory = $true)][hashtable]$State,
        [Parameter(Mandatory = $true)][string]$ExpectedStatus,
        [Parameter(Mandatory = $true)][string]$ExpectedVerification,
        [Parameter(Mandatory = $true)][string]$ExpectedSha
    )

    if ($State['status'] -cne $ExpectedStatus -or
        $State['verification'] -cne $ExpectedVerification -or
        $State['commit'].ToLowerInvariant() -cne $ExpectedSha) {
        throw "Production state did not match $ExpectedStatus/$ExpectedVerification for commit $ExpectedSha."
    }
}

try {
    $ExpectedCommit = $ExpectedCommit.ToLowerInvariant()
    if ($WebControl) {
        $utf8 = New-Object System.Text.UTF8Encoding($false)
        [Console]::InputEncoding = $utf8
        [Console]::OutputEncoding = $utf8
    }

    if (-not (Test-Path -LiteralPath $script:SshPath -PathType Leaf)) {
        throw "Windows OpenSSH was not found at '$script:SshPath'."
    }
    if (-not (Test-Path -LiteralPath $script:SshKey -PathType Leaf)) {
        throw "Production SSH key was not found at '$script:SshKey'."
    }
    if ($script:BackendPort -eq $script:FrontendPort) {
        throw 'Backend and Frontend ports must be different.'
    }

    $branch = Invoke-Git -Arguments @('branch', '--show-current')
    if ($branch -cne 'master') {
        throw "Expected branch 'master'; current branch is '$branch'."
    }

    $workingTree = Invoke-Git -Arguments @('status', '--porcelain=v1', '--untracked-files=all')
    if ($workingTree.Length -gt 0) {
        throw 'Working tree is not clean; commit or otherwise resolve all changes before deployment.'
    }

    $headSha = (Invoke-Git -Arguments @('rev-parse', 'HEAD')).ToLowerInvariant()
    if ($headSha -cne $ExpectedCommit) {
        throw "Expected commit does not match local HEAD. Expected $ExpectedCommit; found $headSha."
    }

    $fetchUrlOutput = Invoke-Git -Arguments @('remote', 'get-url', '--all', 'origin')
    $pushUrlOutput = Invoke-Git -Arguments @('remote', 'get-url', '--push', '--all', 'origin')
    $fetchUrls = @($fetchUrlOutput -split "`n")
    $pushUrls = @($pushUrlOutput -split "`n")
    if ($fetchUrls.Count -ne 1 -or $fetchUrls[0] -cne $script:ExpectedRemoteUrl -or
        $pushUrls.Count -ne 1 -or $pushUrls[0] -cne $script:ExpectedRemoteUrl) {
        throw "Git origin fetch and push URLs must both be '$script:ExpectedRemoteUrl'."
    }

    $remoteSha = Get-GitHubMasterSha
    if ($remoteSha -cne $ExpectedCommit) {
        $null = & git.exe -C $script:RepositoryRoot merge-base --is-ancestor $remoteSha $ExpectedCommit 2>&1
        $ancestorExitCode = $LASTEXITCODE
        if ($ancestorExitCode -ne 0) {
            throw "GitHub master ($remoteSha) is not an ancestor of expected commit ($ExpectedCommit); refusing deployment."
        }

        Write-DeploymentMessage "GitHub master is behind the requested deployment commit."
        $pushAuthorization = Read-DeploymentAuthorization -Kind 'push-authorization' `
            -Message "To authorize pushing exactly $ExpectedCommit to origin/master, type that full SHA" `
            -ExpectedValue $ExpectedCommit
        if ($pushAuthorization -cne $ExpectedCommit) {
            throw 'Push was not explicitly authorized; deployment stopped.'
        }

        if ((Get-GitHubMasterSha) -cne $remoteSha) {
            throw 'GitHub master changed during the pre-push checks; deployment stopped.'
        }

        $script:DeploymentPhase = 'github-push'
        $script:WebRemoteMutationStarted = $true
        [void](Invoke-Git -Arguments @('push', 'origin', "${ExpectedCommit}:refs/heads/master"))
        $remoteSha = Get-GitHubMasterSha
        if ($remoteSha -cne $ExpectedCommit) {
            throw "GitHub master did not resolve to the requested commit after push; found $remoteSha."
        }
    }

    $script:DeploymentPhase = 'pre-deploy-check'
    $preDeploySha = Get-GitHubMasterSha
    if ($preDeploySha -cne $ExpectedCommit) {
        throw 'GitHub master changed before deployment; deployment stopped.'
    }

    Write-DeploymentMessage 'Checking Production SSH key authentication before the final deployment confirmation.'
    Test-ProductionSshAuthentication
    Write-DeploymentMessage 'Production SSH key authentication succeeded.'

    Write-DeploymentMessage 'Checking Production deployment target before the final deployment confirmation.'
    Test-ProductionDeploymentTarget -ExpectedSha $ExpectedCommit
    Write-DeploymentMessage 'Production deployment target is ready.'

    $existingState = Get-ProductionState
    $recoverUnverified = $false
    if ($null -ne $existingState) {
        if ($existingState['status'] -ceq 'DEPLOYED' -and $existingState['verification'] -ceq 'pending') {
            $recoveryAuthorization = Read-DeploymentAuthorization -Kind 'unverified-recovery' `
                -Message "Production records commit $($existingState['commit']) as DEPLOYED with verification pending. Confirm the previous Browser Acceptance was not passed and authorize archiving that state before deploying $ExpectedCommit. Type RECOVER $($existingState['commit']) to continue." `
                -ExpectedValue "RECOVER $($existingState['commit'])" `
                -PromptCommit $existingState['commit']
            if ($recoveryAuthorization -cne "RECOVER $($existingState['commit'])") {
                throw 'Recovery of an unverified Production deployment was not explicitly authorized.'
            }
            $recoverUnverified = $true
        } elseif ($existingState['status'] -cne 'SUCCESS' -or $existingState['verification'] -cne 'PASS') {
            throw "Production state is $($existingState['status'])/$($existingState['verification']); manual investigation is required before deployment."
        }
    }

    Write-Warning 'This confirmation does not technically lock GitHub master. Do not allow master updates or another deployment to this Production environment until deployment reaches DEPLOYED.'
    $deployAuthorization = Read-DeploymentAuthorization -Kind 'deploy-freeze' `
        -Message "Confirm all three conditions: no GitHub master updates, no concurrent Production deployment, and GitHub master equals $ExpectedCommit. Type DEPLOY $ExpectedCommit FREEZE" `
        -ExpectedValue "DEPLOY $ExpectedCommit FREEZE"
    if ($deployAuthorization -cne "DEPLOY $ExpectedCommit FREEZE") {
        throw 'Production deployment was not explicitly authorized.'
    }

    $recoveryArgument = if ($recoverUnverified) { " --recover-unverified $($existingState['commit'])" } else { '' }
    $bootstrapScript = @'
set -euo pipefail
cd '__PRODUCTION_ROOT__'
remote_url=$(git remote get-url origin)
if [ "$remote_url" != '__EXPECTED_REMOTE_URL__' ]; then
  echo 'Production origin URL mismatch; refusing deployment.' >&2
  exit 41
fi
git fetch --no-tags origin refs/heads/master
fetched_master_sha=$(git rev-parse --verify 'FETCH_HEAD^{commit}')
if [ "$fetched_master_sha" != '__EXPECTED_SHA__' ]; then
  echo 'GitHub master changed or does not match the authorized deployment commit; refusing deployment.' >&2
  exit 42
fi
tmp_dir=$(mktemp -d /tmp/pets-deploy-bootstrap.XXXXXX)
trap 'rm -rf -- "$tmp_dir"' EXIT
git archive '__EXPECTED_SHA__' deploy | tar -x -C "$tmp_dir"
exec 9>'__STATE_DIRECTORY__/deployment.lock'
if ! flock -n 9; then
  echo 'Another Production deployment process holds the lock.' >&2
  exit 43
fi
export PETS_DEPLOY_ROOT='__PRODUCTION_ROOT__'
export BACKUP_DIR='__BACKUP_DIRECTORY__'
export STATE_DIR='__STATE_DIRECTORY__'
export PETS_DEPLOY_PUBLIC_PORT='__PUBLIC_PORT__'
export PETS_DEPLOY_BACKEND_PORT='__BACKEND_PORT__'
export PETS_DEPLOY_FRONTEND_PORT='__FRONTEND_PORT__'
export PETS_DEPLOY_ALLOWED_ORIGINS='__ALLOWED_ORIGINS__'
export PETS_DEPLOY_LOCK_HELD=1
if bash "$tmp_dir/deploy/deploy.sh" '__EXPECTED_SHA__'__RECOVERY_ARGUMENT__; then
  deploy_exit_code=0
else
  deploy_exit_code=$?
fi
exit "$deploy_exit_code"
'@
    $bootstrapScript = $bootstrapScript.Replace('__PRODUCTION_ROOT__', $script:ProductionRoot)
    $bootstrapScript = $bootstrapScript.Replace('__STATE_DIRECTORY__', $script:StateDirectory)
    $bootstrapScript = $bootstrapScript.Replace('__BACKUP_DIRECTORY__', $script:BackupDirectory)
    $bootstrapScript = $bootstrapScript.Replace('__PUBLIC_PORT__', [string]$script:PublicPort)
    $bootstrapScript = $bootstrapScript.Replace('__BACKEND_PORT__', [string]$script:BackendPort)
    $bootstrapScript = $bootstrapScript.Replace('__FRONTEND_PORT__', [string]$script:FrontendPort)
    $bootstrapScript = $bootstrapScript.Replace('__ALLOWED_ORIGINS__', $script:AllowedOrigins)
    $bootstrapScript = $bootstrapScript.Replace('__EXPECTED_REMOTE_URL__', $script:ExpectedRemoteUrl)
    $bootstrapScript = $bootstrapScript.Replace('__EXPECTED_SHA__', $ExpectedCommit)
    $bootstrapScript = $bootstrapScript.Replace('__RECOVERY_ARGUMENT__', $recoveryArgument)
    $bootstrapBase64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($bootstrapScript))
    $deployCommand = "printf '%s' '$bootstrapBase64' | base64 -d | bash -s"

    Write-DeploymentMessage "Starting Production deployment for $ExpectedCommit."
    $script:DeploymentPhase = 'production-deploy'
    $script:WebRemoteMutationStarted = $true
    & $script:SshPath -T -i $script:SshKey `
        -p $script:SshPort `
        -o IdentitiesOnly=yes `
        -o StrictHostKeyChecking=yes `
        -o "HostKeyAlias=$script:HostKeyAlias" `
        -o "UserKnownHostsFile=`"$script:KnownHostsFile`"" `
        -o BatchMode=yes `
        -o ConnectTimeout=15 `
        -o ServerAliveInterval=15 `
        -o ServerAliveCountMax=2 `
        $script:SshTarget $deployCommand
    $deployExitCode = $LASTEXITCODE
    if ($deployExitCode -ne 0) {
        throw "Production deploy.sh failed with SSH exit code $deployExitCode; Browser Acceptance was not started."
    }

    $deployedState = Get-ProductionState
    Assert-ProductionState -State $deployedState -ExpectedStatus 'DEPLOYED' -ExpectedVerification 'pending' -ExpectedSha $ExpectedCommit

    Write-DeploymentMessage ''
    Write-DeploymentMessage 'Deployment completed its technical checks. The management center will check website availability at:'
    Write-DeploymentMessage $script:SiteUrl
    $acceptance = Read-DeploymentAuthorization -Kind 'browser-acceptance' `
        -Message "After the automated website availability check passes at $script:SiteUrl, continue" `
        -ExpectedValue 'PASS'
    if ($acceptance -cne 'PASS') {
        throw 'Automated website availability was not confirmed; remote confirmation was not called.'
    }

    if ($WebControl) {
        $script:DeploymentPhase = 'production-confirmation'
        $remoteConfirmation = Read-DeploymentAuthorization -Kind 'remote-confirmation' `
            -Message 'Type CONFIRM to certify Production Verification PASS' `
            -ExpectedValue 'CONFIRM'
        if ($remoteConfirmation -cne 'CONFIRM') {
            throw 'Production confirmation was not explicitly authorized.'
        }
        $confirmCommand = "cd '$script:ProductionRoot' && printf '%s\n' CONFIRM | STATE_DIR='$script:StateDirectory' exec bash '$script:ProductionRoot/deploy/confirm.sh'"
        & $script:SshPath -T -i $script:SshKey `
            -p $script:SshPort `
            -o IdentitiesOnly=yes `
            -o StrictHostKeyChecking=yes `
            -o "HostKeyAlias=$script:HostKeyAlias" `
            -o "UserKnownHostsFile=`"$script:KnownHostsFile`"" `
            -o BatchMode=yes `
            -o ConnectTimeout=15 `
            -o ServerAliveInterval=15 `
            -o ServerAliveCountMax=2 `
            $script:SshTarget $confirmCommand
    } else {
        $script:DeploymentPhase = 'production-confirmation'
        $confirmCommand = "cd '$script:ProductionRoot' && STATE_DIR='$script:StateDirectory' exec bash '$script:ProductionRoot/deploy/confirm.sh'"
        Write-DeploymentMessage "Starting the existing Production confirmation script. It will request the separate remote input 'CONFIRM'."
        & $script:SshPath -tt -i $script:SshKey `
            -p $script:SshPort `
            -o IdentitiesOnly=yes `
            -o StrictHostKeyChecking=yes `
            -o "HostKeyAlias=$script:HostKeyAlias" `
            -o "UserKnownHostsFile=`"$script:KnownHostsFile`"" `
            -o BatchMode=yes `
            -o ConnectTimeout=15 `
            -o ServerAliveInterval=15 `
            -o ServerAliveCountMax=2 `
            $script:SshTarget $confirmCommand
    }
    $confirmExitCode = $LASTEXITCODE
    if ($confirmExitCode -ne 0) {
        throw "Production confirm.sh failed with SSH exit code $confirmExitCode."
    }

    $finalState = Get-ProductionState
    Assert-ProductionState -State $finalState -ExpectedStatus 'SUCCESS' -ExpectedVerification 'PASS' -ExpectedSha $ExpectedCommit
    $script:DeploymentFinalState = $finalState

    Write-DeploymentMessage "Production deployment verified: commit $ExpectedCommit, status SUCCESS, verification PASS."
    Write-DeploymentResultEvent -Type 'deployment-complete' -RemoteMutationStarted $script:WebRemoteMutationStarted
}
catch {
    Write-DeploymentResultEvent -Type 'deployment-stopped' -RemoteMutationStarted $script:WebRemoteMutationStarted
    [Console]::Error.WriteLine("Production deployment stopped: $($_.Exception.Message)")
    exit 1
}
