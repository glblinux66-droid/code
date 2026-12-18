import { request } from './request'

/* ── 特情路线接口（协议第 12 章：POST /api/sig_special_route/<op>） ──
   主表 biz_special_route + 子表 biz_special_route_node（ON DELETE CASCADE）
   route_no 后端 serial 自增；seq_no 按 nodes 数组位置 1..N 自动生成；
   intersection_name 为名称快照，不与 biz_intersection 建外键。 */

const BASE = '/api/sig_special_route'

/** 查询：where 为空查全部；{route_no:N} 按编号过滤。应答 data 数组，每项含嵌套 nodes */
export function listSpecialRoutes(where = {}) {
  return request(`${BASE}/list`, {
    method: 'POST',
    body: JSON.stringify({ where }),
  })
}

/** 新增：data={route_name, duty_level, nodes:[...]}；应答回传 route_no */
export function addSpecialRoute(data) {
  return request(`${BASE}/add`, {
    method: 'POST',
    body: JSON.stringify({ data }),
  })
}

/** 修改：where 必含 route_no；data 可给 route_name/duty_level/nodes（nodes 全量覆盖） */
export function updateSpecialRoute(routeNo, data) {
  return request(`${BASE}/update`, {
    method: 'POST',
    body: JSON.stringify({ where: { route_no: Number(routeNo) }, data }),
  })
}

/** 删除：子表随 CASCADE 自动清理 */
export function deleteSpecialRoute(routeNo) {
  return request(`${BASE}/delete`, {
    method: 'POST',
    body: JSON.stringify({ where: { route_no: Number(routeNo) } }),
  })
}
