/* 配置上载落库（协议 9.4.4，V1.31；V1.34 扩表）：把信号机应答的各表数据写入中心库。
 * 映射口径：协议读口径（3.1.x 字段表 + 附录A/B/C）与库编码已对齐（V1.32 变更记录明确
 * "协议文档附录C/字段表已与库编码对齐"），**编码原样直存、不做换算**（经复核修正）：
 * - dev_info → biz_signal_machine update：mfr→supplier、spcMode→model、idenCode→ident_code、
 *   doorCheck→door_detect、subnet→netmask、gw→gateway、lon/lat→经纬度、ctype→comm_interface、
 *   cip/cport/yft/art/三个版本号/fac_date/cfg_date 同名；dev_id（编号后端管理）、lip（归路口表）不落库
 * - lamp_group → biz_channel_lightgroup：[lid,ltype,dir,lans,turn]→[group_no,type,approach,
 *   lane_nos,turn]（V1.38 行扩为 5 元素：位置4=灯组转向 1~15，与 3.1.2/3.2.2 一致，
 *   非法/缺失回退 1=直行；lane_nos 逗号串→JSON 数组）
 * - detector → biz_channel_detector（sync 全量覆盖）：dtype 附录C=库口径（1线圈/2视频/3地磁/
 *   4微波/5RFID/6雷视一体机/9其他）原样直存；target 文字拆解为库 3 位 '0'/'1' 串
 *   （协议发 '111' 格式 0/1 串时同样按位识别、无法识别回退 '111'）
 * - channel_crosswalk → biz_channel_crosswalk：attr 1/21/22 原样；旧固件值 2 → 21 兼容
 * - channel_lane → biz_channel_lane：turn 与 feature 协议口径=库口径、原样直存
 *   （turn 11/12/13/21/22/23/24/31~34/99；14=直行+左转旧写法→21 兼容、未知→99；
 *   feature 1机动车/2非机动车/3机非混合/4行人便道/9其他、未知→9）
 * - channel_roadseg → biz_channel_roadseg：[road_no,dir,name]（1:1）
 * - intersection_basic → biz_intersection_basic（一对一 upsert）：shape/level 协议发文字或代码、
 *   库 7.10.12 双格式接受并由后端统一换算，直接透传；inter_no、name、is_main 不落库（归路口表）
 *
 * 配时 7 表 + 灯组 + 检测器（V1.34 扩表；V1.36 改整表覆盖）：
 * - phase → biz_signal_phase（整表覆盖 add）：pid→phase_no、lgmp→lightgroups、gflash/yel/ared/
 *   rflash/ming/maxg1/maxg2/extg → 8 个时长字段、cmt→phase_name（空串占位「相位N」）；
 *   dmp 检测器号数组反写 biz_channel_detector.phase_no（检测器号→关联相位号）
 * - safety → biz_signal_phase_conflict（相位 add 自动建空冲突行，按 phase_no 定位 update）：
 *   pid→phase_no、cbmp→conflict_phases；givl 绿间隔库无字段、丢弃
 * - stage → biz_signal_stage（整表覆盖 add）：sid→stage_no、cmt→stage_name（占位「阶段N」）、
 *   feature=0；子相位 [pid,ls,ee]→[phase_no,early_start,late_end]
 * - plan → biz_signal_scheme（整表覆盖 add）：plid→scheme_no、cyc→cycle_len、cidx→coord_stage_no、
 *   ofs→coord_phase_diff、pname→scheme_name（占位「方案N」）；stgs 子表 [ord,sid,dur,stype,ext_en,
 *   e_gf..e_extg]：sid→stage_no（ord 丢弃、顺序按数组次序）、e_* → 8 个扩展字段；
 *   sphs→special_phases：pid→phase_no、pstate 附录D 原样直存（0灭灯/1绿灯/2绿闪/3黄灯/4黄闪/5全红/6红闪/7红灯）
 * - transition_constraint → biz_signal_stage_transition（整表覆盖 add，V1.42 二元数组）：
 *   trans 扁平三元组 [src,dest,val] 过滤 0 值行后按源阶段分组，元素 [dest_stage_no,constraint_value]
 * - day_plan → biz_signal_dayplan（整表覆盖 add）：dpid→dayplan_no、cmt→dayplan_name（占位「日计划N」）；
 *   时段 [pno,hr,min,plid,rmode]：hr/min 补零拼 hh:mm→start_time、plid→scheme_no、
 *   rmode→ctrl_mode（附录E 1~19 与库一致、透传）、pno 丢弃
 * - schedule → biz_signal_schedule（整表覆盖 add）：scid→schedule_no、smon/sday/emon/eday 补零拼 MM-DD→
 *   start_md/end_md、week→weekday、dpid→dayplan_no、name→schedule_name（空串占位「调度N」）；
 *   stype=4（20999 调度）库不支持、跳过并提示；pri/wk/mon/day 位图丢弃
 * V1.36 落库口径：dev_info 走 biz_signal_machine/update（行与共用关系绑定不删除重建）；
 * 其余 13 表整表覆盖——先对该路口逐表 delete 再 add（配时 7 表主表删除自动级联清子表；
 * 删除按引用逆序：调度→日计划→方案→过渡约束→阶段→相位，避开 11.1 引用阻断）；
 * add 按 11.9 引用方后建：灯组→检测器→相位→冲突→方案→日计划→阶段→过渡约束→调度。
 * 方案参数 9 表由界面整组勾选（要么全上载要么全不上），故整组批处理落库。 */
