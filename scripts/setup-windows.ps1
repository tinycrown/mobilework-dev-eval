#Requires -Version 5.1
<#
.SYNOPSIS
  MobileWork 自动化测试（mobilework-dev-eval）Windows 环境检查与自动安装脚本
.DESCRIPTION
  先检查基础工具/版本/目录是否已满足，满足即跳过，不重复安装。
  不安装已废弃的外部 opencode CLI（MW-V1.0.1 使用内嵌 vendor/mobile-coder-runtime + Bun）。
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\setup-windows.ps1 -CheckOnly
  powershell -ExecutionPolicy Bypass -File scripts\setup-windows.ps1 -ClientRoot "D:\path\MW-V1.0.1" -DatasetRoot "D:\path\MobileWork-联合基线-v1.0-24题"
#>
param(
  [string]$ClientRoot = "",
  [string]$DatasetRoot = "",
  [switch]$CheckOnly
)

$ErrorActionPreference = "Stop"
$EvalRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path

function Write-Info($msg) { Write-Host "[INFO] $msg" -ForegroundColor Cyan }
function Write-Ok($msg)   { Write-Host "[OK]   $msg" -ForegroundColor Green }
function Write-Warn($msg) { Write-Host "[WARN] $msg" -ForegroundColor Yellow }
function Write-Err($msg)  { Write-Host "[ERR]  $msg" -ForegroundColor Red }

function Test-VersionGe([string]$Actual, [string]$Min) {
  try {
    return ([version]($Actual -replace '^v','' -replace '-.*$','')) -ge ([version]$Min)
  } catch {
    return $false
  }
}

Write-Host "============================================================"
Write-Host " MobileWork 自动化测试 Windows 环境检查与准备"
Write-Host " 仓库目录: $EvalRoot"
Write-Host "============================================================"

# 1. 基础系统命令（git / netstat）
Write-Info "1/6 检查基础系统命令..."
if (Get-Command git -ErrorAction SilentlyContinue) {
  Write-Ok "git 已存在: $(git --version)"
} else {
  if ($CheckOnly) { Write-Warn "未找到 git（-CheckOnly 模式未安装）" }
  elseif (Get-Command winget -ErrorAction SilentlyContinue) {
    Write-Info "通过 winget 安装 Git..."
    winget install --id Git.Git -e --source winget --accept-package-agreements --accept-source-agreements
  } else {
    Write-Err "未找到 git 且 winget 不可用，请手动安装 Git for Windows"
  }
}
$sysRoot = if ($env:SystemRoot) { $env:SystemRoot } else { "C:\Windows" }
$netstat = Join-Path $sysRoot "System32\netstat.exe"
if (Test-Path $netstat) { Write-Ok "netstat.exe 已存在" } else { Write-Warn "未找到 $netstat" }

# 2. Node.js >= 22.15.0（客户端推荐 Node 24）
Write-Info "2/6 检查 Node.js (>= 22.15.0)..."
$nodeOk = $false
if (Get-Command node -ErrorAction SilentlyContinue) {
  $nodeVer = (node -v).Trim()
  if (Test-VersionGe $nodeVer "22.15.0") {
    Write-Ok "Node.js $nodeVer 满足要求"
    $nodeOk = $true
  } else {
    Write-Warn "当前 Node.js $nodeVer 低于 22.15.0"
  }
} else {
  Write-Warn "未找到 Node.js"
}
if (-not $nodeOk -and -not $CheckOnly) {
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    Write-Info "通过 winget 安装 Node.js LTS..."
    winget install --id OpenJS.NodeJS.LTS -e --source winget --accept-package-agreements --accept-source-agreements
    Write-Warn "安装 Node.js 后可能需要重新打开终端刷新 PATH"
  } else {
    Write-Err "请手动安装 Node.js >= 22.15.0（推荐 Node 24）"
  }
}

# 解析默认 clientRoot / datasetRoot（用于检查 sidecar bun/python）
$jointCfg = Join-Path $EvalRoot "config.joint-22.json"
if (Test-Path $jointCfg) {
  $cfg = Get-Content $jointCfg -Raw -Encoding UTF8 | ConvertFrom-Json
  if (-not $ClientRoot -and $cfg.clientRoot) {
    $ClientRoot = [System.IO.Path]::GetFullPath((Join-Path $EvalRoot $cfg.clientRoot))
  }
  if (-not $DatasetRoot -and $cfg.datasetRoot) {
    $DatasetRoot = [System.IO.Path]::GetFullPath((Join-Path $EvalRoot $cfg.datasetRoot))
  }
}

# 3. pnpm（客户端要求 11.4.0）
Write-Info "3/6 检查 pnpm..."
if (Get-Command pnpm -ErrorAction SilentlyContinue) {
  Write-Ok "pnpm 已存在: v$((pnpm -v).Trim())"
} elseif ($CheckOnly) {
  Write-Warn "未找到 pnpm（-CheckOnly 模式未安装）"
} elseif (Get-Command npm -ErrorAction SilentlyContinue) {
  Write-Info "安装 pnpm@11.4.0..."
  npm install -g pnpm@11.4.0
  Write-Ok "已安装 pnpm v$((pnpm -v).Trim())"
} else {
  Write-Warn "npm 不可用，请先完成 Node.js 安装后再运行脚本"
}

