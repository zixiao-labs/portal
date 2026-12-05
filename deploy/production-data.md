# 轻量服务器上的 PostgreSQL 和 Redis

本方案只用于 Portal 与数据库在**同一台**服务器时。`zixiao-portal-backend` 是专用 Docker bridge，数据库不发布宿主机端口。Redis 只做缓存，默认关闭所有登录；PostgreSQL 持久化到命名卷，`postgres` 只能在容器内以同名系统用户通过 Unix socket 登录。应用使用单独的 `portal` 账号。

## 安装配置（首次，已安装可跳过）

将 [production-data](production-data/) 目录的无密钥配置文件安装到部署用户的 `~/zixiao-portal-data-services/`，权限 `0700`。服务器使用 Docker Snap 时不要改成隐藏目录，否则 Compose 可能无法读取。以部署用户运行：

```bash
cd ~/zixiao-portal-data-services
# 官方 PostgreSQL 镜像首次启动所需，正常运行时管理员不使用此密码。
(umask 022; set -C; openssl rand -hex 32 > postgres-bootstrap)
cp -n redis/users.disabled.acl redis/users.acl
docker compose up -d --wait
```

`postgres-bootstrap` 和 `redis/users.acl` 在主机上的父目录受 `0700` 保护，文件在容器内以只读方式挂载。不要复制这些文件进仓库、日志或镜像。只在项目目录首次安装时运行上面的生成命令；不要重新创建或删除 PostgreSQL 数据卷。

## 手动初始化应用密码

在**你自己的交互式 Workbench 终端**操作，不要把密码发到线程里，也不要作为命令行参数。用密码管理器为两项分别生成 64 位小写十六进制随机密码（32 随机字节），这样写入连接 URL 时无需转义。

用轻量应用服务器控制台的 **Workbench 一键连接**，以 `admin` 登录。先单独执行下面这行。`sudo -n` 不会询问密码；如果报 `a password is required`，先运行 `whoami` 确认当前账号，必要时请已有权限的维护人员执行，不要输入数据库密码。

```bash
sudo -n -H -u portal-deploy bash -c 'cd "$HOME/zixiao-portal-data-services" && exec bash --noprofile --norc -i'
```

进入子 Shell 后，执行：

```bash
# 按提示输入两次 PostgreSQL 密码；不要使用 ALTER ROLE ... PASSWORD 明文。
docker compose exec --user postgres postgres psql -X -d portal -c '\password portal'

# 按提示输入两次另一个密码。脚本只把 SHA-256 写入 Redis 的 ACL 文件。
bash set-redis-password.sh
docker compose restart redis
```

用以下命令验证认证，同样在提示时输入密码。第一条应返回当前 schema `portal`，第二条应返回 `PONG`。`docker compose ps` 不应显示数据库端口的宿主机映射。

```bash
docker compose exec postgres psql -h 127.0.0.1 -U portal -d portal -W -c 'SELECT current_schema()'
docker compose exec redis redis-cli --user portal --askpass ping
```

在 GitHub `production` 环境配置：

| 类型 | 名称 | 值 |
| --- | --- | --- |
| Secret | `DATABASE_URL` | `postgresql://portal:<PostgreSQL密码>@postgres:5432/portal` |
| Secret | `REDIS_URL` | `redis://portal:<Redis密码>@redis:6379` |
| Variable | `PORTAL_DATA_NETWORK` | `zixiao-portal-backend` |

这里的服务名只在同一台主机的专用 Docker 网络里解析。连接不经过宿主机端口；若以后迁到另一台主机，不要沿用这个 URL 或网络配置，请改用私网与 TLS。

**如果是现有 SQLite 门户，不要运行 `db:setup` 或手工建表。** 初始化密码不会停机；完成后按[切换手册](database-cutover.md)停写、备份并导入。数据库容器的生命周期独立于 Portal 发布；不要使用 `docker compose down -v`，并为 PostgreSQL 单独配置定期备份。

## 升级到 PostgreSQL schema 5

通行密钥需要 PostgreSQL schema 5。新安装和 SQLite 导入直接使用 schema 5，无需此步骤。现有 schema 1–4 的部署预检会拒绝启动新版，不会自动修改数据库。从 schema 4 升级会为现有账户生成不含个人信息的 WebAuthn 用户标识，并添加密钥与挑战表；现有账户、会话和授权不变。

1. 安排维护窗口，停止所有连接目标数据库的旧版 Portal 实例，并备份 PostgreSQL。不要用旧版 Portal 访问迁移后的数据库。
2. 使用**新版**镜像、同一份部署环境文件和数据网络，执行 `node scripts/db.mjs migrate`。例如（`revision` 是新版镜像的 Git 提交 SHA）：

   ```sh
   docker run --rm --pull never --network zixiao-portal-backend \
     --env-file /path/to/portal.env "zixiao-portal:$revision" node scripts/db.mjs migrate
   ```

3. 启动或重新执行新版部署。从 schema 2 或 3 升级保留现有应用、授权对象、回调地址和凭据；已签发的 Access Token 可继续使用至过期或撤销，但只有授权码或设备码兑换时才会签发 Refresh Token。从 schema 1 升级额外补上授权对象设置：仅含 `docs:read` 的应用继续向所有账户开放，含写权限的应用改为仅注册者可用，其非注册者授权失效。切回仅支持旧 schema 的镜像需要恢复升级前备份；镜像回滚不会回滚数据库。
