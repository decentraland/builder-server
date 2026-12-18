import { createHmac } from 'crypto'
import {
  ApprovalMessage,
  ApprovalPlan,
  ApprovalPlanItem,
} from '../Curation/AutoApproval.types'
import { approveCollection, CREATOR_DEPLOY_WINDOW_MS } from './approve'
import { hasPropArmature } from './catalyst'
import { OnChainCollection } from './chain'
import { ApprovalGoneError, ApprovalRefusedError } from './errors'
import { getOnChainMetadata } from './itemMetadata'
import { JobDeps, RETRY_DELAYS_MS, runJob } from './job'
import { hashEntity } from './verdict'
import { parseMessage } from './workQueue'

const BASE_URI = 'https://peer.example.com/lambdas/collections/standard/erc721/'
const SECRET = 'verdict-secret-example123'
const CONTRACT = '0x00000000000000000000000000000000000000aa'
const MALE = 'urn:decentraland:off-chain:base-avatars:BaseMale'
const FEMALE = 'urn:decentraland:off-chain:base-avatars:BaseFemale'
const message: ApprovalMessage = {
  version: 1,
  approvalId: '11111111-1111-4111-8111-111111111111',
  collectionId: '22222222-2222-4222-8222-222222222222',
}

async function buildItem(
  tokenId: string,
  contents: Record<string, string> = { 'model.glb': 'a', 'image.png': 'b' }
): Promise<ApprovalPlanItem> {
  const metadata = {
    id: `urn:decentraland:amoy:collections-v2:${CONTRACT}:${tokenId}`,
    name: `Hat ${tokenId}`,
    description: 'A hat',
    collectionAddress: CONTRACT,
    data: {
      category: 'hat',
      representations: [{ bodyShapes: [MALE] }, { bodyShapes: [MALE, FEMALE] }],
    },
  } as any
  return {
    itemId: `item-${tokenId}`,
    tokenId,
    type: 'wearable',
    contentHash: await hashEntity(metadata, contents),
    indexedContentHash: '',
    metadata,
    contents,
  }
}

function attest(items: ApprovalPlanItem[], changes = {}, secret = SECRET) {
  const payload = JSON.stringify({
    version: 1,
    verdict: 'passed',
    validationId: 'validation-1',
    collectionId: message.collectionId,
    collectionName: 'Nice hats',
    items: items.map(({ itemId, contentHash }) => ({ itemId, contentHash })),
    expiresAt: Date.now() + 60000,
    ...changes,
  })
  return {
    payload,
    signature: `sha256=${createHmac('sha256', secret)
      .update(payload)
      .digest('hex')}`,
  }
}

