import { env } from 'decentraland-commons'
import { CollectionAttributes } from '../Collection/Collection.types'
import { peerAPI } from '../ethereum/api/peer'
import { getItemEditorUrl, shortenAddress } from '../Forum/utils'
import { escapeSlackText, toOneLine } from '../Slack'

export { escapeSlackText, toOneLine }

export function collectionLink(collection: CollectionAttributes): string {
  const url = getItemEditorUrl({ collectionId: collection.id })
  return `<${url}|${escapeSlackText(toOneLine(collection.name))}>`
}

/** The person as a link: creators to their shop page, curators to their profile. */
export async function describeAddress(
  address: string,
  role: 'creator' | 'curator'
): Promise<string> {
  const name = await peerAPI.getProfileName(address)
  const label = name
    ? escapeSlackText(toOneLine(name))
    : shortenAddress(address)
  const origin = getSiteOrigin()
  if (!origin) {
    return label
  }
  const path =
    role === 'creator'
      ? `/shop/items/creator/${address.toLowerCase()}`
      : `/profile/${address.toLowerCase()}`
  return `<${origin}${path}|${label}>`
}

/** The shop and the profiles live on the same site as the creators app. */
function getSiteOrigin(): string {
  try {
    const { origin } = new URL(env.get('CREATORS_URL', ''))
    // A non-http(s) URL has the literal origin "null".
    return origin === 'null' ? '' : origin
  } catch (error) {
    return ''
  }
}
