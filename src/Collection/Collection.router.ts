import { Request, Response } from 'express'
import { server } from 'decentraland-server'
import { omit } from 'decentraland-commons/dist/utils'
import { withCors } from '../middleware/cors'
import { Router } from '../common/Router'
import { HTTPError, STATUS_CODES } from '../common/HTTPError'
import { matchers } from '../common/matchers'
import { InvalidRequestError } from '../utils/errors'
import {
  withModelAuthorization,
  withAuthentication,
  withModelExists,
  withLowercasedParams,
  withSchemaValidation,
  AuthRequest,
  withPermissiveAuthentication,
} from '../middleware'
import { Bridge } from '../ethereum/api/Bridge'
import {
  canUseCollectionAPIAlt,
  collectionAPI,
  collectionAPIAlt,
} from '../ethereum/api/collection'
import { OwnableModel } from '../Ownable/Ownable.types'
import { MAX_FORUM_ITEMS } from '../Item/utils'
import {
  UnpublishedItemError,
  InconsistentItemError,
} from '../Item/Item.errors'
import { Item, ItemApprovalData } from '../Item'
import { isCommitteeMember } from '../Committee'
import { sendDataToWarehouse } from '../warehouse'
import { Cheque } from '../SlotUsageCheque'
import { PaginatedResponse } from '../Pagination'
import {
  generatePaginatedResponse,
  getOffset,
  getPaginationParams,
} from '../Pagination/utils'
import { CurationStatusFilter, UNASSIGNED_FILTER } from '../Curation'
import { CollectionFragment } from '../ethereum/api/fragments'
import { addCustomMaxAgeCacheControlHeader } from '../common/headers'
import {
  getThirdPartyCollectionURN,
  hasTPCollectionURN,
  isTPCollection,
} from '../utils/urn'
import { ForumService } from '../Forum/Forum.service'
import { curationNotifications } from '../Curation/notifications'
import { AutoCurationService } from '../Curation/AutoCuration.service'
import { CurationService } from '../Curation/Curation.service'
import { CurationType } from '../Curation/Curation.types'
import { Collection, FindCollectionParams } from './Collection.model'
import { CollectionService } from './Collection.service'
import {
  PublishCollectionResponse,
  CollectionAttributes,
  FullCollection,
  PublicCollection,
  PublicCollectionDetail,
  CollectionTypeFilter,
  CollectionSort,
  CollectionStatus,
  CollectionStatusCounts,
  ReviewTypeFilter,
  TermsOfServiceEvent,
} from './Collection.types'
import { upsertCollectionSchema, saveTOSSchema } from './Collection.schema'
import { canSeeCollection, hasPublicAccess } from './access'
import {
  toFullCollection,
  toPublicCollection,
  toPublicCollectionDetail,
} from './utils'
import {
  AlreadyPublishedCollectionError,
  InsufficientSlotsError,
  LockedCollectionError,
  NonExistentCollectionError,
  UnauthorizedCollectionEditError,
  UnpublishedCollectionError,
  URNAlreadyInUseError,
  WrongCollectionError,
} from './Collection.errors'

const CONTRACT_ADDRESS_REGEX = new RegExp(`^${matchers.address}$`)

type ReviewFilters = {
  assignees?: string[]
  statuses?: CurationStatusFilter[]
  reviewType?: ReviewTypeFilter
}

const MAX_ASSIGNEE_FILTERS = 20

/** A repeatable query param as a list without blanks or duplicates; anything qs didn't parse as strings is a 400. */
function toArray(name: string, value: unknown): string[] {
  if (value === undefined) {
    return []
  }
  const values = Array.isArray(value) ? value : [value]
  if (values.some((entry) => typeof entry !== 'string')) {
    throw new HTTPError(
      `Invalid ${name}`,
      { [name]: value },
      STATUS_CODES.badRequest
    )
  }
  return Array.from(
    new Set((values as string[]).filter((entry) => entry !== ''))
  )
}

