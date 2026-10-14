#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
guard.py —— 本机轻量守护 / 监控脚本（只监控、只报警，不做任何破坏性动作）

用途：
  1. 端口监听检查：谁在监听指定端口，PID 是否在白名单里
  2. 外联检查：被盯进程的出站连接目的地址是否在允许清单内
  3. 网络配置检查：hosts / DNS / 系统代理 是否被改动
  4. 文件完整性：对关键文件做 SHA256 快照，比对是否被改动 / 新增 / 删除
  5. 劫持检测：谁改了我们的入口、谁往我们进程里塞了东西 —— 环境变量注入、
     进程入口与父进程、进程加载的非系统模块、它自己拉起的子进程、
     IFEO 入口改道、AppInit_DLLs，一律把对方的文件路径报出来
  6. 结果写日志；发现异常时返回非 0 退出码，方便配成计划任务定时跑
  7. 勒索痕迹：已知勒索后缀、白名单外的扩展名、文件名被追加后缀、赎金信 ——
     只看 data / backups / security / 项目根当层，不递归 node_modules

用法：
  python guard.py                        # 跑一遍检查（只比对被盯进程的外联）
  python guard.py --init                 # 生成 / 更新文件基线快照
  python guard.py --hijack               # 只跑劫持检测（把对方的文件路径报出来）
  python guard.py --watch 60             # 每 60 秒循环检查一次
  python guard.py --port 41888 --port 5173  # 临时追加白名单端口
  python guard.py --pid 2596             # 额外盯某个进程的外联
  python guard.py --all-outbound         # 检查全网外联（会包含浏览器/系统流量）

