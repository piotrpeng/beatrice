"""Node 升级执行器（AWB_ROLE=node-upgrader）：向 CP 领升级任务，验签后跑 Ansible。

和 CP 同一个镜像、单独一个容器。能 SSH 登录各 Node 宿主的私钥只挂在这里；CP 被攻破也只能
请它升级到「发版私钥签过名」的版本，跑的 playbook 和每台节点的运行参数都不由 CP 决定。

配置（环境变量）：
  AWB_CONTROL_PLANE_URL   CP 地址
  AWB_UPGRADER_TOKEN      与 CP 同值
  AWB_UPGRADER_DIR        inventory.ini / id_ed25519 / known_hosts 所在目录，默认 /etc/kwork/ansible
"""

from __future__ import annotations

import hashlib
import logging
import os
import re
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from awb_common import json_codec
from awb_cp.node_upgrade import NodeUpgradeError, load_public_key, verify_signature

log = logging.getLogger("awb.node-upgrader")

PLAYBOOK = os.environ.get("AWB_UPGRADER_PLAYBOOK", "/opt/awb/ansible/upgrade-node.yml")
POLL_SEC = 5.0
JOB_TIMEOUT_SEC = 60 * 60
_RECAP_RE = re.compile(r"^(\S+)\s+:\s+ok=\d+\s+changed=\d+\s+unreachable=(\d+)\s+failed=(\d+)")
_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


