import { env } from 'decentraland-commons'
import {
  dbCollectionMock,
  dbTPCollectionMock,
} from '../../spec/mocks/collections'
import { Collection } from '../Collection/Collection.model'
import { peerAPI } from '../ethereum/api/peer'
import {
  addReaction,
  postSlackMessage,
  removeReaction,
  SlackMessage,
} from '../Slack'
import {
  CollectionSlackThread,
  CollectionSlackThreadAttributes,
} from './CollectionSlackThread'
import { getCurationReactions } from './slackReactions'
import {
  getValidationThread,
  notifyCurationSlack,
  postToCurationThread,
  syncCurationThread,
} from './slackThreads'

jest.mock('../Slack', () => ({
  ...jest.requireActual('../Slack'),
  postSlackMessage: jest.fn(),
  addReaction: jest.fn(),
  removeReaction: jest.fn(),
}))
jest.mock('../Collection/Collection.model')
jest.mock('../ethereum/api/peer')
jest.mock('./CollectionSlackThread/CollectionSlackThread.model')
// No requireActual: its import graph loads this module's subject again, which would get another mock.
jest.mock('./slackReactions', () => ({ getCurationReactions: jest.fn() }))
jest.mock('./collectionLock', () => ({
  withCollectionLock: (_: string, task: () => Promise<unknown>) => task(),
}))

const mockPost = postSlackMessage as jest.MockedFunction<
  typeof postSlackMessage
>
const mockAddReaction = addReaction as jest.MockedFunction<typeof addReaction>
const mockRemoveReaction = removeReaction as jest.MockedFunction<
  typeof removeReaction
>
const mockGetReactions = (getCurationReactions as unknown) as jest.Mock<
  Promise<string[]>
>
const mockFindCollection = Collection.findOne as jest.Mock

const channelId = 'C0CURATORS1'
const otherChannelId = 'C0ARCHIVED1'
const collectionId = dbCollectionMock.id

let configuredChannel: string
let threads: CollectionSlackThreadAttributes[]
let posted: SlackMessage[]
let postAnswers: Array<
  { ok: false; error: string } | { ok: true; channel: string } | undefined
>

function storedThreads(): CollectionSlackThreadAttributes[] {
  return threads.filter((thread) => thread.collection_id === collectionId)
}

function giveThread(
  overrides: Partial<CollectionSlackThreadAttributes> = {}
): CollectionSlackThreadAttributes {
  const thread = {
    id: `thread-${threads.length + 1}`,
    collection_id: collectionId,
    channel_id: channelId,
    ts: `1765000000.00000${threads.length + 1}`,
    reactions: [],
    created_at: new Date(),
    ...overrides,
  }
  threads.push(thread)
  return thread
}

beforeEach(() => {
  configuredChannel = channelId
  threads = []
  posted = []
  postAnswers = []
  jest
    .spyOn(env, 'get')
    .mockImplementation((key: string, fallback = '') =>
      key === 'SLACK_CURATION_CHANNEL'
        ? configuredChannel
        : key === 'CREATORS_URL'
        ? 'https://decentraland.org/create'
        : fallback
    )
  mockFindCollection.mockResolvedValue(dbCollectionMock)
  ;(peerAPI.getProfileName as jest.Mock).mockResolvedValue('creator#1234')
  mockGetReactions.mockResolvedValue([])
  mockPost.mockImplementation(async (message) => {
    posted.push(message)
    const answer = postAnswers.shift()
    if (answer && !answer.ok) {
      return answer
    }
    return {
      ok: true,
      channel: answer?.channel ?? configuredChannel,
      ts: `1765000100.00000${posted.length}`,
    }
  })
  mockAddReaction.mockResolvedValue({ ok: true })
  mockRemoveReaction.mockResolvedValue({ ok: true })
  ;(CollectionSlackThread.record as jest.Mock).mockImplementation(
    async (collection_id: string, channel_id: string, ts: string) =>
      giveThread({ collection_id, channel_id, ts })
  )
  ;(CollectionSlackThread.findLatestByCollectionId as jest.Mock).mockImplementation(
    async (id: string) => {
      const thread = [...threads]
        .reverse()
        .find((candidate) => candidate.collection_id === id)
      return thread && { ...thread, reactions: [...thread.reactions] }
    }
  )
  ;(CollectionSlackThread.updateReactions as jest.Mock).mockImplementation(
    async (id: string, reactions: string[]) => {
      threads.find((thread) => thread.id === id)!.reactions = reactions
    }
  )
  ;(CollectionSlackThread.delete as jest.Mock).mockImplementation(
    async ({ id }: { id: string }) => {
      threads = threads.filter((thread) => thread.id !== id)
    }
  )
})

