#!/usr/bin/env bash
# MobileWork 自动化测试（mobilework-dev-eval）macOS 环境检查与自动安装脚本
# 特点：
#   1. 先检查每项基础工具/版本/目录是否已满足，满足即跳过，不重复安装。
#   2. 不安装已废弃的外部 opencode CLI（MW-V1.0.1 使用内嵌 vendor/mobile-coder-runtime + Bun）。
#
# 用法：
#   bash scripts/setup-mac.sh [--client-root <路径>] [--dataset-root <路径>] [--check-only]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EVAL_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
CLIENT_ROOT=""
DATASET_ROOT=""
CHECK_ONLY=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --client-root) CLIENT_ROOT="$2"; shift 2 ;;
    --dataset-root) DATASET_ROOT="$2"; shift 2 ;;
    --check-only) CHECK_ONLY=1; shift ;;
    -h|--help)
      echo "用法: bash scripts/setup-mac.sh [--client-root <路径>] [--dataset-root <路径>] [--check-only]"
      exit 0
      ;;
    *) echo "未知参数: $1" >&2; exit 1 ;;
  esac
done

info()  { printf '\033[1;34m[INFO]\033[0m %s\n' "$*"; }
ok()    { printf '\033[1;32m[OK]\033[0m   %s\n' "$*"; }
warn()  { printf '\033[1;33m[WARN]\033[0m %s\n' "$*"; }
err()   { printf '\033[1;31m[ERR]\033[0m  %s\n' "$*" >&2; }

version_ge() {
  # macOS BSD sort 支持 -V
  printf '%s\n%s\n' "$2" "$1" | sort -V -C
}

echo "============================================================"
echo " MobileWork 自动化测试 macOS 环境检查与准备"
echo " 仓库目录: $EVAL_ROOT"
echo "============================================================"

# 1. 基础系统命令（git / curl / lsof / ps）
info "1/6 检查基础系统命令..."
for cmd in git curl lsof ps; do
  if command -v "$cmd" >/dev/null 2>&1; then
    ok "$cmd 已存在: $(command -v "$cmd")"
  else
    warn "未找到 $cmd（若缺少 git 请先运行 xcode-select --install）"
  fi
done

# 2. Node.js >= 22.15.0（客户端推荐 Node 24）
info "2/6 检查 Node.js (>= 22.15.0)..."
NODE_OK=0
if command -v node >/dev/null 2>&1; then
  NODE_VER="$(node -v | sed 's/^v//')"
  if version_ge "$NODE_VER" "22.15.0"; then
    ok "Node.js v$NODE_VER 满足要求"
    NODE_OK=1
  else
    warn "当前 Node.js v$NODE_VER 低于 22.15.0"
  fi
else
  warn "未找到 Node.js"
fi

if [[ "$NODE_OK" -eq 0 && "$CHECK_ONLY" -eq 0 ]]; then
  info "通过 nvm 安装 Node 24 LTS..."
  export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
  if [[ ! -s "$NVM_DIR/nvm.sh" ]]; then
    curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
  fi
  # shellcheck disable=SC1090
  source "$NVM_DIR/nvm.sh"
  nvm install 24
  nvm use 24
  nvm alias default 24
  ok "已安装 Node.js $(node -v)"
fi

# 3. pnpm（客户端要求 11.4.0）
info "3/6 检查 pnpm..."
if command -v pnpm >/dev/null 2>&1; then
  ok "pnpm 已存在: v$(pnpm -v)"
else
  if [[ "$CHECK_ONLY" -eq 1 ]]; then
    warn "未找到 pnpm（--check-only 模式未安装）"
  else
    info "安装 pnpm@11.4.0..."
    if command -v corepack >/dev/null 2>&1; then
      corepack enable || true
      corepack prepare pnpm@11.4.0 --activate || npm install -g pnpm@11.4.0
    else
      npm install -g pnpm@11.4.0
    fi
    ok "已安装 pnpm v$(pnpm -v)"
  fi
fi

# 4. Bun >= 1.3.14
info "4/6 检查 Bun (>= 1.3.14)..."
export BUN_INSTALL="${BUN_INSTALL:-$HOME/.bun}"
[[ -d "$BUN_INSTALL/bin" ]] && export PATH="$BUN_INSTALL/bin:$PATH"
BUN_OK=0
if command -v bun >/dev/null 2>&1; then
  BUN_VER="$(bun --version)"
  if version_ge "$BUN_VER" "1.3.14"; then
    ok "Bun v$BUN_VER 满足要求"
    BUN_OK=1
  else
    warn "当前 Bun v$BUN_VER 低于 1.3.14"
  fi
