import { env } from 'decentraland-commons'
import { CollectionAttributes } from '../Collection/Collection.types'
import {
  dbCollectionMock,
  dbTPCollectionMock,
} from '../../spec/mocks/collections'
import { Collection } from '../Collection/Collection.model'
import { isCommitteeMember } from '../Committee/utils'
import { peerAPI } from '../ethereum/api/peer'
import { CurationStatus } from './Curation.types'
import { curationNotifications } from './notifications'
import { postToCurationThread } from './slackThreads'

jest.mock('./slackThreads')
jest.mock('../Collection/Collection.model')
jest.mock('../Committee/utils')
jest.mock('../ethereum/api/peer')

const mockPost = postToCurationThread as jest.MockedFunction<
  typeof postToCurationThread
>
// What reached the thread: the text the notice built for the collection, and where it goes.
const mockSend = jest.fn()
const mockProfileName = peerAPI.getProfileName as jest.MockedFunction<
  typeof peerAPI.getProfileName
>

const creator = '0x1111111111111111111111111111111111111111'
const curator = '0x2222222222222222222222222222222222222222'
const creatorLink = (label: string) =>
  `<https://decentraland.org/shop/items/creator/${creator}|${label}>`
const curatorLink = (label: string) =>
  `<https://decentraland.org/profile/${curator}|${label}>`

const envValues: Record<string, string | undefined> = {
  SLACK_CURATION_CHANNEL: 'curators-committee',
  CREATORS_URL: 'https://decentraland.org/create',
  BUILDER_URL: 'https://builder.decentraland.org',
}

const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function sentText(): string {
  expect(mockSend).toHaveBeenCalledTimes(1)
  return mockSend.mock.calls[0][0].text
}

const mockFindOne = Collection.findOne as jest.Mock
const mockIsCommitteeMember = isCommitteeMember as jest.MockedFunction<
  typeof isCommitteeMember
>
let mockEnvGet: jest.SpyInstance

beforeEach(() => {
  mockEnvGet = jest
    .spyOn(env, 'get')
    .mockImplementation(
      (key: string, fallback = '') => envValues[key] ?? fallback
    )
  mockProfileName.mockResolvedValue(undefined)
  mockFindOne.mockResolvedValue(dbCollectionMock)
  mockIsCommitteeMember.mockResolvedValue(false)
  mockPost.mockImplementation(async (collectionId, buildText, placement) => {
    const collection: CollectionAttributes = await mockFindOne(collectionId)
    const text = await buildText(collection)
    if (text) {
      mockSend({ text, placement: placement ?? 'reply' })
    }
  })
})

afterEach(() => {
  jest.restoreAllMocks()
  jest.resetAllMocks()
})

describe('when a standard collection is published', () => {
  it('should announce it with the creator name, the item count and a link to the review page', async () => {
    mockProfileName.mockResolvedValueOnce('creator#1234')
    await curationNotifications.collectionPublished(
      dbCollectionMock.id,
      3,
      creator
    )

    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({ placement: 'newThread' })
    )
    expect(sentText()).toBe(
      `🎨 New collection ready for review: <https://decentraland.org/create/collections/editor?collection=${
        dbCollectionMock.id
      }&reviewing=true|${dbCollectionMock.name}> by ${creatorLink(
        'creator#1234'
      )} (3 items).`
    )
  })

  it('should fall back to the short address when the creator has no name', async () => {
    await curationNotifications.collectionPublished(
      dbCollectionMock.id,
      1,
      creator
    )
    expect(sentText()).toContain(`by ${creatorLink('0x1111...1111')} (1 item).`)
  })

  it('should escape the collection name', async () => {
    mockFindOne.mockResolvedValue({
      ...dbCollectionMock,
      name: '<!channel> & co',
    })
    await curationNotifications.collectionPublished(
      dbCollectionMock.id,
      1,
      creator
    )
    expect(sentText()).toContain('|&lt;!channel&gt; &amp; co>')
  })
})

