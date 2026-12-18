# sys_menu 管理菜单入口 seed

给「基础数据管理系统」(subsystem_id=1) 在顶级「系统设置」(WEB_SYSSET, menu_id=17) 下新增三个菜单入口：

| menu_id | menu_code | 菜单名 | 触发的前端面板 | sort |
|---------|-----------|--------|----------------|------|
| 18 | WEB_ROLEMANAGER | 角色管理 | RoleManagePanel | 10 |
| 19 | WEB_USERMANAGER | 用户管理 | UserManagePanel | 11 |
| 20 | WEB_MENUMANAGER | 菜单管理 | MenuManagePanel | 12 |

前端 `SubsystemPage.vue` 已按 `menu_code`/`menu_name` 绑定这三个面板，导入后刷新页面即可在侧边栏「系统设置」下看到并点开。

## 导入方式二选一

### 方式 A：SQL（psql / pgAdmin / DBeaver）
```bash
psql "host=192.168.1.100 port=<dbport> dbname=<db> user=<user>" -f seed/sys_menu_admin.sql
```
- 文件已含 `SET client_encoding TO 'UTF8';`
- menu_id 显式给 18/19/20；若该列是序列生成，执行文件末尾注释里的 `setval(...)` 同步序列。
- 也可改用文件内「备选方案 A」让序列自动分配 id。

### 方式 B：HTTP API（走后端 192.168.1.100:12345）
在**项目根目录**执行（payload 是 UTF-8 文件，用 `@文件` 发送，避免 shell 转码）：
```bash
curl -s -X POST http://192.168.1.100:12345/api/sys_menu/add -H "Content-Type: application/json" -d @seed/api-payloads/role.json
curl -s -X POST http://192.168.1.100:12345/api/sys_menu/add -H "Content-Type: application/json" -d @seed/api-payloads/user.json
curl -s -X POST http://192.168.1.100:12345/api/sys_menu/add -H "Content-Type: application/json" -d @seed/api-payloads/menu.json
```
- 该表通用 add **必须显式带 menu_id**（payload 里已带 18/19/20），否则 `db insert failed`。

## 验证
```bash
curl -s -X POST http://192.168.1.100:12345/api/sys_menu/list -H "Content-Type: application/json" -d '{"where":{"subsystem_id":"1"}}'
```
应看到 parent_id=17 下多出 角色管理 / 用户管理 / 菜单管理 三条，中文正常无乱码。

## 重要：编码坑（务必避免）
不要在 Windows Git Bash 里用**内联中文**直接 `curl -d '{...中文...}'`——shell 会按 GBK 传字节，
PostgreSQL 按 UTF-8 存/读会报 `invalid byte sequence for encoding "UTF8": 0xbd` 并写入乱码。
一律用 UTF-8 文件 + `-d @文件`（方式 B）或 SQL 文件（方式 A）。

## 回滚
```sql
DELETE FROM sys_menu WHERE menu_id IN (18,19,20);
```