else
  warn "未找到 Bun"
fi

if [[ "$BUN_OK" -eq 0 && "$CHECK_ONLY" -eq 0 ]]; then
  info "安装最新 Bun..."
  curl -fsSL https://bun.sh/install | bash
  export PATH="$BUN_INSTALL/bin:$PATH"
  ok "已安装 Bun v$(bun --version)"
fi

# 5. Python 3 + openpyxl
info "5/6 检查 Python 3 及 openpyxl..."
if command -v python3 >/dev/null 2>&1; then
  ok "python3 已存在: $(python3 --version)"
  if python3 -c "import openpyxl" >/dev/null 2>&1; then
    ok "Python openpyxl 已安装"
  elif [[ "$CHECK_ONLY" -eq 1 ]]; then
    warn "缺少 Python 依赖 openpyxl（--check-only 模式未安装）"
  else
    info "安装 Python openpyxl..."
    python3 -m pip install --user openpyxl || python3 -m pip install --break-system-packages --user openpyxl
    python3 -c "import openpyxl" && ok "openpyxl 安装完成"
  fi
else
  if [[ "$CHECK_ONLY" -eq 1 ]]; then
    warn "未找到 python3（--check-only 模式未安装）"
  elif command -v brew >/dev/null 2>&1; then
    info "通过 Homebrew 安装 python3..."
    brew install python
    python3 -m pip install --user openpyxl || python3 -m pip install --break-system-packages --user openpyxl
  else
    err "未找到 python3，且未安装 Homebrew，请先安装 Python 3"
    exit 1
  fi
fi

# 6. 检查评测仓库、客户端源码与数据集目录
info "6/6 检查评测仓库、客户端源码与数据集目录..."
if [[ -z "$CLIENT_ROOT" && -f "$EVAL_ROOT/config.joint-22.json" ]] && command -v node >/dev/null 2>&1; then
  CLIENT_ROOT="$(node -e "const p=require('path'),c=require('$EVAL_ROOT/config.joint-22.json');console.log(p.resolve('$EVAL_ROOT',c.clientRoot))")"
fi
if [[ -z "$DATASET_ROOT" && -f "$EVAL_ROOT/config.joint-22.json" ]] && command -v node >/dev/null 2>&1; then
  DATASET_ROOT="$(node -e "const p=require('path'),c=require('$EVAL_ROOT/config.joint-22.json');console.log(p.resolve('$EVAL_ROOT',c.datasetRoot))")"
fi

if [[ -n "$CLIENT_ROOT" && -d "$CLIENT_ROOT" ]]; then
  ok "客户端目录存在: $CLIENT_ROOT"
  if [[ ! -d "$CLIENT_ROOT/node_modules" ]]; then
    if [[ "$CHECK_ONLY" -eq 1 ]]; then
      warn "客户端尚未安装 node_modules（请执行 pnpm install --frozen-lockfile）"
    else
      info "在客户端目录执行 pnpm install --frozen-lockfile..."
      (cd "$CLIENT_ROOT" && pnpm install --frozen-lockfile)
      ok "客户端依赖安装完成"
    fi
  else
    ok "客户端 node_modules 已存在，跳过 pnpm install"
  fi
else
  warn "未找到客户端目录: ${CLIENT_ROOT:-未指定}（可用 --client-root 指定）"
fi

if [[ -n "$DATASET_ROOT" && -d "$DATASET_ROOT" ]]; then
  ok "测试数据集目录存在: $DATASET_ROOT"
else
  warn "未找到测试数据集目录: ${DATASET_ROOT:-未指定}（可用 --dataset-root 指定）"
fi

# 最终自检
if [[ "$CHECK_ONLY" -eq 0 ]] && command -v node >/dev/null 2>&1; then
  info "执行评测脚本基础自检 (npm run test:python)..."
  (cd "$EVAL_ROOT" && npm run test:python) && ok "Python 审计自检通过"
fi

echo "============================================================"
echo " 环境准备完成！下一步："
echo "   1. 启动客户端（带 CDP 9223 端口并登录）"
echo "   2. npm run probe"
echo "   3. node src/main.mjs --case OPS-C03 --approval-assist --perf --perf-interval 1000"
echo "============================================================"
