/* 数据权限（区域）过滤工具。
   授权区域集合来自登录后 store.state.areas（由后台 /api/sys_user/perms 的 area_perms 得出，
   含被授权的顶级区域与其子区）。以下均为纯函数：传入待过滤数据 + 授权区域数组，
   返回仅包含具备数据权限的项，未授权的子区/区域/下属路口一律剔除。 */

export function areaIdSet(areas) {
  return new Set((areas || []).map(a => String(a.area_id)))
}

export function hasAreaPerm(areas, id) {
  if (id == null) return false
  return areaIdSet(areas).has(String(id))
}

/* 过滤扁平区域行 */
export function filterAreaRows(rows, areas) {
  const s = areaIdSet(areas)
  return (rows || []).filter(a => a && s.has(String(a.area_id)))
}

/* 过滤嵌套区域树：仅保留授权节点，并递归过滤其子节点 */
export function filterAreaTree(nodes, areas) {
  const s = areaIdSet(areas)
  const walk = (list) => (list || [])
    .filter(n => n && s.has(String(n.area_id)))
    .map(n => ({ ...n, children: walk(n.children) }))
  return walk(nodes)
}

/* 过滤路口：biz_intersection.area_id 落在授权区域内才保留 */
export function filterIntersections(rows, areas) {
  const s = areaIdSet(areas)
  return (rows || []).filter(r => r && r.area_id != null && s.has(String(r.area_id)))
}
