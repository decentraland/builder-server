import { v4 as uuid } from 'uuid'
import { createConsoleLogComponent } from '@well-known-components/logger'
import { collectionAPI } from '../ethereum/api/collection'
import { ItemFragment } from '../ethereum/api/fragments'
import { FactoryCollection } from '../ethereum/FactoryCollection'
import { Bridge } from '../ethereum/api/Bridge'
import { isPublished } from '../utils/eth'
import { InvalidRequestError } from '../utils/errors'
import { ThirdPartyService } from '../ThirdParty/ThirdParty.service'
import { NonExistentThirdPartyError } from '../ThirdParty/ThirdParty.errors'
import { Ownable } from '../Ownable'
import {
  Item,
  ItemAttributes,
  ThirdPartyItemAttributes,
  ItemApprovalData,
} from '../Item'
import {
  UnpublishedItemError,
  InconsistentItemError,
} from '../Item/Item.errors'
import { ItemCuration, ItemCurationAttributes } from '../Curation/ItemCuration'
import {
  SlotUsageCheque,
  SlotUsageChequeAttributes,
  Cheque,
} from '../SlotUsageCheque'
import {
  CollectionCuration,
  CollectionCurationAttributes,
} from '../Curation/CollectionCuration'
import { ThirdParty } from '../ThirdParty/ThirdParty.types'
import { CurationStatus } from '../Curation'
import { decodeTPCollectionURN, isTPCollection } from '../utils/urn'
import { isCommitteeMember } from '../Committee'
import {
  getAddressFromSignature,
  getChequeMessageHash,
  toDBCollection,
} from './utils'
import {
  CollectionAttributes,
  CollectionStatusCounts,
  FullCollection,
  PublishCollectionResponse,
  ThirdPartyCollectionAttributes,
} from './Collection.types'
import {
  Collection,
  CollectionWithCounts,
  FindCollectionParams,
} from './Collection.model'
import {
  CollectionAction,
  AlreadyPublishedCollectionError,
  LockedCollectionError,
  CollectionType,
  NonExistentCollectionError,
  UnauthorizedCollectionEditError,
  WrongCollectionError,
  UnpublishedCollectionError,
  InsufficientSlotsError,
  URNAlreadyInUseError,
} from './Collection.errors'

const logger = createConsoleLogComponent().getLogger('CollectionService')

export class CollectionService {
  /**
   * Main Methods
   */

  public async getCollection(id: string): Promise<CollectionAttributes> {
    const dbCollection = await this.getDBCollection(id)

    return isTPCollection(dbCollection)
      ? this.getTPCollection(dbCollection)
      : this.getDCLCollection(dbCollection)
  }

  public async deleteCollection(collectionId: string): Promise<void> {
    const collection = await this.getDBCollection(collectionId)

    if (isTPCollection(collection)) {
      await this.checkIfThirdPartyCollectionHasPublishedItems(
        collection.id,
        CollectionAction.DELETE
      )
    } else {
      // If it's a DCL collection, we must check if it was already published
      if (await this.isDCLPublished(collection.contract_address!)) {
        throw new AlreadyPublishedCollectionError(
          collectionId,
          CollectionType.DCL,
          CollectionAction.DELETE
        )
      }
    }
    if (this.isLockActive(collection.lock)) {
      throw new LockedCollectionError(collection.id, CollectionAction.DELETE)
    }
    await Promise.all([
      Collection.delete({ id: collection.id }),
      // TODO: This should eventually be in the item's service
      Item.delete({ collection_id: collection.id }),
    ])
  }

