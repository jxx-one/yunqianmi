/**
 * Chrome 密码导入的纯文本/计数工具：
 * - normalizeImportCounts：归一化预览 / 导入接口返回的 { total, added, skipped, duplicates, invalid }
 * - buildImportResultText：结果条文案（导入完成 / 没有新增）
 * - describeNoAddReason：预览弹窗里 added=0 时的原因说明
 * 预览与正式导入共用同一组口径，保证「预览结果文案」与现有结果条衔接。
 */

/** 计数字段归一化：非数字、负数一律记为 0；skipped 至少等于重复 + 无效。 */
export function normalizeImportCounts(data) {
  const count = (value) => Math.max(0, Number(value) || 0)
  const total = count(data?.total)
  const added = count(data?.added)
  const duplicates = count(data?.duplicates)
  const invalid = count(data?.invalid)
  const skipped = Math.max(count(data?.skipped), duplicates + invalid)
  return { total, added, skipped, duplicates, invalid }
}

/** 跳过原因明细：只列出非 0 的项，避免出现「重复 0 条」。 */
function formatSkipDetail(duplicates, invalid) {
  const parts = []
  if (duplicates > 0) parts.push(`重复 ${duplicates} 条`)
  if (invalid > 0) parts.push(`无效 ${invalid} 条`)
  return parts.length > 0 ? `（${parts.join('，')}）` : ''
}

/** 现有结果条文案：导入成功时说明新增与跳过；没有新增时说明原因且不写库。 */
export function buildImportResultText(result) {
  const { total, added, skipped, duplicates, invalid } = normalizeImportCounts(result)
  const detail = formatSkipDetail(duplicates, invalid)

  if (added > 0) {
    const extra = skipped > 0 ? `，跳过 ${skipped} 条${detail}` : ''
    return `共读取 ${total} 条记录，新增 ${added} 条密码${extra}。密码与备注已加密保存。`
  }

  if (total === 0) return 'CSV 中没有可导入的密码记录；未写入任何数据。'
  if (skipped > 0) {
    return `共读取 ${total} 条记录，跳过 ${skipped} 条${detail}；没有可新增的密码，未写入任何数据。`
  }
  return `共读取 ${total} 条记录；没有可新增的密码，未写入任何数据。`
}

/** added=0 时的说明：明确重复 / 无效原因，并说明没有写入任何数据。 */
export function describeNoAddReason(result) {
  const { total, skipped, duplicates, invalid } = normalizeImportCounts(result)

  if (total === 0) return 'CSV 中没有可读取的密码记录，未写入任何数据。'

  const reasons = []
  if (duplicates > 0) reasons.push(`重复 ${duplicates} 条`)
  if (invalid > 0) reasons.push(`无效 ${invalid} 条`)

  if (reasons.length > 0 && skipped > 0) {
    return `共读取 ${total} 条记录，跳过 ${skipped} 条（${reasons.join('、')}）；没有可新增的密码，未写入任何数据。`
  }
  return `共读取 ${total} 条记录；没有可新增的密码，未写入任何数据。`
}
