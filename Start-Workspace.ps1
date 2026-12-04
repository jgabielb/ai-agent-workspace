$ErrorActionPreference = 'Stop'
Push-Location -LiteralPath $PSScriptRoot
try {
    $workspacePort = 4317
    if ($env:AGENT_WORKSPACE_PORT) {
        if (-not [int]::TryParse($env:AGENT_WORKSPACE_PORT, [ref]$workspacePort) -or $workspacePort -lt 1 -or $workspacePort -gt 65535) {
            throw 'AGENT_WORKSPACE_PORT must be an integer between 1 and 65535.'
        }
    }
    $workspaceAddress = "http://127.0.0.1:$workspacePort"
    $workspaceDataDir = Join-Path $PSScriptRoot '.data'
    if ($env:AGENT_WORKSPACE_DATA_DIR) {
        $workspaceDataDir = [System.IO.Path]::GetFullPath($env:AGENT_WORKSPACE_DATA_DIR)
    }
    $workspaceOwnerPath = Join-Path $workspaceDataDir 'owner.lock'
    if (Test-Path -LiteralPath $workspaceOwnerPath) {
        $workspaceOwner = Get-Content -LiteralPath $workspaceOwnerPath -Raw | ConvertFrom-Json
        $workspaceOwnerPid = 0
        if (-not [int]::TryParse([string]$workspaceOwner.pid, [ref]$workspaceOwnerPid) -or $workspaceOwnerPid -le 0) {
            throw "The workspace owner file has an invalid process ID: $workspaceOwnerPath"
        }
        if (Get-Process -Id $workspaceOwnerPid -ErrorAction SilentlyContinue) {
            $workspaceHealth = $null
            try {
                $workspaceHealth = Invoke-RestMethod -Uri "$workspaceAddress/api/local/health" -TimeoutSec 5
            }
            catch { }
            if ($workspaceHealth.ok -eq $true -and $workspaceHealth.mode -eq 'local' -and $workspaceHealth.storage -eq 'PGlite' -and $workspaceHealth.authentication -eq 'loopback-local-owner') {
                Write-Host "Agent Workspace is already running in process $workspaceOwnerPid."
                Write-Host "Open $workspaceAddress"
                return
            }
            throw "Process $workspaceOwnerPid owns this workspace, but its health check at $workspaceAddress did not succeed. A second server was not started. Check the existing server and AGENT_WORKSPACE_PORT."
        }
    }
    if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'node_modules'))) {
        & npm.cmd ci
        if ($LASTEXITCODE -ne 0) { throw 'Dependency installation failed.' }
    }
    if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'dist\index.html'))) {
        & npm.cmd run build
        if ($LASTEXITCODE -ne 0) { throw 'The application build failed.' }
    }
    & npm.cmd start
    if ($LASTEXITCODE -ne 0) { throw 'The local server stopped with an error.' }
}
finally {
    Pop-Location
}
