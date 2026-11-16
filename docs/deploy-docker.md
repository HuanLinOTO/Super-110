# 容器部署

一台机器、一个容器、一份 profile 种子。镜像自包含：**首次启动不联网**，要联网
的三处下载（apt、npm、Playwright）都在 build 阶段。

裸机部署的手工步骤见 [`deploy.md`](./deploy.md)，那是同一套东西没有容器时的样子。

## 形状

- 构建上下文是**仓库根**，`deploy/Dockerfile` 分两段。builder 里 `pnpm install`
  + `pnpm build`；runtime 只留编译产物、profile 种子、全局 `dsh` 和 Playwright
  的 Chromium。
- `deploy/profile/` 是 production profile 的模板。容器第一次启动时整份复制进
  `$DSH_HOME/profiles/prod`，之后它是卷里的东西——升级镜像不动它，WebUI 设置页
  写回的配置也留在这儿。
- `$DSH_HOME/local.patch.yml` 是**这台机器自己的覆盖层**，凭据只写在这里。
  它作为 `--patch` 叠在 profile 之上，不入仓库也不入镜像；放在 `DSH_HOME` 根下
  而不是 `profiles/` 里，所以 `SUPER110_RESET_PROFILE=1` 重建 profile 时不会被
  一起冲掉。这一层的规矩和 profile patch 一样：**按 id 覆写会整块替换 config，
  必须重述全部键**。
- 容器用 **host 网络**，不是图省事：OneBot 实现在宿主机 `127.0.0.1:23001`，反代
  在宿主机 `127.0.0.1:3080`，桥接网络里这两个地址都指向容器自己。

## 起

```sh
cd deploy
cp .env.example .env        # 填 SUPER110_LLM_API_KEY
docker compose up -d --build
docker compose logs -f
```

日志里要看到三样，少一样就是没起来：

1. `[super110] seeding profile 'prod' -> /srv/super110-dsh/profiles/prod`（只有第一次）
2. `[super110/onebot/default] ... connected to ws://127.0.0.1:23001`
3. `super cannot use: ...`（这一行在说明 router 的工具面被收窄过）

然后 `https://s110.pko.svcfusion.com/` 打得开。

## 反代与证书

容器启动时要带 `SUPER110_PUBLIC_HOST`（compose 里已经写好）。dsh 的 `/api` 有一道
Host/Origin 栅栏，只认监听器绑定的那个地址；反代之后浏览器送来的是公开域名，不
声明它就会变成**页面照常打开、右下角一直「连接中断，正在重试」**——症状看不出跟
域名有关，这也是它值得单独写一句的原因。

`deploy/nginx/s110.pko.svcfusion.com.conf` 是完整的站点配置。放到

```
/opt/1panel/apps/openresty/openresty/conf/conf.d/
```

三处和普通站点不同，都是长连接要求的：`Upgrade`/`Connection` 透传、
`proxy_buffering off`（SSE 被 nginx 攒着，面板就一次吐出几秒前的状态）、
`proxy_read_timeout 3600s`。

证书用机器上已有的 acme.sh（ZeroSSL，ec-256）：

```sh
acme.sh --issue -d s110.pko.svcfusion.com \
  --webroot /opt/1panel/apps/openresty/openresty/root \
  --server zerossl --keylength ec-256

acme.sh --install-cert -d s110.pko.svcfusion.com --ecc \
  --key-file       /opt/1panel/apps/openresty/openresty/www/sites/s110.pko.svcfusion.com/ssl/privkey.pem \
  --fullchain-file /opt/1panel/apps/openresty/openresty/www/sites/s110.pko.svcfusion.com/ssl/fullchain.pem \
  --reloadcmd      "docker exec 1Panel-openresty-NJWy nginx -s reload"
```

`--install-cert` 会把续期钩子写进 acme.sh 自己的配置，之后每次续期自动 reload。

## 凭据放哪

不放进 `deploy/profile/`，因为那个目录进仓库。写 `$DSH_HOME/local.patch.yml`：

