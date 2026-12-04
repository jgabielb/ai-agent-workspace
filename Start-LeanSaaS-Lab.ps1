$ErrorActionPreference = 'Stop'
$previousDataDir = $env:AGENT_WORKSPACE_DATA_DIR
$previousPort = $env:AGENT_WORKSPACE_PORT
try {
    $env:AGENT_WORKSPACE_DATA_DIR = Join-Path $PSScriptRoot '.workspaces\lean-saas-lab'
    $env:AGENT_WORKSPACE_PORT = '4321'
    if (-not (Test-Path -LiteralPath (Join-Path $env:AGENT_WORKSPACE_DATA_DIR 'postgres'))) {
        throw 'The Lean SaaS Lab data directory is missing. Run npx.cmd tsx scripts/create-lean-saas-lab.ts from this folder to create it.'
    }
    & (Join-Path $PSScriptRoot 'Start-Workspace.ps1')
}
finally {
    if ($null -eq $previousDataDir) { Remove-Item Env:AGENT_WORKSPACE_DATA_DIR -ErrorAction SilentlyContinue } else { $env:AGENT_WORKSPACE_DATA_DIR = $previousDataDir }
    if ($null -eq $previousPort) { Remove-Item Env:AGENT_WORKSPACE_PORT -ErrorAction SilentlyContinue } else { $env:AGENT_WORKSPACE_PORT = $previousPort }
}