import { dbList, dbAdd, dbUpdate, dbDelete, dbSync } from './request'

/* 检测器类型合法集（附录C=库 detector_type 口径，1~6/9 原样直存，非法落 9） */
const DET_TYPES = [1, 2, 3, 4, 5, 6, 9]

/* 协议 turn（3.1.14=库 7.15.2 口径）→ 库 turn：合法值原样直存；
 * 14=直行+左转（3.2.14 写入旧写法）→21 兼容；未知 → 99 */
const LANE_TURNS = [11, 12, 13, 21, 22, 23, 24, 31, 32, 33, 34, 99]
function mapTurn(t) {
  const v = Number(t)
  if (LANE_TURNS.includes(v)) return v
  if (v === 14) return 21
  return 99
}

/* 协议 feature（3.1.14=库 7.15.2 口径）→ 库 feature：
 * 1=机动车 2=非机动车 3=机非混合 4=行人便道 9=其他，原样直存、未知→9 */
const LANE_FEATURES = [1, 2, 3, 4, 9]
function mapFeature(v) {
  const n = Number(v)
  return LANE_FEATURES.includes(n) ? n : 9
}

/* 协议 target → 库 3 位 targets（依次机动车/非机动车/行人，'1'=支持）：
 * 0/1 串格式（3.1.4 字段表口径）原样识别；文字格式（示例口径）按关键词拆解；
 * 两者都无法识别时默认 '111' */
function mapTargets(t) {
  const s = String(t ?? '').trim()
  if (/^[01]{3}$/.test(s)) return s
  const bits = ['0', '0', '0']
  if (s.includes('非机动车')) bits[1] = '1'
  else if (s.includes('机动车')) bits[0] = '1'
  if (s.includes('行人')) bits[2] = '1'
  const out = bits.join('')
  return out === '000' ? '111' : out
}

/* 协议 shape/level → 库：协议发文字（3.1.16 示例）或代码（'24'/'11' 等），
 * 库 7.10.12 双格式接受、后端统一换算为代码，非空直接透传 */

/* 协议特殊相位灯色（附录D 0-7）原样直存 */

const pad2 = (v) => String(Number(v) || 0).padStart(2, '0')

function toStr(v) {
  return v == null ? '' : String(v)
}

function numList(v) {
  if (Array.isArray(v)) return v.map(Number).filter(n => n >= 1 && n <= 99)
  const s = String(v ?? '').trim()
  if (!s) return []
  return s.split(',').map(x => Number(x.trim())).filter(n => n >= 1 && n <= 99)
}

/* 整表覆盖删除（V1.36）：list 该路口现有主行 → 逐行 delete by 主键；返回删除行数 */
async function deleteAll(dbTable, idField, intersectionId) {
  const res = await dbList(dbTable, { intersection_id: intersectionId }).catch(() => null)
  const rows = (res && res.rows) || []
  for (const old of rows) {
    await dbDelete(dbTable, { [idField]: old[idField] })
  }
  return rows.length
}

