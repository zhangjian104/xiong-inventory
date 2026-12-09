#!/usr/bin/env python3
"""熊大库存看板启动入口

用法：
    python3 run.py

启动后浏览器打开 http://localhost:5566
"""
import sys
import webbrowser
from threading import Timer

from backend.api import serve
from backend.config import PORT

if __name__ == "__main__":
    # 延迟打开浏览器，等 Flask 启动完成
    Timer(1.5, lambda: webbrowser.open(f"http://localhost:{PORT}")).start()
    try:
        serve()
    except KeyboardInterrupt:
        print("\n已停止")
        sys.exit(0)
