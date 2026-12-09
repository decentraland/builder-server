import { ThirdPartyService } from '../ThirdParty/ThirdParty.service'
import { CollectionAttributes } from './Collection.types'
import { isCommitteeMember } from '../Committee'
import { isTPCollection } from '../utils/urn'

export async function hasPublicAccess(
  eth_address: string,
  collection: CollectionAttributes
): Promise<boolean> {
  if (collection.is_published) {
    return true
  }

  return hasAccess(eth_address, collection)
}

export async function hasAccess(
  eth_address: string,
  collection: CollectionAttributes
): Promise<boolean> {
  const [isCommittee, isOwnerOrManager] = await Promise.all([
    isCommitteeMember(eth_address),
    isTPCollection(collection)
      ? ThirdPartyService.isManager(collection.third_party_id, eth_address)
      : collection.eth_address.toLowerCase() === eth_address.toLowerCase() ||
        (!!collection.is_published && isManager(eth_address, collection)),
  ])

  return isCommittee || isOwnerOrManager
}

export function isMinter(
  eth_address: string,
  collection: CollectionAttributes
): boolean {
  return (collection.minters || []).some(
    (minter: string) => minter.toLowerCase() === eth_address.toLowerCase()
  )
}

export async function canSeeCollection(
  eth_address: string,
  collection: CollectionAttributes
): Promise<boolean> {
  const isOnChainMinter =
    !isTPCollection(collection) &&
    !!collection.is_published &&
    isMinter(eth_address, collection)

  return (
    isAdminUser(eth_address) ||
    isOnChainMinter ||
    (await hasAccess(eth_address, collection))
  )
}

export function isManager(
  eth_address: string,
  collection: CollectionAttributes
): boolean {
  return collection.managers.some(
    (manager: string) => manager.toLowerCase() === eth_address.toLowerCase()
  )
}

export function isAdminUser(eth_address: string): boolean {
  return (
    (process.env.ADMIN_ADDRESSES || '')
      .split(',')
      .map((address) => address.toLowerCase())
      .includes(eth_address.toLowerCase()) || false
  )
}