/* 渠化 1:N 表先删后增：deleteAll → 逐行 add */
async function replaceAll(dbTable, idField, intersectionId, rows) {
  await deleteAll(dbTable, idField, intersectionId)
  for (const r of rows) {
    await dbAdd(dbTable, r)
  }
}

async function persistDevInfo(iid, Data) {
  const res = await dbList('biz_signal_machine', { intersection_id: iid })
  const sig = (res.rows || [])[0]
  if (!sig || sig.signal_id == null) throw new Error('未找到该路口绑定的信号机')
  const d = {}
  if (Data.mfr != null) d.supplier = toStr(Data.mfr)
  if (Data.spcMode != null) d.model = toStr(Data.spcMode)
  if (Data.idenCode != null) d.ident_code = toStr(Data.idenCode)
  if (Data.doorCheck != null) d.door_detect = String(Number(Data.doorCheck) === 1 ? 1 : 0)
  if (Data.ctype != null && [1, 2, 3].includes(Number(Data.ctype))) d.comm_interface = String(Number(Data.ctype))
  if (Data.subnet) d.netmask = toStr(Data.subnet)
  if (Data.gw) d.gateway = toStr(Data.gw)
  const lng = toStr(Data.lon).trim()
  const lat = toStr(Data.lat).trim()
  if (lng && lat) { d.longitude = lng; d.latitude = lat }
  if (Data.cip) d.cip = toStr(Data.cip)
  const cport = Number(Data.cport)
  if (Data.cport != null && cport > 0) d.cport = cport
  const yft = Number(Data.yft)
  if (Data.yft != null && Number.isFinite(yft)) d.yft = yft
  const art = Number(Data.art)
  if (Data.art != null && Number.isFinite(art)) d.art = art
  if (Data.hw_ver) d.hw_ver = toStr(Data.hw_ver)
  if (Data.sw_ver) d.sw_ver = toStr(Data.sw_ver)
  if (Data.db_ver) d.db_ver = toStr(Data.db_ver)
  /* 日期协议可能为 'YYYY/MM/DD-hh:mm:ss'（后端双格式归一），空值不传 */
  if (Data.fac_date) d.fac_date = toStr(Data.fac_date)
  if (Data.cfg_date) d.cfg_date = toStr(Data.cfg_date)
  await dbUpdate('biz_signal_machine', { signal_id: sig.signal_id }, d)
}

async function persistLampGroup(iid, Data) {
  const lamp = Array.isArray(Data.lamp) ? Data.lamp : []
  const rows = lamp.filter(Array.isArray).map(l => ({
    intersection_id: iid,
    group_no: Number(l[0]),
    type: Number(l[1]),      /* 位置1 = ltype 灯组类型（附录A） */
    approach: Number(l[2]),  /* 位置2 = dir 进口方向（附录B） */
    lane_nos: numList(l[3]), /* 位置3 = lans 控制车道号逗号串 */
    /* 位置4 = turn 灯组转向（V1.38，3.1.2/3.2.2 一致：1~15），非法/缺失回退 1=直行 */
    turn: (Number(l[4]) >= 1 && Number(l[4]) <= 15) ? Number(l[4]) : 1,
  }))
  await replaceAll('biz_channel_lightgroup', 'lightgroup_id', iid, rows)
  return rows.length
}

async function persistDetector(iid, Data) {
  const det = Array.isArray(Data.det) ? Data.det : []
  const rows = det.filter(Array.isArray).map(t => ({
    detector_no: Number(t[0]),
    /* dtype 附录C=库口径（1线圈/2视频/3地磁/4微波/5RFID/6雷视/9其他），原样直存、非法落 9 */
    detector_type: DET_TYPES.includes(Number(t[1])) ? Number(t[1]) : 9,
    flow_period: Number(t[2]),
    occupancy_period: Number(t[3]),
    position: Number(t[4]) === 2 ? 2 : 1,
    targets: mapTargets(t[5]),
    stop_dist: Number(t[6]),
    lane_nos: Number(t[7]) >= 1 ? [Number(t[7])] : [],
    cross_nos: Number(t[8]) >= 1 ? [Number(t[8])] : [],
  }))
  /* 检测器表支持 sync 全量覆盖（7.15.4），phase_no 未传落 0（取消关联） */
  await dbSync('biz_channel_detector', iid, rows)
  return rows.length
}

