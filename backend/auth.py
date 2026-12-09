"""登录态管理：用 Playwright 内嵌浏览器登录，Cookie 持久化到本地

【设计】
  - 首次登录：弹出真实浏览器窗口，用户自己扫码/输密码
  - 登录成功后：把 Cookie 存到 data/cookies.json，之后接口调用直接读这份
  - Cookie 失效：接口返回未登录时，自动提示重新登录
  - 浏览器 profile 持久化在 data/browser-profile，Playwright 复用可免二次登录

【为什么不用 requests 模拟登录】
  两个站点都有滑块/风控，模拟登录既脆弱又容易被封。
  让用户在真实浏览器里登录一次，只取 Cookie，是最稳的做法。
"""
from __future__ import annotations

import json
import os
import time
from typing import Any

from .config import BROWSER_PROFILE_DIR, COOKIE_PATH, LOGIN_TARGETS

# Cookie 有效期参考：浏览器会话 cookie 在关闭后失效，
# 但两个站点的核心鉴权 cookie 都是持久化型（有过期时间），一般能撑 7~30 天。


def load_cookies() -> dict[str, list[dict[str, Any]]]:
    """读取本地保存的 Cookie，按站点分组"""
    if not COOKIE_PATH.exists():
        return {}
    try:
        return json.loads(COOKIE_PATH.read_text(encoding="utf-8"))
    except Exception:
        return {}


def best_cookies(site: str) -> dict[str, str]:
    """取某站点可用的 Cookie：只读已固化的 cookies.json

    【为什么不再读 Chrome】
      之前靠 connectOverCDP 反复连用户浏览器导出最新 cookie，
      这会干扰用户正在用的页面、触发站点登录检测，
      结果会话级 cookie（店小秘 JSESSIONID）被反复挤掉，
      表现为「登录频繁失效」。

      现在的做法：把登录态一次性固化到 cookies.json，
      之后所有采集都只用这份数据，不再触碰浏览器。

    【需要更新时】用户重新登录一次（/api/login），
      成功后会自动写回 cookies.json。
    """
    items = load_cookies().get(site) or []

    # 顶级域优先，避免子域重名互相覆盖（1688 有很多子域同名 cookie）
    best: dict[str, tuple[str, str]] = {}
    for c in items:
        name = c.get("name") or ""
        domain = c.get("domain") or ""
        if not name:
            continue
        prev = best.get(name)
        if prev is None or (domain.startswith(".") and not prev[0].startswith(".")):
            best[name] = (domain, c.get("value") or "")
    return {k: v[1] for k, v in best.items()}


def save_cookies(all_cookies: list[dict[str, Any]]) -> None:
    """按 domain 把 cookie 分组后保存"""
    grouped: dict[str, list[dict[str, Any]]] = {"1688": [], "dianxiaomi": []}
    for c in all_cookies:
        domain = c.get("domain", "")
        if "1688" in domain:
            grouped["1688"].append(c)
        elif "dianxiaomi" in domain:
            grouped["dianxiaomi"].append(c)
    COOKIE_PATH.write_text(
        json.dumps(grouped, ensure_ascii=False, indent=2), encoding="utf-8"
    )


def cookie_dict(site: str) -> dict[str, str]:
    """取某站点的 Cookie 为 {name: value}，供 requests 使用

    优先用 Chrome 导出的实时登录态，回退到本地备份文件。
    """
    return best_cookies(site)


def cookie_header(site: str) -> str:
    """拼成 Cookie 请求头字符串"""
    d = cookie_dict(site)
    return "; ".join(f"{k}={v}" for k, v in d.items())


def _cookie_names(site: str) -> set[str]:
    """该站点可用的 cookie 名集合

    【只读 cookies.json】
      之前还会去读 Chrome 导出的 live-cookies.json，
      但那条路径需要连 CDP，会干扰用户浏览器并挤掉会话级 cookie。
      现在统一只用已固化的文件，登录态失效时走 /api/login 重新登录。
    """
    items = load_cookies().get(site) or []
    return {c.get("name") or "" for c in items}


def check_login_state() -> dict[str, Any]:
    """检查各站点登录态是否具备关键 cookie

    【为什么要看实时 cookie】
      本地 cookies.json 可能是旧的/被写坏的，
      只看文件会误报「未登录」，让用户白白重新登录一次。
    """
    result: dict[str, Any] = {}
    for site, meta in LOGIN_TARGETS.items():
        names = _cookie_names(site)
        required = meta["cookies"]
        missing = [r for r in required if r not in names]
        result[site] = {
            "name": meta["name"],
            "logged_in": not missing,
            "missing": missing,
            "cookie_count": len(names),
        }
    return result


def login_with_playwright(site: str, timeout_sec: int = 300) -> dict[str, Any]:
    """弹出浏览器让用户登录，成功后抓取全部 Cookie

    注意：本函数会阻塞直到用户完成登录或超时。
    """
    from playwright.sync_api import sync_playwright

    meta = LOGIN_TARGETS.get(site)
    if not meta:
        return {"ok": False, "error": f"未知站点 {site}"}

    with sync_playwright() as p:
        # 用持久化 context，保留登录态与浏览器指纹
        ctx = p.chromium.launch_persistent_context(
            user_data_dir=str(BROWSER_PROFILE_DIR),
            headless=False,
            args=["--disable-blink-features=AutomationControlled"],
            viewport={"width": 1280, "height": 900},
        )
        try:
            page = ctx.pages[0] if ctx.pages else ctx.new_page()
            page.goto(meta["url"], wait_until="domcontentloaded", timeout=60000)

            # 轮询等待关键 cookie 出现，说明登录完成
            required = meta["cookies"]
            deadline = time.time() + timeout_sec
            ok = False
            while time.time() < deadline:
                cookies = ctx.cookies()
                names = {c["name"] for c in cookies}
                if all(r in names for r in required):
                    # 再等 2 秒让其余 cookie 写全
                    page.wait_for_timeout(2000)
                    ok = True
                    break
                page.wait_for_timeout(1500)

            cookies = ctx.cookies()
            if ok:
                # 合并已有 cookie（另一个站点的不能丢）
                existing = load_cookies()
                other = {
                    k: v for k, v in existing.items() if k != site
                }
                grouped: dict[str, list[dict[str, Any]]] = {
                    "1688": [],
                    "dianxiaomi": [],
                }
                for key in grouped:
                    grouped[key] = other.get(key, [])
                for c in cookies:
                    d = c.get("domain", "")
                    if "1688" in d:
                        grouped["1688"].append(c)
                    elif "dianxiaomi" in d:
                        grouped["dianxiaomi"].append(c)
                COOKIE_PATH.write_text(
                    json.dumps(grouped, ensure_ascii=False, indent=2),
                    encoding="utf-8",
                )
            return {
                "ok": ok,
                "cookie_count": len(cookies),
                "error": None if ok else "等待登录超时，请重试",
            }
        finally:
            ctx.close()
