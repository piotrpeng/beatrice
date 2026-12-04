"""执行器通过 SSH 以 root 执行的固定安装步骤。参数只经 stdin JSON 传递。"""
from __future__ import annotations

import fcntl
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import subprocess
import sys
import urllib.request


def run(args, **kwargs):
    return subprocess.run(args, check=True, capture_output=True, text=True, timeout=1800, **kwargs).stdout


def write(path, content, mode=0o600, uid=0, gid=0):
    path = Path(path)
    if path.is_symlink() or any(p.is_symlink() for p in path.parents):
        raise ValueError("安装路径不能是符号链接")
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, mode)
    with os.fdopen(fd, "w") as stream:
        os.fchmod(stream.fileno(), mode)
        os.fchown(stream.fileno(), uid, gid)
        stream.write(content)


def node_containers(node):
    matches = []
    for identity in run(["docker", "ps", "-aq"]).split():
        info = json.loads(run(["docker", "inspect", identity]))[0]
        values = dict(item.split("=", 1) for item in info["Config"].get("Env", []) if "=" in item)
        if values.get("AWB_NODE_ID") == node and values.get("AWB_ROLE") == "execution-node":
            matches.append(info)
    return matches


def install(p):
    if os.geteuid() != 0:
        raise ValueError("安装步骤必须以 root 运行")
    job, step = p["job"], p["step"]
    node = job["node_id"]
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", node):
        raise ValueError("节点 ID 不正确")
    root = Path("/etc/kwork/nodes") / node
    marker = root / "installation.json"
    container = f"kwork-{node}"
    if step == "cleanup" and not root.exists():
        return {"cleaned": True}
    if step == "adopt":
        # 只接管现有容器，不改其镜像、认证目录、数据库或运行状态。
        matches = node_containers(node)
        if len(matches) != 1:
            raise ValueError("未找到唯一的目标节点容器")
        info = matches[0]
        original = json.loads(run(["docker", "image", "inspect", info["Image"]]))[0]
        for field in ("Entrypoint", "Cmd"):
            if info["Config"].get(field) != original["Config"].get(field):
                raise ValueError("自定义启动命令不能自动接管")
        destination = Path("/etc/kwork/managed") / node
        destination.mkdir(mode=0o700, parents=True, exist_ok=True)
        values = info["Config"].get("Env", [])
        if any("\n" in value or "\r" in value for value in values):
            raise ValueError("环境变量含有多行值，不能自动接管")
        write(destination / "node.env", "\n".join(values) + "\n")
        cfg = info["HostConfig"]
        if any(cfg.get(field) for field in ("CpuShares", "CpuPeriod", "CpuQuota", "CpusetCpus", "CpusetMems", "Devices", "DeviceRequests", "Tmpfs")):
            raise ValueError("自定义 CPU、设备或临时挂载参数不能自动接管")
        args = ["--env-file", str(destination / "node.env")]
        if cfg.get("Init"):
            args += ["--init"]
        restart = cfg.get("RestartPolicy", {})
        if restart.get("Name"):
            value = restart["Name"]
            if value == "on-failure" and restart.get("MaximumRetryCount"):
                value += ":" + str(restart["MaximumRetryCount"])
            args += ["--restart", value]
        for field, flag in (("Memory", "--memory"), ("MemorySwap", "--memory-swap"), ("PidsLimit", "--pids-limit")):
            if cfg.get(field):
                args += [flag, str(cfg[field])]
        for field, flag in (("CapAdd", "--cap-add"), ("CapDrop", "--cap-drop"), ("SecurityOpt", "--security-opt"), ("ExtraHosts", "--add-host"), ("Dns", "--dns")):
            for value in cfg.get(field) or []:
                args += [flag, value]
        if cfg.get("NetworkMode") not in ("default", "bridge"):
            args += ["--network", cfg["NetworkMode"]]
        if cfg.get("Privileged"):
            raise ValueError("不接管 privileged 容器")
        for key, value in cfg.get("LogConfig", {}).get("Config", {}).items():
            args += ["--log-opt", key + "=" + value]
        driver = cfg.get("LogConfig", {}).get("Type")
        if driver:
            args += ["--log-driver", driver]
        for target, entries in (cfg.get("PortBindings") or {}).items():
            for entry in entries or []:
                args += ["-p", ("[" + entry["HostIp"] + "]" if ":" in entry.get("HostIp", "") else entry.get("HostIp") or "0.0.0.0") + ":" + entry["HostPort"] + ":" + target]
        for mount in info.get("Mounts", []):
            source = mount.get("Name") if mount["Type"] == "volume" else mount["Source"]
            if mount["Type"] not in ("volume", "bind"):
                raise ValueError("不支持此挂载类型的自动接管")
            args += ["-v", source + ":" + mount["Destination"] + ("" if mount["RW"] else ":ro")]
        if info["Config"].get("User"):
            args += ["--user", info["Config"]["User"]]
        return {"container": info["Name"].lstrip("/"), "args": args, "observed_node_id": node}
    if step == "claim":
        if marker.exists():
            saved = json.loads(marker.read_text())
            if saved["job_id"] != job["id"]:
                if job["mode"] != "reinstall":
                    raise ValueError("此目录属于另一安装任务")
                # 重装保留旧目录和卷，只使用新的目录，用户已由 CP 检查为空。
                root.rename(root.with_name(f"{node}.before-{job['id']}"))
        elif root.exists() and any(root.iterdir()):
            raise ValueError("目标目录已有数据，不能覆盖")
        if not marker.exists():
            if shutil.which("docker"):
                exists = subprocess.run(["docker", "inspect", container], capture_output=True).returncode == 0
                if exists and job["mode"] != "reinstall":
                    raise ValueError("存在同名容器，不能覆盖")
            root.mkdir(parents=True, exist_ok=True, mode=0o700)
            write(marker, json.dumps({"job_id": job["id"], "node_id": node}))
        return {"claimed": True}
    if step != "maintenance" and (not marker.exists() or json.loads(marker.read_text())["job_id"] != job["id"]):
        raise ValueError("安装目录不属于本任务")
    if step == "runtime":
        env = dict(os.environ, DEBIAN_FRONTEND="noninteractive")
        run(["apt-get", "update"], env=env)
        packages = ["apparmor", "ca-certificates", "curl"]
        if not job.get("external_tls"):
            packages.append("nginx")
        if not shutil.which("docker"):
            packages.append("docker.io")
        run(["apt-get", "install", "-y", *packages], env=env)
        write("/usr/local/sbin/kwork-apparmor-guard", p["guard"], 0o755)
        write("/etc/systemd/system/kwork-apparmor-guard.service", p["guard_unit"], 0o644)
        if Path("/proc/sys/kernel/apparmor_restrict_unprivileged_userns").exists():
            write("/etc/sysctl.d/90-kwork-userns.conf", "kernel.apparmor_restrict_unprivileged_userns=0\n", 0o644)
            run(["sysctl", "-w", "kernel.apparmor_restrict_unprivileged_userns=0"])
        run(["systemctl", "daemon-reload"])
        run(["systemctl", "enable", "--now", "kwork-apparmor-guard.service"])
        run(["systemctl", "enable", "--now", "docker.service"])
        return {"runtime": True}
    if step == "maintenance":
        # 维护密钥添加到管理员自己的目录，不改动已有 key。
        account = pwd.getpwnam(job["username"])
        ssh = Path(account.pw_dir) / ".ssh"
        if ssh.is_symlink():
            raise ValueError("管理员 SSH 目录不能是符号链接")
        ssh.mkdir(mode=0o700, exist_ok=True)
        os.chown(ssh, account.pw_uid, account.pw_gid)
        os.chmod(ssh, 0o700)
        authorized = ssh / "authorized_keys"
        old = authorized.read_text() if authorized.exists() and not authorized.is_symlink() else ""
        key = p["maintenance_key"]
        if key not in old.splitlines():
            write(authorized, old.rstrip() + "\n" + key + "\n", uid=account.pw_uid, gid=account.pw_gid)
        return {"runtime": True}
    if step == "configure":
        config, secret = p["config"], p["secrets"]
        pem_fields = ("mysql_ca",) if job.get("external_tls") else ("mysql_ca", "tls_cert", "tls_key")
        for field in pem_fields:
            write(root / f"{field}.pem", secret[field] + "\n")
        write(root / "node-token.pub", p["public_key"], 0o644)
        for engine in ("claude", "codex"):
            folder = root / f"{engine}-login"
            folder.mkdir(mode=0o700, exist_ok=True)
            os.chown(folder, 0, 0)
            os.chmod(folder, 0o700)
        values = {
            "AWB_ROLE": "execution-node", "AWB_NODE_ID": node, "AWB_NODE_NAME": job["name"],
            "AWB_NODE_PUBLIC_URL": job["public_url"], "AWB_NODE_MANAGEMENT_URL": job["public_url"],
            "AWB_CONTROL_PLANE_URL": config["control_url"], "AWB_DATA_DIR": "/data",
            "AWB_MYSQL_HOST": config["mysql_host"], "AWB_MYSQL_PORT": str(config["mysql_port"]),
            "AWB_MYSQL_DATABASE": p["database"], "AWB_MYSQL_USER": p["db_user"],
            "AWB_MYSQL_PASSWORD": secret["db_password"], "AWB_MYSQL_SSL_CA": "/run/secrets/mysql-ca.pem",
            "AWB_NODE_CREDENTIAL": secret["node_credential"], "AWB_ADMIN_TOKEN": secret["admin_token"],
            "AWB_TOKEN_SIGNING_PUBLIC_KEY": "/keys/node-token.pub", "AWB_CC_MGR_ENABLED": "true",
            "AWB_CC_MGR_BUNDLE": "/opt/awb/cc-mgr/cc-mgr.mjs", "AWB_CODEX_LOGIN_DIR": "/codex-login",
        }
        if any("\n" in v or "\r" in v for v in values.values()):
            raise ValueError("节点配置不能包含换行")
        write(root / "node.env", "".join(f"{k}={v}\n" for k, v in values.items()))
        if job.get("external_tls"):
            return {"configured": True}
        from urllib.parse import urlsplit
        endpoint = urlsplit(job["public_url"])
        listen = endpoint.port or 443
        server_name = endpoint.hostname
        # 参数在 CP 和执行器均受格式校验，不接受用户自定义 nginx 指令。
        if not re.fullmatch(r"[A-Za-z0-9.:-]+", server_name):
            raise ValueError("节点域名格式不正确")
        bind = f"[::]:{listen}" if ":" in server_name else str(listen)
        nginx = f'''server {{
    listen {bind} ssl;
    server_name {server_name};
    ssl_certificate {root}/tls_cert.pem;
    ssl_certificate_key {root}/tls_key.pem;
    client_max_body_size 0;
    location / {{
        proxy_pass http://127.0.0.1:8788;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        proxy_request_buffering off;
        proxy_buffering off;
    }}
}}
'''
        write(f"/etc/nginx/conf.d/kwork-{node}.conf", nginx, 0o644)
        run(["nginx", "-t"])
        run(["systemctl", "enable", "--now", "nginx.service"])
        run(["systemctl", "reload", "nginx.service"])
        return {"configured": True}
    if step == "start":
        image = p["image_id"]
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", image):
            raise ValueError("镜像 ID 不正确")
        volume = f"kwork-{node}-{job['id']}-data"
        exists = subprocess.run(["docker", "inspect", container], capture_output=True, text=True)
        if exists.returncode == 0:
            current = json.loads(exists.stdout)[0]
            if current["Config"].get("Labels", {}).get("kwork.installation") == job["id"]:
                run(["docker", "start", container])
                return {"container": container}
            if job["mode"] != "reinstall":
                raise ValueError("同名容器不属于本任务")
            values = dict(item.split("=", 1) for item in current["Config"].get("Env", []) if "=" in item)
            if values.get("AWB_NODE_ID") != node or values.get("AWB_ROLE") != "execution-node":
                raise ValueError("同名容器不是目标节点，不能重装")
            run(["docker", "stop", container])
            run(["docker", "rename", container, f"{container}-before-{job['id']}"])
        elif job["mode"] == "reinstall":
            matches = node_containers(node)
            if len(matches) > 1:
                raise ValueError("存在多个同身份容器，不能确定重装目标")
            if matches:
                old = matches[0]["Name"].lstrip("/")
                run(["docker", "stop", old])
                run(["docker", "rename", old, f"{old}-before-{job['id']}"])
        args = ["--restart", "unless-stopped", "--init",
                "--pids-limit", "32768", "--cap-add", "SYS_ADMIN", "--security-opt", "seccomp=unconfined",
                "--security-opt", "apparmor=unconfined", "--log-opt", "max-size=32m", "--log-opt", "max-file=5",
                "--label", f"kwork.installation={job['id']}", "-p", "127.0.0.1:8788:8788", "--env-file", str(root / "node.env"),
                "-v", f"{volume}:/data", "-v", f"{root}/mysql_ca.pem:/run/secrets/mysql-ca.pem:ro",
                "-v", f"{root}/node-token.pub:/keys/node-token.pub:ro", "-v", f"{root}/claude-login:/root/.claude",
                "-v", f"{root}/codex-login:/codex-login"]
        write(root / "run.json", json.dumps({"container": container, "args": args, "volume": volume}))
        run(["docker", "run", "-d", "--name", container, *args, image])
        return {"container": container, "args": args}
    if step == "cleanup":
        # 只删本任务拥有的容器、卷和配置。宿主软件、系统设置、其他任务的数据保留。
        saved = json.loads((root / "run.json").read_text()) if (root / "run.json").exists() else None
        if saved:
            inspected = subprocess.run(["docker", "inspect", saved["container"]], capture_output=True, text=True)
            if inspected.returncode == 0:
                info = json.loads(inspected.stdout)[0]
                if info["Config"].get("Labels", {}).get("kwork.installation") != job["id"]:
                    raise ValueError("容器不属于本任务")
                run(["docker", "rm", "-f", saved["container"]])
            if subprocess.run(["docker", "volume", "inspect", saved["volume"]], capture_output=True).returncode == 0:
                run(["docker", "volume", "rm", saved["volume"]])
        if not job.get("external_tls"):
            Path(f"/etc/nginx/conf.d/kwork-{node}.conf").unlink(missing_ok=True)
            if shutil.which("nginx"):
                run(["nginx", "-t"])
                run(["systemctl", "reload", "nginx"])
        shutil.rmtree(root)
        return {"cleaned": True}
    raise ValueError("安装步骤不正确")


if __name__ == "__main__":
    try:
        fd = os.open("/run/lock/kwork-node-install.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        if os.fstat(fd).st_uid != 0:
            raise ValueError("安装锁的属主不正确")
        os.fchmod(fd, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError("该机器的上一步仍在运行，请稍后重试")
        print(json.dumps(install(json.load(sys.stdin))))
    except ValueError as error:
        print(json.dumps({"error": str(error)}))
    except subprocess.CalledProcessError as error:
        print(json.dumps({"error": f"{Path(error.cmd[0]).name} 执行失败（退出码 {error.returncode}）"}))
    except Exception:
        # subprocess 输出可能包含敏感配置；不将原始异常或命令输出传给 CP。
        print(json.dumps({"error": "此安装步骤未完成，请在管理端重试或清理本次安装"}))
