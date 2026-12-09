import { CollectionAttributes } from '../Collection'
import {
  canSeeCollection,
  hasAccess as hasCollectionAccess,
  isAdminUser,
} from '../Collection/access'
import { isCommitteeMember } from '../Committee'
import { Ownable } from '../Ownable'
import { Item } from './Item.model'
import { FullItem } from './Item.types'

/**
 * Checks if an item is accessible publicly.
 * @param eth_address - The address of the user to check access against.
 * @param item - The item that we're checking access to.
 * @param collection - The collection (if exists) of the item to check access to.
 */
export async function hasPublicAccess(
  eth_address: string,
  item: FullItem,
  collection?: CollectionAttributes
): Promise<boolean> {
  if (item.is_published) {
    return true
  }

  return hasAccess(eth_address, item.id, collection)
}

export async function canSeeItem(
  eth_address: string,
  item: FullItem,
  collection?: CollectionAttributes
): Promise<boolean> {
  if (isAdminUser(eth_address)) {
    return true
  }

  return collection
    ? canSeeCollection(eth_address, collection)
    : hasAccess(eth_address, item.id)
}

/**
 * Checks if an item is accessible.
 * The access to an item that has a collection is the access to its collection.
 * @param eth_address - The address of the user to check access against.
 * @param itemId - The id of the item that we're checking access to.
 * @param collection - The collection (if exists) of the item to check access to.
 */
export async function hasAccess(
  eth_address: string,
  itemId: string,
  collection?: CollectionAttributes
): Promise<boolean> {
  if (collection) {
    return hasCollectionAccess(eth_address, collection)
  }

  const [isOwner, isCommittee] = await Promise.all([
    new Ownable(Item).isOwnedBy(itemId, eth_address),
    isCommitteeMember(eth_address),
  ])

  return isOwner || isCommittee
}
