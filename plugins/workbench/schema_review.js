const XSD = 'http://www.w3.org/2001/XMLSchema#'
const UNSPECIFIC = new Set([
  'http://www.w3.org/2002/07/owl#Thing',
  'http://www.w3.org/2002/07/owl#Nothing',
  'http://www.w3.org/2000/01/rdf-schema#Resource',
  'http://www.w3.org/2000/01/rdf-schema#Literal',
  'http://www.w3.org/2000/01/rdf-schema#Datatype',
])
const SIDES = ['domain', 'range']

const unique = values => [...new Set((values ?? []).filter(value => typeof value === 'string' && value))]
const schemaValues = (item, side) => unique([
  ...(item[`${side}_values`] ?? (item[side] ? [item[side]] : [])),
  ...(item[`${side}_includes`] ?? []),
])
const suggestions = (item, side, excluded = []) => unique([
  ...(item[`${side}_includes`] ?? []),
  ...(item[`${side}_values`] ?? (item[side] ? [item[side]] : [])),
]).filter(value => !excluded.includes(value))

export function inspectSchemaReview(elements = []) {
  const classes = new Set(elements.filter(item => item?.kind === 'class').map(item => item.id))
  const statuses = new Map(elements.map(item => [item.id, 'auto']))
  const items = []

  const mark = (item, severity) => {
    if (statuses.get(item.id) !== 'blocked') statuses.set(item.id, severity)
  }
  const issue = (item, field, severity, reason, current = [], choices = [], complex = false) => {
    mark(item, severity)
    items.push({
      id: item.id,
      kind: item.kind,
      label: item.label || item.id,
      field,
      severity,
      reason,
      current: unique(current),
      suggestions: unique(choices),
      complex,
    })
  }

  for (const item of elements) {
    if (!item || typeof item.id !== 'string' || !item.kind) continue
    if (!String(item.label ?? '').trim()) {
      issue(item, 'label', 'blocked', '缺少名称，无法安全定稿。')
    }
    if (item.kind === 'class' && item.field_states?.parent === 'pending') {
      const current = schemaValues(item, 'parent')
      issue(item, 'parent', 'review', '父类尚未确认。', current, current)
    }
    if (item.kind === 'class') continue
    if (item.kind === 'constraint') {
      const current = schemaValues(item, 'domain')
      if (!current.length) issue(item, 'domain', 'review', '约束尚未关联适用类。', current, current)
      continue
    }
    if (!['relation', 'field'].includes(item.kind)) continue

    for (const side of SIDES) {
      const current = schemaValues(item, side)
      const fieldLabel = side === 'domain' ? (item.kind === 'field' ? '适用类' : '起点类') : (item.kind === 'field' ? '数据类型' : '目标类')
      if (item.complex_fields?.includes(side)) {
        issue(item, side, 'review', `${fieldLabel}使用匿名表达式，请在高级 Turtle 视图中核对。`, current, [], true)
        continue
      }
      if (!current.length) {
        const choices = suggestions(item, side)
        const severity = item.kind === 'field' && side === 'range' ? 'review' : 'blocked'
        issue(item, side, severity, item.kind === 'field' && side === 'range'
          ? '缺少数据类型，可在定稿前补充或确认不适用。' : `缺少${fieldLabel}。`, current, choices)
        continue
      }
      const invalid = current.filter(value => UNSPECIFIC.has(value) ||
        (item.kind === 'relation' && value.startsWith(XSD)) ||
        (item.kind === 'field' && side === 'domain' && value.startsWith(XSD)) ||
        (item.kind === 'field' && side === 'range' && classes.has(value)))
      if (invalid.length) {
        const choices = suggestions(item, side, invalid)
        issue(item, side, 'blocked', `${fieldLabel}包含不适用于当前元素的类型。`, current, choices)
        continue
      }
      if (item.field_states?.[side] === 'pending') {
        issue(item, side, 'review', `${fieldLabel}已生成，但尚未确认。`, current, current)
      }
    }
  }

  const summary = { total: elements.length, auto: 0, review: 0, blocked: 0 }
  for (const status of statuses.values()) summary[status] += 1
  const order = { blocked: 0, review: 1 }
  items.sort((left, right) => (order[left.severity] - order[right.severity]) ||
    left.label.localeCompare(right.label, 'zh') || left.field.localeCompare(right.field))
  return { summary, items }
}