describe('when Third Party items are published', () => {
  it('should announce them with a link to the creators site editor', async () => {
    mockFindOne.mockResolvedValue(dbTPCollectionMock)
    await curationNotifications.collectionPublished(
      dbTPCollectionMock.id,
      2,
      creator
    )
    expect(sentText()).toBe(
      `📦 New Third Party items ready for review: <https://decentraland.org/create/collections/editor?collection=${
        dbTPCollectionMock.id
      }&reviewing=true|${dbTPCollectionMock.name}> by ${creatorLink(
        '0x1111...1111'
      )} (2 items).`
    )
  })
})

describe('when a review is requested', () => {
  it('should say changes were submitted when there is no previous request', async () => {
    await curationNotifications.reviewRequested(
      dbCollectionMock.id,
      undefined,
      creator
    )
    expect(sentText()).toMatch(
      new RegExp(
        `^✏️ Changes submitted for review on <.*> by ${escapeRegExp(
          creatorLink('0x1111...1111')
        )}\\.$`
      )
    )
  })

  it('should say changes were submitted when the previous request was approved', async () => {
    await curationNotifications.reviewRequested(
      dbCollectionMock.id,
      CurationStatus.APPROVED,
      creator
    )
    expect(sentText()).toMatch(
      new RegExp(
        `^✏️ Changes submitted for review on <.*> by ${escapeRegExp(
          creatorLink('0x1111...1111')
        )}\\.$`
      )
    )
  })

  it('should say it follows a rejection when the previous request was rejected', async () => {
    await curationNotifications.reviewRequested(
      dbCollectionMock.id,
      CurationStatus.REJECTED,
      creator
    )
    expect(sentText()).toMatch(
      new RegExp(
        `^🔁 Review requested again for <.*> by ${escapeRegExp(
          creatorLink('0x1111...1111')
        )} after a rejection\\.$`
      )
    )
  })
  it('should start a new review thread when the previous request was approved', async () => {
    await curationNotifications.reviewRequested(
      dbCollectionMock.id,
      CurationStatus.APPROVED,
      creator
    )
    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({ placement: 'newThread' })
    )
  })

  it('should reply in the same review thread when the previous request was rejected', async () => {
    await curationNotifications.reviewRequested(
      dbCollectionMock.id,
      CurationStatus.REJECTED,
      creator
    )
    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({ placement: 'reply' })
    )
  })
})

describe('when a committee member opens a review request', () => {
  beforeEach(() => {
    mockIsCommitteeMember.mockResolvedValue(true)
  })

  it("should not announce it on someone else's collection", async () => {
    await curationNotifications.reviewRequested(
      dbCollectionMock.id,
      CurationStatus.REJECTED,
      curator
    )
    expect(mockSend).not.toHaveBeenCalled()
  })

  it('should announce it on their own collection without checking the committee', async () => {
    mockFindOne.mockResolvedValue({
      ...dbCollectionMock,
      eth_address: curator.toUpperCase().replace('0X', '0x'),
    })
    await curationNotifications.reviewRequested(
      dbCollectionMock.id,
      CurationStatus.REJECTED,
      curator
    )
    expect(sentText()).toMatch(/^🔁 Review requested again for /)
    expect(mockIsCommitteeMember).not.toHaveBeenCalled()
  })
})

describe('when the actor address is mixed case', () => {
  it('should lowercase it in the link and keep the short label as sent', async () => {
    const mixed = '0xABCDEF0123456789abcdef0123456789ABCDEF01'
    await curationNotifications.verdictGiven(
      dbCollectionMock.id,
      CurationStatus.APPROVED,
      mixed
    )
    expect(sentText()).toContain(
      `<https://decentraland.org/profile/${mixed.toLowerCase()}|0xABCD...EF01>`
    )
  })
})

describe.each(['', 'not a url', 'mailto:someone@example.com'])(
  'when CREATORS_URL is %p',
  (creatorsUrl) => {
    beforeEach(() => {
      mockEnvGet.mockImplementation((key: string, fallback = '') =>
        key === 'CREATORS_URL' ? creatorsUrl : envValues[key] ?? fallback
      )
    })

    it('should name the person without a link', async () => {
      await curationNotifications.verdictGiven(
        dbCollectionMock.id,
        CurationStatus.APPROVED,
        curator
      )
      expect(sentText()).toMatch(/was approved by 0x2222\.\.\.2222\.$/)
      expect(sentText()).not.toContain('|0x2222')
    })
  }
)