  public async publishDCLCollection(
    dbCollection: CollectionAttributes,
    dbItems: ItemAttributes[]
  ): Promise<PublishCollectionResponse<CollectionAttributes>> {
    const remoteCollection = await collectionAPI.fetchCollection(
      dbCollection!.contract_address!
    )

    if (!remoteCollection) {
      // This might be a problem with the graph lagging but we delegate the retry logic on the client
      throw new UnpublishedCollectionError(dbCollection.id)
    }

    const items: ItemAttributes[] = [...dbItems]
    let remoteItems: ItemFragment[] = []

    const isMissingBlockchainItemIds = dbItems.some(
      (item) => item.blockchain_item_id == null
    )

    if (isMissingBlockchainItemIds) {
      remoteItems = await collectionAPI.fetchItemsByContractAddress(
        dbCollection!.contract_address!
      )

      const updates = []

      for (const [index, item] of items.entries()) {
        const remoteItem = remoteItems.find(
          (remoteItem) => Number(remoteItem.blockchainId) === index
        )
        if (!remoteItem) {
          throw new UnpublishedItemError(item.id)
        }

        items[index].blockchain_item_id = remoteItem.blockchainId
        updates.push(
          Item.update(
            { blockchain_item_id: remoteItem.blockchainId },
            { id: item.id }
          )
        )
      }

      await Promise.all(updates)
    }

    return {
      collection: Bridge.mergeCollection(dbCollection!, remoteCollection),
      items: await Bridge.consolidateItems(items, remoteItems),
    }
  }

  /**
   * Publishes a TP collection by storing the slots cheque and creating the curations for the items to be published.
   * It creates or updates the virtual CollectionCuration for the items
   * @param dbCollection - Database TP collection
   * @param dbItems - Database TP items that belong to the collection
   * @param signerAddress - The address that signed the message
   * @param cheque - The cheque object containing the data signed
   */
  public async publishTPCollection(
    itemIds: string[],
    dbCollection: ThirdPartyCollectionAttributes,
    signerAddress: string,
    cheque: Cheque
  ): Promise<PublishCollectionResponse<CollectionAttributes>> {
    // For DCL collections, once a published collection item changes, the PUSH CHANGES button appears
    // That will fire a /collections/${collectionId}/curation which will create a new CollectionCuration
    // Subsequent changes will not show the push changes button, as it's already under_review

    // For TP items, curations always exist. PUSH CHANGES should appear if the item has an approved ItemCuration and has changes in the Catalyst
    // That should fire /items/:id/curation for each item that changed

    // There'll always be a publish before a PUSH CHANGES, so this method also creates or updates the virtual CollectionCuration for the items

    if (
      !(await ThirdPartyService.isManager(
        dbCollection.third_party_id,
        signerAddress
      ))
    ) {
      throw new UnauthorizedCollectionEditError(dbCollection.id, signerAddress)
    }

    const availableSlots = await ThirdPartyService.getThirdPartyAvailableSlots(
      dbCollection.third_party_id
    )
    if (itemIds.length > availableSlots) {
      throw new InsufficientSlotsError(dbCollection.id)
    }

    const { signature, qty, salt } = cheque

    const dbItems = (await Item.findByIds(
      itemIds
    )) as ThirdPartyItemAttributes[]

    if (dbItems.length === 0) {
      throw new InvalidRequestError('Tried to publish no TP items')
    }

    if (qty !== dbItems.length) {
      throw new InvalidRequestError(
        'The check quantity is different from the amount of published items'
      )
    }

    try {
      const address = await getAddressFromSignature(
        cheque,
        dbCollection.third_party_id
      )

      if (signerAddress.toLowerCase() !== address.toLowerCase()) {
        throw new Error('Address missmatch')
      }
    } catch (error) {
      throw new InvalidRequestError(
        `Tried to publish TP items with an invalid signed message or signature. Error: ${
          (error as Error).message
        }`
      )
    }

    const collectionId = dbCollection.id
    const allTheSameCollection = dbItems.every(
      (item) => item.collection_id === collectionId
    )
    if (!allTheSameCollection) {
      throw new InvalidRequestError(
        'Cannot publish items that belong to different collections'
      )
    }

    const isPublished = await ItemCuration.findLastCreatedByCollectionIdAndStatus(
      collectionId,
      CurationStatus.PENDING
    )
    if (isPublished) {
      throw new AlreadyPublishedCollectionError(
        collectionId,
        CollectionType.THIRD_PARTY,
        CollectionAction.UPDATE
      )
    }

    const now = new Date()
    let itemCurationIds: string[] = []
    let itemCurations: ItemCurationAttributes[] = []
    let lastItemCuration: ItemCurationAttributes
    let newSlotUsageCheque: SlotUsageChequeAttributes | undefined

    try {
      newSlotUsageCheque = await SlotUsageCheque.create<SlotUsageChequeAttributes>(
        {
          id: uuid(),
          signature,
          qty,
          salt,
          collection_id: dbCollection.id,
          third_party_id: dbCollection.third_party_id,
          created_at: now,
          updated_at: now,
        }
      )

      const promises = []
      for (const item of dbItems) {
        const itemCuration: ItemCurationAttributes = {
          id: uuid(),
          item_id: item.id,
          status: CurationStatus.PENDING,
          content_hash: item.local_content_hash,
          created_at: now,
          updated_at: now,
          is_mapping_complete: item.mappings !== null,
        }
        itemCurationIds.push(itemCuration.id)
        promises.push(ItemCuration.create<ItemCurationAttributes>(itemCuration))
      }

      itemCurations = await Promise.all(promises)
      lastItemCuration = itemCurations.slice(-1)[0]

      const collectionCuration = await CollectionCuration.findOne(collectionId)
      if (collectionCuration) {
        await CollectionCuration.update(
          { updated_at: now },
          { id: collectionCuration.id }
        )
      } else {
        await CollectionCuration.create<CollectionCurationAttributes>({
          id: uuid(),
          collection_id: collectionId,
          status: CurationStatus.PENDING,
          created_at: now,
          updated_at: now,
          assignee: null,
          reviewed_by: null,
          rejection_reasons: null,
          rejection_message: null,
        })
      }
    } catch (error) {
      // Rollback the cheque and all item curations just created in case any database interaction fails
      await Promise.all([
        newSlotUsageCheque
          ? SlotUsageCheque.delete({ id: newSlotUsageCheque.id })
          : null,
        ItemCuration.deleteByIds(itemCurationIds),
      ])

      throw new InvalidRequestError(
        `An error occurred trying to publish: ${(error as Error).message}`
      )
    }

    return {
      collection: Bridge.mergeTPCollection(dbCollection, lastItemCuration),
      items: await Bridge.consolidateTPItems(dbItems, itemCurations, [
        dbCollection,
      ]),
      itemCurations,
    }
  }