async function persistCrosswalk(iid, Data) {
  const cw = Array.isArray(Data.crosswalk) ? Data.crosswalk : []
  const rows = cw.filter(Array.isArray).map(c => ({
    intersection_id: iid,
    cross_no: Number(c[0]),
    approach: Number(c[1]),
    attr: Number(c[2]) === 2 ? 21 : Number(c[2]),
  }))
  await replaceAll('biz_channel_crosswalk', 'crosswalk_id', iid, rows)
  return rows.length
}

async function persistLane(iid, Data) {
  const lanes = Array.isArray(Data.lane) ? Data.lane : []
  const rows = lanes.filter(Array.isArray).map(l => ({
    intersection_id: iid,
    lane_no: Number(l[0]),
    approach: Number(l[1]),
    attr: Number(l[2]),
    turn: mapTurn(l[3]),
    feature: mapFeature(l[4]),
    azimuth: Number(l[5]),
    wait_zone: Number(l[6]) === 1 ? 1 : 0,
    functions: toStr(l[7]),
  }))
  await replaceAll('biz_channel_lane', 'lane_id', iid, rows)
  return rows.length
}

async function persistRoadseg(iid, Data) {
  const rds = Array.isArray(Data.roadseg) ? Data.roadseg : []
  const rows = rds.filter(Array.isArray).map(r => ({
    intersection_id: iid,
    roadseg_no: Number(r[0]),
    direction: Number(r[1]),
    roadseg_name: toStr(r[2]).trim() || `路段${Number(r[0])}`,
  }))
  await replaceAll('biz_channel_roadseg', 'roadseg_id', iid, rows)
  return rows.length
}

async function persistBasic(iid, Data) {
  const b = Array.isArray(Data.ibasic) ? Data.ibasic : []
  const d = {}
  /* ibasic = [inter_no, name, shape, level, is_key, is_main, lng, lat, elev]；
     shape/level 协议发文字或代码、库双格式接受，非空直接透传 */
  const shape = toStr(b[2]).trim()
  if (shape) d.intersection_shape = shape
  const level = toStr(b[3]).trim()
  if (level) d.intersection_level = level
  if (b[4] != null) d.is_key = String(Number(b[4]) === 1 ? 1 : 0)
  const lng = toStr(b[6]).trim()
  const lat = toStr(b[7]).trim()
  if (lng && lat) { d.longitude = lng; d.latitude = lat }
  const elev = toStr(b[8]).trim()
  if (elev) d.elevation = elev
  if (!Object.keys(d).length) return 0
  const res = await dbList('biz_intersection_basic', { intersection_id: iid }).catch(() => null)
  const exist = res && (res.rows || [])[0]
  if (exist) {
    await dbUpdate('biz_intersection_basic', { intersection_id: iid }, d)
  } else {
    d.intersection_id = iid
    await dbAdd('biz_intersection_basic', d)
  }
  return 1
}

/* ===== 方案参数 9 表（V1.34 扩表；V1.36 改整表覆盖，整组批处理落库见 persistSchemeGroup） ===== */

/* phase（3.1.3）行 [pid, lgmp, gflash, yel, ared, rflash, ming, maxg1, maxg2, extg, dmp, cmt]
 * → biz_signal_phase 整表覆盖 add；dmp 反写检测器表关联相位号（biz_channel_detector.phase_no） */