/** The committee list's `assignee`, `status` and `review_type` params, repeatable; unknown values are a 400. */
function getReviewFilters(query: Request['query']): ReviewFilters {
  const statuses = toArray('status', query.status)
  const validStatuses = Object.values(CurationStatusFilter)
  const invalidStatus = statuses.find(
    (status) => !validStatuses.includes(status as CurationStatusFilter)
  )
  if (invalidStatus !== undefined) {
    throw new HTTPError(
      'Invalid status',
      { status: invalidStatus, validStatuses },
      STATUS_CODES.badRequest
    )
  }
  const reviewTypes = toArray('review_type', query.review_type)
  if (reviewTypes.length > 1) {
    throw new HTTPError(
      'Only one review type can be given',
      { review_type: reviewTypes },
      STATUS_CODES.badRequest
    )
  }
  const reviewType = reviewTypes[0] as ReviewTypeFilter | undefined
  if (
    reviewTypes.length === 1 &&
    !Object.values(ReviewTypeFilter).includes(
      reviewTypes[0] as ReviewTypeFilter
    )
  ) {
    throw new HTTPError(
      'Invalid review type',
      { review_type: reviewType, validTypes: Object.values(ReviewTypeFilter) },
      STATUS_CODES.badRequest
    )
  }
  // The route is public, so the one list the request sizes is capped.
  const assignees = toArray('assignee', query.assignee).map((assignee) =>
    assignee === UNASSIGNED_FILTER ? assignee : assignee.toLowerCase()
  )
  if (assignees.length > MAX_ASSIGNEE_FILTERS) {
    throw new HTTPError(
      'Too many assignees',
      { max: MAX_ASSIGNEE_FILTERS },
      STATUS_CODES.badRequest
    )
  }
  const invalidAssignee = assignees.find(
    (assignee) =>
      assignee !== UNASSIGNED_FILTER && !CONTRACT_ADDRESS_REGEX.test(assignee)
  )
  if (invalidAssignee !== undefined) {
    throw new HTTPError(
      'Invalid assignee',
      { assignee: invalidAssignee },
      STATUS_CODES.badRequest
    )
  }
  return {
    assignees: assignees.length ? assignees : undefined,
    statuses: statuses.length
      ? (statuses as CurationStatusFilter[])
      : undefined,
    reviewType,
  }
}

/** The on-chain sets the review filters and MOST_RELEVANT read: every collection, the approved ones, and the reviewed but not approved ones. */
function toRemoteSets(remoteCollections: CollectionFragment[]) {
  const approvedRemoteIds: string[] = []
  const reviewedRemoteIds: string[] = []
  for (const remoteCollection of remoteCollections) {
    if (remoteCollection.isApproved) {
      approvedRemoteIds.push(remoteCollection.id)
    } else if (remoteCollection.reviewedAt !== remoteCollection.createdAt) {
      // The graph stamps reviewedAt with createdAt on creation and moves it on every setApproved and rescueItems.
      reviewedRemoteIds.push(remoteCollection.id)
    }
  }
  return {
    remoteIds: remoteCollections.map((remoteCollection) => remoteCollection.id),
    approvedRemoteIds,
    reviewedRemoteIds,
  }
}

export class CollectionRouter extends Router {
  public service = new CollectionService()
  public forumService = new ForumService()
  public autoCurationService = new AutoCurationService()

  private modelAuthorizationCheck = (
    _: OwnableModel,
    id: string,
    ethAddress: string
  ): Promise<boolean> => {
    return this.service.isOwnedOrManagedBy(id, ethAddress)
  }

  private publishAuthorizationCheck = (
    _: OwnableModel,
    id: string,
    ethAddress: string
  ): Promise<boolean> => {
    return this.service.canSyncPublication(id, ethAddress)
  }

  private ownerSyncAuthorizationCheck = (
    _: OwnableModel,
    id: string,
    ethAddress: string
  ): Promise<boolean> => {
    return this.service.canSyncOwner(id, ethAddress)
  }