afterEach(() => {
  jest.restoreAllMocks()
  jest.resetAllMocks()
})

describe('when the curation channel is not configured', () => {
  beforeEach(() => {
    configuredChannel = ''
  })

  it('should not post, react nor store anything', async () => {
    await notifyCurationSlack(collectionId, 'hello')
    await syncCurationThread(collectionId)
    await expect(getValidationThread(collectionId)).resolves.toBeUndefined()
    expect(mockPost).not.toHaveBeenCalled()
    expect(mockFindCollection).not.toHaveBeenCalled()
  })
})

describe('when a collection is published for the first time', () => {
  it('should post the publish notice as the root of its first thread and store it', async () => {
    await postToCurationThread(
      collectionId,
      async () => '🎨 New collection ready for review',
      'newThread'
    )

    expect(posted).toEqual([
      { channel: channelId, text: '🎨 New collection ready for review' },
    ])
    expect(storedThreads()).toEqual([
      expect.objectContaining({
        channel_id: channelId,
        ts: '1765000100.000001',
      }),
    ])
  })
})

describe('when a notice follows in a collection with a thread', () => {
  let thread: CollectionSlackThreadAttributes

  beforeEach(() => {
    thread = giveThread()
  })

  it('should reply in the current thread without starting another', async () => {
    await notifyCurationSlack(collectionId, '👤 Assigned')

    expect(posted).toEqual([
      { channel: channelId, text: '👤 Assigned', thread_ts: thread.ts },
    ])
    expect(storedThreads()).toHaveLength(1)
  })

  describe('and it is a review requested again after a rejection', () => {
    it('should stay in the same thread', async () => {
      await postToCurationThread(
        collectionId,
        async () => '🔁 Review requested again',
        'reply'
      )

      expect(posted[0].thread_ts).toBe(thread.ts)
      expect(storedThreads()).toHaveLength(1)
    })
  })

  describe('and it is changes submitted on an approved collection', () => {
    it('should start a new thread that becomes the current one, keeping the old one', async () => {
      await postToCurationThread(
        collectionId,
        async () => '✏️ Changes submitted',
        'newThread'
      )
      await notifyCurationSlack(collectionId, '👤 Assigned')

      expect(posted[0]).toEqual({
        channel: channelId,
        text: '✏️ Changes submitted',
      })
      expect(storedThreads()).toHaveLength(2)
      expect(posted[1].thread_ts).toBe(storedThreads()[1].ts)
      expect(posted[1].thread_ts).not.toBe(thread.ts)
    })
  })

  describe('and a new review has nothing to announce', () => {
    it("should neither start a thread nor touch the previous review's root", async () => {
      await postToCurationThread(
        collectionId,
        async () => undefined,
        'newThread'
      )

      expect(posted).toHaveLength(0)
      expect(storedThreads()).toHaveLength(1)
      expect(getCurationReactions).not.toHaveBeenCalled()
    })
  })

  describe("and Slack answers that the thread's root is gone", () => {
    beforeEach(() => {
      postAnswers = [{ ok: false, error: 'thread_not_found' }]
    })

    it('should drop the thread, start a new one and post the notice in it once', async () => {
      await notifyCurationSlack(collectionId, '💬 New comment')

      expect(posted).toHaveLength(3)
      expect(posted[1]).toEqual({
        channel: channelId,
        text: expect.stringMatching(
          /^🎨 Review of <.*> by <.*\|creator#1234>$/
        ),
      })
      expect(posted[2]).toEqual({
        channel: channelId,
        text: '💬 New comment',
        thread_ts: storedThreads()[0].ts,
      })
      expect(storedThreads()).toEqual([
        expect.objectContaining({ ts: '1765000100.000002' }),
      ])
    })

    describe('and the new thread is gone too', () => {
      beforeEach(() => {
        postAnswers = [
          { ok: false, error: 'thread_not_found' },
          undefined,
          { ok: false, error: 'thread_not_found' },
        ]
      })

      it('should not try again', async () => {
        await notifyCurationSlack(collectionId, '💬 New comment')
        expect(posted).toHaveLength(3)
      })
    })
  })

  describe('and Slack refuses the reply for another reason', () => {
    beforeEach(() => {
      postAnswers = [{ ok: false, error: 'ratelimited' }]
    })

    it('should keep the thread', async () => {
      await notifyCurationSlack(collectionId, '💬 New comment')
      expect(posted).toHaveLength(1)
      expect(storedThreads()).toEqual([thread])
    })
  })
})