async function persistPhaseRows(iid, Data) {
  const rows = (Array.isArray(Data.phase) ? Data.phase : []).filter(Array.isArray)
  for (const r of rows) {
    await dbAdd('biz_signal_phase', {
      intersection_id: iid,
      phase_no: Number(r[0]) || 0,
      phase_name: toStr(r[11]).trim() || `相位${Number(r[0])}`,
      green_flash_time: Number(r[2]) || 0,
      yellow_time: Number(r[3]) || 0,
      allred_time: Number(r[4]) || 0,
      red_flash_time: Number(r[5]) || 0,
      min_green: Number(r[6]) || 0,
      max_green: Number(r[7]) || 0,
      max_green2: Number(r[8]) || 0,
      ext_green_time: Number(r[9]) || 0,
      lightgroups: (Array.isArray(r[1]) ? r[1] : []).map(Number).filter(n => n >= 1),
    })
  }
  /* dmp：相位 pid 关联的检测器号列表 → 更新对应检测器行的 phase_no */
  const detRes = await dbList('biz_channel_detector', { intersection_id: iid }).catch(() => null)
  const detByNo = new Map(((detRes && detRes.rows) || []).map(d => [String(d.detector_no), d]))
  for (const r of rows) {
    const pid = Number(r[0])
    const dmp = (Array.isArray(r[10]) ? r[10] : []).map(Number).filter(n => n >= 1)
    for (const dn of dmp) {
      const det = detByNo.get(String(dn))
      if (det) await dbUpdate('biz_channel_detector', { detector_id: det.detector_id }, { phase_no: pid })
    }
  }
  return rows.length
}

/* safety（3.1.6）行 [pid, cbmp, givl] → biz_signal_phase_conflict：
 * 相位 add 自动建空冲突行（11.7），按冲突行 phase_no 定位（update where phase_id），
 * cbmp→conflict_phases；givl 丢弃 */
async function persistSafety(iid, Data) {
  const rows = (Array.isArray(Data.safety) ? Data.safety : []).filter(Array.isArray)
  const res = await dbList('biz_signal_phase_conflict', { intersection_id: iid }).catch(() => null)
  const byNo = new Map(((res && res.rows) || []).map(r => [String(r.phase_no), r]))
  let count = 0
  for (const r of rows) {
    const row = byNo.get(String(Number(r[0])))
    if (!row) continue /* 对应相位不存在（相位表数据异常），跳过该行 */
    const cbmp = (Array.isArray(r[1]) ? r[1] : []).map(Number).filter(n => n >= 1)
    await dbUpdate('biz_signal_phase_conflict', { phase_id: row.phase_id }, { conflict_phases: cbmp })
    count++
  }
  return count
}

/* stage（3.1.5）行 [sid, cmt, phases] → biz_signal_stage 整表覆盖 add；
 * 子相位 [pid, ls, ee] → [phase_no, early_start(晚启动), late_end(早结束)] */
async function persistStageRows(iid, Data) {
  const rows = (Array.isArray(Data.stage) ? Data.stage : []).filter(Array.isArray)
  for (const r of rows) {
    await dbAdd('biz_signal_stage', {
      intersection_id: iid,
      stage_no: Number(r[0]) || 0,
      stage_name: toStr(r[1]).trim() || `阶段${Number(r[0])}`,
      feature: 0,
      phases: (Array.isArray(r[2]) ? r[2] : []).filter(Array.isArray).map(p => ({
        phase_no: Number(p[0]) || 0,
        early_start: Number(p[1]) || 0,
        late_end: Number(p[2]) || 0,
      })),
    })
  }
  return rows.length
}

/* plan（3.1.9）行对象 {plid, cyc, cidx, ofs, pname, stgs, sphs} → biz_signal_scheme 整表覆盖 add；
 * stgs 子项 [ord, sid, dur, stype, ext_en, e_gf..e_extg]：sid→stage_no（ord 丢弃） */
async function persistPlanRows(iid, Data) {
  const rows = (Array.isArray(Data.plan) ? Data.plan : []).filter(p => p && typeof p === 'object')
  for (const p of rows) {
    await dbAdd('biz_signal_scheme', {
      intersection_id: iid,
      scheme_no: Number(p.plid) || 0,
      scheme_name: toStr(p.pname).trim() || `方案${Number(p.plid)}`,
      cycle_len: Number(p.cyc) || 1,
      coord_stage_no: Number(p.cidx) || 0,
      coord_phase_diff: Number(p.ofs) || 0,
      stages: (Array.isArray(p.stgs) ? p.stgs : []).filter(Array.isArray).map(s => ({
        stage_no: Number(s[1]) || 0,
        stage_time: Number(s[2]) || 0,
        stage_type: Number(s[3]) === 32 ? 32 : 16,
        ext_flag: Number(s[4]) === 1 ? 1 : 0,
        green_flash_time: Number(s[5]) || 0,
        yellow_time: Number(s[6]) || 0,
        allred_time: Number(s[7]) || 0,
        red_flash_time: Number(s[8]) || 0,
        min_green: Number(s[9]) || 0,
        max_green: Number(s[10]) || 0,
        max_green2: Number(s[11]) || 0,
        ext_green_time: Number(s[12]) || 0,
      })),
      special_phases: (Array.isArray(p.sphs) ? p.sphs : []).filter(Array.isArray).map(h => ({
        phase_no: Number(h[0]) || 0,
        phase_status: Math.max(0, Math.min(7, Number(h[1]) || 0)),
      })),
    })
  }
  return rows.length
}

