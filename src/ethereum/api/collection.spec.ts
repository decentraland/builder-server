import { MAX_RESULTS } from './BaseGraphAPI'
import { CollectionAPI } from './collection'
import { ItemFragment } from './fragments'

describe('when fetching the items of a collection by its contract address', () => {
  let api: CollectionAPI
  let query: jest.SpyInstance
  let remoteItems: ItemFragment[]

  beforeEach(() => {
    api = new CollectionAPI('http://graph.example.com')
    remoteItems = Array.from(
      { length: MAX_RESULTS + 1 },
      (_, index) => ({ blockchainId: index.toString() } as ItemFragment)
    )
    query = jest.spyOn(api as any, 'query').mockImplementation(
      async ({ variables }: any) =>
        ({
          data: {
            items: remoteItems.slice(
              variables.skip,
              variables.skip + MAX_RESULTS
            ),
          },
        } as any)
    )
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('should return the items past the first page', async () => {
    await expect(api.fetchItemsByContractAddress('0xABC')).resolves.toEqual(
      remoteItems
    )
  })

  it('should query each page with the lowercased address', async () => {
    await api.fetchItemsByContractAddress('0xABC')
    expect(query).toHaveBeenCalledTimes(2)
    expect(query.mock.calls[1][0].variables.collectionId).toBe('0xabc')
  })

  it('should ask for more items than the graph returns by default', async () => {
    await api.fetchItemsByContractAddress('0xABC')
    expect(query.mock.calls[0][0].query.loc.source.body).toContain(
      'first: $first'
    )
  })
})
