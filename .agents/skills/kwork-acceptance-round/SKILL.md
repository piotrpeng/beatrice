---
name: kwork-acceptance-round
description: 在测试服务器 227 跑一轮 Kwork 验收，只跑上一轮之后新增或改动的 lab 和桌面用例，再按本轮提交给用户一张验收清单。用户说「验收」「跑一轮验收」「验收轮」，或定时任务触发时使用。
---

# Kwork 验收轮

服务端和客户端端到端验收都在测试服务器01（192.0.2.227）执行。验收轮只验证和报告，禁止通过 `host_exec` 启动或重启用户本机 `Kwork-dev`。

### 1. lab

读取开发工作区 `$(git rev-parse --git-common-dir)/kwork-acceptance-round.last`，用于计算尚未验完的提交范围。先和远端 `Kwork` 的提交比对。定时任务遇到空范围时，调用 `schedule_silence_current_run` 后结束。

用 `kwork_ssh` 在「测试服务器01」取远端最新脚本并后台运行；lab 检出里的脚本可能是旧的。

```bash
(
  cd ~/kwork-lab/repo &&
    git fetch -q origin Kwork &&
    git show FETCH_HEAD:acceptance/ci/lab_deploy.sh > ~/.lab_deploy_round.sh &&
    ACC_LOCK_OWNER="验收轮" ACC_SUITE=round ACC_LOCK_WAIT=3600 sh ~/.lab_deploy_round.sh --changed
  echo "EXIT=$?"
) > ~/acceptance-round.log 2>&1 &
```

用 `ssh_read` 检查日志直到出现 `EXIT=`。记下脚本部署的提交和用例结果。exit 75 表示 lab 仍被占用，报告持有者和未跑的范围。部署或收集失败时保留待验范围并报告原因。环境就绪且用例跑到断言时，记录通过和失败的用例，继续检查桌面部分。lab 脚本可能已经完成过同一提交，桌面范围仍从开发工作区的上一轮记录算。

### 2. 桌面

在开发工作区用 `git diff --name-only --diff-filter=AM <上一轮> <本次> -- 'acceptance/desktop/*.test.mjs'` 找出本轮变动的文件。只跑这些文件里的非周档用例。没有变动就记「本轮无桌面用例」。

有桌面用例时，按[远程测试机手册](../../../docs/guides/开发手册-远程测试机.md#21-端到端验证)在 227 运行。客户端、用例和 lab 都对齐第 1 步的提交，从检查 lab 提交到测试和清理结束持有 lab 锁。报告用例文件、编号和结果。

远程入口、同提交产物或所需的 Windows 虚拟机会话不可用时，记下未跑的用例、具体原因和恢复条件。保留上一轮记录，方便远程恢复后从同一范围补验。

### 3. 验收清单和汇报

用 `git log --no-merges --format='%h %s%n%b' <上一轮>..<本次>` 看本轮提交。同一功能合成一条，写在哪里操作、预期现象、用例编号和结果。纯内部改动写「无感知」。

汇报提交范围、lab 和桌面的通过与失败情况、未跑原因、验收清单，以及本轮新增的端到端用例和清单里的「为什么下层测不到」标签。有失败或环境阻塞时先说明受影响的用例。

两个部分都已跑完或本轮无对应变动时，把本轮提交写入 `$(git rev-parse --git-common-dir)/kwork-acceptance-round.last`。用例断言失败也算跑完，报告当轮结果；因环境不可用而没跑的保留待验范围。