/* transition_constraint（3.1.10，V1.42）→ biz_signal_stage_transition 整表覆盖 add：
 * 上载 trans 为扁平三元组 [src_sid,dest_sid,convalue]（旧嵌套 [sid,[[目标,值],...]] 作废）；
 * 过滤 convalue=0 行（可直接跳转不入库），按源阶段分组、目标阶段去重，
 * 11.8 接口 transitions 元素为二元数组 [dest_stage_no,constraint_value]。 */
async function persistTransitionRows(iid, Data) {
  const rows = (Array.isArray(Data.trans) ? Data.trans : []).filter(Array.isArray)
  const bySrc = new Map()
  for (const r of rows) {
    const val = Number(r[2]) || 0
    if (val === 0) continue
    const src = Number(r[0]) || 0
    const dest = Number(r[1]) || 0
    if (!bySrc.has(src)) bySrc.set(src, new Map())
    bySrc.get(src).set(dest, val)
  }
  for (const [src, destMap] of bySrc) {
    const transitions = [...destMap.entries()].sort((a, b) => a[0] - b[0])
    await dbAdd('biz_signal_stage_transition', {
      intersection_id: iid,
      stage_no: src,
      transitions,
    })
  }
  return bySrc.size
}

/* day_plan（3.1.11）行 [dpid, cmt, periods] → biz_signal_dayplan 整表覆盖 add；
 * 时段 [pno, hr, min, plid, rmode]：hr/min 补零→start_time、plid→scheme_no、rmode→ctrl_mode */async function persistDayPlanRows(iid, Data) {
  const rows = (Array.isArray(Data.dplan) ? Data.dplan : []).filter(Array.isArray)
  for (const r of rows) {
    await dbAdd('biz_signal_dayplan', {
      intersection_id: iid,
      dayplan_no: Number(r[0]) || 0,
      dayplan_name: toStr(r[1]).trim() || `日计划${Number(r[0])}`,
      periods: (Array.isArray(r[2]) ? r[2] : []).filter(Array.isArray).map(pd => ({
        start_time: `${pad2(pd[1])}:${pad2(pd[2])}`,
        scheme_no: Number(pd[3]) || 0,
        ctrl_mode: Number(pd[4]) || 1,
      })),
    })
  }
  return rows.length
}

/* schedule（3.1.12）行 [scid, stype, smon, sday, emon, eday, week, pri, wk, mon, day, dpid, name]
 * → biz_signal_schedule 整表覆盖 add；stype=4（20999 调度）库不支持、跳过并在结果中提示 */
async function persistScheduleRows(iid, Data) {
  const rows = (Array.isArray(Data.sched) ? Data.sched : []).filter(Array.isArray)
  let skipped = 0
  for (const r of rows) {
    if (Number(r[1]) === 4) { skipped++; continue }
    await dbAdd('biz_signal_schedule', {
      intersection_id: iid,
      schedule_no: Number(r[0]) || 0,
      schedule_name: toStr(r[12]).trim() || `调度${Number(r[0])}`,
      schedule_type: Number(r[1]) || 1,
      start_md: `${pad2(r[2])}-${pad2(r[3])}`,
      end_md: `${pad2(r[4])}-${pad2(r[5])}`,
      weekday: Number(r[6]) || 0,
      dayplan_no: Number(r[11]) || 0,
    })
  }
  return { count: rows.length - skipped, note: skipped ? `跳过 ${skipped} 条 20999 调度（库表不支持）` : '' }
}

