# 口袋账本

个人记账网页，手机浏览器可添加到主屏幕。账户和流水存在服务器的 SQLite 中。用人民币或澳元查看收支、资产账户余额和信用卡待还。

## 在 Mac 上预览

需要 Node.js 22.16 或更新版本，无 npm 依赖。

```sh
npm start
```

打开 [http://127.0.0.1:4180](http://127.0.0.1:4180)。本机模式默认使用 `data/ledger.sqlite`，仅监听本机。设置 `LEDGER_PASSWORD_HASH` 可以在本机预览登录流程。

先添加账户及期初余额。信用卡消费记在信用卡账户上，还款走「转账／还款」。记错时在「流水」撤销。当月支出按原币汇总。

## 在轻量服务器上运行

1. 在项目目录运行 `npm run credentials`。把生成的登录密码保存到密码管理器。服务器的 `.env` 只需要保存生成的哈希。
2. 复制 `.env.example` 为 `.env`。填实际 HTTPS 域名和密码哈希。启用 DeepSeek 文字整理时，在同一文件填 API key。让 `.env` 只对部署用户可读。
3. 执行 `docker compose up -d --build`。容器通过服务器本机的 `127.0.0.1:4180` 接收反向代理请求。数据在 Compose 卷 `ledger-data` 中，重新构建或更换容器时继续使用这个卷。
4. 给账本子域名配置 DNS 和 HTTPS。现有 Nginx 可以在该子域名的 HTTPS 虚拟主机配置下列代理，其余站点沿用各自配置。

```nginx
location / {
    client_max_body_size 4m;
    proxy_pass http://127.0.0.1:4180;
    proxy_set_header Host $http_host;
}
```

手机用 HTTPS 地址打开，iPhone 从 Safari 的分享菜单选择「添加到主屏幕」。Android 从 Chrome 的菜单选择「安装应用」或「添加到主屏幕」。

## 整理记账草稿

「记一笔」里可以选择用文字或截图整理。手机键盘的语音输入可以填进文字框。Compose 镜像内置中英文 OCR，在服务器上从 PNG 或 JPEG 提取文字。点击「用 DeepSeek 整理」会把文字和账户名称发送给 DeepSeek，生成一笔待核对草稿。草稿需在表单里确认后保存。

## 备份和搬家

本机通过 SQLite 在线备份命令生成一个独立副本。目标路径须为新文件。

```sh
npm run backup -- /path/to/ledger-backup.sqlite
```

Compose 部署可在线生成副本，再取回到服务器的备份目录。将备份加密后复制到另一台设备或备份存储。

```sh
docker compose exec -T ledger node backup.mjs /tmp/ledger-backup.sqlite
docker compose cp ledger:/tmp/ledger-backup.sqlite ./ledger-backup.sqlite
docker compose exec -T ledger rm /tmp/ledger-backup.sqlite
```

换机时，在新机器用相同项目名创建 Compose 容器和数据卷，保持账本容器停止。把备份复制到卷中，命名为 `ledger.sqlite`，所有者 UID 和 GID 为 1000，文件权限为 `0600`。新机器的 `.env` 可以沿用原哈希或生成新凭据。先核对恢复后的账户和最近流水，再停旧机的写入、恢复最后一份备份并切换域名。迁移后重新登录。