  mount() {
    const withCollectionExists = withModelExists(Collection, 'id')
    const withCollectionAuthorization = withModelAuthorization(
      Collection,
      'id',
      this.modelAuthorizationCheck
    )
    const withPublishAuthorization = withModelAuthorization(
      Collection,
      'id',
      this.publishAuthorizationCheck
    )
    const withOwnerSyncAuthorization = withModelAuthorization(
      Collection,
      'id',
      this.ownerSyncAuthorizationCheck
    )
    const withLowercasedAddress = withLowercasedParams(['address'])

    /**
     * CORS for the OPTIONS header
     */
    this.router.options('/collections', withCors)
    this.router.options('/:address/collections', withCors)
    this.router.options('/collections/:id', withCors)
    this.router.options('/collections/:id/publish', withCors)
    this.router.options('/collections/:id/owner/sync', withCors)
    this.router.options('/collections/:id/tos', withCors)
    this.router.options('/collections/:id/lock', withCors)
    this.router.options('/collections/:id/approvalData', withCors)
    this.router.options('/addresses', withCors)

    /**
     * Returns all collections
     */
    this.router.get(
      '/collections',
      withCors,
      withPermissiveAuthentication,
      server.handleRequest(this.getCollections)
    )

    /**
     * Returns the collections for an address
     */
    this.router.get(
      '/:address/collections',
      withCors,
      withAuthentication,
      withLowercasedAddress,
      server.handleRequest(this.getAddressCollections)
    )

    /**
     * Returns a collection
     */
    this.router.get(
      '/collections/:id',
      withCors,
      withAuthentication,
      withCollectionExists,
      server.handleRequest(this.getCollection)
    )

    /**
     * Handle the publication of a collection to the blockchain
     */
    this.router.post(
      '/collections/:id/publish',
      withCors,
      withAuthentication,
      withCollectionExists,
      withPublishAuthorization,
      server.handleRequest(this.publishCollection)
    )

    /**
     * Store the collection's on-chain owner after a `transferCreatorship`. The client keeps calling it
     * until the subgraph indexes the transfer, like /publish.
     */
    this.router.post(
      '/collections/:id/owner/sync',
      withCors,
      withAuthentication,
      withCollectionExists,
      withOwnerSyncAuthorization,
      server.handleRequest(this.syncCollectionOwner)
    )

    /**
     * Handle the storage of the TOS of a collection publication
     */
    this.router.post(
      '/collections/:id/tos',
      withCors,
      withAuthentication,
      withCollectionExists,
      withCollectionAuthorization,
      withSchemaValidation(saveTOSSchema),
      server.handleRequest(this.saveTOS)
    )

    /**
     * Lock a collection until is published
     */
    this.router.post(
      '/collections/:id/lock',
      withCors,
      withAuthentication,
      withCollectionExists,
      withCollectionAuthorization,
      server.handleRequest(this.lockCollection)
    )

    /**
     * Gets the data necessary to approve a TP Collection and generate its merkle tree
     */
    this.router.get(
      '/collections/:id/approvalData',
      withCors,
      withAuthentication,
      withCollectionExists,
      server.handleRequest(this.getApprovalData)
    )

    /**
     * Upserts the collection
     * Important! Collection authorization is done inside the handler
     */
    this.router.put(
      '/collections/:id',
      withCors,
      withAuthentication,
      withSchemaValidation(upsertCollectionSchema),
      server.handleRequest(this.upsertCollection)
    )

    /**
     * Deletes the collection
     */
    this.router.delete(
      '/collections/:id',
      withCors,
      withAuthentication,
      withCollectionExists,
      withCollectionAuthorization,
      server.handleRequest(this.deleteCollection)
    )

    /**
     * Gets the collection addresses filtered by given filters
     */
    this.router.get(
      '/addresses',
      withCors,
      server.handleRequest(this.getAddressesCollections)
    )
  }

  getApprovalData = async (req: AuthRequest): Promise<ItemApprovalData> => {
    const id = server.extractFromReq(req, 'id')
    const eth_address = req.auth.ethAddress

    const canRequestApprovalData = await isCommitteeMember(eth_address)
    if (!canRequestApprovalData) {
      throw new HTTPError(
        'Unauthorized',
        { eth_address },
        STATUS_CODES.unauthorized
      )
    }

    try {
      return await this.service.getApprovalData(id)
    } catch (error) {
      if (error instanceof NonExistentCollectionError) {
        throw new HTTPError(
          error.message,
          { id, eth_address },
          STATUS_CODES.notFound
        )
      } else if (error instanceof WrongCollectionError) {
        throw new HTTPError(error.message, error.data, STATUS_CODES.conflict)
      } else if (error instanceof UnpublishedCollectionError) {
        throw new HTTPError(
          error.message,
          { id: error.id },
          STATUS_CODES.unauthorized
        )
      } else if (error instanceof InconsistentItemError) {
        throw new HTTPError(
          error.message,
          { id, eth_address },
          STATUS_CODES.error
        )
      }

      throw error
    }
  }