/* 渠化 5 表逐表落库（V1.36：dev_info 走 biz_signal_machine/update，其余整表覆盖/一对一 upsert） */
const PERSISTERS = {
  dev_info: { run: persistDevInfo },
  channel_crosswalk: { run: persistCrosswalk },
  channel_lane: { run: persistLane },
  channel_roadseg: { run: persistRoadseg },
  intersection_basic: { run: persistBasic },
}

/* 把一张渠化表的上载应答数据写入中心库；返回 { count, note }（写入行数 + 可选提示）。
 * reject 时携带 Error（由调用方展示）。 */
export async function persistUploadedTable(table, intersectionId, Data) {
  const p = PERSISTERS[table]
  if (!p) throw new Error(`未知表类型：${table}`)
  const out = await p.run(Number(intersectionId), Data || {})
  if (out && typeof out === 'object') return { count: Number(out.count) || 0, note: toStr(out.note || '') }
  return { count: Number(out) || 0, note: '' }
}

/* 方案参数 9 表落库前预检（V1.42/V1.44 后端校验收紧配套）：
 * 与后端 11.4（方案阶段）/11.8（过渡约束）同口径，全部违规一次性收集后抛 Error，
 * 保证"删旧建新"开始前数据必定可写，违规时库里旧配置原样保留。
 * - V1.44（11.4）：stgs 元素 ext_en=1 时须 dur ≥ e_yel+e_ar+e_mn、e_mn ≥ e_gf；
 *   另含 11.4 既有约束：阶段号/时长 ≥0、e_mn ≤ e_mx（ext_en=0 时后端强制落 0、无需校验）
 * - V1.42（11.8）：trans 三元组 [src,dest,val] 非 0 行须 val∈1~64|255；
 *   dest 1~9999 且存在于本次上载的阶段表；val 1~64（须经阶段号）同样须存在于阶段表 */
function validateSchemeGroupData(dataByKey) {
  const errs = []

  /* 方案阶段（11.4，V1.44） */
  const plans = (Array.isArray(dataByKey.plan?.plan) ? dataByKey.plan.plan : []).filter(p => p && typeof p === 'object')
  for (const p of plans) {
    const plid = Number(p.plid) || 0
    const stages = (Array.isArray(p.stgs) ? p.stgs : []).filter(Array.isArray)
    for (const s of stages) {
      const sid = Number(s[1]) || 0, dur = Number(s[2]) || 0
      const gf = Number(s[5]) || 0, yel = Number(s[6]) || 0, ar = Number(s[7]) || 0
      const mn = Number(s[9]) || 0, mx = Number(s[10]) || 0
      if (sid < 0 || dur < 0) {
        errs.push(`方案${plid} 阶段${sid}: 阶段号与时长须 ≥0`)
        continue
      }
      if (Number(s[4]) === 1) {
        if (dur < yel + ar + mn) {
          errs.push(`方案${plid} 阶段${sid}: 使用扩展参数时阶段时长(${dur}s)不能小于黄灯+全红+最小绿(${yel + ar + mn}s)`)
        }
        if (mn < gf) {
          errs.push(`方案${plid} 阶段${sid}: 使用扩展参数时最小绿(${mn}s)不能小于绿闪(${gf}s)`)
        }
        if (mn > mx) {
          errs.push(`方案${plid} 阶段${sid}: 最小绿(${mn}s)不能大于最大绿(${mx}s)`)
        }
      }
    }
  }

  /* 过渡约束（11.8，V1.42） */
  const stageNos = new Set(
    (Array.isArray(dataByKey.stage?.stage) ? dataByKey.stage.stage : [])
      .filter(Array.isArray)
      .map(r => Number(r[0]) || 0)
  )
  const trans = (Array.isArray(dataByKey.transition_constraint?.trans) ? dataByKey.transition_constraint.trans : [])
    .filter(Array.isArray)
  for (const r of trans) {
    const src = Number(r[0]) || 0
    const dest = Number(r[1]) || 0
    const val = Number(r[2]) || 0
    if (val === 0) continue /* 可直接跳转不入库（V1.42④） */
    if (src < 1 || src > 9999) {
      errs.push(`过渡约束: 源阶段号 ${src} 须为 1~9999`)
      continue
    }
    if (!(val >= 1 && val <= 64) && val !== 255) {
      errs.push(`过渡约束 ${src}→${dest}: 约束值 ${val} 须为 1~64（须经阶段）或 255（禁止）`)
      continue
    }
    if (dest < 1 || dest > 9999) {
      errs.push(`过渡约束 ${src}→${dest}: 目标阶段号须为 1~9999`)
      continue
    }
    if (!stageNos.has(dest)) {
      errs.push(`过渡约束 ${src}→${dest}: 目标阶段 ${dest} 不在本次上载的阶段表中`)
      continue
    }
    if (val >= 1 && val <= 64 && !stageNos.has(val)) {
      errs.push(`过渡约束 ${src}→${dest}: 须经阶段 ${val} 不在本次上载的阶段表中`)
    }
  }

  if (errs.length) {
    throw new Error('上载数据未通过校验，未写入数据库：\n' + errs.slice(0, 8).join('\n')
      + (errs.length > 8 ? `\n…等共 ${errs.length} 处` : ''))
  }
}

