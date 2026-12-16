import { VALIDATOR_REVIEWER } from './AutoCuration.types'
import { CollectionEventType } from './CollectionEvent/CollectionEvent.types'
import { CurationStatus } from './Curation.types'
import {
  dbCollectionMock,
  dbTPCollectionMock,
} from '../../spec/mocks/collections'
import { CollectionCuration } from './CollectionCuration/CollectionCuration.model'
import { CollectionEvent } from './CollectionEvent/CollectionEvent.model'
import { ItemCuration } from './ItemCuration/ItemCuration.model'
import {
  CurationReactionState,
  getCurationReactions,
  pickCurationReactions,
  summarizeItemCurations,
} from './slackReactions'

jest.mock('./CollectionCuration/CollectionCuration.model')
jest.mock('./CollectionEvent/CollectionEvent.model')
jest.mock('./ItemCuration/ItemCuration.model')

const mockFindLatestCuration = CollectionCuration.findLatestByCollectionId as jest.Mock
const mockFindItemCurations = ItemCuration.findByCollectionId as jest.Mock
const mockFindLatestEventByType = CollectionEvent.findLatestByCollectionIdAndType as jest.Mock

const startedAt = new Date('2026-12-07T10:00:00.000Z')
const pending = {
  status: CurationStatus.PENDING,
  assignee: null,
  reviewed_by: null,
}
const running = { latestStart: { created_at: startedAt } }

function verdict(
  type: CollectionEventType,
  payload: Record<string, unknown> = {}
): CurationReactionState['verdict'] {
  return { type, payload }
}

describe('when picking the reactions of a review thread', () => {
  describe('and the collection waits for a curator with no automated review', () => {
    it('should ask for a review', () => {
      expect(pickCurationReactions({ curation: pending })).toEqual([
        'review-pls',
      ])
    })
  })

  describe('and the collection is being approved automatically', () => {
    it('should not ask for a curator', () => {
      expect(
        pickCurationReactions({
          ...running,
          curation: pending,
          verdict: verdict(CollectionEventType.REVIEW_AUTOMATED_PASSED),
          isBeingApproved: true,
        })
      ).toEqual(['large_green_circle'])
    })
  })

  describe('and the collection has no request at all', () => {
    it('should pick none', () => {
      expect(pickCurationReactions({})).toEqual([])
    })
  })

  describe('and a curator is assigned', () => {
    it('should pick eyes', () => {
      expect(
        pickCurationReactions({
          curation: { ...pending, assignee: '0xcurator' },
        })
      ).toEqual(['eyes'])
    })
  })

  describe('and a curator approved it', () => {
    it('should pick the check mark instead of eyes', () => {
      expect(
        pickCurationReactions({
          curation: {
            status: CurationStatus.APPROVED,
            assignee: '0xcurator',
            reviewed_by: '0xcurator',
          },
        })
      ).toEqual(['white_check_mark'])
    })
  })

  describe('and a curator rejected it', () => {
    it('should pick the cross instead of eyes', () => {
      expect(
        pickCurationReactions({
          curation: {
            status: CurationStatus.REJECTED,
            assignee: '0xcurator',
            reviewed_by: '0xcurator',
          },
        })
      ).toEqual(['x'])
    })
  })

  describe('and the validator rejected it', () => {
    it('should only show the automated rejection', () => {
      expect(
        pickCurationReactions({
          curation: {
            status: CurationStatus.REJECTED,
            assignee: null,
            reviewed_by: VALIDATOR_REVIEWER,
          },
          ...running,
          verdict: verdict(CollectionEventType.REVIEW_AUTOMATED_REJECTED),
        })
      ).toEqual(['red_circle'])
    })
  })

  describe('and the automated review found problems but a curator decides', () => {
    it('should still ask for a review next to the red circle', () => {
      expect(
        pickCurationReactions({
          curation: pending,
          ...running,
          verdict: verdict(CollectionEventType.REVIEW_AUTOMATED_REJECTED, {
            informational: true,
          }),
        })
      ).toEqual(['review-pls', 'red_circle'])
    })
  })

  describe('and the automated review is running', () => {
    it('should pick the hourglass', () => {
      expect(pickCurationReactions({ curation: pending, ...running })).toEqual([
        'hourglass_flowing_sand',
      ])
    })
  })

  describe('and the automated review passed', () => {
    it('should ask for a review next to the green circle', () => {
      expect(
        pickCurationReactions({
          curation: pending,
          ...running,
          verdict: verdict(CollectionEventType.REVIEW_AUTOMATED_PASSED, {
            items: [{ itemId: 'a', findings: [] }],
          }),
        })
      ).toEqual(['review-pls', 'large_green_circle'])
    })
  })

  describe('and the automated review passed with warnings', () => {
    it('should pick the yellow circle', () => {
      expect(
        pickCurationReactions({
          curation: { ...pending, assignee: '0xcurator' },
          ...running,
          verdict: verdict(CollectionEventType.REVIEW_AUTOMATED_PASSED, {
            items: [
              { itemId: 'a', findings: [] },
              { itemId: 'b', findings: [{ severity: 'warning' }] },
            ],
          }),
        })
      ).toEqual(['eyes', 'large_yellow_circle'])
    })
  })

  describe.each([
    [
      'an error the sweep gave up on',
      verdict(CollectionEventType.REVIEW_AUTOMATED_ERROR, {
        reason: 'sweep_exhausted',
      }),
    ],
    [
      'a hand-off of unsupported items',
      verdict(CollectionEventType.REVIEW_HUMAN_REQUIRED, {
        reason: 'unsupported_items',
      }),
    ],
    [
      'a request too large to send',
      verdict(CollectionEventType.REVIEW_AUTOMATED_ERROR, {
        reason: 'too_large',
      }),
    ],
  ])('and the automated review ended with %s', (_, endedWith) => {
    it('should ask for a review next to the white circle', () => {
      expect(
        pickCurationReactions({
          curation: pending,
          ...running,
          verdict: endedWith,
        })
      ).toEqual(['review-pls', 'white_circle'])
    })
  })

  describe('and the automated review hit an error the sweep re-sends', () => {
    it('should keep showing it as running', () => {
      expect(
        pickCurationReactions({
          curation: pending,
          ...running,
          verdict: verdict(CollectionEventType.REVIEW_AUTOMATED_ERROR, {
            retryable: true,
          }),
        })
      ).toEqual(['hourglass_flowing_sand'])
    })
  })

  describe('and changes on an approved collection reopened it without a new run', () => {
    it('should ask for a review without the previous review run', () => {
      expect(
        pickCurationReactions({
          curation: pending,
          ...running,
          verdict: verdict(CollectionEventType.REVIEW_AUTOMATED_PASSED),
          latestApproval: { created_at: new Date('2026-12-07T11:00:00.000Z') },
        })
      ).toEqual(['review-pls'])
    })
  })

  describe('and the collection is still approved after its run', () => {
    it('should keep showing the run', () => {
      expect(
        pickCurationReactions({
          curation: {
            status: CurationStatus.APPROVED,
            assignee: null,
            reviewed_by: '0xcurator',
          },
          ...running,
          verdict: verdict(CollectionEventType.REVIEW_AUTOMATED_PASSED),
          latestApproval: { created_at: new Date('2026-12-07T11:00:00.000Z') },
        })
      ).toEqual(['white_check_mark', 'large_green_circle'])
    })
  })
})

