#!/bin/bash
# 熊大库存看板 一键启动
#
# 做的事：
#   1. 检查 Python 依赖，缺什么装什么
#   2. 前端产物不存在时自动构建
#   3. 启动 Flask 服务并打开浏览器
#
# 用法：
#   双击本文件，或在终端执行 ./start.command

cd "$(dirname "$0")" || exit 1

echo "==================================="
echo "  熊大库存看板 启动中"
echo "==================================="

PY=$(command -v python3)
if [ -z "$PY" ]; then
  echo "错误：找不到 python3"
  read -r -p "按回车退出"
  exit 1
fi

# ---- 检查依赖 ----
echo "[1/3] 检查 Python 依赖..."
MISSING=$($PY - <<'EOF'
import importlib.util
need = {'flask': 'flask', 'requests': 'requests', 'playwright': 'playwright', 'openpyxl': 'openpyxl'}
miss = [pkg for mod, pkg in need.items() if importlib.util.find_spec(mod) is None]
print(' '.join(miss))
EOF
)

if [ -n "$MISSING" ]; then
  echo "  缺少依赖: $MISSING，正在安装..."
  $PY -m pip install --quiet $MISSING || {
    echo "  安装失败，请手动执行: $PY -m pip install $MISSING"
    read -r -p "按回车退出"
    exit 1
  }
fi

# Playwright 浏览器只在首次登录时需要
if ! $PY -c "from playwright.sync_api import sync_playwright" 2>/dev/null; then
  echo "  安装 playwright 失败，登录功能将不可用（已有 Cookie 时仍可使用）"
else
  # 浏览器内核缺失时补装（幂等，已装会很快返回）
  $PY -m playwright install chromium >/dev/null 2>&1 || true
fi
echo "  依赖就绪"

# ---- 检查前端产物 ----
echo "[2/3] 检查前端..."
if [ ! -f "frontend/dist/index.html" ]; then
  echo "  前端未构建，正在构建..."
  if command -v pnpm >/dev/null 2>&1; then
    (cd frontend && pnpm install --silent && pnpm build) || {
      echo "  构建失败"
      read -r -p "按回车退出"
      exit 1
    }
  else
    echo "  警告：未安装 pnpm，无法构建前端"
    echo "  请先安装: npm i -g pnpm"
    read -r -p "按回车退出"
    exit 1
  fi
fi
echo "  前端就绪"

# ---- 启动 ----
echo "[3/3] 启动服务..."
echo ""
$PY run.py
