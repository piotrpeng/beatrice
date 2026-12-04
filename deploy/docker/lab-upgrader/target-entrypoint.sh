#!/bin/sh
# 给执行器准备好它要的三样（SSH 私钥、known_hosts、inventory），写进两边共享的卷，再起 sshd。
set -eu
dir=/upgrader
[ -f "$dir/id_ed25519" ] || ssh-keygen -q -t ed25519 -N '' -f "$dir/id_ed25519"
install -d -m 700 -o deploy -g deploy /home/deploy/.ssh
install -m 600 -o deploy -g deploy "$dir/id_ed25519.pub" /home/deploy/.ssh/authorized_keys
echo "node-upgrade-target $(cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub)" > "$dir/known_hosts"
# node_b 故意不写 --init：生产 inventory 漏写过，playbook 必须自己补上（U-06）。
cat > "$dir/inventory.ini" <<'INV'
[nodes]
node_a ansible_host=node-upgrade-target node_container=kwork-node-a node_run_args="--init -p 8789:8788"
node_b ansible_host=node-upgrade-target node_container=kwork-node-b node_run_args="-p 8790:8788"

[nodes:vars]
ansible_user=deploy
ansible_become=true
ansible_python_interpreter=/usr/local/bin/python3
node_ready_retries=2
node_ready_delay=1
INV
state=/var/lib/fake-docker
mkdir -p "$state/containers"
for name in kwork-node-a kwork-node-b; do
  [ -f "$state/containers/$name" ] || echo kwork-execution-node:lab > "$state/containers/$name"
done
touch "$state/calls.log"
exec /usr/sbin/sshd -D -e
