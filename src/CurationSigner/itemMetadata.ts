import { Emote, Wearable } from '@dcl/schemas'
import { ApprovalPlanItem } from '../Curation/AutoApproval.types'

/**
 * The metadata string the collection contract stores, the same one a curator's approval writes:
 * `version:type:name:description:category:bodyShapes`, and for emotes `:loop[:props][:outcomes]`. It is built from the
 * validated entity, not taken from the Builder.
 */
export function getOnChainMetadata(
  item: ApprovalPlanItem,
  hasProps: boolean
): string {
  const metadata = (item.metadata as unknown) as Wearable | Emote
  const emoteData =
    'emoteDataADR74' in metadata ? metadata.emoteDataADR74 : undefined
  const data = emoteData ?? (metadata as Wearable).data
  const bodyShapes = new Set<string>()
  for (const representation of data.representations) {
    for (const bodyShape of representation.bodyShapes) {
      bodyShapes.add(bodyShape.split(':').pop()!)
    }
  }
  const base = [
    1,
    emoteData ? 'e' : 'w',
    metadata.name,
    metadata.description,
    data.category,
    Array.from(bodyShapes).join(','),
  ].join(':')
  if (!emoteData) {
    return base
  }

  const hasSound = Object.keys(item.contents).some((path) =>
    path.includes('.mp3')
  )
  const props = `${hasSound ? 's' : ''}${hasProps ? 'g' : ''}`
  const outcomes = getOutcomeType(emoteData)
  return [base, emoteData.loop ? 1 : 0, props, outcomes]
    .filter((part) => part !== '')
    .join(':')
}

function getOutcomeType(
  data: Pick<
    Emote['emoteDataADR74'] & {
      outcomes?: unknown[]
      randomizeOutcomes?: boolean
    },
    'outcomes' | 'randomizeOutcomes'
  >
): string {
  if (!data.outcomes?.length) {
    return ''
  }
  if (data.outcomes.length === 1) {
    return 'so'
  }
  return data.randomizeOutcomes ? 'ro' : 'mo'
}
