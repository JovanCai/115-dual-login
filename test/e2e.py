#!/usr/bin/env python3
"""开两个临时 Chrome 当两台电脑，互相导一遍。用假 cookie，不连 115。"""
import json, os, pathlib, shutil, subprocess, tempfile, time

CHROME = os.environ.get("CHROME", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
EXT = str(pathlib.Path(__file__).resolve().parent.parent / "extension")


class Browser:
    def __init__(self, dir=None):
        self.dir = dir or tempfile.mkdtemp(prefix="115-test-")
        r_in, self.w = os.pipe()
        self.r, w_out = os.pipe()
        # Chrome 固定从 3 读、往 4 写
        a, b = os.dup2(r_in, 20), os.dup2(w_out, 21)
        self.proc = subprocess.Popen(
            ["/bin/bash", "-c", 'exec "$@" 3<&20 4>&21 20<&- 21>&-', "_", CHROME,
             "--headless=new", "--remote-debugging-pipe", "--enable-unsafe-extension-debugging",
             "--no-first-run", "--use-mock-keychain", "--disable-background-networking",
             "--host-resolver-rules=MAP * ~NOTFOUND", f"--user-data-dir={self.dir}", "about:blank"],
            pass_fds=(20, 21), stderr=subprocess.DEVNULL)
        for fd in (r_in, w_out, a, b):
            os.close(fd)
        self.buf, self.n, self.session = b"", 0, None
        ext = self.call("Extensions.loadUnpacked", path=EXT)["id"]
        target = self.call("Target.createTarget", url=f"chrome-extension://{ext}/popup.html")["targetId"]
        self.session = self.call("Target.attachToTarget", targetId=target, flatten=True)["sessionId"]
        for _ in range(50):
            if self.js("document.readyState === 'complete' && typeof importLogin === 'function'"):
                return
            time.sleep(0.1)
        raise RuntimeError("popup did not load")

    def call(self, method, **params):
        self.n += 1
        msg = {"id": self.n, "method": method, "params": params}
        if self.session:
            msg["sessionId"] = self.session
        os.write(self.w, json.dumps(msg).encode() + b"\0")
        while True:
            while b"\0" not in self.buf:
                chunk = os.read(self.r, 65536)
                if not chunk:
                    raise RuntimeError("Chrome exited")
                self.buf += chunk
            raw, self.buf = self.buf.split(b"\0", 1)
            reply = json.loads(raw)
            if reply.get("id") == self.n:
                if "error" in reply:
                    raise RuntimeError(f"{method}: {reply['error']}")
                return reply["result"]

    def js(self, code):
        out = self.call("Runtime.evaluate", expression=code, awaitPromise=True, returnByValue=True)
        if "exceptionDetails" in out:
            raise RuntimeError(out["exceptionDetails"])
        return out["result"].get("value")

    def click(self, button, password, code=None):
        self.js(f"$('pass').value = {json.dumps(password)}")
        if code is not None:
            self.js(f"$('code').value = {json.dumps(code)}")
        self.js(f"$({json.dumps(button)}).click()")
        for _ in range(150):
            if not self.js("$('import').disabled"):
                return self.js("$('status').textContent")
            time.sleep(0.1)
        raise RuntimeError("timeout")

    def cookies(self):
        rows = self.js("chrome.cookies.getAll({domain: '115.com'})")
        return {c.pop("name"): {k: v for k, v in c.items() if k != "storeId"} for c in rows}

    def restart(self):
        time.sleep(1)
        self.session = None
        self.call("Browser.close")
        self.proc.wait(timeout=20)
        os.close(self.r); os.close(self.w)
        self.__init__(self.dir)

    def wait_log(self, text):
        for _ in range(50):
            if text in self.js("$('log').textContent"):
                return True
            time.sleep(0.1)
        return False

    def close(self):
        self.proc.terminate()
        self.proc.wait()
        shutil.rmtree(self.dir, ignore_errors=True)


def seed(b, name, value, **extra):
    c = {"url": "https://115.com/", "domain": ".115.com", "path": "/", "name": name, "value": value,
         "httpOnly": True, "expirationDate": int(time.time()) + 86400, **extra}
    c = {k: v for k, v in c.items() if v is not None}
    assert b.js(f"chrome.cookies.set({json.dumps(c)}).then(Boolean)"), name


def check(name, ok):
    print(("PASS " if ok else "FAIL ") + name)
    assert ok, name


browsers = []
try:
    a = Browser(); browsers.append(a)
    b = Browser(); browsers.append(b)
    pw = "test-only-passphrase"
    check("未登录时拒绝导出", "请先" in a.click("export", pw))
    for n in ("UID", "CID", "SEID", "KID"):
        seed(a, n, f"fake-{n}")
    seed(a, "acw_tc", "device-a")
    seed(b, "UID", "old-login")
    seed(b, "acw_tc", "device-b")
    check("短密码被拒绝", "至少 10 位" in a.click("export", "short"))
    a.click("export", pw)
    code = a.js("$('code').value")
    check("同步码已加密", code.startswith("115S1.") and "fake-" not in code)
    check("错误密码被拒绝", "解密失败" in b.click("import", "wrong-passphrase", code))
    check("导入失败不影响原登录", b.cookies()["UID"]["value"] == "old-login")
    evil = a.js("readLogin().then(c => encrypt([...c, {...c[0], domain: 'example.com'}], %s))" % json.dumps(pw))
    check("拒绝非 115 域名", "已拒绝" in b.click("import", pw, evil))
    wrapped = "\n".join(code[i:i + 60] for i in range(0, len(code), 60))
    check("带换行的同步码可导入", "导入完成" in b.click("import", pw, wrapped))
    ca, cb = a.cookies(), b.cookies()
    check("两边登录信息一致（含 HttpOnly、有效期）",
          all(ca[n] == cb[n] for n in ("UID", "CID", "SEID", "KID")))
    check("设备专属 cookie 不同步", cb["acw_tc"]["value"] == "device-b")

    for n in ("UID", "CID", "SEID", "KID"):
        seed(a, n, f"session-{n}", expirationDate=None)
    check("会话 cookie 前提成立", a.cookies()["UID"]["session"])
    a.click("export", pw)
    b.click("import", pw, a.js("$('code').value"))
    seed(b, "probe", "x", expirationDate=None)
    a.restart(); b.restart()
    check("对照：普通会话 cookie 重启后消失", "probe" not in b.cookies())
    check("两边重启 Chrome 后登录都还在",
          all(x.cookies()[n]["value"] == f"session-{n}" for x in (a, b) for n in ("UID", "CID", "SEID", "KID")))
    seed(b, "SEID", "rotated-secret")
    check("记录：换了新值", b.wait_log("SEID 换成了新的值"))
    b.js("chrome.cookies.set({url: 'https://115.com/', domain: '.115.com', path: '/', name: 'UID', value: '', expirationDate: 1})")
    check("记录：被网页清掉", b.wait_log("UID 被 115 网页清掉了"))
    stored = b.js("chrome.storage.local.get().then(JSON.stringify)")
    check("记录里没有 cookie 内容", "rotated-secret" not in stored and "session-" not in stored)
    print("全部通过")
finally:
    for x in browsers:
        x.close()