只用标准库，不需要装依赖。劫持检测靠 PowerShell / reg 读系统信息，不需要额外安装。
"""

import argparse
import datetime
import hashlib
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import time

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
LOG_FILE = os.path.join(BASE_DIR, "guard.log")
SNAPSHOT_FILE = os.path.join(BASE_DIR, "guard_snapshot.json")

IS_WIN = sys.platform.startswith("win")

# ============ 按你自己的实际情况改这四处 ============

# 1. 允许监听本机的端口（白名单，其余一律报警）
#    41888 / 41443 = 本项目服务端（HTTP / HTTPS）；剩下的是本机常驻第三方程序（已核对进程名），
#    留着是为了不误报，不需要可以删。
#    NapCat 已启用：3000 = OneBot HTTP 接口，6099 = NapCat WebUI。
ALLOWED_PORTS = {
    41888,                # 本项目服务端 HTTP
    41443,                # 本项目服务端 HTTPS（自签证书）
    3000,                 # NapCat OneBot HTTP 接口
    6099,                 # NapCat WebUI
    8000, 8080,           # 备用端口
    8475,                 # 百度网盘 baidunetdiskhost
    10000, 10001,         # YunDetectService / 360tray
    12900,                # 微信 mphelper
    17373, 18923, 19836,  # NewMax
}

# 本项目自己的端口：只有监听这些端口的进程才会被纳入外联检查。
# 外联检查刻意不覆盖全机 —— 浏览器、网盘、安全软件的常驻外联会把告警刷满。
PROJECT_PORTS = {41888, 41443}

# Windows 系统保留 / 服务端口，不算异常
SYSTEM_PORTS = {135, 137, 138, 139, 445, 5040, 7680, 1900, 3702, 5353, 5355}

# Windows 动态端口范围（临时端口），不逐个比对
DYNAMIC_PORT_RANGE = (49152, 65535)

# 高位临时端口：进程随机领的，只出现在本机回环上时不算异常
EPHEMERAL_PORT_MIN = 32768

# 2. 允许外联的目标（内网出口、你自己用到的 API 都写这里）
#    IP 直接比对；域名会在每次检查时解析成 IP 再比对 —— 域名必须写在这里才生效，
#    光写域名进 IP 白名单是永远不会命中的。
ALLOWED_OUTBOUND_IPS = {
    "127.0.0.1",
    "::1",
}

ALLOWED_OUTBOUND_DOMAINS = {
    "api.deepseek.com",                 # 主模型 API
    "ark.cn-beijing.volces.com",        # 豆包对话 / 向量 embedding
    "api.tavily.com",                   # 联网搜索
    "cn.bing.com",                      # 免 key 搜索回退
    "html.duckduckgo.com",              # 免 key 搜索回退
    "datasets-server.huggingface.co",   # 语料抓取
    "06ccca17-fecb-443e-bf82-4e60621d5474.sa-east-1-0.aws.cloud.qdrant.io",  # 向量库
}

# 3. 要做完整性校验的关键文件 / 目录
WATCH_PATHS = [
    os.path.join(BASE_DIR, ".."),
    os.path.join(BASE_DIR, "..", ".env"),
]

WATCH_EXT = {".js", ".mjs", ".cjs", ".ts", ".json", ".py", ".html", ".css", ".md"}

# 运行时数据 / 缓存变动频繁，纳入校验会天天报“文件被改动”，这里排除
IGNORE_DIRS = {".git", "node_modules", "__pycache__", ".vscode", "dist", "build", "logs",
               "data", "assets", "tmp", ".tool-tmp"}

# 本脚本自己的产物不参与比对
IGNORE_FILES = {"guard.log", "guard_snapshot.json"}

# 4. 劫持检测：下面这些是「对方能把手伸进我们进程」的几个入口
#    能往进程启动流程里塞代码的环境变量，值本身就是劫持者的文件路径
ENV_HIJACK_KEYS = (
    "NODE_OPTIONS", "NODE_PATH", "NODE_REPL_EXTERNAL_MODULE",
    "PYTHONSTARTUP", "PYTHONPATH", "PYTHONHOME",
)

# 系统目录下的模块视为正常；node/python 自身安装目录会在运行时自动加进来
SAFE_PATH_PREFIXES = (
    "c:\\windows\\",
    "c:\\program files\\",
    "c:\\program files (x86)\\",
) if IS_WIN else ("/usr/", "/lib/", "/lib64/", "/opt/", "/bin/", "/sbin/", "/System/")

# 你自己确认过、要放行的额外目录（例如自建的运行时目录）
EXTRA_SAFE_DIRS = ()

# 出现这些目录段的路径一律按可疑处理（临时目录、下载目录、公共目录是投毒重灾区）
SUSPECT_DIR_HINTS = (
    "\\temp\\", "\\tmp\\", "\\downloads\\", "\\appdata\\local\\temp\\",
    "\\programdata\\", "\\public\\", "\\recycle",
    "/tmp/", "/var/tmp/", "/dev/shm/",
)

# =====================================================

SUSPICIOUS_HOSTS_KEYWORDS = [
    "deepseek", "openai", "api.", "cdn.", "update.", "telemetry",
]

alerts = []


def now():
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def log(msg, level="INFO"):
    line = "[%s][%s] %s" % (now(), level, msg)
    print(line, flush=True)
    try:
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass


def alert(msg):
    alerts.append(msg)
    log(msg, level="ALERT")


def run_cmd(cmd):
    """执行命令，返回 stdout 文本；失败返回空串。"""
    try:
        out = subprocess.run(
            cmd, shell=True, capture_output=True, timeout=20,
            encoding="utf-8", errors="ignore",
        )
        return out.stdout or ""
    except Exception as e:
        log("命令执行失败 %s: %s" % (cmd, e), "WARN")
        return ""


# ---------- 1. 端口监听 ----------

def parse_netstat_listen(text):
    """从 netstat 输出里抓 LISTENING 行 -> [(port, pid, addr)]"""
    records = []
    for line in text.splitlines():
        if IS_WIN:
            if "LISTENING" not in line.upper():
                continue
        else:
            if "LISTEN" not in line.upper():
                continue
        parts = line.split()
        if len(parts) < 4:
            continue
        local = parts[1]
        # windows: TCP  0.0.0.0:41888  0.0.0.0:0  LISTENING  <pid>
        pid = parts[-1] if IS_WIN else ""
        m = re.search(r":(\d+)$", local)
        if not m:
            continue
        port = int(m.group(1))
        addr = local[: local.rfind(":")]
        records.append((port, pid, addr))
    return records


def is_port_expected(port):
    """系统保留端口与动态端口范围一律视为正常，避免满屏误报。"""
    if port in SYSTEM_PORTS or port in ALLOWED_PORTS:
        return True
    return DYNAMIC_PORT_RANGE[0] <= port <= DYNAMIC_PORT_RANGE[1]


def check_ports():
    text = run_cmd("netstat -ano") if IS_WIN else run_cmd("ss -tulnp")
    records = parse_netstat_listen(text)
    if not records:
        log("端口检查：没读到监听信息", "WARN")
        return
    known = 0
    for port, pid, addr in records:
        if not is_port_expected(port):
            if addr.startswith("127.") and port >= EPHEMERAL_PORT_MIN:
                # 回环上的高位临时端口（进程随机领的），不算异常
                known += 1
                log("端口 %d 临时监听中 pid=%s addr=%s（仅本机回环，忽略）" % (port, pid or "-", addr))
            else:
                alert("非白名单端口被监听：%d pid=%s addr=%s" % (port, pid or "-", addr))
            continue
        if port in SYSTEM_PORTS or DYNAMIC_PORT_RANGE[0] <= port <= DYNAMIC_PORT_RANGE[1]:
            known += 1
            continue
        known += 1
        if addr in ("0.0.0.0", "::", "[::]"):
            log("端口 %d 监听中 pid=%s addr=%s（对外全网开放，注意加固）" % (port, pid or "-", addr))
        else:
            log("端口 %d 监听中 pid=%s addr=%s（仅本机可访问）" % (port, pid or "-", addr))

    log("端口检查：%d 个监听端口，其中 %d 个在白名单/系统范围内" % (len(records), known))

    # 顺手看看有没有可疑的进程名挂在监听上
    if IS_WIN and records:
        pids = {p for _, p, _ in records if p.isdigit()}
        if pids:
            out = run_cmd('tasklist /fo csv /nh')
            for line in out.splitlines():
                cells = [c.strip('"') for c in line.split('","')]
                if len(cells) >= 2 and cells[1] in pids:
                    log("监听进程：%s (pid=%s)" % (cells[0], cells[1]))


# ---------- 2. 外联连接 ----------

PROC_NAME_CACHE = {}


def process_name(pid):
    """按 pid 查进程名，只查一次。"""
    if not pid or not str(pid).isdigit():
        return ""
    if pid in PROC_NAME_CACHE:
        return PROC_NAME_CACHE[pid]
    name = ""
    if IS_WIN:
        out = run_cmd('tasklist /fi "PID eq %s" /fo csv /nh' % pid)
        line = out.strip().splitlines()[0] if out.strip() else ""
        cells = [c.strip('"') for c in line.split('","')]
        if cells:
            name = cells[0]
    else:
        try:
            with open("/proc/%s/comm" % pid, "r", encoding="utf-8") as f:
                name = f.read().strip()
        except Exception:
            name = ""
    PROC_NAME_CACHE[pid] = name
    return name


def resolve_domains(domains):
    """把白名单域名解析成 IP 集合（每轮检查解析一次）。"""
    ips = set()
    for domain in domains:
        try:
            for info in socket.getaddrinfo(domain, None, proto=socket.IPPROTO_TCP):
                ips.add(info[4][0])
        except Exception as e:
            log("白名单域名解析失败 %s: %s" % (domain, e), "WARN")
    return ips


def watched_pids(extra=()):
    """默认只盯本项目端口上的监听进程（也就是本项目的服务），
    否则浏览器、系统更新这些常驻外联会把告警刷满。"""
    text = run_cmd("netstat -ano") if IS_WIN else run_cmd("ss -tulnp")
    pids = set()
    for port, pid, _ in parse_netstat_listen(text):
        if port in PROJECT_PORTS and str(pid).isdigit():
            pids.add(str(pid))
    pids.update(str(p) for p in extra)
    return pids


def check_outbound(pids=None, scan_all=False):
    allowed_ips = set(ALLOWED_OUTBOUND_IPS) | resolve_domains(ALLOWED_OUTBOUND_DOMAINS)
    text = run_cmd("netstat -ano") if IS_WIN else run_cmd("ss -tnp")
    seen = set()
    checked = 0
    allowed = 0
    for line in text.splitlines():
        if "ESTABLISHED" not in line.upper():
            continue
        parts = line.split()
        if len(parts) < 4:
            continue
        remote = parts[2]
        pid = parts[-1] if (IS_WIN and parts[-1].isdigit()) else ""
        if pids and not scan_all and pid not in pids:
            continue
        m = re.search(r"^(.*):(\d+)$", remote)
        if not m:
            continue
        host = m.group(1).strip("[]")
        port = m.group(2)
        if host in seen:
            continue
        seen.add(host)
        checked += 1

        if host in allowed_ips:
            allowed += 1
            continue
        try:
            if host and ip_private(host):
                allowed += 1
                continue
        except Exception:
            pass
        who = process_name(pid)
        alert("未授权外联目标：%s:%s pid=%s%s" % (host, port, pid or "-", " (%s)" % who if who else ""))

    if checked == 0:
        log("外联检查：被监控进程当前没有外连")
    else:
        log("外联检查：比对 %d 个外联目标，白名单内 %d 个" % (checked, allowed))


def ip_private(host):
    import ipaddress
    ip = ipaddress.ip_address(host)
    return ip.is_private or ip.is_loopback


# ---------- 3. 劫持检测 ----------

SAFE_PREFIX_CACHE = None


def ps(command):
    """跑一段 PowerShell 取系统信息（命令里只用单引号，别用双引号）。"""
    return run_cmd('powershell -NoProfile -NonInteractive -Command "%s"' % command)


def safe_prefixes():
    """系统目录 + node/python 自身安装目录：这些地方出来的模块算正常。"""
    prefixes = [p.lower() for p in SAFE_PATH_PREFIXES]
    prefixes += [os.path.abspath(d).lower().rstrip("\\/") + os.sep for d in EXTRA_SAFE_DIRS]
    for key, default in (("NODE_BIN", "node"), ("PYTHON_BIN", "python")):
        exe = shutil.which(os.environ.get(key, default))
        if exe:
            prefixes.append(os.path.dirname(os.path.abspath(exe)).lower() + os.sep)
    return tuple(prefixes)


def path_is_safe(path):
    global SAFE_PREFIX_CACHE
    if SAFE_PREFIX_CACHE is None:
        SAFE_PREFIX_CACHE = safe_prefixes()
    return os.path.abspath(path).lower().startswith(SAFE_PREFIX_CACHE)


def path_is_suspect(path):
    """临时目录 / 下载目录 / 公共目录 —— 投毒脚本常待的位置。"""
    low = os.path.abspath(path).lower()
    return any(hint in low for hint in SUSPECT_DIR_HINTS)


def process_info(pid):
    """取一个进程的入口文件、命令行、父进程 pid。"""
    out = ps("Get-CimInstance Win32_Process -Filter 'ProcessId=%s' | "
             "ForEach-Object { 'EXE=' + $_.ExecutablePath; 'CMD=' + $_.CommandLine; "
             "'PPID=' + $_.ParentProcessId }" % pid)
    info = {}
    for line in out.splitlines():
        line = line.strip()
        for key in ("EXE", "CMD", "PPID"):
            if line.startswith(key + "="):
                info[key] = line[len(key) + 1:].strip()
    return info


def loaded_modules(pid):
    """取一个进程当时加载的所有模块文件路径。"""
    out = ps("Get-Process -Id %s -ErrorAction SilentlyContinue | "
             "ForEach-Object { $_.Modules } | ForEach-Object { $_.FileName }" % pid)
    return [line.strip() for line in out.splitlines() if line.strip()]


def child_processes(pid):
    """取某个进程自己拉起来的子进程（劫持者常从这里落地）。"""
    out = ps("Get-CimInstance Win32_Process -Filter 'ParentProcessId=%s' | "
             "ForEach-Object { 'EXE=' + $_.ExecutablePath; 'CMD=' + $_.CommandLine }" % pid)
    children = []
    current = {}
    for line in out.splitlines():
        line = line.strip()
        if line.startswith("EXE="):
            if current:
                children.append(current)
            current = {"EXE": line[4:].strip()}
        elif line.startswith("CMD=") and current:
            current["CMD"] = line[4:].strip()
    if current:
        children.append(current)
    return children


def check_ifeo():
    """IFEO：在注册表里把某个程序的启动改道到别的 exe，是典型的入口劫持。"""
    if not IS_WIN:
        return
    out = run_cmd('reg query "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion'
                  '\\Image File Execution Options" /s')
    key = ""
    hijacked = False
    for line in out.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        if stripped.upper().startswith("HKEY_"):
            key = stripped
            continue
        if stripped.lower().startswith("debugger") and "REG_SZ" in stripped:
            target = stripped.split("REG_SZ", 1)[1].strip()
            if target:
                hijacked = True
                alert("启动入口被改道（IFEO）：%s 被劫持到 %s"
                      % (os.path.basename(key) or key, target))
    if not hijacked:
        log("IFEO 检查完成：没有程序的启动被改道")


def check_appinit():
    """AppInit_DLLs：全局 DLL 注入点，被写值就等于每个进程都会被塞一个 DLL。"""
    if not IS_WIN:
        return
    out = run_cmd('reg query "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion'
                  '\\Windows" /v AppInit_DLLs')
    match = re.search(r"AppInit_DLLs\s+REG_SZ\s*(.*)", out)
    value = (match.group(1).strip() if match else "")
    if value:
        alert("AppInit_DLLs 被写入：%s（该 DLL 会注入到每个进程）" % value)
    else:
        log("AppInit_DLLs 为空，无全局 DLL 注入")


def check_hijack(pids):
    """查「谁改了我们的入口、谁往我们进程里塞了东西」，把对方的文件路径直接报出来。"""
    for key in ENV_HIJACK_KEYS:
        value = os.environ.get(key)
        if value:
            alert("启动流程被注入：环境变量 %s=%s（这就是劫持来源的路径）" % (key, value))

    check_ifeo()
    check_appinit()

    if not IS_WIN:
        log("劫持检测：当前平台只做了环境变量与注册表检查")
        return
    if not pids:
        log("劫持检测：没有要盯的进程（用 --pid 指定，或先把服务跑起来）", "WARN")
        return

    expected = {}
    for key, default in (("NODE_BIN", "node"), ("PYTHON_BIN", "python")):
        exe = shutil.which(os.environ.get(key, default))
        if exe:
            expected[os.path.basename(exe).lower()] = os.path.abspath(exe).lower()

    for pid in sorted(pids):
        info = process_info(pid)
        exe = info.get("EXE", "")
        if not exe:
            log("进程 %s 读不到入口信息（可能已退出，或权限不足）" % pid, "WARN")
            continue
        log("进程 %s 入口：%s" % (pid, exe))
        if info.get("CMD"):
            log("进程 %s 命令行：%s" % (pid, info["CMD"]))

        name = os.path.basename(exe).lower()
        if name in expected and exe.lower() != expected[name]:
            alert("跑的不是本机那个程序：%s（应是 %s）" % (exe, expected[name]))
        if path_is_suspect(exe):
            alert("进程入口落在可疑目录：%s" % exe)

        ppid = info.get("PPID", "")
        if ppid.isdigit():
            parent = process_info(ppid)
            pexe = parent.get("EXE", "")
            if pexe:
                log("父进程 %s：%s" % (ppid, pexe))
                if path_is_suspect(pexe):
                    alert("父进程落在可疑目录：%s（pid=%s）" % (pexe, ppid))

        modules = loaded_modules(pid)
        if not modules:
            log("进程 %s 读不到模块列表（换管理员权限再跑就能读到）" % pid, "WARN")
        for module in modules:
            if not path_is_safe(module):
                alert("进程 %s 被挂上了非系统模块：%s" % (pid, module))

        for child in child_processes(pid):
            cexe = child.get("EXE", "")
            if not cexe:
                continue
            log("进程 %s 拉起的子进程：%s" % (pid, cexe))
            if path_is_suspect(cexe):
                alert("子进程来自可疑目录：%s%s" % (
                    cexe, " 命令行=%s" % child["CMD"] if child.get("CMD") else ""))

    log("劫持检测完成：已核对 %d 个进程的入口、父进程、加载模块与子进程" % len(pids))


# ---------- 4. hosts / DNS / 代理 ----------

def check_hosts():
    path = r"C:\Windows\System32\drivers\etc\hosts" if IS_WIN else "/etc/hosts"
    if not os.path.exists(path):
        return
    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as f:
            content = f.read()
    except Exception as e:
        log("hosts 读取失败：%s" % e, "WARN")
        return
    bad = []
    for line in content.splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        low = line.lower()
        for kw in SUSPICIOUS_HOSTS_KEYWORDS:
            if kw in low:
                bad.append(line)
                break
    if bad:
        alert("hosts 里出现可疑重定向：%s" % " | ".join(bad[:5]))
    else:
        log("hosts 未见可疑重定向")


def check_proxy():
    if IS_WIN:
        out = run_cmd("reg query \"HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\" /v ProxyEnable")
        if "0x1" in out:
            server = run_cmd("reg query \"HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\" /v ProxyServer")
            alert("系统代理已开启：%s" % server.strip().replace("\n", " "))
        else:
            log("系统代理未开启")
    else:
        env = {k: v for k, v in os.environ.items() if "proxy" in k.lower()}
        if env:
            alert("检测到代理环境变量：%s" % env)
        else:
            log("未见代理环境变量")


def check_resolver():
    if IS_WIN:
        out = run_cmd("ipconfig /all")
        servers = re.findall(r"DNS Servers[^\n]*:\s*([\d\.]+)", out)
        if servers:
            log("当前 DNS：%s" % ", ".join(dict.fromkeys(servers)))
    else:
        try:
            with open("/etc/resolv.conf", "r", encoding="utf-8", errors="ignore") as f:
                servers = re.findall(r"nameserver\s+(\S+)", f.read())
            log("当前 DNS：%s" % ", ".join(servers))
        except Exception:
            pass


# ---------- 5. 文件完整性 ----------

def hash_file(path):
    h = hashlib.sha256()
    try:
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(65536), b""):
                h.update(chunk)
        return h.hexdigest()
    except Exception:
        return None


def collect_files():
    result = {}
    for root_path in WATCH_PATHS:
        root_path = os.path.abspath(root_path)
        if os.path.isfile(root_path):
            digest = hash_file(root_path)
            if digest:
                result[root_path] = digest
            continue
        for dirpath, dirnames, filenames in os.walk(root_path):
            dirnames[:] = [d for d in dirnames if d not in IGNORE_DIRS]
            for name in filenames:
                if name in IGNORE_FILES:
                    continue
                if os.path.splitext(name)[1].lower() not in WATCH_EXT:
                    continue
                full = os.path.join(dirpath, name)
                digest = hash_file(full)
                if digest:
                    result[full] = digest
    return result


def load_snapshot():
    if not os.path.exists(SNAPSHOT_FILE):
        return None
    try:
        with open(SNAPSHOT_FILE, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


def save_snapshot(data):
    with open(SNAPSHOT_FILE, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    log("基线已写入 %s（共 %d 个文件）" % (SNAPSHOT_FILE, len(data)))


def check_files(init=False):
    current = collect_files()
    if init:
        save_snapshot(current)
        return
    old = load_snapshot()
    if old is None:
        log("还没有基线，先跑一次 --init 再比对", "WARN")
        return
    changed = [p for p in current if p in old and current[p] != old[p]]
    added = [p for p in current if p not in old]
    removed = [p for p in old if p not in current]
    if changed:
        alert("文件被改动：%s" % " | ".join(os.path.basename(p) for p in changed[:10]))
    if added:
        alert("出现新文件：%s" % " | ".join(os.path.basename(p) for p in added[:10]))
    if removed:
        alert("文件被删除：%s" % " | ".join(os.path.basename(p) for p in removed[:10]))
    if not (changed or added or removed):
        log("文件完整性校验通过（%d 个文件）" % len(current))


# ---------- 6. 勒索加密痕迹 ----------

# 已知勒索家族的后缀。命中即报警 —— 这一条不依赖任何基线，第一次跑就能抓。
RANSOM_EXTENSIONS = {
    ".locked", ".locky", ".lockbit", ".encrypted", ".enc", ".crypt", ".crypto",
    ".zepto", ".cerber", ".ryk", ".ryuk", ".conti", ".phobos", ".djvu", ".stop",
    ".kann", ".wncry", ".wcry", ".onion", ".btc", ".wallet", ".bip", ".petya",
    ".mamba", ".hive", ".blackcat", ".royal", ".akira", ".rhysida", ".play",
    ".mallox", ".makop", ".elbie", ".devos",
}

# 本项目允许出现的后缀。白名单之外的都算可疑 —— 靠这个抓没见过的变种，不指望黑名单全。
KNOWN_EXT = {
    "", ".js", ".mjs", ".cjs", ".ts", ".json", ".py", ".pyc", ".html", ".htm", ".css",
    ".md", ".txt", ".log", ".bat", ".sh", ".ps1", ".svg", ".png", ".jpg", ".jpeg",
    ".gif", ".webp", ".ico", ".wav", ".mp3", ".m4a", ".ogg", ".zip", ".db", ".sqlite",
}

# 勒索是「给原文件追加后缀」：xxx.json → xxx.json.locked。看到已知数据后缀出现在名字中间就是它。
APPEND_TARGETS = (".json", ".wav", ".zip", ".db", ".txt")

# 赎金信基本是这三种后缀，且文件名里带这些词
RANSOM_NOTE_PATTERNS = (
    "read_me", "how_to_decrypt", "how_to_recover", "decrypt_instruction",
    "recover_file", "restore_file", "ransom", "unlock_file", "!!!",
)
RANSOM_NOTE_EXT = {".txt", ".html", ".htm", ".hta"}

# 白名单外扩展名攒到这个数量才算「批量改扩展名」，一两个是新加的正当文件
RANSOM_BULK_THRESHOLD = 20


def iter_ransom_scan_files():
    """只看我们自己的数据和代码，不递归 node_modules —— 那里扩展名五花八门，扫了全是误报。"""
    project = os.path.abspath(os.path.join(BASE_DIR, ".."))
    targets = [
        (project, False),                                  # 项目根：只看当层
        (os.path.join(project, "data"), True),             # 用户数据：递归
        (os.path.join(project, "backups"), True),          # 备份：递归
        (BASE_DIR, False),                                 # security/：只看当层
    ]
    for root, recursive in targets:
        if not os.path.isdir(root):
            continue
        if not recursive:
            for entry in os.scandir(root):
                if entry.is_file():
                    yield entry.path
            continue
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = [d for d in dirnames if d not in IGNORE_DIRS]
            for name in filenames:
                yield os.path.join(dirpath, name)


def has_appended_suffix(name):
    """已知数据后缀出现在文件名中间，说明它被追加了东西。"""
    low = name.lower()
    return any(low.count(target) >= 1 and not low.endswith(target) for target in APPEND_TARGETS)


def check_ransom_encryption():
    """勒索痕迹：已知后缀、白名单外后缀、被追加的后缀、赎金信。只看不杀。"""
    blacklisted, unknown, notes, appended = [], [], [], []
    for path in iter_ransom_scan_files():
        name = os.path.basename(path)
        low = name.lower()
        ext = os.path.splitext(low)[1]

        if ext in RANSOM_EXTENSIONS:
            blacklisted.append(name)
            continue
        if ext not in KNOWN_EXT:
            unknown.append(name)
        if ext in RANSOM_NOTE_EXT and any(p in low for p in RANSOM_NOTE_PATTERNS):
            notes.append(name)
        if has_appended_suffix(name):
            appended.append(name)

    if blacklisted:
        alert("出现勒索特征后缀的文件：%s%s" % (
            " | ".join(blacklisted[:10]),
            " 等 %d 个" % len(blacklisted) if len(blacklisted) > 10 else ""))
    if appended:
        alert("文件名被追加了后缀（正在被逐个改名）：%s%s" % (
            " | ".join(appended[:10]),
            " 等 %d 个" % len(appended) if len(appended) > 10 else ""))
    if notes:
        alert("目录里出现疑似赎金信：%s" % " | ".join(notes[:10]))
    if len(unknown) >= RANSOM_BULK_THRESHOLD:
        alert("疑似批量改扩展名：%d 个白名单外的后缀（%s ...）" % (
            len(unknown), " | ".join(unknown[:10])))
    elif unknown:
        log("白名单外的后缀 %d 个：%s（数量正常，仅记录）" % (
            len(unknown), " | ".join(unknown[:10])), "WARN")

    if not (blacklisted or appended or notes or unknown):
        log("勒索痕迹检查：未发现异常后缀或赎金信")


# ---------- 主流程 ----------

def one_pass(args, first=False):
    del alerts[:]  # 每轮独立计数，否则 --watch 模式下告警会一直累积
    log("===== 开始检查 =====")
    check_ports()
    pids = watched_pids(args.pid or [])
    if pids:
        log("本轮盯的进程：%s" % ", ".join(
            "%s(%s)" % (p, process_name(p) or "?") for p in sorted(pids)))
    check_outbound(pids=pids, scan_all=args.all_outbound)
    check_hijack(pids)
    check_hosts()
    check_proxy()
    if first:
        check_resolver()
    check_files(init=args.init)
    check_ransom_encryption()
    if alerts:
        log("本次共 %d 条告警" % len(alerts), "ALERT")
    else:
        log("本次检查未见异常")
    log("===== 检查结束 =====")


def main():
    parser = argparse.ArgumentParser(description="本机守护监控（只报不杀）")
    parser.add_argument("--init", action="store_true", help="生成/更新文件基线快照")
    parser.add_argument("--watch", type=int, default=0, help="循环检查间隔秒数，0 表示只跑一次")
    parser.add_argument("--port", type=int, action="append", help="临时追加白名单端口，可重复")
    parser.add_argument("--pid", type=int, action="append", help="额外盯的进程 pid，可重复")
    parser.add_argument("--all-outbound", action="store_true",
                        help="检查全网外联（默认只查被盯进程，避免浏览器/系统流量误报）")
    parser.add_argument("--hijack", action="store_true",
                        help="只跑劫持检测（把改我们入口、往进程里塞东西的那一方文件路径报出来）")
    args = parser.parse_args()

    for port in args.port or []:
        ALLOWED_PORTS.add(port)

    os.makedirs(BASE_DIR, exist_ok=True)

    if args.hijack:
        log("===== 只跑劫持检测 =====")
        check_hijack(watched_pids(args.pid or []))
        if alerts:
            log("本次共 %d 条告警" % len(alerts), "ALERT")
        else:
            log("劫持检测未见异常")
        log("===== 检查结束 =====")
        sys.exit(1 if alerts else 0)

    if args.watch <= 0:
        one_pass(args, first=True)
    else:
        first = True
        while True:
            one_pass(args, first=first)
            first = False
            time.sleep(max(5, args.watch))

    sys.exit(1 if alerts else 0)


if __name__ == "__main__":
    main()
