# 口袋账本

个人财务看板。手机浏览器打开，可以添加到主屏幕。不逐笔记账：定期报一次各账户余额，只显示能算准的数（余额相加、工资条核对、信用卡账单），不做靠推算得出的花销和攒满日期；工资条、个税截图、信用卡账单、余额截图、语音或文字都可以直接「扔进来」，AI 识别后弹一张确认卡，确认了才记账。

- **首页**：人民币净资产（下面拆成现金、投资、待收回，加起来正好是总数；澳币按澳元原数单独列）、应急金进度、最近一张工资条的实发差额和近期净资产走势。
- **明细**：净资产走势、工资条（自动按累计预扣法核对个税）、信用卡账单分类。
- **更多**：扔进来的记录（识别出的摘要和记下的数）、账户、设置。图片只在识别时用，识别完就丢弃，不保存；文字会留着。
- **复制给 AI**：一点就复制当前资产、工资条和信用卡账单分类的 Markdown，粘贴到豆包、Gemini 或 Claude 就能接着聊。

「记余额」只需填写变动的账户。选日期后，输入框显示截至当天的余额，留空沿用原值，清零请填 0。补记不会改写之后已有的快照。两端同时手动修改同一账户时，如果原余额已变化，保存会提示重新核对。

没配 AI 时「扔进来」不出现，用首页「记余额」手动记。信用卡分类按币种分别合计，退款按负数计入。

数据存在服务器的一个 SQLite 文件里，一份备份就能搬家。

## 在 Mac 上预览

需要 Node.js 22.16 或更新版本，无 npm 依赖。

```sh
npm start
```

打开 [http://127.0.0.1:4180](http://127.0.0.1:4180)。本机模式数据在 `data/ledger.sqlite`，仅监听本机。

导入整理好的历史数据（只能导入空账本）：

```sh
npm run import -- private/seed.json
```

`private/` 已被 `.gitignore` 忽略。**真实数据不要提交到仓库。**

## AI 识别

识别用兼容 OpenAI 接口的模型，在 `.env` 里配置。模型名以各家控制台为准。

只认文字的模型（如 DeepSeek）：图片先在本机或服务器上用 tesseract 转成文字再发送。Docker 镜像已内置；在 Mac 上预览需要先 `brew install tesseract tesseract-lang`。

```sh
AI_BASE_URL=https://api.deepseek.com
AI_MODEL=deepseek-chat
AI_IMAGES=ocr
AI_API_KEY=你的 key
```

能看图的模型识别账单更准，把 `AI_IMAGES` 改成 `vision`：

```sh
# 豆包（火山方舟）
AI_BASE_URL=https://ark.cn-beijing.volces.com/api/v3
# 或通义千问（阿里云百炼）
# AI_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1
AI_IMAGES=vision
```

扔进来的文字、图片（OCR 模式下只发图片转出的文字）和账户名、余额会发送给模型服务商。图片在手机上先压缩，很长的账单截图会自动切成几段；服务器识别完就丢弃图片，不写进账本和备份。不配置 AI 也能用：首页「记余额」可以手动更新。

## 在轻量服务器上运行

1. 在项目目录运行 `npm run credentials`，把登录密码存进密码管理器，服务器 `.env` 只放生成的哈希。
2. 复制 `.env.example` 为 `.env`，填 HTTPS 域名、密码哈希和 AI 配置。`chmod 600 .env`。
3. `docker compose up -d --build`。容器监听服务器本机 `127.0.0.1:4180`，数据在 Compose 卷 `ledger-data`。
4. 在 Nginx 给账本子域名配置 HTTPS 和反向代理。识别可能要几十秒，图片也比较大：

```nginx
location / {
    client_max_body_size 40m;
    proxy_read_timeout 120s;
    proxy_pass http://127.0.0.1:4180;
    proxy_set_header Host $http_host;
}
```

在服务器上导入历史数据：

```sh
docker compose run --rm --no-deps -v "$PWD/private:/private:ro" ledger node import-seed.mjs /private/seed.json
```

## GitHub 自动发布

推送到 `main` 后，GitHub Actions 跑完测试才通过 SSH 请求发布该提交。腾讯云从 GitHub 拉取同一个提交，在单独的目录构建镜像。账本继续使用现有 `.env` 和 `pf-personal-finance_ledger-data` 数据卷，原有 Nginx 转发和 HTTPS 地址保持固定。

首次启用需要在已有账本的腾讯云服务器上配置一次。

1. 单独生成一把 Ed25519 发布密钥。从已复核版本取出 `ops/` 的两个脚本，将公钥上传到服务器。以现有部署用户运行安装脚本，将参数替换为站点目录、HTTPS 域名和上传的公钥路径：

   ```sh
   bash ops/install-deploy-key.sh /home/ubuntu/pf-personal-finance finance.jimmyuuu.com /tmp/ledger-actions.pub
   ```

2. 在 GitHub 仓库的 `production` 环境中配置 `TENCENT_HOST`、`TENCENT_USER`、`TENCENT_DEPLOY_KEY` 和 `TENCENT_KNOWN_HOSTS`。发布私钥放在 GitHub Secret 中，主机公钥使用已核验的 SSH 记录。环境只允许 `main` 部署。
3. 在 Actions 手动运行一次 `Deploy ledger to Tencent Cloud`，确认发布日志里的提交与线上运行版本一致。后续推送到 `main` 会自动发布。

发布前会在服务器 `.deploy/pre-release.sqlite` 保留一份备份。新容器启动后检查运行的镜像、数据卷和 HTTPS 登录保护。检查失败会重启上一版容器，回退过程沿用原数据卷。

## 备份和搬家

容器运行日志按 5 MB 轮换，保留 3 份。账本日期默认按北京时间计算，可通过 `LEDGER_TIMEZONE` 配置。

服务每天自动在数据卷的 `backups/` 里存一份 SQLite 备份，保留最近 14 天（`LEDGER_BACKUP_DAYS` 可改，须为正整数）。它和账本在同一块盘上，防误操作，不防丢机器，所以还要定期拿一份到别处：

```sh
snapshot="ledger-$(date -u +%Y%m%dT%H%M%SZ).sqlite"
(umask 077; set -C; docker compose exec -T ledger node backup.mjs --stdout > "$snapshot")
```

加密后放到另一台设备或网盘。换机时把源码、`.env` 和最新备份复制到新机器，用空数据卷恢复：

```sh
docker compose build ledger
docker compose run --rm -T --no-deps ledger node restore.mjs < ledger-backup.sqlite
docker compose up -d --no-build
```

恢复会校验备份，并拒绝覆盖已有账本。新机器上需要重新登录。

## 测试

```sh
npm test
```

用假的 AI 接口跑完整流程（识别、确认、去重、上下文包、备份恢复），并用造出来的工资数字验证个税引擎。本地有 `private/tax_test_cases.json` 时会额外用真实工资条核对。
