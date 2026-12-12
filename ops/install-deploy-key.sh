#!/usr/bin/env bash
set -euo pipefail
umask 077

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

[[ $# == 3 ]] || fail '用法：bash ops/install-deploy-key.sh <站点目录> <HTTPS 域名> <公钥文件>'
site_dir=$(cd -- "$1" && pwd -P)
domain=$2
[[ $site_dir =~ ^/[a-zA-Z0-9/_-]+$ && $domain =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]+$ ]] || fail '目录或域名格式无效'
[[ -f $site_dir/compose.yaml && -f $site_dir/.env ]] || fail '找不到现有站点配置'
ssh-keygen -l -f "$3" > /dev/null
read -r key_type key_data _ < "$3"
[[ $key_type == ssh-ed25519 && $key_data =~ ^[A-Za-z0-9+/]+={0,2}$ ]] || fail '请提供账本专用的 Ed25519 公钥'

script_dir=$(cd -- "$(dirname -- "$0")" && pwd -P)
entrypoint=/usr/local/sbin/deploy-personal-finance
authorization="restrict,command=\"$entrypoint $site_dir $domain\" $key_type $key_data pf-personal-finance-actions"
install -d -m 700 "$HOME/.ssh"
keys=$HOME/.ssh/authorized_keys
touch -- "$keys"
chmod 600 -- "$keys"
if awk -v key="$key_data" '
  { for (i = 1; i <= NF; i++) if ($i == key) found = 1 }
  END { exit !found }
' "$keys" && ! grep -Fxq -- "$authorization" "$keys"; then
  fail '这把公钥已有其他授权，请生成独立的发布密钥'
fi
sudo install -m 755 -- "$script_dir/deploy-from-github.sh" "$entrypoint"
if ! grep -Fxq -- "$authorization" "$keys"; then
  printf '\n%s\n' "$authorization" >> "$keys"
fi
printf '%s\n' '账本发布公钥已安装'
