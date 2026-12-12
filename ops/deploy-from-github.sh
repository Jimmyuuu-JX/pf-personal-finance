#!/usr/bin/env bash
set -euo pipefail
umask 077

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

[[ $# == 2 ]] || fail '用法：deploy-personal-finance <站点目录> <HTTPS 域名>'
site_dir=$(cd -- "$1" && pwd -P)
domain=$2
[[ $domain =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]+$ ]] || fail '域名无效'
[[ ${SSH_ORIGINAL_COMMAND:-} =~ ^deploy\ ([a-f0-9]{40})$ ]] || fail '只接受 deploy 加完整提交 SHA'
release_sha=${BASH_REMATCH[1]}

repo=https://github.com/Jimmyuuu-JX/pf-personal-finance.git
project=pf-personal-finance
volume=${project}_ledger-data
state_dir=$site_dir/.deploy
[[ -f $site_dir/.env && -f $site_dir/compose.yaml ]] || fail '现有站点缺少 Compose 配置'
mkdir -p -- "$state_dir/releases"
exec 9>"$state_dir/lock"
flock -w 30 9 || fail '已有发布任务运行'

ledger_container() {
  docker ps -q \
    --filter "label=com.docker.compose.project=$project" \
    --filter label=com.docker.compose.service=ledger
}

mounted_volume() {
  docker inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{if eq .Type "volume"}}{{.Name}}{{end}}{{end}}{{end}}' "$1"
}

https_status() {
  curl --noproxy '*' --silent --show-error --output /dev/null --write-out '%{http_code}' \
    --connect-timeout 3 --max-time 5 --resolve "$domain:443:127.0.0.1" "https://$domain$1"
}

confirmed() {
  local expected_image=$1 container home_status dashboard_status
  container=$(ledger_container) && [[ $container =~ ^[0-9a-f]{12,64}$ ]] &&
    [[ $(mounted_volume "$container") == "$volume" ]] &&
    [[ $(docker inspect --format '{{.Image}}' "$container") == "$expected_image" ]] &&
    home_status=$(https_status /) && [[ $home_status == 200 ]] &&
    dashboard_status=$(https_status /api/dashboard) && [[ $dashboard_status == 401 ]]
}

wait_for_release() {
  local attempt
  for ((attempt = 1; attempt <= 20; attempt++)); do
    if confirmed "$1"; then return 0; fi
    sleep 1
  done
  return 1
}

current=$(ledger_container)
[[ $current =~ ^[0-9a-f]{12,64}$ ]] || fail '找不到唯一的线上账本容器'
[[ $(mounted_volume "$current") == "$volume" ]] || fail '线上账本的数据卷与预期不符'
previous_image=$(docker inspect --format '{{.Image}}' "$current")
previous_dir=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$current")
[[ $previous_dir == "$site_dir" || $previous_dir == "$state_dir"/releases/* ]] || fail '线上账本来自未知目录'
[[ -f $previous_dir/compose.yaml ]] || fail '找不到当前版本的 Compose 文件'
confirmed "$previous_image" || fail '当前账本 HTTPS 或登录保护检查失败'

source_repo=$state_dir/source.git
[[ -d $source_repo ]] || git init --bare --quiet "$source_repo"
git -C "$source_repo" fetch --quiet --no-tags --depth=1 "$repo" +refs/heads/main:refs/heads/main
[[ $(git -C "$source_repo" rev-parse refs/heads/main) == "$release_sha" ]] || fail '该提交已不是 GitHub main 最新版本'
if [[ $previous_dir == "$state_dir/releases/$release_sha".* ]]; then
  printf '已在运行 %s\n' "$release_sha"
  exit 0
fi
release_dir=$(mktemp -d "$state_dir/releases/$release_sha.XXXXXXXX")
# Docker COPY preserves source file modes for the unprivileged Node user.
git -C "$source_repo" archive "$release_sha" | tar -x --same-permissions --no-same-owner -C "$release_dir"

# Explicit external mount keeps Compose from creating a fresh ledger volume.
override=$state_dir/compose.release.yaml
cat > "$override" <<'COMPOSE'
services:
  ledger:
    image: ${PF_RELEASE_IMAGE:?Missing release image}
    volumes:
      - ledger-data:/data
volumes:
  ledger-data:
    external: true
    name: ${PF_LEDGER_VOLUME:?Missing existing ledger volume}
COMPOSE

compose() {
  local source=$1 image=$2
  shift 2
  PF_RELEASE_IMAGE=$image PF_LEDGER_VOLUME=$volume \
    docker compose --project-name "$project" --project-directory "$source" \
      --env-file "$site_dir/.env" -f "$source/compose.yaml" -f "$override" "$@"
}

release_image=$project:production
rollback_image=$project:rollback
docker tag "$previous_image" "$rollback_image"
compose "$release_dir" "$release_image" config --quiet
compose "$release_dir" "$release_image" build ledger
expected_image=$(docker image inspect --format '{{.Id}}' "$release_image")

# Save the SQLite snapshot before replacing the running service.
backup=$(mktemp "$state_dir/pre-release.XXXXXXXX")
if ! docker exec "$current" node /app/backup.mjs --stdout > "$backup" || [[ ! -s $backup ]]; then
  rm -f -- "$backup"
  fail '上线前备份失败，线上账本未切换'
fi
mv -f -- "$backup" "$state_dir/pre-release.sqlite"

rollback() {
  trap - HUP INT TERM
  printf '%s\n' '发布检查失败，恢复上一版容器' >&2
  compose "$previous_dir" "$rollback_image" up -d --no-build ledger &&
    wait_for_release "$previous_image"
}

trap 'if rollback; then exit 1; else exit 2; fi' HUP INT TERM
if ! compose "$release_dir" "$release_image" up -d --no-build ledger || ! wait_for_release "$expected_image"; then
  rollback || fail '回退后的账本未通过检查，请检查线上容器'
  fail '上一版已恢复，本次发布失败'
fi
trap - HUP INT TERM
printf '已发布 %s\n' "$release_sha"