  public async upsertDCLCollection(
    id: string,
    eth_address: string,
    collectionJSON: FullCollection,
    data: string
  ): Promise<CollectionAttributes & { item_count: number }> {
    if (!data) {
      throw new WrongCollectionError(
        'Cannot upsert a collection without a valid data',
        { id, eth_address }
      )
    }

    if (collectionJSON.is_published || collectionJSON.is_approved) {
      throw new WrongCollectionError(
        'Cannot change the is_published or is_approved property',
        { id, eth_address }
      )
    }

    const canUpsert = await new Ownable(Collection).canUpsert(id, eth_address)
    if (!canUpsert) {
      throw new UnauthorizedCollectionEditError(id, eth_address)
    }

    const attributes = toDBCollection({
      ...collectionJSON,
      eth_address,
    })

    await this.checkIfNameIsValid(id, attributes.name)

    const collection = await Collection.findOne<CollectionAttributes>(id)

    if (collection && collection.contract_address) {
      if (await this.isDCLPublished(collection.contract_address)) {
        throw new AlreadyPublishedCollectionError(
          id,
          CollectionType.DCL,
          CollectionAction.UPDATE
        )
      }

      if (this.isLockActive(collection.lock)) {
        throw new LockedCollectionError(id, CollectionAction.UPDATE)
      }
    }

    const factoryCollection = new FactoryCollection()
    attributes.salt = factoryCollection.getSalt(id)
    attributes.contract_address = factoryCollection.getContractAddress(
      attributes.salt,
      data
    )

    return Collection.upsertWithItemCount(attributes)
  }