describe('when the assignee changes', () => {
  it('should name the curator and who assigned them', async () => {
    mockProfileName.mockImplementation(async (address) =>
      address === curator ? 'curator' : undefined
    )
    await curationNotifications.assigneeChanged(
      dbCollectionMock.id,
      curator,
      creator
    )
    expect(sentText()).toMatch(
      new RegExp(
        `^👤 <.*> was assigned to ${escapeRegExp(
          curatorLink('curator')
        )} by ${escapeRegExp(
          `<https://decentraland.org/profile/${creator}|0x1111...1111>`
        )}\\.$`
      )
    )
  })

  it('should omit the assigner when curators assign themselves', async () => {
    mockProfileName.mockResolvedValue('curator')
    await curationNotifications.assigneeChanged(
      dbCollectionMock.id,
      curator,
      curator
    )
    expect(sentText()).toMatch(
      new RegExp(
        `^👤 <.*> was assigned to ${escapeRegExp(curatorLink('curator'))}\\.$`
      )
    )
    expect(mockProfileName).toHaveBeenCalledTimes(1)
  })

  it('should say who unassigned it', async () => {
    await curationNotifications.assigneeChanged(
      dbCollectionMock.id,
      null,
      curator
    )
    expect(sentText()).toMatch(
      new RegExp(
        `^👤 <.*> was unassigned by ${escapeRegExp(
          curatorLink('0x2222...2222')
        )}\\.$`
      )
    )
  })
})

describe('when a verdict is given', () => {
  it('should announce the approval with the curator', async () => {
    await curationNotifications.verdictGiven(
      dbCollectionMock.id,
      CurationStatus.APPROVED,
      curator
    )
    expect(sentText()).toMatch(
      new RegExp(
        `^✅ <.*> was approved by ${escapeRegExp(
          curatorLink('0x2222...2222')
        )}\\.$`
      )
    )
  })

  it('should announce the rejection with the curator', async () => {
    await curationNotifications.verdictGiven(
      dbCollectionMock.id,
      CurationStatus.REJECTED,
      curator
    )
    expect(sentText()).toMatch(
      new RegExp(
        `^❌ <.*> was rejected by ${escapeRegExp(
          curatorLink('0x2222...2222')
        )}\\.$`
      )
    )
  })
})

describe('when a creator comments on a review', () => {
  it('should name the collection, the creator and the message', async () => {
    await curationNotifications.commentPosted(
      dbCollectionMock.id,
      creator,
      'Is the hat fine now?'
    )
    expect(sentText()).toMatch(
      new RegExp(
        `^💬 New comment on <.*> by ${escapeRegExp(
          creatorLink('0x1111...1111')
        )}:\n> Is the hat fine now\\?$`
      )
    )
  })

  it('should quote every line of the message and escape its markup', async () => {
    await curationNotifications.commentPosted(
      dbCollectionMock.id,
      creator,
      'First line\n<!channel> second & last'
    )
    expect(sentText()).toMatch(
      /:\n> First line\n> &lt;!channel&gt; second &amp; last$/
    )
  })

  it('should keep at most one blank line between paragraphs', async () => {
    await curationNotifications.commentPosted(
      dbCollectionMock.id,
      creator,
      'First\n\n\n\n\nSecond'
    )
    expect(sentText()).toMatch(/:\n> First\n> \n> Second$/)
  })

  it('should cut a long message', async () => {
    await curationNotifications.commentPosted(
      dbCollectionMock.id,
      creator,
      'a'.repeat(2000)
    )
    expect(sentText()).toMatch(new RegExp(`:\n> a{300}…$`))
  })
})

describe('when the automated review was not requested', () => {
  it('should say why and that a curator has to review without it', async () => {
    await curationNotifications.validationNotRequested(
      dbCollectionMock.id,
      'it is too large for the automated review (51 items, 300000 bytes)'
    )
    expect(sentText()).toMatch(
      /^⚠️ No automated review for <.*>: it is too large for the automated review \(51 items, 300000 bytes\)\. It needs a curator review without it\.$/
    )
  })
})
