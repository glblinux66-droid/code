/* 区域树构建工具（源自 RoadInfoPanel，供路口树/路口列表共用）。
   输入扁平 sys_area 行，输出按 parent_id 组装、sort_order 排序的嵌套树。 */

export function normalizeArea(r) {
  return {
    area_id: r.area_id,
    parent_id: r.parent_id,
    area_name: r.area_name,
    area_code: r.area_code || '',
    division_code: r.division_code || '',
    sort_order: Number(r.sort_order) || 0,
    children: (r.children || []).map(normalizeArea),
  }
}

export function buildAreaTree(flat) {
  const map = {}
  flat.forEach(r => {
    map[r.area_id] = {
      area_id: r.area_id,
      parent_id: r.parent_id,
      area_name: r.area_name,
      area_code: r.area_code || '',
      division_code: r.division_code || '',
      sort_order: Number(r.sort_order) || 0,
      children: [],
    }
  })
  const roots = []
  flat.forEach(r => {
    const node = map[r.area_id]
    const pid = r.parent_id
    if (pid && String(pid) !== '0' && map[pid]) map[pid].children.push(node)
    else roots.push(node)
  })
  const fix = (list) => {
    list.sort((a, b) => a.sort_order - b.sort_order || String(a.area_id).localeCompare(String(b.area_id)))
    list.forEach(n => fix(n.children))
  }
  fix(roots)
  return roots
}
