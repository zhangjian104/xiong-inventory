"""配置与路径管理

所有运行时文件（Cookie、数据库、日志）都放在项目根目录的 data/ 下，
便于备份与迁移，不污染源码目录。
"""
from __future__ import annotations

import os
from pathlib import Path

# 项目根目录（本文件位于 backend/，上两级为根）
ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
LOG_DIR = DATA_DIR / "logs"
DB_PATH = DATA_DIR / "xiong.db"
COOKIE_PATH = DATA_DIR / "cookies.json"
# Playwright 持久化登录态目录（相当于一个独立 Chrome profile）
BROWSER_PROFILE_DIR = DATA_DIR / "browser-profile"

for _d in (DATA_DIR, LOG_DIR, BROWSER_PROFILE_DIR):
    _d.mkdir(parents=True, exist_ok=True)

# 服务端口：可用环境变量覆盖，避免与既有服务冲突
PORT = int(os.environ.get("XIONG_PORT", "5566"))

# 需要登录的目标站点
LOGIN_TARGETS = {
    "1688": {
        "name": "1688 采购",
        "url": "https://air.1688.com/app/ctf-page/trade-order-list/buyer-order-list.html",
        # 判定已登录：页面上有订单列表容器，或能取到关键 cookie
        "cookies": ["_m_h5_tk", "cookie2"],
    },
    "dianxiaomi": {
        "name": "店小秘 ERP",
        "url": "https://www.dianxiaomi.com/web/order/all?go=m1-1",
        "cookies": ["JSESSIONID"],
    },
}

# 预警阈值（天）
WARN_FIRST_DAYS = 5
WARN_SECOND_DAYS = 4

# 采集窗口：只看签收时限在「过去 7 天 ~ 未来」的订单
DEADLINE_LOOKBACK_DAYS = 7