  public async upsertTPCollection(
    id: string,
    eth_address: string,
    collectionJSON: FullCollection
  ) {
    if (collectionJSON.urn === null) {
      throw new WrongCollectionError(
        'Invalid empty URN for third party collection',
        { id, eth_address, urn: collectionJSON.urn }
      )
    }

    const { third_party_id, urn_suffix } = decodeTPCollectionURN(
      collectionJSON.urn
    )

    const collection = await Collection.findOne<CollectionAttributes>(id)

    if (collection) {
      if (!isTPCollection(collection)) {
        throw new WrongCollectionError(
          "The collection can't be converted into a third party collection.",
          { id }
        )
      }

      // Check that the third party collection is not moved to another third party collection
      if (collection.third_party_id !== third_party_id) {
        throw new WrongCollectionError('The third party id cannot be changed', {
          id,
          eth_address,
          third_party_id,
        })
      }

      // Check that the given collection belongs to a manageable third party
      if (
        !(await ThirdPartyService.isManager(
          collection.third_party_id!,
          eth_address
        ))
      ) {
        throw new UnauthorizedCollectionEditError(id, eth_address)
      }

      // If the urn suffix is different, the collection's URN is being changed.
      if (urn_suffix !== collection.urn_suffix) {
        // We can't change the TP collection's URN if there are already published items
        await this.checkIfThirdPartyCollectionHasPublishedItems(id)

        // Check if the new URN for the collection already exists
        await this.checkIfThirdPartyCollectionURNExists(
          id,
          collectionJSON.urn,
          collection.third_party_id!,
          urn_suffix,
          CollectionAction.UPDATE
        )
      }
      if (this.isLockActive(collection.lock)) {
        throw new LockedCollectionError(id, CollectionAction.UPDATE)
      }
    } else {
      let thirdParty: ThirdParty | undefined
      try {
        thirdParty = await ThirdPartyService.getThirdParty(third_party_id)
      } catch (error) {
        if (!(error instanceof NonExistentThirdPartyError)) {
          throw error
        }
      }

      if (!thirdParty) {
        await ThirdPartyService.createVirtualThirdParty(
          third_party_id,
          [eth_address],
          {
            name: collectionJSON.name,
            description: '',
            contracts:
              collectionJSON.linked_contract_address &&
              collectionJSON.linked_contract_network
                ? [
                    {
                      network: collectionJSON.linked_contract_network,
                      address: collectionJSON.linked_contract_address.toLowerCase(),
                    },
                  ]
                : [],
          }
        )
      } else if (
        !(await ThirdPartyService.isManager(third_party_id, eth_address))
      ) {
        throw new UnauthorizedCollectionEditError(id, eth_address)
      }

      // Check if the URN for the new collection already exists
      await this.checkIfThirdPartyCollectionURNExists(
        id,
        collectionJSON.urn,
        third_party_id,
        urn_suffix,
        CollectionAction.UPSERT
      )
    }

    const attributes = toDBCollection(collectionJSON)
    const upserted = await Collection.upsertWithItemCount(attributes)
    // Only after the collection took the contract: the unique constraint may still refuse it. Runs on every save,
    // not only on a change, so a sync that failed once is repaired by the next save and a collection added to an
    // existing virtual third party gets its contract listed. A DB trigger forbids clearing a linked contract on
    // save; deleting the collection still leaves its contract listed.
    if (
      attributes.linked_contract_address &&
      attributes.linked_contract_network
    ) {
      try {
        await ThirdPartyService.syncVirtualThirdPartyContracts(
          third_party_id,
          collection?.linked_contract_address &&
            collection.linked_contract_network
            ? {
                network: collection.linked_contract_network,
                address: collection.linked_contract_address,
              }
            : null,
          {
            network: attributes.linked_contract_network,
            address: attributes.linked_contract_address,
          }
        )
      } catch (error) {
        // The collection is already saved; the next save retries the sync.
        logger.error(
          `Could not sync the contract of collection ${id} to third party ${third_party_id}: ${String(
            error
          )}`
        )
      }
    }
    return upserted
  }