  getCollections = async (
    req: AuthRequest
  ): Promise<
    | PaginatedResponse<FullCollection | PublicCollection>
    | (FullCollection | PublicCollection)[]
  > => {
    const { page, limit } = getPaginationParams(req)
    const { sort, q, is_published: isPublished, tag, type } = req.query
    const eth_address = req.auth.ethAddress
    const canRequestCollections = await isCommitteeMember(eth_address)

    // If the request is not coming from a committee member, it can only request the collections that are already published and using a search term
    if (!canRequestCollections && !(q && isPublished === 'true')) {
      throw new HTTPError(
        'Unauthorized',
        { eth_address },
        STATUS_CODES.unauthorized
      )
    }
    const reviewFilters = getReviewFilters(req.query)

    // Every collection on chain: the review filters compare against the approved and reviewed subsets in the query.
    const remoteCollections = await collectionAPI.fetchCollections({})

    const allCollectionsWithCount = await this.service.getCollections({
      q: q as string,
      ...reviewFilters,
      autoReviewingSince: await this.autoCurationService.getAutoReviewingSince(),
      type: type as CollectionTypeFilter,
      sort: sort as CollectionSort,
      isPublished: isPublished ? isPublished === 'true' : undefined,
      offset: page && limit ? getOffset(page, limit) : undefined,
      limit,
      ...toRemoteSets(remoteCollections),
      itemTags: tag
        ? Array.isArray(tag)
          ? (tag as string[]).map((t) => t.toLowerCase())
          : [(tag as string).toLowerCase()]
        : undefined,
    })

    const totalCollections =
      Number(allCollectionsWithCount[0]?.collection_count) || 0

    const dbCollections = allCollectionsWithCount.map((collectionWithCount) =>
      omit<CollectionAttributes>(collectionWithCount, ['collection_count'])
    )

    const fullCollections = (
      await Bridge.consolidateAllCollections(dbCollections, remoteCollections)
    ).map(toFullCollection)

    const consolidated: (
      | FullCollection
      | PublicCollection
    )[] = canRequestCollections
      ? fullCollections
      : fullCollections.map(toPublicCollection)

    return page && limit
      ? generatePaginatedResponse(consolidated, totalCollections, limit, page)
      : consolidated
  }

