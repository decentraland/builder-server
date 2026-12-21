import { dbCollectionMock } from '../../spec/mocks/collections'
import { dbItemMock } from '../../spec/mocks/items'
import { Collection } from '../Collection/Collection.model'
import { Item } from '../Item/Item.model'
import { ItemAttributes } from '../Item/Item.types'
import { calculateItemContentHash } from '../Item/hashes'
import { collectionAPI } from '../ethereum/api/collection'
import { isFeatureFlagEnabled } from '../utils/features'
import { enqueueApproval, wakeApprovalJob } from './approvalQueue'
import {
  APPROVAL_TIMEOUT_MS,
  APPROVAL_WAKE_AFTER_MS,
  AutoApprovalService,
  MAX_DAILY_APPROVALS,
} from './AutoApproval.service'
import {
  ApprovalNotConfirmedError,
  ApprovalNotFoundError,
  ApprovalStoppedError,
} from './AutoCuration.errors'
import { CollectionCuration } from './CollectionCuration'
import {
  CollectionEvent,
  CollectionEventActor,
  CollectionEventAttributes,
  CollectionEventType,
} from './CollectionEvent'
import { CurationStatus } from './Curation.types'
import { curationNotifications } from './notifications'

jest.mock('../utils/features')
jest.mock('../Collection/Collection.model')
jest.mock('../Item/Item.model')
jest.mock('../ethereum/api/collection')
jest.mock('./CollectionEvent/CollectionEvent.model')
jest.mock('./CollectionCuration/CollectionCuration.model')
jest.mock('./notifications')
jest.mock('./approvalQueue', () => ({
  ...jest.requireActual('./approvalQueue'),
  enqueueApproval: jest.fn(),
  wakeApprovalJob: jest.fn(),
}))
jest.mock('../Item/hashes', () => ({
  ...jest.requireActual('../Item/hashes'),
  calculateItemContentHash: jest.fn(),
}))
jest.mock('./collectionLock', () => ({
  withCollectionLock: (_: string, task: () => Promise<unknown>) => task(),
}))

const mockHash = calculateItemContentHash as jest.Mock
const mockRecord = CollectionEvent.record as jest.Mock
const mockStage = CollectionEvent.findLatestByCollectionIdAndTypes as jest.Mock
const mockVerdict = CollectionEvent.findVerdictByValidationId as jest.Mock
const mockDoubted = CollectionEvent.findDoubtedContentHashes as jest.Mock
const mockCount = CollectionEvent.countByTypeSince as jest.Mock
const mockFindRequest = CollectionEvent.findApprovalRequest as jest.Mock
const mockFindOpen = CollectionEvent.findOpenApprovalRequests as jest.Mock
const mockFindFailed = CollectionEvent.findFailedApprovalRequests as jest.Mock
const mockCuration = CollectionCuration.findLatestByCollectionId as jest.Mock
const mockUpdateCuration = CollectionCuration.update as jest.Mock
const mockCreateCuration = CollectionCuration.create as jest.Mock
const mockFetchCollection = collectionAPI.fetchCollection as jest.Mock
const mockFetchItems = collectionAPI.fetchItemsByContractAddress as jest.Mock
const mockEnqueue = enqueueApproval as jest.Mock
const mockWake = wakeApprovalJob as jest.Mock
const mockFlag = isFeatureFlagEnabled as jest.Mock

const collectionId = dbCollectionMock.id
const validationId = 'validation-1'
const approvalId = 'approval-1'
const env = {
  CHAIN_NAME: 'Sepolia',
  APPROVAL_QUEUE_URL: 'http://localhost/work.fifo',
  APPROVAL_TRIGGER_QUEUE_URL: 'http://localhost/trigger',
  CURATION_APPROVER_ADDRESS: '0xAbC0000000000000000000000000000000000001',
}

function buildEvent(
  type: CollectionEventType,
  payload: Record<string, unknown> = {},
  age = 0
): CollectionEventAttributes {
  return {
    id: `${type}-id`,
    collection_id: collectionId,
    type,
    actor: CollectionEventActor.VALIDATOR,
    actor_address: null,
    payload,
    created_at: new Date(Date.now() - age),
  }
}

