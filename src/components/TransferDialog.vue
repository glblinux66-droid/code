<script setup>
/* 上载/下载弹框（协议 9.4.4 V1.34 / 9.4.5）——共享组件：
 * 基础数据管理系统「路口列表」与「方案配置页」共用同一条上载/下载路径。
 * 勾选列表分「渠化参数」「方案参数」两组（V1.36 起整组原子勾选，上载与下载同规则）：
 * 方案参数 9 表整组上载后按「整表覆盖」整组落库（删除有引用阻断、add 有外键存在性校验，
 * 整组传输才能保证删旧建新完整自洽）；下载时渠化 5 张直接逐表下发，方案 9 张整批包裹
 * 事务（txn_begin → 逐表 set_ 下发 → txn_commit）。
 * 上载完成可确认写入数据库（渠化逐表 + 方案 9 表整组覆盖，见 uploadPersist）；
 * 在线校验（9.4.4：路口须绑定通信机且在线）用 interStatus 的权威在线表。
 * props.defaultCheckAll：打开时两组默认全选（方案配置页入口）；路口列表入口默认不勾选。
 * 事件：close（请求关闭） / toast(msg, type)（结果提示，由宿主面板弹出） /
 * persisted（上载落库完成，宿主应刷新本地数据）。 */
import { ref, computed, reactive, watch } from 'vue'
import { uploadConfig, downloadConfig, downloadConfigRaw, abortTransfer, startInterStatusWs, wsReady, getOnlineStore } from '../utils/interStatus'
import { persistUploadedTable, persistSchemeGroup } from '../utils/uploadPersist'

const props = defineProps({
  open: { type: Boolean, default: false },
  mode: { type: String, default: 'upload' },        /* upload | download */
  intersection: { type: Object, default: null },     /* { intersection_id, intersection_no, intersection_name } */
  defaultCheckAll: { type: Boolean, default: false },
})
const emit = defineEmits(['close', 'toast', 'persisted'])

function toast(msg, type = 'success') { emit('toast', msg, type) }

const TRANSFER_GROUPS = [
  {
    label: '渠化参数',
    tables: [
      { key: 'dev_info', label: '信号机参数表' },
      { key: 'intersection_basic', label: '路口基本信息表' },
      { key: 'channel_roadseg', label: '路段信息表' },
      { key: 'channel_lane', label: '车道表' },
      { key: 'channel_crosswalk', label: '人行道表' },
    ],
  },
  {
    label: '方案参数',
    tables: [
      { key: 'detector', label: '检测器表' },
      { key: 'lamp_group', label: '灯组表' },
      { key: 'phase', label: '相位信息表' },
      { key: 'safety', label: '相位冲突表' },
      { key: 'stage', label: '阶段信息表' },
      { key: 'transition_constraint', label: '阶段过渡约束表' },
      { key: 'plan', label: '方案信息表' },
      { key: 'day_plan', label: '日计划表' },
      { key: 'schedule', label: '调度计划表' },
    ],
  },
]
const TRANSFER_TABLES = TRANSFER_GROUPS.flatMap(g => g.tables)
const transferBox = ref({
  checked: new Set(),
  phase: 'select',        /* select 勾选 | running 上载/下载中 | done 结果/落库 */
  items: [],              /* { key, label, status, retry, rows, message, data, saved, saveMessage } */
  cancelled: false, persisting: false, persisted: false,
})
watch(() => props.open, open => {
  if (!open) return
  transferBox.value = {
    checked: props.defaultCheckAll ? new Set(TRANSFER_TABLES.map(t => t.key)) : new Set(),
    phase: 'select', items: [], cancelled: false, persisting: false, persisted: false,
  }
}, { immediate: true })
const transferAllChecked = computed(() =>
  transferBox.value.checked.size > 0
  && TRANSFER_TABLES.every(t => transferBox.value.checked.has(t.key)))
/* 落库按钮仅上载流程显示（下载是把库中配置下发到信号机，无需写库） */
const uploadCanPersist = computed(() =>
  props.mode === 'upload'
  && transferBox.value.phase === 'done'
  && transferBox.value.items.some(i => i.status === 'success'))