  getAddressCollections = async (
    req: AuthRequest
  ): Promise<
    | (PaginatedResponse<FullCollection> & {
        counts: CollectionStatusCounts
      })
    | FullCollection[]
  > => {
    const { page, limit } = getPaginationParams(req)
    const { is_published, sort, q, type, status, contract_address } = req.query
    const eth_address = server.extractFromReq(req, 'address')
    const auth_address = req.auth.ethAddress

    if (eth_address !== auth_address) {
      throw new HTTPError(
        'Unauthorized',
        { eth_address },
        STATUS_CODES.unauthorized
      )
    }

    const contractAddress =
      typeof contract_address === 'string' &&
      CONTRACT_ADDRESS_REGEX.test(contract_address)
        ? contract_address
        : undefined
    if (contract_address !== undefined && !contractAddress) {
      throw new HTTPError(
        'Invalid contract address',
        { contract_address },
        STATUS_CODES.badRequest
      )
    }

    if (
      status !== undefined &&
      !Object.values(CollectionStatus).includes(status as CollectionStatus)
    ) {
      throw new HTTPError(
        'Invalid status',
        { status, validStatuses: Object.values(CollectionStatus) },
        STATUS_CODES.badRequest
      )
    }

    const authorizedRemoteCollections = await collectionAPI.fetchCollectionsByAuthorizedUser(
      eth_address
    )

    const params: FindCollectionParams = {
      q: q as string,
      contractAddress,
      offset: page && limit ? getOffset(page, limit) : undefined,
      limit,
      address: eth_address,
      sort: (sort as CollectionSort) || CollectionSort.CREATED_AT_DESC,
      type: type as CollectionTypeFilter,
      collectionStatus: status as CollectionStatus | undefined,
      isPublished: is_published ? is_published === 'true' : undefined,
      ...toRemoteSets(authorizedRemoteCollections),
    }
    // Only the paginated envelope carries the counts, so a bare list skips their query.
    const { collections: allCollectionsWithCount, statusCounts } =
      page && limit
        ? await this.service.getCollectionsWithStatusCounts(params, eth_address)
        : {
            collections: await this.service.getCollections(params, eth_address),
            statusCounts: undefined,
          }

    const totalCollections =
      Number(allCollectionsWithCount[0]?.collection_count) || 0

    const dbCollections = allCollectionsWithCount.map((collectionWithCount) =>
      omit<CollectionAttributes>(collectionWithCount, ['collection_count'])
    )

    const consolidated = (
      await Bridge.consolidateAllCollections(
        dbCollections,
        authorizedRemoteCollections
      )
    ).map(toFullCollection)

    return page && limit && statusCounts
      ? {
          ...generatePaginatedResponse(
            consolidated,
            totalCollections,
            limit,
            page
          ),
          counts: statusCounts,
        }
      : consolidated
  }

  getCollection = async (
    req: AuthRequest
  ): Promise<FullCollection | PublicCollectionDetail> => {
    const id = server.extractFromReq(req, 'id')
    const eth_address = req.auth.ethAddress

    try {
      const collection = await this.service.getCollection(id)
      const canRequestCollection = await hasPublicAccess(
        eth_address,
        collection
      )

      if (!canRequestCollection) {
        throw new HTTPError(
          'Unauthorized',
          { id, eth_address },
          STATUS_CODES.unauthorized
        )
      }

      const fullCollection = toFullCollection(collection)
      return (await canSeeCollection(eth_address, collection))
        ? fullCollection
        : toPublicCollectionDetail(fullCollection)
    } catch (error) {
      if (error instanceof NonExistentCollectionError) {
        throw new HTTPError(
          'Not found',
          { id, eth_address },
          STATUS_CODES.notFound
        )
      }

      throw error
    }
  }

  publishCollection = async (
    req: AuthRequest
  ): Promise<PublishCollectionResponse<FullCollection>> => {
    const id = server.extractFromReq(req, 'id')
    const eth_address = req.auth.ethAddress

    try {
      const dbCollection = await this.service.getDBCollection(id)

      let result: PublishCollectionResponse<CollectionAttributes>

      if (isTPCollection(dbCollection)) {
        const itemIds = server.extractFromReq<string[]>(req, 'itemIds')

        result = await this.service.publishTPCollection(
          itemIds,
          dbCollection,
          eth_address,
          server.extractFromReq<Cheque>(req, 'cheque')
        )

        // Third Party items are published by the signing manager, not the collection creator.
        void curationNotifications.collectionPublished(
          id,
          result.items.length,
          eth_address
        )
        await this.autoCurationService.onThirdPartyCollectionPublished(
          dbCollection
        )

        await this.forumService.upsertThirdPartyCollectionForumPost(
          dbCollection,
          result.items.slice(0, MAX_FORUM_ITEMS)
        )
      } else {
        const dbItems = await Item.findOrderedByCollectionId(id)
        // The client keeps calling /publish until the subgraph indexes the collection and the blockchain
        // item ids are only stored on the first success; a collection that was never reviewed and holds
        // items without one is being published for the first time.
        const isFirstPublication =
          dbItems.some((item) => item.blockchain_item_id == null) &&
          !(await CurationService.byType(CurationType.COLLECTION).getLatestById(
            id
          ))
        result = await this.service.publishDCLCollection(dbCollection, dbItems)
        if (isFirstPublication && !result.collection.is_approved) {
          void curationNotifications.collectionPublished(
            id,
            dbItems.length,
            dbCollection.eth_address
          )
          // Awaited: the client reads the review timeline right after this answer.
          await this.autoCurationService.onStandardCollectionPublished(
            result.collection,
            eth_address
          )
        }
      }

      return {
        collection: toFullCollection(result.collection),
        items: result.items,
        itemCurations: result.itemCurations,
      }
    } catch (error) {
      if (error instanceof InvalidRequestError) {
        throw new HTTPError(error.message, { id }, STATUS_CODES.badRequest)
      } else if (error instanceof UnpublishedCollectionError) {
        throw new HTTPError(
          error.message,
          { id: error.id },
          STATUS_CODES.unauthorized
        )
      } else if (error instanceof UnpublishedItemError) {
        throw new HTTPError(
          error.message,
          { id: error.id },
          STATUS_CODES.conflict
        )
      } else if (error instanceof AlreadyPublishedCollectionError) {
        throw new HTTPError(
          error.message,
          { id: error.id },
          STATUS_CODES.conflict
        )
      } else if (error instanceof InsufficientSlotsError) {
        throw new HTTPError(
          error.message,
          { id: error.id },
          STATUS_CODES.conflict
        )
      } else if (error instanceof UnauthorizedCollectionEditError) {
        throw new HTTPError(
          error.message,
          { id: error.id, eth_address: error.eth_address },
          STATUS_CODES.unauthorized
        )
      }

      throw error
    }
  }

