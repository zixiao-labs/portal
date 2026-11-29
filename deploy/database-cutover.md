# 生产数据库切换：SQLite → PostgreSQL

**先备份，再上线。** 当班维护人员应核实运行生产 Portal 的阿里云轻量应用服务器（SWAS）、容器和卷。本流程针对 `zixiao-portal` 容器的 `zixiao-portal-data:/data`，数据库为 `/data/portal.sqlite`。若来源不同，先停下并制定对应切换流程。首次切换需要维护窗口。

## 切换前

1. 保持 CD 禁用（`PORTAL_DEPLOY_ENABLED`）或通过 `production` 环境审批阻止自动切换。确认没有部署在运行，审核并测试目标提交。
2. 准备专用、空的 PostgreSQL 数据库（建议 18；UTF-8）和 Redis 7+。如部署在同一台轻量服务器，按[同机数据服务手册](production-data.md)初始化。异机服务走私网和 TLS，证书须可验证。不要暴露数据库端口到公网。
3. 在 GitHub `production` 环境设置 `DATABASE_URL` 和 `REDIS_URL`，保留原 `PORTAL_SECRET`。**不要对迁移目标运行 `db:setup`**：导入器在空 schema 中创建表和导入记录。建议先用非生产副本演练导入和验证，演练数据库与正式目标分开。

## 通过阿里云 Workbench 备份并切换

1. 使用有权限的 Workbench profile，从控制台确认 `REGION` 和 `INSTANCE_ID`。先只读核对，不打印容器环境（含密钥）：

   ```bash
   workbench list swas --region "$REGION"
   workbench exec --product swas --region "$REGION" --instance-id "$INSTANCE_ID" \
     --user-name admin --command 'sudo -n -u portal-deploy -H docker ps --filter name=^/zixiao-portal$ --format "{{.Names}} {{.Image}}"'
   ```

   可以先不停机做一份备份：运行第 3 步的命令，把末尾的 `bash` 改为 `bash -s -- --online`。它通过 SQLite 在线备份接口读取一致快照，不直接复制活动数据库文件。在线备份不作为部署输入，正式切换仍须停写后再备份一次。

2. 在**已批准的维护窗口**停止旧 Portal 和其他 SQLite 写入者，并保持停写。Docker 停止会导致服务暂时不可用。确认源卷无其他使用者：

   ```bash
   workbench exec --product swas --region "$REGION" --instance-id "$INSTANCE_ID" \
     --user-name admin --command 'sudo -n -u portal-deploy -H docker stop zixiao-portal && sudo -n -u portal-deploy -H docker ps --filter volume=zixiao-portal-data'
   ```

3. 从已审核的 Portal checkout 通过 Workbench 执行备份脚本。脚本只读挂载旧卷，处理 WAL／journal，生成独立的 SQLite 备份，验证 `quick_check` 和外键，输出 SHA-256。备份以 `0600` 留在生产轻量应用服务器的部署用户家目录，不下载、不写 GitHub 日志：

   ```bash
   backup_script=$(base64 < scripts/backup-portal-sqlite.sh | tr -d '\n')
   workbench exec --product swas --region "$REGION" --instance-id "$INSTANCE_ID" \
     --user-name admin --timeout 180 \
     --command "printf %s '$backup_script' | base64 -d | sudo -n -u portal-deploy -H bash"
   ```

   Workbench 用户若已是部署用户，去掉 `sudo -n -u portal-deploy -H`；若 `DEPLOY_USER` 不同，替换用户名。记录备份校验值及服务器上的路径；如有灾备要求，另存到组织批准的加密备份位置。不要重启旧容器，否则旧备份不能作为最终切换来源。

4. 备份成功后启用 CD，运行目标提交对应的 `Verify portal` 生产部署。脚本只接受与当前停止的旧容器 ID 和停止时间匹配的备份，先导入再运行新应用。它输出导入表的行数和 SHA-256，并保留旧卷和已停用的 `zixiao-portal-sqlite` 容器。导入是单事务，不覆盖现存数据；同一备份可安全重试，不会再次导入。旧版未再使用的 `tokens` 表只留在备份；无已绑定权限的旧 MCP 授权不会恢复。现存有效凭据仍按应用原有规则和过期时间验证。
5. 对照备份 SHA-256 与导入日志；检查 `/login`、`/docs`、`/sitemap.xml`、旧文档、新文档发布及缓存更新、GitHub 和员工邮箱登录，以及会话停用／撤销。检查 Redis 命中与 PostgreSQL 回读，确认未把权限数据写入 Redis。配置 PostgreSQL 备份并另择窗口验证恢复。

## 失败或回滚

- 导入失败：目标事务回滚，旧 SQLite 卷和备份保留。确认 PostgreSQL **尚未对外接收写入**才可手工启动旧 Portal；再次停写后重新备份。同一 SHA-256 的成功导入可以重试；如果重新备份后 SHA-256 不同，切换前应准备新的空目标，不能覆盖旧目标。
- PostgreSQL 应用已经对外接收写入：不要直接回到 SQLite，否则会丢掉新增数据，还可能恢复已撤销的凭据。首次部署脚本故意不自动重启旧版。保持写入隔离，修复 PostgreSQL 应用并重试；如必须恢复 SQLite，由维护人员制定数据和安全状态对账方案。
- 恢复 PostgreSQL 备份或手工维护文档后，重新生成 `portal_database.document_version`（`UPDATE portal_database SET document_version=gen_random_uuid() WHERE singleton;`）。这样多实例均不再读取 Redis 的旧文档版本，无需清空共享缓存。
