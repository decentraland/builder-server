import { CurationStatus } from '../Curation.types'
import { CollectionCuration } from './CollectionCuration.model'

describe('when finding the latest request a curator decided', () => {
  let querySpy: jest.SpyInstance

  beforeEach(() => {
    querySpy = jest.spyOn(CollectionCuration, 'query').mockResolvedValue([])
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it("should skip the pending ones and the validator's, and keep the ones without a reviewer", async () => {
    await CollectionCuration.findLatestDecidedByCurator('collectionId')

    const statement = querySpy.mock.calls[0][0]
    const text = statement.text.replace(/\s+/g, ' ')
    expect(text).toContain(
      'WHERE collection_id = $1 AND status = ANY($2) AND reviewed_by IS DISTINCT FROM $3 ORDER BY created_at DESC LIMIT 1'
    )
    expect(statement.values).toEqual([
      'collectionId',
      [CurationStatus.APPROVED, CurationStatus.REJECTED],
      'validator',
    ])
  })
})