  saveTOS = async (req: AuthRequest): Promise<void> => {
    const id = server.extractFromReq(req, 'id')
    const collection = await this.service.getCollection(id)
    const collection_address = collection.contract_address ?? 'Unknown address'
    const eth_address = req.auth.ethAddress
    const urn =
      collection.third_party_id && collection.urn_suffix
        ? getThirdPartyCollectionURN(
            collection.third_party_id,
            collection.urn_suffix
          )
        : 'Unknown urn'
    const event = req.body.event ?? TermsOfServiceEvent.PUBLISH_COLLECTION

    let body:
      | ({ email: string; eth_address: string } & {
          collection_address: string
        })
      | { urn: string; hashes: string[] }

    switch (event) {
      case TermsOfServiceEvent.PUBLISH_THIRD_PARTY_ITEMS:
        body = {
          email: req.body.email,
          urn,
          hashes: req.body.hashes,
        }
        break
      case TermsOfServiceEvent.PUBLISH_COLLECTION:
      default:
        body = {
          email: req.body.email,
          eth_address,
          collection_address,
        }
        break
    }

    try {
      await sendDataToWarehouse('builder', event, body)
    } catch (e) {
      throw new HTTPError(
        "The TOS couldn't be recorded",
        null,
        STATUS_CODES.error
      )
    }
  }

  syncCollectionOwner = async (req: AuthRequest): Promise<FullCollection> => {
    const id = server.extractFromReq(req, 'id')
    const dbCollection = await this.service.getDBCollection(id)

    if (isTPCollection(dbCollection)) {
      throw new HTTPError(
        'Third party collections have no on-chain owner',
        { id },
        STATUS_CODES.badRequest
      )
    }

    try {
      return toFullCollection(
        await this.service.syncOwnerFromChain(dbCollection)
      )
    } catch (error) {
      console.error(`Could not sync the owner of collection ${id}`, error)
      throw new HTTPError(
        "The collection owner couldn't be synced",
        { id },
        STATUS_CODES.error
      )
    }
  }

  lockCollection = async (req: AuthRequest): Promise<Date> => {
    const id = server.extractFromReq(req, 'id')
    const eth_address = req.auth.ethAddress

    try {
      const lock = new Date(Date.now())
      await Collection.update({ lock }, { id, eth_address })
      return lock
    } catch (error) {
      throw new HTTPError(
        "The collection couldn't be updated",
        { id, eth_address, error: (error as Error).message },
        STATUS_CODES.error
      )
    }
  }