  public async getApprovalData(id: string): Promise<ItemApprovalData> {
    const [collection, dbApprovalData, slotUsageCheque] = await Promise.all([
      this.getDBCollection(id),
      Item.findDBApprovalDataByCollectionId(id),
      SlotUsageCheque.findLastByCollectionId(id),
    ])

    if (!isTPCollection(collection)) {
      throw new WrongCollectionError('Collection is not Third Party', { id })
    }

    if (dbApprovalData.length === 0 || !slotUsageCheque) {
      throw new UnpublishedCollectionError(id)
    }

    const { qty, salt, signature } = slotUsageCheque

    const content_hashes = dbApprovalData.reduce((acc, data) => {
      if (!data.content_hash) {
        throw new InconsistentItemError(
          data.id,
          'Item missing the content_hash needed to approve it'
        )
      }
      acc[data.id] = data.content_hash
      return acc
    }, {} as Record<string, string>)

    const slotUsageCheckHash = await getChequeMessageHash(
      slotUsageCheque,
      slotUsageCheque.third_party_id
    )

    const [thirdParty, remoteCheque] = await Promise.all([
      ThirdPartyService.getThirdParty(collection.third_party_id),
      ThirdPartyService.fetchReceiptById(slotUsageCheckHash),
    ])

    return {
      cheque: {
        qty,
        salt,
        signature,
      },
      root: thirdParty?.root ?? null,
      content_hashes,
      chequeWasConsumed: remoteCheque?.id === slotUsageCheckHash,
    }
  }

  /**
   * Helpers
   */

  public isLockActive(lock: Date | null) {
    if (!lock) {
      return false
    }

    const deadline = new Date(lock)
    deadline.setDate(deadline.getDate() + 1)

    return deadline.getTime() > Date.now()
  }

  public async isDCLPublished(contractAddress: string) {
    // First check if collection has items with blockchain id, if so, it means it's already published.
    const hasPublishedItems = await Item.hasPublishedItems(contractAddress)
    if (hasPublishedItems) {
      return true
    }

    // We check against the blockchain directly first to avoid mishaps with thegraph
    // If the contract exists, then the collection is published.
    const isBlockchainPublished = await isPublished(contractAddress)
    if (isBlockchainPublished) {
      return true
    }

    // If not, the collection could exist but the user hasn't called /collections/:collection_id/publish yet, so we check if it exists in the subgraph. If it exists, then it is published.
    const remoteCollection = await collectionAPI.fetchCollection(
      contractAddress
    )
    return !!remoteCollection
  }

  public async isDCLManager(id: string, ethAddress: string): Promise<boolean> {
    const collection = await this.getCollection(id)

    return collection && this.isDCLManagerOfCollection(collection, ethAddress)
  }

  public isDCLManagerOfCollection(
    collection: CollectionAttributes,
    ethAddress: string
  ): boolean {
    return collection.managers.some(
      (manager) => manager.toLowerCase() === ethAddress.toLowerCase()
    )
  }

  public async isOwnedOrManagedBy(
    id: string,
    ethAddress: string
  ): Promise<boolean> {
    const dbCollection = await Collection.findOne<CollectionAttributes>(id)
    if (!dbCollection) {
      return false
    }
    if (isTPCollection(dbCollection)) {
      return ThirdPartyService.isManager(
        dbCollection.third_party_id!,
        ethAddress
      )
    }

    let collection = dbCollection
    try {
      if (dbCollection.contract_address) {
        collection = await this.getDCLCollection(dbCollection)
        await this.storeOwner(dbCollection, collection.eth_address)
      }
    } catch (error) {
      console.error(
        `Could not sync the owner of collection ${id} from chain`,
        error
      )
    }
    return (
      this.isOwner(collection, ethAddress) ||
      this.isDCLManagerOfCollection(collection, ethAddress)
    )
  }

  /**
   * The on-chain creator can change (`transferCreatorship`) without the server hearing about it, while the
   * permission checks read `eth_address` from the database. Stores the subgraph's creator on the collection
   * and its items when it differs, and returns the collection merged with its on-chain state.
   */
  public async syncOwnerFromChain(
    dbCollection: CollectionAttributes
  ): Promise<CollectionAttributes> {
    if (!dbCollection.contract_address) {
      return dbCollection
    }
    const remoteCollection = await collectionAPI.fetchCollection(
      dbCollection.contract_address
    )
    if (!remoteCollection) {
      return dbCollection
    }
    await this.storeOwner(dbCollection, remoteCollection.creator)
    return Bridge.mergeCollection(dbCollection, remoteCollection)
  }