/* 在线判定：interStatus 权威在线表（与基础数据/信号控制各处同源） */
function intersectionOnline() {
  const no = String(props.intersection?.intersection_no ?? '').trim()
  return Number(getOnlineStore().get(no) ?? 0) === 1
}
/* 上载/下载前校验（协议 9.4.4：路口须绑定通信机且在线）：不在线或缺少路口编号时
   拦截并提示，不允许向 center 下发该路口的参数消息 */
function transferBlockedMessage(mode) {
  const verb = mode === 'download' ? '下载' : '上载'
  if (!String(props.intersection?.intersection_no ?? '').trim()) return '该路口缺少路口编号，无法' + verb
  if (!intersectionOnline()) return '路口不在线，无法' + verb
  return ''
}

function toggleTransferAll() {
  const tb = transferBox.value
  tb.checked = transferAllChecked.value
    ? new Set()
    : new Set(TRANSFER_TABLES.map(t => t.key))
}

/* 整组原子勾选（V1.36）：checked 集合只在整组边界变化——某组要么全部勾选要么全部不选 */
function groupChecked(grp) {
  return grp.tables.every(t => transferBox.value.checked.has(t.key))
}

function toggleTransferGroup(grp) {
  const tb = transferBox.value
  const next = new Set(tb.checked)
  const on = grp.tables.every(t => next.has(t.key))
  if (on) {
    for (const t of grp.tables) next.delete(t.key)
  } else {
    for (const t of grp.tables) next.add(t.key)
  }
  tb.checked = next
}

/* 各表应答 Data 中的行数组键与行数 */
const DATA_ROW_KEY = {
  dev_info: null,
  lamp_group: 'lamp',
  detector: 'det',
  channel_crosswalk: 'crosswalk',
  channel_lane: 'lane',
  channel_roadseg: 'roadseg',
  intersection_basic: 'ibasic',
  phase: 'phase',
  safety: 'safety',
  stage: 'stage',
  plan: 'plan',
  transition_constraint: 'trans',
  day_plan: 'dplan',
  schedule: 'sched',
}
function dataRowCount(table, Data) {
  const key = DATA_ROW_KEY[table]
  if (!key) return 1
  const arr = Data && Data[key]
  if (!Array.isArray(arr)) return 0
  return 1
}

function confirmTransfer() {
  const tb = transferBox.value
  if (!tb.checked.size) return alert('请至少勾选一组参数')
  /* 确认时复核在线态（弹框打开期间状态可能变化）：不在线一律拦截，不下发任何消息 */
  const blocked = transferBlockedMessage(props.mode)
  if (blocked) {
    toast(blocked, 'error')
    return
  }
  if (props.mode === 'download') {
    runDownload()
    return
  }
  runUpload()
}

/* 逐表上载（9.4.4：一问一答，收到一张表数据后再发下一张；V1.36 5 秒超时重发，最多 3 次发送） */
async function runUpload() {
  const tb = transferBox.value
  const interId = String(props.intersection?.intersection_no ?? '').trim()
  if (!interId) {
    toast('该路口缺少路口编号，无法上载', 'error')
    return
  }
  startInterStatusWs()
  tb.phase = 'running'
  /* item 须为 reactive：循环内直接改 item.status/retry 触发实时重渲染
     （普通对象赋进 tb.items 后，本地引用改字段不会经过代理、界面会冻结在等待中） */
  tb.items = TRANSFER_TABLES
    .filter(t => tb.checked.has(t.key))
    .map(t => reactive({ key: t.key, label: t.label, status: 'pending', retry: 0, rows: 0, message: '', data: null, saved: false, saveMessage: '' }))
  const ready = await wsReady(4000)
  if (!ready) {
    for (const it of tb.items) { it.status = 'failed'; it.message = '数据推送通道连接失败，请稍后重试' }
    tb.phase = 'done'
    toast('上载失败：推送通道未就绪', 'error')
    return
  }
  for (const item of tb.items) {
    if (tb.cancelled) break
    item.status = 'uploading'
    item.retry = 0
    try {
      const res = await uploadConfig(item.key, interId, attempt => { item.retry = attempt - 1 })
      if (Number(res.result) !== 0) {
        item.status = 'failed'
        item.message = res.em || '信号机应答失败'
      } else {
        item.status = 'success'
        item.data = res.Data
        item.rows = dataRowCount(item.key, res.Data)
        item.message = `${item.rows} 行`
      }
    } catch (err) {
      item.status = 'failed'
      item.message = err.message || String(err)
    }
  }
  tb.phase = 'done'
  const ok = tb.items.filter(i => i.status === 'success').length
  const fail = tb.items.length - ok
  if (!ok) toast('上载失败：全部表未收到应答', 'error')
  else toast(fail ? `上载完成：成功 ${ok} 张，失败 ${fail} 张` : `上载完成：${ok} 张表全部成功`, fail ? 'error' : 'success')
}