# 4. Bun >= 1.3.14（支持 PATH 或客户端自带 sidecars/bun.exe）
Write-Info "4/6 检查 Bun (>= 1.3.14)..."
$bunOk = $false
$sidecarBun = if ($ClientRoot) { Join-Path $ClientRoot "apps\desktop\resources\sidecars\bun.exe" } else { "" }
if (Get-Command bun -ErrorAction SilentlyContinue) {
  $bunVer = (bun --version).Trim()
  if (Test-VersionGe $bunVer "1.3.14") {
    Write-Ok "Bun v$bunVer 满足要求"
    $bunOk = $true
  } else {
    Write-Warn "当前 PATH 中 Bun v$bunVer 低于 1.3.14"
  }
} elseif ($sidecarBun -and (Test-Path $sidecarBun)) {
  $bunVer = (& $sidecarBun --version).Trim()
  Write-Ok "检测到客户端自带 sidecar Bun v$bunVer ($sidecarBun)"
  $bunOk = $true
} else {
  Write-Warn "未找到 Bun"
}
if (-not $bunOk -and -not $CheckOnly) {
  Write-Info "安装最新 Bun..."
  irm https://bun.sh/install.ps1 | iex
  Write-Ok "Bun 安装完成（若当前终端未生效请重开终端）"
}

# 5. Python 3 + openpyxl（支持 PATH 或客户端自带 sidecars/python/python.exe）
Write-Info "5/6 检查 Python 3 及 openpyxl..."
$pyCmd = $null
$sidecarPy = if ($ClientRoot) { Join-Path $ClientRoot "apps\desktop\resources\sidecars\python\python.exe" } else { "" }
if (Get-Command python -ErrorAction SilentlyContinue) { $pyCmd = "python" }
elseif ($sidecarPy -and (Test-Path $sidecarPy)) { $pyCmd = $sidecarPy }

if ($pyCmd) {
  Write-Ok "Python 已就绪: $(& $pyCmd --version 2>&1)"
  & $pyCmd -c "import openpyxl" 2>$null
  if ($LASTEXITCODE -eq 0) {
    Write-Ok "Python openpyxl 已安装"
  } elseif ($CheckOnly) {
    Write-Warn "缺少 Python 依赖 openpyxl（-CheckOnly 模式未安装）"
  } else {
    Write-Info "安装 Python openpyxl..."
    & $pyCmd -m pip install --user openpyxl
  }
} elseif ($CheckOnly) {
  Write-Warn "未找到 Python 解释器（-CheckOnly 模式未安装）"
} elseif (Get-Command winget -ErrorAction SilentlyContinue) {
  Write-Info "通过 winget 安装 Python 3.12..."
  winget install --id Python.Python.3.12 -e --source winget --accept-package-agreements --accept-source-agreements
  Write-Warn "安装 Python 后请重开终端并执行: python -m pip install --user openpyxl"
} else {
  Write-Err "未找到 Python，请手动安装 Python 3 或配置客户端 sidecar Python"
}

# 6. 检查客户端源码目录、数据集目录与依赖
Write-Info "6/6 检查评测仓库、客户端源码与数据集目录..."
if ($ClientRoot -and (Test-Path $ClientRoot)) {
  Write-Ok "客户端目录存在: $ClientRoot"
  if (-not (Test-Path (Join-Path $ClientRoot "node_modules"))) {
    if ($CheckOnly) {
      Write-Warn "客户端尚未安装 node_modules（请执行 pnpm install --frozen-lockfile）"
    } elseif (Get-Command pnpm -ErrorAction SilentlyContinue) {
      Write-Info "在客户端目录执行 pnpm install --frozen-lockfile..."
      Push-Location $ClientRoot
      try { pnpm install --frozen-lockfile } finally { Pop-Location }
      Write-Ok "客户端依赖安装完成"
    }
  } else {
    Write-Ok "客户端 node_modules 已存在，跳过 pnpm install"
  }
} else {
  Write-Warn "未找到客户端目录: $ClientRoot（可用 -ClientRoot 指定）"
}

if ($DatasetRoot -and (Test-Path $DatasetRoot)) {
  Write-Ok "测试数据集目录存在: $DatasetRoot"
} else {
  Write-Warn "未找到测试数据集目录: $DatasetRoot（可用 -DatasetRoot 指定）"
}

# 最终自检
if (-not $CheckOnly -and (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Info "执行评测脚本基础自检 (npm run test:python)..."
  Push-Location $EvalRoot
  try {
    npm run test:python
    if ($LASTEXITCODE -eq 0) { Write-Ok "Python 审计自检通过" }
  } finally { Pop-Location }
}

Write-Host "============================================================"
Write-Host " 环境准备完成！下一步："
Write-Host "   1. 启动客户端（带 CDP 9223 端口并登录）"
Write-Host "   2. npm run probe"
Write-Host "   3. node src/main.mjs --case OPS-C03 --approval-assist --perf --perf-interval 1000"
Write-Host "============================================================"