  upsertCollection = async (req: AuthRequest): Promise<FullCollection> => {
    const id = server.extractFromReq(req, 'id')
    const collectionJSON: FullCollection = server.extractFromReq(
      req,
      'collection'
    )
    const eth_address = req.auth.ethAddress

    if (id !== collectionJSON.id) {
      throw new HTTPError(
        'The body and URL collection ids do not match',
        {
          urlId: id,
          bodyId: collectionJSON.id,
        },
        STATUS_CODES.badRequest
      )
    }

    let upsertedCollection: CollectionAttributes & { item_count: number }

    try {
      if (hasTPCollectionURN(collectionJSON)) {
        upsertedCollection = await this.service.upsertTPCollection(
          id,
          eth_address,
          collectionJSON
        )
      } else {
        upsertedCollection = await this.service.upsertDCLCollection(
          id,
          eth_address,
          collectionJSON,
          server.extractFromReq(req, 'data')
        )
      }
    } catch (error) {
      if (error instanceof LockedCollectionError) {
        throw new HTTPError(
          error.message,
          { id: error.id },
          STATUS_CODES.locked
        )
      } else if (error instanceof URNAlreadyInUseError) {
        throw new HTTPError(
          error.message,
          { id: error.id, urn: error.urn },
          STATUS_CODES.conflict
        )
      } else if (error instanceof AlreadyPublishedCollectionError) {
        throw new HTTPError(
          error.message,
          { id: error.id },
          STATUS_CODES.conflict
        )
      } else if (error instanceof WrongCollectionError) {
        throw new HTTPError(error.message, error.data, STATUS_CODES.conflict)
      } else if (error instanceof UnauthorizedCollectionEditError) {
        throw new HTTPError(
          error.message,
          { id: error.id, eth_address: error.eth_address },
          STATUS_CODES.unauthorized
        )
      }

      throw error
    }

    return toFullCollection(upsertedCollection)
  }

  deleteCollection = async (req: AuthRequest): Promise<boolean> => {
    const id = server.extractFromReq(req, 'id')

    try {
      await this.service.deleteCollection(id)
    } catch (error) {
      if (error instanceof AlreadyPublishedCollectionError) {
        throw new HTTPError(
          error.message,
          { id: error.id },
          STATUS_CODES.conflict
        )
      } else if (error instanceof LockedCollectionError) {
        throw new HTTPError(
          error.message,
          { id: error.id },
          STATUS_CODES.locked
        )
      }

      throw error
    }

    return true
  }

  getAddressesCollections = async (
    req: Request,
    res: Response
  ): Promise<PaginatedResponse<string> | string[]> => {
    const { page, limit } = getPaginationParams(req)
    const { sort, q, is_published, tag } = req.query
    const reviewFilters = getReviewFilters(req.query)

    // If the conditions are met, use the alternative collection api that uses a different subgraph.
    let desiredCollectionAPI = (await canUseCollectionAPIAlt())
      ? collectionAPIAlt
      : collectionAPI

    const remoteCollections = await desiredCollectionAPI.fetchCollections({})

    const allCollectionsWithCount = await this.service.getCollections({
      q: q as string,
      ...reviewFilters,
      autoReviewingSince: await this.autoCurationService.getAutoReviewingSince(),
      sort: sort as CollectionSort,
      isPublished: is_published ? is_published === 'true' : undefined,
      offset: page && limit ? getOffset(page, limit) : undefined,
      limit,
      type: CollectionTypeFilter.STANDARD,
      ...toRemoteSets(remoteCollections),
      itemTags: tag
        ? Array.isArray(tag)
          ? (tag as string[]).map((t) => t.toLowerCase())
          : [(tag as string).toLowerCase()]
        : undefined,
    })

    const totalCollections =
      Number(allCollectionsWithCount[0]?.collection_count) || 0

    const dbCollections = allCollectionsWithCount.map((collectionWithCount) =>
      omit<CollectionAttributes>(collectionWithCount, ['collection_count'])
    )

    const consolidated = (
      await Bridge.consolidateAllCollections(dbCollections, remoteCollections)
    ).map((collection) => collection.contract_address!)

    const RES_MAX_AGE = 300 // 5 mins
    addCustomMaxAgeCacheControlHeader(res, RES_MAX_AGE)

    return page && limit
      ? generatePaginatedResponse(consolidated, totalCollections, limit, page)
      : consolidated
  }
}