/* 逐表下载（9.4.5）：把库中配置经 center 查库组装下发到信号机。
 * 顺序：先渠化参数勾选的表（直接逐表下发，单表失败不影响后续）；
 * 再方案参数勾选的表——整批包裹事务（协议 3.6.1/3.6.2）：txn_begin 开启交易跟踪，
 * 成功后逐表下发（任一表失败即停止后续、不发 txn_commit，交易不提交），
 * 全部成功后 txn_commit 校验提交（失败展示信号机校验错误 em）。 */
async function runDownload() {
  const tb = transferBox.value
  const interId = String(props.intersection?.intersection_no ?? '').trim()
  if (!interId) {
    toast('该路口缺少路口编号，无法下载', 'error')
    return
  }
  startInterStatusWs()
  tb.phase = 'running'

  /* item 须为 reactive（同 runUpload 注释：本地引用改 status/retry 要实时反映到界面） */
  const mkItem = t => reactive({ key: t.key, label: t.label, status: 'pending', retry: 0, rows: 0, message: '', data: null, saved: false, saveMessage: '' })
  const chItems = TRANSFER_GROUPS[0].tables.filter(t => tb.checked.has(t.key)).map(mkItem)
  const scItems = TRANSFER_GROUPS[1].tables.filter(t => tb.checked.has(t.key)).map(mkItem)
  const beginItem = mkItem({ key: 'txn_begin', label: '开启交易跟踪' })
  const commitItem = mkItem({ key: 'txn_commit', label: '校验并提交' })
  const hasTxn = scItems.length > 0
  tb.items = [
    ...chItems,
    ...(hasTxn ? [beginItem, ...scItems, commitItem] : []),
  ]

  const ready = await wsReady(4000)
  if (!ready) {
    for (const it of tb.items) { it.status = 'failed'; it.message = '数据推送通道连接失败，请稍后重试' }
    tb.phase = 'done'
    toast('下载失败：推送通道未就绪', 'error')
    return
  }

  /* 单步下发（一问一答、V1.36 5 秒重发×3）；raw=true 发协议 Type 原文（txn_begin/txn_commit），
     否则加 set_ 前缀（普通表）；返回是否成功 */
  const sendOne = async (item, table, message, raw = false) => {
    item.status = 'downloading'
    item.retry = 0
    try {
      const send = raw ? downloadConfigRaw : downloadConfig
      const res = await send(table, interId, attempt => { item.retry = attempt - 1 })
      if (Number(res.result) !== 0) {
        item.status = 'failed'
        item.message = res.em || '信号机应答失败'
      } else {
        item.status = 'success'
        item.message = message
      }
    } catch (err) {
      item.status = 'failed'
      item.message = err.message || String(err)
    }
    return item.status === 'success'
  }

  /* 第一批：渠化参数——直接逐表下发，单表失败不影响后续 */
  for (const item of chItems) {
    if (tb.cancelled) break
    await sendOne(item, item.key, '已下发')
  }

  /* 第二批：方案参数——txn_begin 包裹，任一步失败即停止、不提交 */
  if (hasTxn && !tb.cancelled) {
    const beginOk = await sendOne(beginItem, 'txn_begin', '已开启', true)
    if (beginOk) {
      let aborted = false
      for (const item of scItems) {
        if (tb.cancelled) { aborted = true; break }
        if (!await sendOne(item, item.key, '已下发')) { aborted = true; break }
      }
      if (!aborted && !tb.cancelled) {
        await sendOne(commitItem, 'txn_commit', '校验通过', true)
      } else if (commitItem.status === 'pending') {
        commitItem.status = 'failed'
        commitItem.message = tb.cancelled ? '已取消，未提交' : '已中止，未提交'
      }
    } else {
      /* 交易未开启：方案表与提交一律不下发 */
      for (const item of scItems) {
        if (item.status === 'pending') { item.status = 'failed'; item.message = '交易未开启，未下发' }
      }
      if (commitItem.status === 'pending') { commitItem.status = 'failed'; commitItem.message = '交易未开启，未提交' }
    }
  }
  /* 兜底：提交步骤仍未执行（如渠化阶段已取消）标记未提交 */
  if (hasTxn && commitItem.status === 'pending') {
    commitItem.status = 'failed'
    commitItem.message = tb.cancelled ? '已取消，未提交' : '未提交'
  }

  tb.phase = 'done'
  const ok = tb.items.filter(i => i.status === 'success').length
  const fail = tb.items.length - ok
  if (!ok) toast('下载失败：全部未成功', 'error')
  else toast(fail ? `下载完成：成功 ${ok} 项，失败 ${fail} 项` : `下载完成：${ok} 项全部成功`, fail ? 'error' : 'success')
}

