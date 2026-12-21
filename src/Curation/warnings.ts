import { ValidationFinding } from './AutoCuration.types'

/** Warning findings in a validation result payload, and how many of its items have any. */
export function countWarnings(
  payload: Record<string, unknown>
): {
  warnings: number
  itemsWithWarnings: number
  items: number
} {
  const items = Array.isArray(payload.items) ? payload.items : []
  let warnings = 0
  let itemsWithWarnings = 0
  for (const item of items as { findings?: ValidationFinding[] }[]) {
    const found = Array.isArray(item?.findings)
      ? item.findings.filter((finding) => finding?.severity === 'warning')
          .length
      : 0
    warnings += found
    itemsWithWarnings += found > 0 ? 1 : 0
  }
  return { warnings, itemsWithWarnings, items: items.length }
}