class Upgrader:
    def __init__(self, cp_url: str, token: str, config_dir: Path, work_dir: Path):
        self.cp_url = cp_url.rstrip("/")
        self.token = token
        self.config_dir = config_dir
        self.work_dir = work_dir
        self.installer = None

    # ---- CP 通信 ---------------------------------------------------------------

    def _request(self, method: str, path: str, body: Any = None, timeout: float = 30) -> Any:
        data = json_codec.dump_bytes(body) if body is not None else None
        request = urllib.request.Request(
            f"{self.cp_url}{path}",
            data=data,
            method=method,
            headers={"Authorization": f"Bearer {self.token}", "Content-Type": "application/json"},
        )
        with _OPENER.open(request, timeout=timeout) as response:
            return json_codec.loads(response.read() or b"{}").get("result")

    def _download(self, version: str, target: Path) -> str:
        request = urllib.request.Request(
            f"{self.cp_url}/upgrader/node-images/{version}",
            headers={"Authorization": f"Bearer {self.token}"},
        )
        digest = hashlib.sha256()
        with _OPENER.open(request, timeout=60) as response, target.open("wb") as output:
            while chunk := response.read(1024 * 1024):
                digest.update(chunk)
                output.write(chunk)
        return digest.hexdigest()

    # ---- 任务 ----------------------------------------------------------------

    def ansible_env(self) -> dict[str, str]:
        env = dict(os.environ)
        env.setdefault("ANSIBLE_INVENTORY", str(self.config_dir / "inventory.ini"))
        env.setdefault("ANSIBLE_PRIVATE_KEY_FILE", str(self.config_dir / "id_ed25519"))
        env.setdefault("ANSIBLE_SSH_ARGS", f"-o UserKnownHostsFile={self.config_dir / 'known_hosts'} -o StrictHostKeyChecking=yes")
        env.update(ANSIBLE_HOST_KEY_CHECKING="True", ANSIBLE_NOCOLOR="1", ANSIBLE_RETRY_FILES_ENABLED="False", ANSIBLE_STDOUT_CALLBACK="default")
        managed = self.work_dir / "deployment" / "inventory.json"
        if managed.exists():
            env["ANSIBLE_INVENTORY"] += "," + str(managed)
        return env

    def inventory_hosts(self) -> set[str]:
        result = subprocess.run(["ansible-inventory", "--list"], env=self.ansible_env(), capture_output=True, text=True, timeout=60)
        if result.returncode != 0:
            raise NodeUpgradeError(f"读不了执行器的 inventory：{result.stderr.strip()[-500:]}")
        return set((json_codec.loads(result.stdout).get("_meta") or {}).get("hostvars") or {})

    def run(self, job: dict[str, Any]) -> tuple[str, dict[str, str], str | None]:
        job_id, version = job["id"], job["version"]
        pending: list[str] = []
        lock = threading.Lock()

        def say(text: str) -> None:
            with lock:
                pending.append(text if text.endswith("\n") else text + "\n")

        def flush() -> None:
            with lock:
                text, pending[:] = "".join(pending), []
            if text:
                try:
                    self._request("POST", f"/upgrader/jobs/{job_id}/log", {"text": text})
                except Exception as error:  # noqa: BLE001 — 日志丢一段不影响升级本身
                    log.warning("log upload failed job=%s: %s", job_id, error)

        stop = threading.Event()

        def pump() -> None:
            while not stop.wait(1.0):
                flush()

        pumper = threading.Thread(target=pump, daemon=True)
        pumper.start()
        try:
            missing = sorted(set(job["node_ids"]) - self.inventory_hosts())
            if missing:
                raise NodeUpgradeError(f"执行器 inventory 里没有这些节点：{', '.join(missing)}；请运维先在 CP 主机的 inventory.ini 里补上")
            with tempfile.TemporaryDirectory(dir=self.work_dir) as tmp:
                tar = Path(tmp) / f"kwork-execution-node-{version}.tar"
                say(f"下载镜像 {version}（{job['size']} 字节）…")
                sha256 = self._download(version, tar)
                if sha256 != job["sha256"]:
                    raise NodeUpgradeError("下载到的镜像包哈希与 CP 登记的不一致")
                verify_signature(load_public_key(), version, sha256, job["signature"])
                say("镜像签名校验通过")
                variables = Path(tmp) / "vars.json"
                variables.write_text(json_codec.dump_text({"version": version, "image_tar": str(tar), "image_sha256": sha256}))
                command = ["ansible-playbook", PLAYBOOK, "--limit", ",".join(job["node_ids"]), "-e", f"@{variables}"]
                process = subprocess.Popen(command, env=self.ansible_env(), stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
                timer = threading.Timer(JOB_TIMEOUT_SEC, process.kill)
                timer.start()
                results: dict[str, str] = {}
                try:
                    assert process.stdout is not None
                    for line in process.stdout:
                        say(line)
                        match = _RECAP_RE.match(line)
                        if match:
                            results[match.group(1)] = "failed" if int(match.group(2)) or int(match.group(3)) else "succeeded"
                    code = process.wait()
                finally:
                    timer.cancel()
            for node_id in job["node_ids"]:
                results.setdefault(node_id, "failed" if code else "succeeded")
            if code:
                return "failed", results, f"ansible-playbook 退出码 {code}，详情见日志"
            return "succeeded", results, None
        except Exception as error:  # noqa: BLE001 — 任何失败都要回报给 CP，不能让任务卡在 running
            say(f"失败：{error}")
            message = error.message if isinstance(error, NodeUpgradeError) else str(error)
            return "failed", {}, message
        finally:
            stop.set()
            pumper.join()
            flush()

    def loop(self) -> None:
        from awb_cp.node_installer import Installer
        self.installer = Installer(self)
        while True:
            try:
                if self.installer.busy():
                    self.installer.thread.join()
                claim = self._request("POST", "/upgrader/claim", {
                    "public_key": self.installer.public, "wait_sec": 25,
                }, timeout=35)
            except (urllib.error.URLError, OSError, ValueError) as error:
                log.warning("claim failed: %s", error)
                time.sleep(POLL_SEC)
                continue
            if not claim:
                continue
            job = claim["job"]
            if claim["kind"] == "install":
                self.installer.start(job)
                continue
            log.info("job %s: upgrade %s to %s", job["id"], ",".join(job["node_ids"]), job["version"])
            status, results, error = self.run(job)
            for _ in range(60):  # CP 重启时也要把结果交回去
                try:
                    self._request("POST", f"/upgrader/jobs/{job['id']}/finish", {"status": status, "results": results, "error": error})
                    break
                except urllib.error.HTTPError as reason:  # CP 明确拒收（任务已被收尾），重试没用
                    log.warning("finish rejected job=%s: %s", job["id"], reason)
                    break
                except (urllib.error.URLError, OSError) as reason:
                    log.warning("finish failed job=%s: %s", job["id"], reason)
                    time.sleep(POLL_SEC)
            log.info("job %s: %s", job["id"], status)


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    work_dir = Path(os.environ.get("AWB_DATA_DIR", "/data")) / "node-upgrader"
    work_dir.mkdir(parents=True, exist_ok=True)
    load_public_key()  # 公钥读不到就别起来
    Upgrader(
        os.environ["AWB_CONTROL_PLANE_URL"],
        os.environ["AWB_UPGRADER_TOKEN"],
        Path(os.environ.get("AWB_UPGRADER_DIR", "/etc/kwork/ansible")),
        work_dir,
    ).loop()


if __name__ == "__main__":
    main()