/* 停止上载/下载：置取消标记 + 立即终止当前表在途传输（掐掉超时重发定时器，
 * 在途 Promise 以「已取消」落定，调用方循环随即收尾；旧 SQ 应答晚到按未登记忽略） */
function cancelTransfer() {
  const tb = transferBox.value
  tb.cancelled = true
  abortTransfer()
  for (const it of tb.items) {
    if (it.status === 'pending') { it.status = 'failed'; it.message = '已取消' }
  }
}

/* 确认写入数据库（V1.36 整表覆盖口径）：渠化 5 表逐表落库；方案参数 9 表整组上载
 * （组内任一表上载失败即整组不落库）后一次整组批处理——先按引用逆序删旧、再按
 * 引用次序建新（见 uploadPersist.persistSchemeGroup）。center 上载链路不写业务表。 */
const SCHEME_GROUP_KEYS = new Set(TRANSFER_GROUPS[1].tables.map(t => t.key))
async function persistUploaded() {
  const tb = transferBox.value
  if (tb.persisting) return
  const iid = Number(props.intersection?.intersection_id ?? NaN)
  if (!iid) { toast('缺少路口 ID，无法写入', 'error'); return }
  tb.persisting = true
  /* 渠化 5 表：逐表独立落库 */
  for (const item of tb.items) {
    if (SCHEME_GROUP_KEYS.has(item.key) || item.status !== 'success') continue
    try {
      const r = await persistUploadedTable(item.key, iid, item.data)
      item.saved = true
      item.saveMessage = r.count + (r.note ? `（${r.note}）` : '')
    } catch (err) {
      item.saved = false
      item.saveMessage = '写入失败：' + (err.message || err)
    }
  }
  /* 方案参数 9 表：整组原子落库（组内有上载失败表则整组跳过，避免整表覆盖删掉旧数据却回填不全） */
  const scItems = tb.items.filter(i => SCHEME_GROUP_KEYS.has(i.key))
  if (scItems.length) {
    if (scItems.some(i => i.status !== 'success')) {
      for (const item of scItems) {
        if (item.status === 'success') {
          item.saved = false
          item.saveMessage = '组内存在上载失败表，整组未写入'
        }
      }
      toast('方案参数组内有上载失败表，整组未写入（请重新上载整组）', 'error')
    } else {
      const dataByKey = {}
      for (const item of scItems) dataByKey[item.key] = item.data
      try {
        const counts = await persistSchemeGroup(iid, dataByKey)
        for (const item of scItems) {
          const r = counts[item.key] || {}
          item.saved = true
          item.saveMessage = r.count + (r.note ? `（${r.note}）` : '')
        }
      } catch (err) {
        for (const item of scItems) {
          item.saved = false
          item.saveMessage = '写入失败：' + (err.message || err)
        }
        toast('方案参数整组写入失败（数据可能不完整，请重新上载整组覆盖）', 'error')
      }
    }
  }
  tb.persisting = false
  tb.persisted = true
  const ok = tb.items.filter(i => i.saved).length
  const fail = tb.items.filter(i => i.status === 'success' && !i.saved).length
  toast(fail ? `写入完成：成功 ${ok} 张，失败 ${fail} 张` : `已写入 ${ok} 张表数据`, fail ? 'error' : 'success')
  emit('persisted')
}