/* 方案参数 9 表整组落库（V1.36 整表覆盖）：dataByKey 为 { lamp_group, detector, phase, safety,
 * stage, transition_constraint, plan, day_plan, schedule } 各表上载应答 Data（界面整组勾选，
 * 要么全上载要么全不上，故 9 键齐全）。流程：
 * 0. 预检（V1.42/V1.44 后端校验收紧的配套）：删旧前先按后端同口径校验方案阶段与过渡约束，
 *    违规抛 Error 中止——旧配置原样保留，不会出现"删旧完成、建新中途被后端拒绝"的半途覆盖。
 * 1. 删旧（引用逆序避开 11.1 引用阻断）：调度→日计划→方案→过渡约束→阶段→相位；
 *    相位删除自动清相位冲突行并双向清理镜像项（11.7），子表随主表级联清（11.9）；
 *    灯组/检测器属渠化表无引用阻断，各自先删后增。
 * 2. 建新（11.9 引用方后建）：灯组→检测器→相位（冲突行自动建空）→冲突集合→方案→
 *    日计划→阶段→过渡约束→调度；dmp 检测器号数组反写检测器表 phase_no。
 * 任一步失败即中止并抛 Error（整组已部分写入的结果由调用方提示用户重新上载整组覆盖）。
 * 返回 { [表key]: { count, note } }。 */
export async function persistSchemeGroup(intersectionId, dataByKey) {
  const iid = Number(intersectionId)
  const wrap = (out) => (out && typeof out === 'object')
    ? { count: Number(out.count) || 0, note: toStr(out.note || '') }
    : { count: Number(out) || 0, note: '' }

  /* 0. 预检：违规在删旧前抛出（错误信息含方案号/阶段号定位） */
  validateSchemeGroupData(dataByKey)

  /* 1. 删旧（整表覆盖，引用逆序） */
  await deleteAll('biz_signal_schedule', 'schedule_id', iid)
  await deleteAll('biz_signal_dayplan', 'dayplan_id', iid)
  await deleteAll('biz_signal_scheme', 'scheme_id', iid)
  await deleteAll('biz_signal_stage_transition', 'transition_id', iid)
  await deleteAll('biz_signal_stage', 'stage_id', iid)
  await deleteAll('biz_signal_phase', 'phase_id', iid)

  /* 2. 建新（引用方后建） */
  const out = {}
  out.lamp_group = wrap(await persistLampGroup(iid, dataByKey.lamp_group || {}))
  out.detector = wrap(await persistDetector(iid, dataByKey.detector || {}))
  out.phase = wrap(await persistPhaseRows(iid, dataByKey.phase || {}))
  out.safety = wrap(await persistSafety(iid, dataByKey.safety || {}))
  out.plan = wrap(await persistPlanRows(iid, dataByKey.plan || {}))
  out.day_plan = wrap(await persistDayPlanRows(iid, dataByKey.day_plan || {}))
  out.stage = wrap(await persistStageRows(iid, dataByKey.stage || {}))
  out.transition_constraint = wrap(await persistTransitionRows(iid, dataByKey.transition_constraint || {}))
  out.schedule = wrap(await persistScheduleRows(iid, dataByKey.schedule || {}))
  return out
}