```yaml
- id: super110-feishu
  disabled: false
  config:
    mode: websocket
    appId: cli_xxx
    appSecret: xxx
    # …重述全部键，否则被清空…
```

改完 `docker compose restart`。启动日志里会出现 `[super110] local overlay: …`，
没有这一行就是文件不在那个路径上。

走 `.env` 的是**环境变量型**凭据（`SUPER110_LLM_API_KEY`、`NEARTOKEN_API_KEY`）：
插件配置里只写变量名，值由 compose 的 `env_file` 注入容器。走
`local.patch.yml` 的是**配置字段型**凭据（飞书的 `appId`/`appSecret`、GitHub 的
`token`）：这些字段在各自 schema 里是普通字符串，没有 `apiKeyEnv` 那种间接。

## 准入名单

`listenMode` / `listen` / `owners` 只有一处，在 `deploy/profile/cordis.patch.yml`
的 `super110-core` 行里。名单之外的入站消息在内核就被丢掉，不进模型也不进票据板，
日志里是 `[super110] dropped not-listening from …`。

平台前缀不能省——同一个数字在 QQ 和飞书上是两个地方。群号、私聊号、飞书
`chat_id`（`oc_` 开头）、飞书 `open_id`（`ou_` 开头）混在一张表里，靠前缀区分。

改这个要 `SUPER110_RESET_PROFILE=1` 重建 profile 才生效：它在种子模板里，不在
`local.patch.yml` 里。

## 升级

```sh
git pull && git archive --format=tar.gz -o /tmp/src.tar.gz HEAD
scp /tmp/src.tar.gz <host>:/root/super110/src.tar.gz
ssh <host> 'cd /root/super110 && cp -a src src.prev && rm -rf src && mkdir src \
  && tar -xzf src.tar.gz -C src && cp -a src.prev/deploy/.env src/deploy/.env \
  && cd src/deploy && docker compose up -d --build'
```

**`deploy/.env` 不在仓库里**（gitignore），所以 `rm -rf src` 会把它一起删掉，而
compose 第一时间报的是 `env file /root/super110/src/deploy/.env not found`——看起来像
「新版本坏了」，其实只是凭据文件没了。上面那条命令先留一份 `src.prev` 再拷回来；
`SUPER110_LLM_API_KEY` 与 `NEARTOKEN_API_KEY` 就在那个文件里，丢了要去 New API 重新取。

改了 `deploy/profile/` 想让它生效，重建时带一次 `SUPER110_RESET_PROFILE=1`：它
会删掉卷里的 profile 再复制一份新的。**会话与会话历史不在 profile 里**，在
`$DSH_HOME/sessions`，那份不会被删。

## 排障

| 现象 | 原因 |
|---|---|
| 容器起来就退，日志一行 `ERR_PNPM_*` | 只在 build 阶段出现。看 `docker compose build` 的输出，不看容器日志 |
| `dsh 包解析不到` | profile 里的 `@super110/*` 符号链接指向了错误的位置。它们是绝对路径，指向 `/opt/super-110/packages/*`；`SUPER110_RESET_PROFILE=1` 重建一次 |
| 面板打开是 502 | 容器没起或 `webserver.host` 不是 `127.0.0.1`/`0.0.0.0`。host 网络下反代打的是宿主机的 3080 |
| 面板能开但一直转圈 | 反代没关 `proxy_buffering`，SSE 被攒住了 |
| 页面能打开，右下角一直「连接中断，正在重试」 | 公开域名没进 `--trusted-host`：`SUPER110_PUBLIC_HOST` 没设或设错。页面是静态的，能开；断的是 `/api` |
| 忘了这次的 token | `docker logs super110 2>&1 \| grep 'dsh web:'`。token 每个进程新生成一个，重启就换 |
| OneBot 连不上 | `endpoint` 要和容器所在网络里的 OneBot 实现一致。host 网络下就是宿主机地址；桥接网络下 127.0.0.1 是容器自己 |
| build 卡在 apt | 换 `--build-arg APT_MIRROR=...`；见 Dockerfile 顶部为什么默认走 http |
