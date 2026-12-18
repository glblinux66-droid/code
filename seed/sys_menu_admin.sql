-- =============================================================================
-- 基础数据管理系统（subsystem_id = 1）系统管理菜单入口 seed
-- 挂在顶级「系统设置」(WEB_SYSSET, menu_id = 17) 之下
--
-- 目标数据库：PostgreSQL（后端 192.168.1.100:12345 所用库）
-- 本文件编码：UTF-8。执行前务必确认客户端编码为 UTF8，否则会重现
--            “invalid byte sequence for encoding UTF8” 乱码问题。
-- =============================================================================

SET client_encoding TO 'UTF8';

-- 三条菜单：角色管理 / 用户管理 / 菜单管理
-- menu_id 显式指定为 18/19/20（接续现有最大 menu_id=17）；
-- sort_order 10/11/12 接续现有最大值 9，保证排在「系统设置」展开后的顺序。
INSERT INTO sys_menu
  (menu_id, subsystem_id, parent_id, menu_code,        menu_name,   menu_url,             sort_order, status, remark)
VALUES
  (18,      1,            17,        'WEB_ROLEMANAGER', '角色管理', '/web/rolemanager',    10,        '1',    '角色及功能/数据权限授权'),
  (19,      1,            17,        'WEB_USERMANAGER', '用户管理', '/web/usermanager',    11,        '1',    '用户账号及角色分配'),
  (20,      1,            17,        'WEB_MENUMANAGER', '菜单管理', '/web/menumanager',    12,        '1',    '功能权限项(菜单)维护');

-- 若 menu_id 是由序列（SERIAL / IDENTITY）生成，插入显式 id 后请同步序列，
-- 否则后续自增新增可能与 18/19/20 冲突：
-- SELECT setval(pg_get_serial_sequence('sys_menu','menu_id'), (SELECT MAX(menu_id) FROM sys_menu));


-- =============================================================================
-- 备选方案 A：若 menu_id 自增序列默认可用，可省略 menu_id 让数据库自动分配
-- =============================================================================
-- INSERT INTO sys_menu
--   (subsystem_id, parent_id, menu_code,        menu_name,   menu_url,          sort_order, status, remark)
-- VALUES
--   (1,            17,        'WEB_ROLEMANAGER', '角色管理', '/web/rolemanager', 10,        '1',    '角色及功能/数据权限授权'),
--   (1,            17,        'WEB_USERMANAGER', '用户管理', '/web/usermanager', 11,        '1',    '用户账号及角色分配'),
--   (1,            17,        'WEB_MENUMANAGER', '菜单管理', '/web/menumanager', 12,        '1',    '功能权限项(菜单)维护');


-- =============================================================================
-- 回滚（如需撤销本次导入）
-- =============================================================================
-- DELETE FROM sys_menu WHERE menu_id IN (18, 19, 20);
-- 或按编码删除：
-- DELETE FROM sys_menu WHERE subsystem_id = 1 AND menu_code IN ('WEB_ROLEMANAGER','WEB_USERMANAGER','WEB_MENUMANAGER');