describe('when a notice follows in a collection published before threads existed', () => {
  it('should post a short root first and reply in it', async () => {
    await notifyCurationSlack(collectionId, '✅ Approved')

    expect(posted).toEqual([
      {
        channel: channelId,
        text: `🎨 Review of <https://decentraland.org/create/collections/editor?collection=${collectionId}&reviewing=true|${
          dbCollectionMock.name
        }> by <https://decentraland.org/shop/items/creator/${dbCollectionMock.eth_address.toLowerCase()}|creator#1234>`,
      },
      {
        channel: channelId,
        text: '✅ Approved',
        thread_ts: '1765000100.000001',
      },
    ])
    expect(storedThreads()).toHaveLength(1)
  })
})

describe('when the configured channel is another than the thread was started in', () => {
  beforeEach(() => {
    giveThread({ channel_id: otherChannelId })
  })

  it('should start a new thread in the configured channel', async () => {
    await notifyCurationSlack(collectionId, '👤 Assigned')

    expect(posted[0].channel).toBe(channelId)
    expect(posted[0]).not.toHaveProperty('thread_ts')
    expect(posted[1]).toEqual(
      expect.objectContaining({ thread_ts: '1765000100.000001' })
    )
    expect(storedThreads()[1]).toEqual(
      expect.objectContaining({ channel_id: channelId })
    )
  })

  describe('and the channel is configured by a name never posted to', () => {
    beforeEach(() => {
      configuredChannel = 'curators-moved'
      postAnswers = [{ ok: true, channel: 'C0MOVEDTO01' }]
    })

    it("should make the reply, which landed in the new channel, the next thread's root", async () => {
      await notifyCurationSlack(collectionId, '👤 Assigned')
      await notifyCurationSlack(collectionId, '✅ Approved')

      expect(posted[0].channel).toBe('curators-moved')
      expect(storedThreads()[1]).toEqual(
        expect.objectContaining({
          channel_id: 'C0MOVEDTO01',
          ts: '1765000100.000001',
        })
      )
      expect(posted[1].thread_ts).toBe('1765000100.000001')
    })
  })
})

describe('when a notice has nothing to say', () => {
  beforeEach(() => {
    giveThread()
    mockGetReactions.mockResolvedValue(['eyes'])
  })

  it('should post nothing but still sync the reactions', async () => {
    await postToCurationThread(collectionId, async () => undefined)
    expect(mockPost).not.toHaveBeenCalled()
    expect(mockAddReaction).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'eyes' })
    )
  })
})

describe('when the collection does not exist', () => {
  beforeEach(() => {
    mockFindCollection.mockResolvedValue(undefined)
  })

  it('should not post anything', async () => {
    await notifyCurationSlack(collectionId, 'hello')
    expect(mockPost).not.toHaveBeenCalled()
  })
})

describe('when building the notice fails', () => {
  it('should not throw nor post', async () => {
    await expect(
      postToCurationThread(collectionId, () => Promise.reject(new Error('x')))
    ).resolves.toBeUndefined()
    expect(mockPost).not.toHaveBeenCalled()
  })
})