/* 下载模式每行的行内状态标注（直接跟在表名后面）：正在下载（含重发次数）/ 下载成功 / 失败 */
const DL_STEP_KEYS = new Set(['txn_begin', 'txn_commit'])
function dlRowAnnotation(it) {
  if (it.status === 'pending') return '等待中'
  if (it.status === 'downloading') return it.retry > 0 ? `正在下载（已重发 ${it.retry} 次）` : '正在下载'
  if (it.status === 'success') return DL_STEP_KEYS.has(it.key) ? `成功 · ${it.message}` : '下载成功'
  return `失败：${it.message || '未知错误'}`
}

/* 上载模式右侧状态列（下载模式改为表名后行内标注，见 dlRowAnnotation） */
function transferStatusText(it) {
  const tb = transferBox.value
  if (it.status === 'pending') return '等待中'
  if (it.status === 'uploading') return it.retry > 0 ? `上载中（已重发 ${it.retry} 次）` : '上载中…'
  if (it.status === 'failed') return `失败：${it.message}`
  let t = `成功 · ${it.rows} 行`
  if (tb.persisted) t += it.saved ? ` · ${it.saveMessage}` : (it.saveMessage ? ` · ${it.saveMessage}` : ' · 未写入')
  return t
}
</script>

<template>
  <!-- 上载/下载弹框：勾选 → 逐表上载/下载（重发次数展示）→ 结果汇总 + 确认写入数据库 -->
  <div v-if="open" class="modal-mask" @click.self="$emit('close')">
    <div class="modal-box" role="dialog" aria-modal="true" :aria-label="mode === 'upload' ? '上载数据' : '下载数据'">
      <h3>{{ mode === 'upload' ? '上载数据' : '下载数据' }} — {{ intersection ? intersection.intersection_name : '' }}</h3>

      <p v-if="transferBox.phase === 'select'" class="transfer-hint">
        {{ mode === 'upload'
          ? '从信号机按组读取配置表（整组一起读取，成功后可确认写入数据库）'
          : '将数据库中该路口的配置按组下发到信号机（整组一起下发，覆盖信号机侧数据）' }}
      </p>
      <div v-if="transferBox.phase === 'select'" class="transfer-list">
        <label class="transfer-item transfer-all">
          <input type="checkbox" :checked="transferAllChecked" @change="toggleTransferAll" aria-label="全选全部参数表" />
          <span class="transfer-label">全选</span>
        </label>
        <div v-for="grp in TRANSFER_GROUPS" :key="grp.label" class="transfer-group">
          <label class="transfer-item transfer-group-head">
            <input type="checkbox" :checked="groupChecked(grp)" @change="toggleTransferGroup(grp)" :aria-label="`${grp.label}整组`" />
            <span class="transfer-label">{{ grp.label }}（{{ grp.tables.length }} 张表，整组传输）</span>
          </label>
          <div v-for="t in grp.tables" :key="t.key" class="transfer-item transfer-table-name">
            <span class="transfer-label">{{ t.label }}</span>
          </div>
        </div>
      </div>

      <div v-else class="transfer-progress">
        <div v-for="it in transferBox.items" :key="it.key" class="tp-row">
          <span class="tp-label">
            {{ it.label }}
            <span v-if="mode === 'download'" class="tp-inline" :class="it.status">{{ dlRowAnnotation(it) }}</span>
          </span>
          <span
            v-if="mode !== 'download'"
            class="tp-status"
            :class="it.status + (transferBox.persisted && it.saved ? ' saved' : '')"
          >{{ transferStatusText(it) }}</span>
        </div>
      </div>

      <div class="modal-foot">
        <template v-if="transferBox.phase === 'select'">
          <button class="btn-cancel" @click="$emit('close')">取消</button>
          <button class="btn-save" @click="confirmTransfer">确定</button>
        </template>
        <template v-else-if="transferBox.phase === 'running'">
          <button class="btn-cancel" @click="cancelTransfer">{{ mode === 'download' ? '停止下载' : '停止上载' }}</button>
        </template>
        <template v-else>
          <button
            v-if="uploadCanPersist && !transferBox.persisted"
            class="btn-save"
            :disabled="transferBox.persisting"
            @click="persistUploaded"
          >{{ transferBox.persisting ? '写入中…' : '确认写入数据库' }}</button>
          <button class="btn-cancel" @click="$emit('close')">关闭</button>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.modal-mask {
  position: absolute; inset: 0; z-index: 60;
  background: rgba(0, 0, 0, 0.55);
  display: flex; align-items: center; justify-content: center;
}
.modal-box {
  width: 340px; max-width: 90%;
  max-height: 92%; overflow-y: auto;
  background: linear-gradient(180deg, rgba(8, 32, 58, 0.985), rgba(3, 17, 34, 0.99));
  border: 1px solid rgba(111, 216, 255, 0.18);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.6);
  padding: 18px 20px; border-radius: 8px;
  font-family: 'Microsoft YaHei', 'PingFang SC', sans-serif;
}
.modal-box h3 {
  margin: 0 0 16px; font-size: 15px; color: #eaf6ff;
  letter-spacing: 2px; font-weight: 600;
  border-left: 3px solid #35b6ff; padding-left: 10px;
}
.modal-foot { display: flex; justify-content: flex-end; gap: 10px; margin-top: 18px; }
.btn-cancel {
  background: transparent; border: 1px solid rgba(255, 255, 255, 0.2);
  color: rgba(255, 255, 255, 0.7); cursor: pointer;
  font-size: 12px; font-family: inherit; padding: 7px 16px; border-radius: 4px;
}
.btn-cancel:hover { border-color: rgba(255, 255, 255, 0.5); color: #fff; }
.btn-save {
  background: #1e7ac4;
  border: 1px solid #2c94dd; color: #fff; cursor: pointer;
  font-size: 12px; font-family: inherit; letter-spacing: 1px;
  padding: 7px 18px; border-radius: 4px;
}
.btn-save:hover:not(:disabled) { background: #2a8bd0; border-color: #46a6e6; }
.btn-save:disabled { opacity: 0.5; cursor: not-allowed; }

/* === 上载/下载勾选列表 === */
.transfer-list { display: flex; flex-direction: column; }
.transfer-item {
  display: flex; align-items: center; gap: 8px;
  padding: 6px 8px; border-radius: 2px; cursor: pointer;
  color: rgba(255, 255, 255, 0.8); font-size: 12px; letter-spacing: 1px;
  transition: background 0.15s;
}
.transfer-item:hover { background: rgba(53, 182, 255, 0.06); }
.transfer-item input { accent-color: #35b6ff; width: 14px; height: 14px; cursor: pointer; flex-shrink: 0; }
.transfer-all {
  border-bottom: 1px solid rgba(148, 200, 235, 0.12);
  margin-bottom: 4px; padding-bottom: 9px;
  color: #a8d8ef; font-weight: 600;
}
.transfer-group { margin-bottom: 2px; }
.transfer-group-head {
  color: #6fd8ff; font-weight: 600; letter-spacing: 1px;
  border-bottom: 1px dashed rgba(148, 200, 235, 0.10);
}
.transfer-table-name { cursor: default; padding-left: 30px; color: rgba(255, 255, 255, 0.62); }
.transfer-table-name:hover { background: none; }

/* === 上载/下载进度与结果列表 === */
.transfer-progress { display: flex; flex-direction: column; }
.transfer-hint {
  margin: 0 0 6px;
  font-size: 11px; color: #7ea9c6; letter-spacing: 0.5px;
}
.tp-row {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 7px 4px; border-bottom: 1px solid rgba(148, 200, 235, 0.06);
}
.tp-row:last-child { border-bottom: none; }
.tp-label { font-size: 12px; color: rgba(255, 255, 255, 0.8); letter-spacing: 1px; }
.tp-inline { margin-left: 10px; font-size: 12px; letter-spacing: 0.3px; }
.tp-inline.pending { color: rgba(255, 255, 255, 0.4); }
.tp-inline.downloading { color: #35b6ff; }
.tp-inline.success { color: #35e08a; }
.tp-inline.failed { color: #ff8090; }
.tp-status { font-size: 12px; text-align: right; letter-spacing: 0.3px; }
.tp-status.pending { color: rgba(255, 255, 255, 0.4); }
.tp-status.uploading { color: #35b6ff; }
.tp-status.downloading { color: #35b6ff; }
.tp-status.success { color: #35e08a; }
.tp-status.success.saved { color: #2fd6c3; }
.tp-status.failed { color: #ff8090; }
</style>