describe("when summarizing a Third Party collection's item curations", () => {
  it('should be pending while there are none or any item waits', () => {
    expect(summarizeItemCurations([])).toBe(CurationStatus.PENDING)
    expect(
      summarizeItemCurations([
        CurationStatus.REJECTED,
        CurationStatus.PENDING,
        CurationStatus.APPROVED,
      ])
    ).toBe(CurationStatus.PENDING)
  })

  it('should be rejected once none waits and any item was rejected', () => {
    expect(
      summarizeItemCurations([CurationStatus.APPROVED, CurationStatus.REJECTED])
    ).toBe(CurationStatus.REJECTED)
  })

  it('should be approved once every item was approved', () => {
    expect(
      summarizeItemCurations([CurationStatus.APPROVED, CurationStatus.APPROVED])
    ).toBe(CurationStatus.APPROVED)
  })
})

describe('when reading the reactions of a collection', () => {
  beforeEach(() => {
    mockFindLatestEventByType.mockResolvedValue(undefined)
  })

  afterEach(() => {
    jest.resetAllMocks()
  })

  describe('and it is a Third Party collection with an assigned curator', () => {
    beforeEach(() => {
      mockFindLatestCuration.mockResolvedValue({
        status: CurationStatus.PENDING,
        assignee: '0xcurator',
        reviewed_by: null,
      })
    })

    describe('and some of its items still wait', () => {
      beforeEach(() => {
        mockFindItemCurations.mockResolvedValue([
          { status: CurationStatus.APPROVED },
          { status: CurationStatus.PENDING },
        ])
      })

      it('should pick eyes', async () => {
        await expect(
          getCurationReactions(dbTPCollectionMock)
        ).resolves.toEqual(['eyes'])
      })
    })

    describe('and every item was approved', () => {
      beforeEach(() => {
        mockFindItemCurations.mockResolvedValue([
          { status: CurationStatus.APPROVED },
          { status: CurationStatus.APPROVED },
        ])
      })

      it('should pick the check mark instead of eyes', async () => {
        await expect(
          getCurationReactions(dbTPCollectionMock)
        ).resolves.toEqual(['white_check_mark'])
      })
    })

    describe('and an item was rejected', () => {
      beforeEach(() => {
        mockFindItemCurations.mockResolvedValue([
          { status: CurationStatus.APPROVED },
          { status: CurationStatus.REJECTED },
        ])
      })

      it('should pick the cross', async () => {
        await expect(
          getCurationReactions(dbTPCollectionMock)
        ).resolves.toEqual(['x'])
      })
    })
  })

  describe('and it is a standard collection', () => {
    beforeEach(() => {
      mockFindLatestCuration.mockResolvedValue({
        status: CurationStatus.APPROVED,
        assignee: '0xcurator',
        reviewed_by: '0xcurator',
      })
    })

    it("should follow the collection's own curation, not its items'", async () => {
      await expect(getCurationReactions(dbCollectionMock)).resolves.toEqual([
        'white_check_mark',
      ])
      expect(mockFindItemCurations).not.toHaveBeenCalled()
    })
  })
})