describe('the approval job', () => {
  const chainName = process.env.CHAIN_NAME

  beforeAll(() => {
    process.env.CHAIN_NAME = 'Sepolia'
  })

  afterAll(() => {
    process.env.CHAIN_NAME = chainName
  })

  let plan: ApprovalPlan
  let onChain: OnChainCollection
  /** The live entity's timestamp, by item. */
  let deployed: Map<string, number>
  let rescuedAt: number | undefined
  let steps: string[]
  let deps: jest.Mocked<JobDeps['builder']> & any
  let jobDeps: JobDeps & {
    queue: any
    builder: any
    chain: any
    catalyst: any
    isEnabled: jest.Mock
    sleep: jest.Mock
  }

  const index = () => {
    for (const item of plan.items) {
      item.indexedContentHash = onChain.contentHashes.get(item.tokenId) ?? ''
    }
  }

  beforeEach(async () => {
    const items = [await buildItem('0'), await buildItem('1')]
    plan = {
      approvalId: message.approvalId,
      validationId: 'validation-1',
      collectionId: message.collectionId,
      contractAddress: CONTRACT,
      wasApproved: false,
      attestation: attest(items),
      items,
    }
    onChain = {
      name: 'Nice hats',
      symbol: 'DCL-NCHTS',
      baseURI: BASE_URI,
      isApproved: false,
      contentHashes: new Map([
        ['0', ''],
        ['1', ''],
      ]),
    }
    deployed = new Map()
    rescuedAt = undefined
    steps = []
    const queued = [{ receiptHandle: 'receipt', message }]
    jobDeps = {
      verdictSecret: SECRET,
      collectionBaseURI: BASE_URI,
      log: jest.fn(),
      sleep: jest.fn(async () => undefined),
      isEnabled: jest.fn(async () => true),
      shouldStop: () => false,
      queue: {
        receive: jest.fn(async () => queued.shift()),
        keep: jest.fn(() => () => undefined),
        delete: jest.fn(async () => undefined),
      },
      builder: {
        getPlan: jest.fn(async () => {
          index()
          return JSON.parse(JSON.stringify(plan))
        }),
        sendResult: jest.fn(async () => undefined),
      },
      chain: {
        readCollection: jest.fn(async () => ({
          ...onChain,
          contentHashes: new Map(onChain.contentHashes),
        })),
        rescueItems: jest.fn(async (_: string, entries: any[]) => {
          steps.push('rescue')
          rescuedAt = Date.now()
          for (const { tokenId, contentHash } of entries) {
            onChain.contentHashes.set(tokenId, contentHash)
          }
          return rescuedAt
        }),
        approve: jest.fn(async () => {
          steps.push('approve')
          onChain.isApproved = true
        }),
        collectionsManagedSince: jest.fn(async () => new Set<string>()),
        lastRescuedAt: jest.fn(async () => rescuedAt),
      },
      catalyst: {
        findItemsToDeploy: jest.fn(
          async (items: ApprovalPlanItem[], notBefore = 0) =>
            items.filter(
              (item) => !((deployed.get(item.itemId) ?? -1) >= notBefore)
            )
        ),
        deploy: jest.fn(async (item: ApprovalPlanItem, timestamp: number) => {
          steps.push(`deploy ${item.itemId}`)
          deployed.set(item.itemId, timestamp)
        }),
        hasProps: jest.fn(async () => false),
      },
    } as any
    deps = jobDeps
  })

  describe('when approving a new collection', () => {
    it('should not touch the chain while automatic approvals are off, whatever the Builder says', async () => {
      jobDeps.isEnabled.mockResolvedValue(false)
      await expect(approveCollection(message, deps)).rejects.toThrow(
        ApprovalRefusedError
      )
      expect(steps).toEqual([])
    })

    it('should not open it once automatic approvals were turned off meanwhile', async () => {
      jobDeps.isEnabled.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
      await expect(approveCollection(message, deps)).rejects.toThrow(
        'turned off'
      )
      expect(steps).not.toContain('approve')
    })

    it("should stop at the wallet's own limit, read from the chain, apart from the Builder's", async () => {
      const others = Array.from(
        { length: 50 },
        (_, i) => `0x${String(i).padStart(40, '0')}`
      )
      jobDeps.chain.collectionsManagedSince.mockResolvedValue(new Set(others))
      await expect(approveCollection(message, deps)).rejects.toThrow(
        'the limit is 50'
      )
      expect(steps).toEqual([])
      const [since] = jobDeps.chain.collectionsManagedSince.mock.calls[0]
      expect(Date.now() - since).toBeGreaterThanOrEqual(24 * 3600 * 1000)
    })

    it('should not count the collection it resumes against the limit', async () => {
      const others = Array.from(
        { length: 49 },
        (_, i) => `0x${String(i).padStart(40, '0')}`
      )
      jobDeps.chain.collectionsManagedSince.mockResolvedValue(
        new Set([...others, CONTRACT.toLowerCase()])
      )
      await approveCollection(message, deps)
      expect(steps).toContain('approve')
    })

    it('should write the hashes, deploy the items and only then open it', async () => {
      await approveCollection(message, deps)

      expect(steps).toEqual([
        'rescue',
        'deploy item-0',
        'deploy item-1',
        'approve',
      ])
      expect(jobDeps.chain.rescueItems).toHaveBeenCalledWith(CONTRACT, [
        {
          tokenId: '0',
          contentHash: plan.items[0].contentHash,
          metadata: '1:w:Hat 0:A hat:hat:BaseMale,BaseFemale',
        },
        expect.objectContaining({ tokenId: '1' }),
      ])
      // Its creator may have changed the texts since.
      expect(jobDeps.chain.approve.mock.calls[0]).toEqual(
        jobDeps.chain.rescueItems.mock.calls[0]
      )
      expect(jobDeps.builder.sendResult).toHaveBeenCalledWith(message, {
        status: 'approved',
      })
    })

    it('should timestamp its deployments after anything the creator can still deploy, without waiting', async () => {
      await approveCollection(message, deps)

      const timestamps = jobDeps.catalyst.deploy.mock.calls.map(
        ([, timestamp]: [unknown, number]) => timestamp
      )
      expect(timestamps).toEqual([
        rescuedAt! + CREATOR_DEPLOY_WINDOW_MS,
        rescuedAt! + CREATOR_DEPLOY_WINDOW_MS,
      ])
      expect(
        jobDeps.sleep.mock.calls.some(([ms]: [number]) => ms >= 60 * 1000)
      ).toBe(false)
    })

    it("should take the rescue's time from its own transaction when the node does not list it yet", async () => {
      jobDeps.chain.lastRescuedAt.mockResolvedValue(undefined)
      await approveCollection(message, deps)
      expect(jobDeps.chain.lastRescuedAt).not.toHaveBeenCalled()
      for (const [, timestamp] of jobDeps.catalyst.deploy.mock.calls) {
        expect(timestamp).toBe(rescuedAt! + CREATOR_DEPLOY_WINDOW_MS)
      }
    })

    it('should deploy again an item whose entity the creator could still outrank', async () => {
      onChain.contentHashes.set('0', plan.items[0].contentHash)
      onChain.contentHashes.set('1', plan.items[1].contentHash)
      rescuedAt = Date.now() - 60 * 1000
      deployed.set('item-0', rescuedAt + CREATOR_DEPLOY_WINDOW_MS)
      deployed.set('item-1', Date.now())
      await approveCollection(message, deps)
      expect(steps).toEqual(['deploy item-1', 'approve'])
    })

    it('should deploy with the current time once the creator can no longer deploy', async () => {
      onChain.isApproved = true
      plan.wasApproved = true
      const before = Date.now()
      await approveCollection(message, deps)
      expect(jobDeps.chain.lastRescuedAt).not.toHaveBeenCalled()
      for (const [, timestamp] of jobDeps.catalyst.deploy.mock.calls) {
        expect(timestamp).toBeGreaterThanOrEqual(before)
        expect(timestamp).toBeLessThanOrEqual(Date.now())
      }
    })

    it('should do nothing twice when it resumes', async () => {
      onChain.contentHashes.set('0', plan.items[0].contentHash)
      onChain.contentHashes.set('1', plan.items[1].contentHash)
      deployed.set('item-0', 0)
      await approveCollection(message, deps)
      expect(steps).toEqual(['deploy item-1', 'approve'])
    })

    it('should not open it when the Builder stops the approval halfway', async () => {
      jobDeps.catalyst.deploy.mockImplementation(async () => {
        jobDeps.builder.getPlan.mockRejectedValue(
          new ApprovalRefusedError('a curator rejected it')
        )
      })
      await expect(approveCollection(message, deps)).rejects.toThrow(
        'a curator rejected it'
      )
      expect(jobDeps.chain.approve).not.toHaveBeenCalled()
    })

    it.each([
      ['name', 'Free airdrop', 'name was not validated'],
      ['symbol', 'DCL-FREE', 'symbol is not'],
      ['baseURI', 'https://evil.example.com/', 'not served by Decentraland'],
    ])(
      'should sign nothing when its %s on chain is another',
      async (field, value, expected) => {
        Object.assign(onChain, { [field]: value })
        await expect(approveCollection(message, deps)).rejects.toThrow(expected)
        expect(steps).toEqual([])
      }
    )

    it('should not open it when another item is on chain', async () => {
      onChain.contentHashes.set('2', '')
      await expect(approveCollection(message, deps)).rejects.toThrow(
        'token 2 was not validated'
      )
      expect(steps).toEqual([])
    })
  })

  describe('when the collection is open and the Builder has to confirm it', () => {
    it('should wait for the graph without asking for the plan again', async () => {
      jobDeps.builder.sendResult
        .mockRejectedValueOnce(new Error('503'))
        .mockRejectedValueOnce(new Error('503'))
      jobDeps.chain.approve.mockImplementation(async () => {
        onChain.isApproved = true
        jobDeps.builder.getPlan.mockRejectedValue(
          new ApprovalRefusedError('an item changed')
        )
      })
      await approveCollection(message, deps)
      expect(jobDeps.builder.sendResult).toHaveBeenCalledTimes(3)
    })

    it('should not open it again when it is never confirmed', async () => {
      jobDeps.builder.sendResult.mockRejectedValue(new Error('503'))
      await runJob(jobDeps)
      expect(jobDeps.chain.approve).toHaveBeenCalledTimes(1)
      expect(jobDeps.builder.sendResult).toHaveBeenLastCalledWith(
        message,
        expect.objectContaining({ status: 'failed' })
      )
    })
  })

  describe('when approving changes to a live collection', () => {
    beforeEach(() => {
      plan.wasApproved = true
    })

    it('should not open it again when a curator disabled it', async () => {
      await expect(approveCollection(message, deps)).rejects.toThrow(
        'a curator disabled it'
      )
      expect(steps).toEqual([])
    })

    it('should leave the other items and the approval alone', async () => {
      onChain.isApproved = true
      onChain.contentHashes.set('2', 'live')
      await approveCollection(message, deps)
      expect(steps).toEqual(['rescue', 'deploy item-0', 'deploy item-1'])
    })
  })

  describe('when the plan is not what the validator signed', () => {
    const cases: [string, () => void | Promise<void>, string][] = [
      [
        'the signature is of another secret',
        () => {
          plan.attestation = attest(plan.items, {}, 'another-example123')
        },
        'signature is not valid',
      ],
      [
        'the verdict was edited',
        () => {
          plan.attestation.payload = plan.attestation.payload.replace(
            'validation-1',
            'validation-2'
          )
        },
        'signature is not valid',
      ],
      [
        'the verdict expired',
        () => {
          plan.attestation = attest(plan.items, { expiresAt: Date.now() - 1 })
        },
        'expired',
      ],
      [
        'the verdict has no expiration',
        () => {
          plan.attestation = attest(plan.items, { expiresAt: undefined })
        },
        'expired',
      ],
      [
        'the verdict lasts longer than the validator makes it',
        () => {
          plan.attestation = attest(plan.items, {
            expiresAt: Date.now() + 7 * 3600 * 1000,
          })
        },
        'lasts too long',
      ],
      [
        'the signed verdict is a rejection',
        () => {
          plan.attestation = attest(plan.items, { verdict: 'failed' })
        },
        'not a pass',
      ],
      [
        'the verdict has no collection name',
        () => {
          plan.attestation = attest(plan.items, { collectionName: undefined })
        },
        "does not have the collection's name",
      ],
      [
        'the verdict is of another collection',
        () => {
          plan.attestation = attest(plan.items, { collectionId: 'other' })
        },
        'another review',
      ],
      [
        'a file is another',
        () => {
          plan.items[0].contents['model.glb'] = 'evil'
        },
        'not the one that was validated',
      ],
      [
        'a text is another',
        () => {
          plan.items[0].metadata.name = 'evil'
        },
        'not the one that was validated',
      ],
      [
        'an item is not in the verdict',
        () => {
          plan.attestation = attest([plan.items[0]])
        },
        'not the one that was validated',
      ],
      [
        'an item goes to another token',
        () => {
          plan.items[0].tokenId = '7'
        },
        'another network, collection or token',
      ],
      [
        'the items go to another contract',
        () => {
          plan.contractAddress = '0x00000000000000000000000000000000000000bb'
        },
        'another network, collection or token',
      ],
      [
        'an item is a smart wearable',
        async () => {
          plan.items[0] = await buildItem('0', { 'game.js': 'c' })
          plan.attestation = attest(plan.items)
        },
        'smart wearable',
      ],
    ]

    it.each(cases)(
      'should sign nothing when %s',
      async (_, change, expected) => {
        await change()
        const error = await approveCollection(message, deps).catch((e) => e)
        expect(error).toBeInstanceOf(ApprovalRefusedError)
        expect(error.message).toContain(expected)
        expect(steps).toEqual([])
      }
    )
  })

  describe('when working through the queue', () => {
    it('should approve, delete the message and end once it is empty', async () => {
      await runJob(jobDeps)
      expect(onChain.isApproved).toBe(true)
      expect(jobDeps.queue.delete).toHaveBeenCalledTimes(1)
    })

    it('should resume after a failure that may pass', async () => {
      jobDeps.chain.approve.mockRejectedValueOnce(new Error('congested'))
      await runJob(jobDeps)
      expect(steps).toEqual([
        'rescue',
        'deploy item-0',
        'deploy item-1',
        'approve',
      ])
      expect(jobDeps.sleep).toHaveBeenCalledWith(RETRY_DELAYS_MS[0])
      expect(jobDeps.builder.sendResult).toHaveBeenCalledTimes(1)
    })

    it('should report it after the last attempt', async () => {
      jobDeps.chain.rescueItems.mockRejectedValue(new Error('congested'))
      await runJob(jobDeps)
      expect(jobDeps.chain.rescueItems).toHaveBeenCalledTimes(
        RETRY_DELAYS_MS.length + 1
      )
      expect(jobDeps.builder.sendResult).toHaveBeenCalledWith(message, {
        status: 'failed',
        detail: 'congested',
      })
      expect(jobDeps.queue.delete).toHaveBeenCalledTimes(1)
    })

    it('should report a refusal without trying again', async () => {
      plan.attestation = attest(plan.items, {}, 'another-example123')
      await runJob(jobDeps)
      expect(jobDeps.builder.getPlan).toHaveBeenCalledTimes(1)
      expect(jobDeps.builder.sendResult).toHaveBeenCalledWith(
        message,
        expect.objectContaining({ status: 'failed' })
      )
    })

    it('should drop an approval that no longer exists', async () => {
      jobDeps.builder.getPlan.mockRejectedValue(new ApprovalGoneError())
      await runJob(jobDeps)
      expect(jobDeps.builder.sendResult).not.toHaveBeenCalled()
      expect(jobDeps.queue.delete).toHaveBeenCalledTimes(1)
    })
  })

  describe('when reading a message', () => {
    it('should only take ids', () => {
      expect(parseMessage(JSON.stringify(message))).toEqual(message)
      for (const body of [
        undefined,
        'nope',
        JSON.stringify({ ...message, version: 2 }),
        JSON.stringify({ ...message, collectionId: '../../items' }),
      ]) {
        expect(parseMessage(body)).toBeUndefined()
      }
    })
  })

  describe('when reading whether a model has props', () => {
    const glb = (json: object) => {
      const body = Buffer.from(JSON.stringify(json))
      const header = Buffer.alloc(20)
      header.write('glTF', 0)
      header.writeUInt32LE(2, 4)
      header.writeUInt32LE(20 + body.length, 8)
      header.writeUInt32LE(body.length, 12)
      header.write('JSON', 16)
      return new Uint8Array(Buffer.concat([header, body]))
    }

    it('should find the prop armature in a binary or a text model', () => {
      const withProp = {
        nodes: [{ name: 'Armature' }, { name: 'Armature_Prop' }],
      }
      expect(hasPropArmature(glb(withProp))).toBe(true)
      expect(hasPropArmature(Buffer.from(JSON.stringify(withProp)))).toBe(true)
      expect(hasPropArmature(glb({ nodes: [{ name: 'Armature' }] }))).toBe(
        false
      )
      expect(hasPropArmature(glb({}))).toBe(false)
    })
  })

  describe("when writing an emote's on-chain metadata", () => {
    const build = (data: any, contents: any = {}, hasProps = false) =>
      getOnChainMetadata(
        {
          contents,
          metadata: {
            name: 'Wave',
            description: '',
            emoteDataADR74: {
              category: 'greetings',
              representations: [{ bodyShapes: [MALE] }],
              ...data,
            },
          },
        } as any,
        hasProps
      )

    it.each([
      [{ loop: false }, {}, false, ':0'],
      [{ loop: true }, { 'a.mp3': '' }, true, ':1:sg'],
      [{ loop: true, outcomes: [1] }, {}, false, ':1:so'],
      [{ outcomes: [1, 2] }, { 'a.mp3': '' }, false, ':0:s:mo'],
      [{ outcomes: [1, 2], randomizeOutcomes: true }, {}, false, ':0:ro'],
    ])('should write %j as %s', (data, contents, hasProps, suffix) => {
      expect(build(data, contents, hasProps)).toBe(
        `1:e:Wave::greetings:BaseMale${suffix}`
      )
    })
  })
})