  /**
   * Committee members may also sync a standard collection's token ids, so a curator can approve a
   * collection whose creator left before the publish finished.
   */
  public async canSyncPublication(
    id: string,
    ethAddress: string
  ): Promise<boolean> {
    const collection = await Collection.findOne<CollectionAttributes>(id)
    return !!collection && this.canSyncPublicationOf(collection, ethAddress)
  }

  /**
   * Checks if an address can store the on-chain owner of a collection.
   * @param id - The id of the collection.
   * @param ethAddress - The address to check.
   */
  public async canSyncOwner(id: string, ethAddress: string): Promise<boolean> {
    const collection = await Collection.findOne<CollectionAttributes>(id)
    if (!collection) {
      return false
    }
    return (
      (!isTPCollection(collection) && this.isOwner(collection, ethAddress)) ||
      this.canSyncPublicationOf(collection, ethAddress)
    )
  }

  public async getCollections(
    params: FindCollectionParams,
    manager?: string
  ): Promise<CollectionWithCounts[]> {
    return this.findCollections(params, await this.getThirdPartiesById(manager))
  }

  /** Same as `getCollections`, plus how many collections match the filters in each status. */
  public async getCollectionsWithStatusCounts(
    params: FindCollectionParams,
    manager: string
  ): Promise<{
    collections: CollectionWithCounts[]
    statusCounts: CollectionStatusCounts
  }> {
    const thirdPartyById = await this.getThirdPartiesById(manager)
    const [collections, statusCounts] = await Promise.all([
      this.findCollections(params, thirdPartyById),
      Collection.countByStatus({
        ...params,
        thirdPartyIds: Object.keys(thirdPartyById),
      }),
    ])
    return { collections, statusCounts }
  }

  public async getDbTPCollections(): Promise<CollectionAttributes[]> {
    const thirdParties = await ThirdPartyService.getThirdParties()
    return this.getDbTPCollectionsByThirdParties(thirdParties)
  }

  public async getDbTPCollectionsByManager(
    manager: string
  ): Promise<CollectionAttributes[]> {
    const thirdParties = await ThirdPartyService.getThirdParties(manager)
    return this.getDbTPCollectionsByThirdParties(thirdParties)
  }

  public async getDBCollection(
    collectionId: string
  ): Promise<CollectionAttributes> {
    const collections = await Collection.findByIds([collectionId])
    if (!collections.length) {
      throw new NonExistentCollectionError(collectionId)
    }

    return collections[0]
  }

  /**
   * Private methods
   */

  private async getThirdPartiesById(
    manager?: string
  ): Promise<Record<string, ThirdParty>> {
    const thirdParties = manager
      ? await ThirdPartyService.getThirdParties(manager)
      : await ThirdPartyService.getThirdParties()
    return thirdParties.reduce((acc, thirdParty) => {
      acc[thirdParty.id] = thirdParty
      return acc
    }, {} as Record<string, ThirdParty>)
  }

  private async findCollections(
    params: FindCollectionParams,
    thirdPartyById: Record<string, ThirdParty>
  ): Promise<CollectionWithCounts[]> {
    let allCollections = await Collection.findAll({
      ...params,
      thirdPartyIds: Object.keys(thirdPartyById),
    })

    // Verify collections ownership
    if (params.address !== undefined) {
      const collectionsIds = allCollections.map(
        (collection) => collection.contract_address!
      )
      const remoteCollections = await collectionAPI.fetchCollections({
        ids: collectionsIds,
      })

      if (remoteCollections.length > 0) {
        // Create a map of remote collections for fast lookup
        const remoteCollectionMap = Object.fromEntries(
          remoteCollections.map(({ id, creator, managers, minters }) => [
            id,
            { creator, managers, minters },
          ])
        )

        // If exists the remote collection, filter by the creator field or the managers field or the minters field
        allCollections = allCollections.filter(
          ({ contract_address }) =>
            !remoteCollectionMap[contract_address!] ||
            remoteCollectionMap[contract_address!].creator ===
              params.address! ||
            remoteCollectionMap[contract_address!].managers.includes(
              params.address!
            ) ||
            remoteCollectionMap[contract_address!].minters.includes(
              params.address!
            )
        )
      }
    }

    // Set if the collection is programmatic
    for (const collection of allCollections) {
      if (
        collection.third_party_id &&
        thirdPartyById[collection.third_party_id]
      ) {
        collection.is_programmatic =
          thirdPartyById[collection.third_party_id].isProgrammatic
      }
    }
    return allCollections
  }