describe("when syncing a thread's reactions", () => {
  let thread: CollectionSlackThreadAttributes

  describe('and the root has none yet', () => {
    beforeEach(() => {
      thread = giveThread()
      mockGetReactions.mockResolvedValue(['eyes', 'hourglass_flowing_sand'])
    })

    it('should add the ones the state calls for on the root and store them', async () => {
      await syncCurationThread(collectionId)

      expect(mockAddReaction).toHaveBeenCalledWith({
        channel: channelId,
        timestamp: thread.ts,
        name: 'eyes',
      })
      expect(mockAddReaction).toHaveBeenCalledWith({
        channel: channelId,
        timestamp: thread.ts,
        name: 'hourglass_flowing_sand',
      })
      expect(storedThreads()[0].reactions).toEqual([
        'eyes',
        'hourglass_flowing_sand',
      ])
    })
  })

  describe('and the state moved on', () => {
    beforeEach(() => {
      thread = giveThread({ reactions: ['eyes', 'large_green_circle'] })
      mockGetReactions.mockResolvedValue([
        'white_check_mark',
        'large_green_circle',
      ])
    })

    it('should replace only the reactions that changed', async () => {
      await syncCurationThread(collectionId)

      expect(mockRemoveReaction).toHaveBeenCalledTimes(1)
      expect(mockRemoveReaction).toHaveBeenCalledWith({
        channel: channelId,
        timestamp: thread.ts,
        name: 'eyes',
      })
      expect(mockAddReaction).toHaveBeenCalledTimes(1)
      expect(mockAddReaction).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'white_check_mark' })
      )
      expect(storedThreads()[0].reactions.sort()).toEqual([
        'large_green_circle',
        'white_check_mark',
      ])
    })
  })

  describe('and the root already shows the state', () => {
    beforeEach(() => {
      giveThread({ reactions: ['x'] })
      mockGetReactions.mockResolvedValue(['x'])
    })

    it('should not call Slack', async () => {
      await syncCurationThread(collectionId)
      expect(mockAddReaction).not.toHaveBeenCalled()
      expect(mockRemoveReaction).not.toHaveBeenCalled()
      expect(CollectionSlackThread.updateReactions).not.toHaveBeenCalled()
    })
  })

  describe('and Slack fails to add or remove one', () => {
    beforeEach(() => {
      giveThread({ reactions: ['eyes'] })
      mockGetReactions.mockResolvedValue(['white_check_mark'])
      mockAddReaction.mockResolvedValue({ ok: false, error: 'ratelimited' })
      mockRemoveReaction.mockResolvedValue({ ok: false, error: 'ratelimited' })
    })

    it('should store what the root really shows, so the next sync retries', async () => {
      await syncCurationThread(collectionId)
      expect(storedThreads()[0].reactions).toEqual(['eyes'])
    })
  })

  describe("and Slack answers that the thread's root is gone", () => {
    beforeEach(() => {
      giveThread()
      mockGetReactions.mockResolvedValue(['white_check_mark'])
      mockAddReaction.mockResolvedValue({
        ok: false,
        error: 'message_not_found',
      })
    })

    it('should drop the thread, so the next notice starts a new one', async () => {
      await syncCurationThread(collectionId)
      expect(storedThreads()).toEqual([])
    })
  })

  describe('and the collection is a Third Party one', () => {
    beforeEach(() => {
      mockFindCollection.mockResolvedValue(dbTPCollectionMock)
      threads.push({
        id: 'tp-thread',
        collection_id: collectionId,
        channel_id: channelId,
        ts: '1765000000.000009',
        reactions: [],
        created_at: new Date(),
      })
      mockGetReactions.mockResolvedValue(['white_check_mark'])
    })

    it('should react on its root like on any other', async () => {
      await syncCurationThread(collectionId)
      expect(mockGetReactions).toHaveBeenCalledWith(dbTPCollectionMock)
      expect(mockAddReaction).toHaveBeenCalledWith({
        channel: channelId,
        timestamp: '1765000000.000009',
        name: 'white_check_mark',
      })
    })
  })
})

describe('when the validator needs the thread to post its run in', () => {
  describe('and the collection has one', () => {
    let thread: CollectionSlackThreadAttributes

    beforeEach(() => {
      thread = giveThread()
    })

    it("should answer its channel id and root's ts", async () => {
      await expect(getValidationThread(collectionId)).resolves.toEqual({
        channel: channelId,
        threadTs: thread.ts,
      })
      expect(mockPost).not.toHaveBeenCalled()
    })
  })

  describe('and a notice holds the thread for longer than the request can wait', () => {
    beforeEach(() => {
      jest.useFakeTimers()
      giveThread()
      mockFindCollection.mockReturnValue(new Promise(() => undefined) as never)
    })

    afterEach(() => {
      jest.useRealTimers()
    })

    it('should answer no thread after a short wait', async () => {
      const answer = getValidationThread(collectionId)
      jest.advanceTimersByTime(2000)
      await expect(answer).resolves.toBeUndefined()
    })
  })

  describe('and the collection has none yet', () => {
    it('should answer no thread without posting to Slack, so the request to the validator is not delayed', async () => {
      await expect(getValidationThread(collectionId)).resolves.toBeUndefined()
      expect(posted).toHaveLength(0)
    })
  })
})