describe('AutoApprovalService', () => {
  let service: AutoApprovalService
  let items: ItemAttributes[]
  let remoteItems: { blockchainId: string; contentHash: string }[]
  let remoteCollection: Record<string, unknown>
  let pass: CollectionEventAttributes
  let request: CollectionEventAttributes

  const attest = (hashes: Record<string, string>) => ({
    payload: JSON.stringify({
      items: Object.entries(hashes).map(([itemId, contentHash]) => ({
        itemId,
        contentHash,
      })),
    }),
    signature: 'sha256=00',
  })

  beforeEach(() => {
    Object.assign(process.env, env)
    service = new AutoApprovalService()
    const build = (id: string, tokenId: string): ItemAttributes => ({
      ...dbItemMock,
      id,
      blockchain_item_id: tokenId,
      video: undefined,
      contents: { 'model.glb': 'glbHash', 'image.png': 'imageHash' },
    })
    items = [build('item-0', '0'), build('item-1', '1')]
    remoteItems = [
      { blockchainId: '0', contentHash: '' },
      { blockchainId: '1', contentHash: '' },
    ]
    remoteCollection = { isApproved: false, createdAt: '1', reviewedAt: '1' }
    pass = buildEvent(CollectionEventType.REVIEW_AUTOMATED_PASSED, {
      validationId,
      attestation: attest({ 'item-0': 'hash-item-0', 'item-1': 'hash-item-1' }),
    })
    request = buildEvent(CollectionEventType.REVIEW_APPROVAL_REQUESTED, {
      approvalId,
      validationId,
      itemIds: ['item-0', 'item-1'],
    })

    mockFlag.mockResolvedValue(true)
    mockHash.mockImplementation(async (item) => `hash-${item.id}`)
    mockStage.mockImplementation(async () => pass)
    mockVerdict.mockImplementation(async () => pass)
    mockDoubted.mockResolvedValue(new Set())
    mockCount.mockResolvedValue(0)
    mockFindRequest.mockImplementation(async () => request)
    mockCuration.mockResolvedValue({
      id: 'curation-1',
      status: CurationStatus.PENDING,
    })
    mockFetchCollection.mockImplementation(async () => remoteCollection)
    mockFetchItems.mockImplementation(async () => remoteItems)
    mockRecord.mockImplementation(async (event) => ({
      id: 'recorded',
      created_at: new Date(),
      ...event,
    }))
    mockWake.mockResolvedValue(undefined)
    ;(Collection.findOne as jest.Mock).mockResolvedValue({
      ...dbCollectionMock,
      contract_address: '0x1',
    })
    ;(Item.findOrderedByCollectionId as jest.Mock).mockImplementation(
      async () => items
    )
    ;(Item.findByIds as jest.Mock).mockImplementation(async (ids: string[]) =>
      items.filter((item) => ids.includes(item.id))
    )
    jest.spyOn(process.stderr, 'write').mockImplementation(() => true)
    jest.spyOn(console, 'log').mockImplementation(() => undefined)
    jest.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    for (const name of Object.keys(env)) {
      delete process.env[name]
    }
    jest.resetAllMocks()
    jest.restoreAllMocks()
  })

  describe('when requesting an approval', () => {
    const expectRefusal = async (
      reason: string | RegExp,
      { isDeclineRecorded = true } = {}
    ) => {
      const outcome = await service.request(collectionId, validationId)
      expect(outcome).toEqual({
        requested: false,
        reason: expect.stringMatching(reason),
      })
      if (isDeclineRecorded) {
        expect(mockRecord).toHaveBeenCalledTimes(1)
        expect(mockRecord).toHaveBeenCalledWith({
          collection_id: collectionId,
          type: CollectionEventType.REVIEW_APPROVAL_DECLINED,
          actor: CollectionEventActor.SYSTEM,
          actor_address: null,
          payload: {
            validationId,
            reason: (outcome as { reason: string }).reason,
          },
        })
      } else {
        expect(mockRecord).not.toHaveBeenCalled()
      }
      expect(mockEnqueue).not.toHaveBeenCalled()
    }

    it('should record the request, queue it and wake the job', async () => {
      await expect(
        service.request(collectionId, validationId)
      ).resolves.toEqual({ requested: true })

      const { payload, type, actor } = mockRecord.mock.calls[0][0]
      expect(type).toBe(CollectionEventType.REVIEW_APPROVAL_REQUESTED)
      expect(actor).toBe(CollectionEventActor.SYSTEM)
      expect(payload).toEqual({
        approvalId: expect.any(String),
        validationId,
        itemIds: ['item-0', 'item-1'],
      })
      expect(mockEnqueue).toHaveBeenCalledWith({
        version: 1,
        approvalId: payload.approvalId,
        collectionId,
      })
      expect(mockWake).toHaveBeenCalledTimes(1)
    })

    it.each(Object.keys(env).filter((name) => name !== 'CHAIN_NAME'))(
      'should do nothing without %s',
      async (name) => {
        delete process.env[name]
        await expect(
          service.request(collectionId, validationId)
        ).resolves.toBeUndefined()
        expect(mockRecord).not.toHaveBeenCalled()
      }
    )

    it.each([
      'automatic-approval',
      'auto-curation',
      'auto-curation-review-flow',
    ])('should do nothing with the %s flag off', async (flag) => {
      mockFlag.mockImplementation(async (name) => name !== flag)
      await expect(
        service.request(collectionId, validationId)
      ).resolves.toBeUndefined()
      expect(mockRecord).not.toHaveBeenCalled()
    })

    it.each([
      ['only informs', { informational: true }],
      ['is about items that changed since', { staleItemIds: ['item-0'] }],
      ['is of another validation', { validationId: 'validation-2' }],
    ])('should do nothing when the pass %s', async (_, payload) => {
      Object.assign(pass.payload, payload)
      await expect(
        service.request(collectionId, validationId)
      ).resolves.toBeUndefined()
      expect(mockRecord).not.toHaveBeenCalled()
    })

    it('should do nothing once the review moved on', async () => {
      mockStage.mockResolvedValue(
        buildEvent(CollectionEventType.REVIEW_REJECTED)
      )
      await expect(
        service.request(collectionId, validationId)
      ).resolves.toBeUndefined()
    })

    it('should refuse a verdict that is not signed, leaving the why to its items', async () => {
      delete pass.payload.attestation
      await expectRefusal('did not sign', { isDeclineRecorded: false })
    })

    it('should not record the same decline again for a redelivered result', async () => {
      mockCount.mockResolvedValue(MAX_DAILY_APPROVALS)
      ;(CollectionEvent.findLatestByCollectionIdAndType as jest.Mock).mockResolvedValue(
        buildEvent(CollectionEventType.REVIEW_APPROVAL_DECLINED, {
          validationId,
          reason: `the limit of ${MAX_DAILY_APPROVALS} automatic approvals in 24 hours was reached`,
        })
      )
      await expectRefusal(`limit of ${MAX_DAILY_APPROVALS}`, {
        isDeclineRecorded: false,
      })
    })

    it('should keep the reason when the decline cannot be recorded', async () => {
      mockCount.mockResolvedValue(MAX_DAILY_APPROVALS)
      mockRecord.mockRejectedValue(new Error('down'))
      await expect(
        service.request(collectionId, validationId)
      ).resolves.toEqual({
        requested: false,
        reason: expect.stringContaining(`limit of ${MAX_DAILY_APPROVALS}`),
      })
    })

    it('should refuse an item that is not as it was validated', async () => {
      mockHash.mockImplementation(async (item) =>
        item.id === 'item-1' ? 'edited' : `hash-${item.id}`
      )
      await expectRefusal('item-1 was not validated')
    })

    it('should refuse an item the verdict does not cover', async () => {
      pass.payload.attestation = attest({ 'item-0': 'hash-item-0' })
      await expectRefusal('item-1 was not validated')
    })

    it('should refuse an item the AI doubted while it is unchanged', async () => {
      mockDoubted.mockResolvedValue(new Set(['hash-item-1']))
      await expectRefusal('left item item-1 to a curator before')
    })

    it('should request the approval once the doubted item has changed', async () => {
      mockDoubted.mockResolvedValue(new Set(['hash-item-1-before']))
      await expect(
        service.request(collectionId, validationId)
      ).resolves.toEqual({ requested: true })
    })

    it('should refuse when the chain has other items', async () => {
      remoteItems.push({ blockchainId: '2', contentHash: '' })
      await expectRefusal('not the ones on chain')
    })

    it('should refuse an item without its image', async () => {
      delete items[0].contents['image.png']
      await expectRefusal('no image.png')
    })

    it('should refuse a collection that a curator disabled', async () => {
      remoteCollection.reviewedAt = '2'
      await expectRefusal('disabled')
    })

    it.each([CurationStatus.REJECTED, CurationStatus.APPROVED])(
      'should refuse a collection whose latest request is %s',
      async (status) => {
        mockCuration.mockResolvedValue({ id: 'curation-1', status })
        await expectRefusal('no open review')
      }
    )

    it('should refuse past the limit of the last 24 hours', async () => {
      mockCount.mockResolvedValue(MAX_DAILY_APPROVALS)
      const before = Date.now()
      await expectRefusal(`limit of ${MAX_DAILY_APPROVALS}`)
      const after = Date.now()
      const [, since] = mockCount.mock.calls[0]
      expect(since.getTime()).toBeGreaterThanOrEqual(before - 24 * 3600 * 1000)
      expect(since.getTime()).toBeLessThanOrEqual(after - 24 * 3600 * 1000)
    })

    describe('and AUTO_APPROVAL_DAILY_LIMIT lowers the limit', () => {
      beforeEach(() => {
        process.env.AUTO_APPROVAL_DAILY_LIMIT = '2'
      })

      afterEach(() => {
        delete process.env.AUTO_APPROVAL_DAILY_LIMIT
      })

      it('should refuse at the lowered limit', async () => {
        mockCount.mockResolvedValue(2)
        await expectRefusal('limit of 2')
      })
    })

    it('should leave it to a curator when the graph does not answer', async () => {
      mockFetchItems.mockResolvedValue([])
      await expectRefusal('could not be requested', {
        isDeclineRecorded: false,
      })
    })

    it('should hand it to a curator when it cannot be queued', async () => {
      mockEnqueue.mockRejectedValueOnce(new Error('down'))
      mockStage
        .mockResolvedValueOnce(pass)
        .mockResolvedValueOnce(pass)
        .mockResolvedValue({ ...request, id: 'recorded' })

      await expect(
        service.request(collectionId, validationId)
      ).resolves.toEqual({
        requested: false,
        reason: 'it could not be queued',
      })

      expect(curationNotifications.approvalFailed).not.toHaveBeenCalled()
      expect(mockRecord).toHaveBeenLastCalledWith(
        expect.objectContaining({
          type: CollectionEventType.REVIEW_HUMAN_REQUIRED,
          payload: expect.objectContaining({ reason: 'approval_failed' }),
        })
      )
      expect(mockWake).not.toHaveBeenCalled()
    })

    it('should refuse a changed smart wearable', async () => {
      items[0].contents['bin/game.JS'] = 'code'
      await expectRefusal('smart wearable')
    })

    describe('and the collection is already live', () => {
      beforeEach(() => {
        remoteCollection = { isApproved: true, createdAt: '1', reviewedAt: '2' }
        remoteItems[1].contentHash = 'hash-item-1'
        pass.payload.attestation = attest({ 'item-0': 'hash-item-0' })
      })

      it('should only cover the items that differ from the chain', async () => {
        await service.request(collectionId, validationId)
        expect(mockRecord.mock.calls[0][0].payload).toMatchObject({
          itemIds: ['item-0'],
          wasApproved: true,
        })
      })

      it('should let a smart wearable through when only other items changed', async () => {
        items[1].contents['game.js'] = 'code'
        await expect(
          service.request(collectionId, validationId)
        ).resolves.toEqual({ requested: true })
      })

      it('should refuse when a smart wearable has a new video waiting', async () => {
        items[1].contents['game.js'] = 'code'
        items[1].contents['video.mp4'] = 'newVideo'
        await expectRefusal('smart wearable')
      })

      it('should ignore a doubt about an item that a curator already put live', async () => {
        mockDoubted.mockResolvedValue(new Set(['hash-item-1']))
        await expect(
          service.request(collectionId, validationId)
        ).resolves.toEqual({ requested: true })
      })

      it('should refuse when nothing differs from the chain', async () => {
        remoteItems[0].contentHash = 'hash-item-0'
        await expectRefusal('nothing in it differs')
      })
    })
  })

  describe('when the job asks for the plan', () => {
    beforeEach(() => {
      mockStage.mockImplementation(async () => request)
    })

    it('should answer with the signed verdict and the items as they are now', async () => {
      const plan = await service.getPlan(collectionId, approvalId)

      expect(plan).toMatchObject({
        approvalId,
        validationId,
        collectionId,
        contractAddress: '0x1',
        wasApproved: false,
        attestation: pass.payload.attestation,
      })
      expect(plan.items).toHaveLength(2)
      expect(plan.items[0]).toMatchObject({
        itemId: 'item-0',
        tokenId: '0',
        type: 'wearable',
        contentHash: 'hash-item-0',
        indexedContentHash: '',
        contents: items[0].contents,
      })
    })

    it('should keep answering once the items are on chain', async () => {
      remoteCollection = { isApproved: true, createdAt: '1', reviewedAt: '2' }
      remoteItems[0].contentHash = 'hash-item-0'
      remoteItems[1].contentHash = 'hash-item-1'
      const plan = await service.getPlan(collectionId, approvalId)
      expect(plan.items).toHaveLength(2)
    })

    it('should stop when a curator disabled a collection that was live', async () => {
      request.payload.wasApproved = true
      await expect(service.getPlan(collectionId, approvalId)).rejects.toThrow(
        'a curator disabled it'
      )
    })

    it('should stop when an item on chain was edited back or changed', async () => {
      remoteCollection.isApproved = true
      remoteItems[0].contentHash = 'old'
      remoteItems[1].contentHash = 'hash-item-1'
      mockHash.mockImplementation(async (item) =>
        item.id === 'item-0' ? 'old' : `hash-${item.id}`
      )
      await expect(service.getPlan(collectionId, approvalId)).rejects.toThrow(
        'item-0 changed'
      )
    })

    it('should stop with the flag off', async () => {
      mockFlag.mockResolvedValue(false)
      await expect(
        service.getPlan(collectionId, approvalId)
      ).rejects.toBeInstanceOf(ApprovalStoppedError)
    })

    it('should stop once a curator decided', async () => {
      mockStage.mockResolvedValue(
        buildEvent(CollectionEventType.REVIEW_REJECTED)
      )
      await expect(
        service.getPlan(collectionId, approvalId)
      ).rejects.toBeInstanceOf(ApprovalStoppedError)
    })

    it('should not find an approval that was never requested', async () => {
      mockFindRequest.mockResolvedValue(undefined)
      await expect(
        service.getPlan(collectionId, approvalId)
      ).rejects.toBeInstanceOf(ApprovalNotFoundError)
    })

    it('should fail, not stop, when the graph does not answer', async () => {
      mockFetchCollection.mockResolvedValue(null)
      const error = await service
        .getPlan(collectionId, approvalId)
        .catch((e) => e)
      expect(error).toBeInstanceOf(Error)
      expect(error).not.toBeInstanceOf(ApprovalStoppedError)
    })
  })

  describe('when the job says it approved the collection', () => {
    beforeEach(() => {
      mockStage.mockImplementation(async () => request)
      remoteCollection.isApproved = true
      remoteItems[0].contentHash = 'hash-item-0'
      remoteItems[1].contentHash = 'hash-item-1'
    })

    const send = () =>
      service.handleResult(collectionId, approvalId, { status: 'approved' })

    it('should approve the request in the name of the validator', async () => {
      await send()

      expect(mockUpdateCuration).toHaveBeenCalledWith(
        expect.objectContaining({
          status: CurationStatus.APPROVED,
          reviewed_by: 'validator',
        }),
        { id: 'curation-1', status: CurationStatus.PENDING }
      )
      expect(mockRecord).toHaveBeenCalledWith({
        collection_id: collectionId,
        type: CollectionEventType.REVIEW_APPROVED,
        actor: CollectionEventActor.VALIDATOR,
        actor_address: null,
        payload: { approvalId },
      })
      expect(curationNotifications.approvedAutomatically).toHaveBeenCalled()
    })

    describe('and the approval is recorded', () => {
      const logged = () =>
        (process.stderr.write as jest.Mock).mock.calls
          .map((args) => String(args[0]))
          .find((line) => line.includes('approved automatically'))

      it('should log how many warnings the pass had', async () => {
        pass.payload.items = [
          {
            findings: [
              { severity: 'warning' },
              { severity: 'warning' },
              { severity: 'error' },
            ],
          },
          { findings: [] },
        ]
        await send()
        expect(logged()).toContain(
          `Collection ${collectionId} approved automatically (validation ${validationId}, approval ${approvalId}): 2 warnings in 1 of 2 items`
        )
      })

      it('should log no warnings when the pass had none', async () => {
        pass.payload.items = [{ findings: [] }, { findings: [] }]
        await send()
        expect(logged()).toContain(': 0 warnings in 0 of 2 items')
      })

      it('should still approve it when the pass cannot be read', async () => {
        mockVerdict
          .mockImplementationOnce(async () => pass)
          .mockRejectedValueOnce(new Error('down'))
        await send()
        expect(logged()).toContain(': warnings unknown')
        expect(curationNotifications.approvedAutomatically).toHaveBeenCalled()
      })
    })

    it('should store an approved request when the collection had none', async () => {
      mockCuration.mockResolvedValue(undefined)
      await send()
      expect(mockCreateCuration).toHaveBeenCalledWith(
        expect.objectContaining({
          collection_id: collectionId,
          status: CurationStatus.APPROVED,
        })
      )
    })

    it.each([
      [
        'the collection is not approved',
        () => (remoteCollection.isApproved = false),
      ],
      ['an item has another hash', () => (remoteItems[0].contentHash = 'old')],
    ])('should not believe it when on chain %s', async (_, change) => {
      change()
      await expect(send()).rejects.toBeInstanceOf(ApprovalNotConfirmedError)
      expect(mockRecord).not.toHaveBeenCalled()
      expect(mockUpdateCuration).not.toHaveBeenCalled()
    })

    it('should record it when the sweep had given up on it', async () => {
      mockStage.mockResolvedValue(
        buildEvent(CollectionEventType.REVIEW_HUMAN_REQUIRED, {
          reason: 'approval_failed',
          approvalId,
        })
      )
      await send()
      expect(mockRecord).toHaveBeenCalledWith(
        expect.objectContaining({ type: CollectionEventType.REVIEW_APPROVED })
      )
    })

    it('should leave a rejection that came too late alone, and say that the collection is live', async () => {
      mockStage.mockResolvedValue(
        buildEvent(CollectionEventType.REVIEW_REJECTED)
      )
      await send()
      expect(
        curationNotifications.approvedDespiteRejection
      ).toHaveBeenCalledWith(collectionId)
      expect(mockRecord).not.toHaveBeenCalled()
      expect(mockUpdateCuration).not.toHaveBeenCalled()
    })
  })

  describe('when the job says it failed', () => {
    const send = () =>
      service.handleResult(collectionId, approvalId, {
        status: 'failed',
        detail: 'reverted',
      })

    it('should hand it to a curator with the reason', async () => {
      mockStage.mockResolvedValue(request)
      await send()
      expect(mockRecord).toHaveBeenCalledWith({
        collection_id: collectionId,
        type: CollectionEventType.REVIEW_HUMAN_REQUIRED,
        actor: CollectionEventActor.SYSTEM,
        actor_address: null,
        payload: { reason: 'approval_failed', approvalId, detail: 'reverted' },
      })
      expect(curationNotifications.approvalFailed).toHaveBeenCalledWith(
        collectionId,
        'reverted'
      )
    })

    describe('but everything is on chain', () => {
      beforeEach(() => {
        mockStage.mockResolvedValue(request)
        remoteCollection.isApproved = true
        remoteItems[0].contentHash = 'hash-item-0'
        remoteItems[1].contentHash = 'hash-item-1'
      })

      it('should record the approval of a collection it opened', async () => {
        await send()
        expect(mockRecord).toHaveBeenCalledTimes(1)
        expect(mockRecord).toHaveBeenCalledWith(
          expect.objectContaining({ type: CollectionEventType.REVIEW_APPROVED })
        )
      })

      it('should still need a curator for one that was open: its deploys may be missing', async () => {
        request.payload.wasApproved = true
        await send()
        expect(mockRecord).toHaveBeenCalledWith(
          expect.objectContaining({
            type: CollectionEventType.REVIEW_HUMAN_REQUIRED,
          })
        )
      })
    })

    it('should ignore it once the review moved on', async () => {
      mockStage.mockResolvedValue(
        buildEvent(CollectionEventType.REVIEW_APPROVED)
      )
      await send()
      expect(mockRecord).not.toHaveBeenCalled()
      expect(curationNotifications.approvalFailed).not.toHaveBeenCalled()
    })
  })

  describe('when sweeping', () => {
    beforeEach(() => {
      mockFindFailed.mockResolvedValue([])
    })

    describe('and an approval was taken as failed', () => {
      beforeEach(() => {
        mockFindOpen.mockResolvedValue([])
        mockFindFailed.mockResolvedValue([
          { ...request, failed_at: new Date(2000 * 1000) },
        ])
        mockStage.mockResolvedValue(
          buildEvent(CollectionEventType.REVIEW_HUMAN_REQUIRED, {
            reason: 'approval_failed',
            approvalId,
          })
        )
      })

      const goLive = () => {
        remoteCollection.isApproved = true
        remoteItems[0].contentHash = 'hash-item-0'
        remoteItems[1].contentHash = 'hash-item-1'
      }

      it('should record it once the graph shows that the collection is live', async () => {
        goLive()
        remoteCollection.reviewedAt = '1999'
        await service.sweep()
        expect(mockRecord).toHaveBeenCalledWith(
          expect.objectContaining({ type: CollectionEventType.REVIEW_APPROVED })
        )
      })

      it('should leave an approval made after the failure to the curator who made it', async () => {
        goLive()
        remoteCollection.reviewedAt = '2001'
        await service.sweep()
        expect(mockRecord).not.toHaveBeenCalled()
      })

      it('should leave it to the curator when it is not live', async () => {
        await service.sweep()
        expect(mockRecord).not.toHaveBeenCalled()
      })
    })

    const open = (age: number) => {
      request.created_at = new Date(Date.now() - age)
      mockFindOpen.mockResolvedValue([request])
      mockStage.mockResolvedValue(request)
    }

    it('should leave a recent approval alone', async () => {
      open(APPROVAL_WAKE_AFTER_MS / 2)
      await service.sweep()
      expect(mockWake).not.toHaveBeenCalled()
      expect(mockRecord).not.toHaveBeenCalled()
    })

    it('should queue again one that is taking long, and wake the job', async () => {
      open(APPROVAL_WAKE_AFTER_MS + 1000)
      await service.sweep()
      expect(mockEnqueue).toHaveBeenCalledWith({
        version: 1,
        approvalId,
        collectionId,
      })
      expect(mockWake).toHaveBeenCalledTimes(1)
      expect(mockRecord).not.toHaveBeenCalled()
    })

    it('should only wake the job between one hourly repeat and the next', async () => {
      open(APPROVAL_WAKE_AFTER_MS + 30 * 60 * 1000)
      await service.sweep()
      expect(mockEnqueue).not.toHaveBeenCalled()
      expect(mockWake).toHaveBeenCalledTimes(1)
    })

    it('should hand one that never finished to a curator', async () => {
      open(APPROVAL_TIMEOUT_MS + 1000)
      await service.sweep()
      expect(mockRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          type: CollectionEventType.REVIEW_HUMAN_REQUIRED,
        })
      )
      expect(mockWake).not.toHaveBeenCalled()
    })

    it('should hand one that never finished to a curator while the graph is down', async () => {
      mockFetchItems.mockResolvedValue([])
      open(APPROVAL_TIMEOUT_MS + 1000)
      await service.sweep()
      expect(mockRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          type: CollectionEventType.REVIEW_HUMAN_REQUIRED,
        })
      )
    })

    it('should not keep creators waiting once the flag is off', async () => {
      mockFlag.mockResolvedValue(false)
      open(APPROVAL_WAKE_AFTER_MS + 1000)
      await service.sweep()
      expect(mockRecord).not.toHaveBeenCalled()
      await service.sweep()
      expect(mockRecord).toHaveBeenCalledTimes(1)
      expect(mockWake).not.toHaveBeenCalled()
    })
  })
})