  private async getDbTPCollectionsByThirdParties(
    thirdParties: ThirdParty[]
  ): Promise<CollectionAttributes[]> {
    if (thirdParties.length <= 0) {
      return []
    }
    const thirdPartyIds = thirdParties.map((thirdParty) => thirdParty.id)

    return Collection.findByThirdPartyIds(thirdPartyIds)
  }

  private async getTPCollection(
    dbCollection: ThirdPartyCollectionAttributes
  ): Promise<CollectionAttributes & { is_programmatic: boolean }> {
    const lastItemCuration = await ItemCuration.findLastByCollectionId(
      dbCollection.id
    )

    const thirdParty = await ThirdPartyService.getThirdParty(
      dbCollection.third_party_id
    )

    const collection = lastItemCuration
      ? Bridge.mergeTPCollection(dbCollection, lastItemCuration)
      : dbCollection
    return {
      ...collection,
      is_programmatic: thirdParty?.isProgrammatic ?? false,
    }
  }

  private async canSyncPublicationOf(
    collection: CollectionAttributes,
    ethAddress: string
  ): Promise<boolean> {
    if (isTPCollection(collection)) {
      return ThirdPartyService.isManager(collection.third_party_id, ethAddress)
    }
    if (await isCommitteeMember(ethAddress)) {
      return true
    }
    const remoteCollection = await this.getDCLCollection(collection)
    return (
      this.isOwner(remoteCollection, ethAddress) ||
      this.isDCLManagerOfCollection(remoteCollection, ethAddress)
    )
  }

  private isOwner(
    collection: CollectionAttributes,
    ethAddress: string
  ): boolean {
    return collection.eth_address.toLowerCase() === ethAddress.toLowerCase()
  }

  private async getDCLCollection(
    dbCollection: CollectionAttributes
  ): Promise<CollectionAttributes> {
    const remoteCollection = await collectionAPI.fetchCollection(
      dbCollection.contract_address!
    )

    return remoteCollection
      ? Bridge.mergeCollection(dbCollection, remoteCollection)
      : dbCollection
  }

  private async storeOwner(
    dbCollection: CollectionAttributes,
    owner: string
  ): Promise<void> {
    const ethAddress = owner.toLowerCase()
    if (dbCollection.eth_address.toLowerCase() === ethAddress) {
      return
    }
    await Item.update(
      { eth_address: ethAddress },
      { collection_id: dbCollection.id }
    )
    await Collection.update(
      { eth_address: ethAddress },
      { id: dbCollection.id }
    )
  }

  private async checkIfNameIsValid(id: string, name: string): Promise<void> {
    if (!(await Collection.isValidName(id, name.trim()))) {
      throw new WrongCollectionError('Name already in use', { id, name })
    }
  }

  private async checkIfThirdPartyCollectionHasPublishedItems(
    id: string,
    action = CollectionAction.UPSERT
  ): Promise<void> {
    if (await ItemCuration.existsByCollectionId(id)) {
      throw new AlreadyPublishedCollectionError(
        id,
        CollectionType.THIRD_PARTY,
        action
      )
    }
  }

  private async checkIfThirdPartyCollectionURNExists(
    id: string,
    urn: string,
    third_party_id: string,
    urn_suffix: string,
    action = CollectionAction.UPSERT
  ): Promise<void> {
    if (await Collection.isURNRepeated(id, third_party_id, urn_suffix)) {
      throw new URNAlreadyInUseError(id, urn, action)
    }
  }
}
