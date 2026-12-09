import { CurationService } from './Curation.service'
import { CollectionAttributes, Collection } from '../Collection'
import { isCommitteeMember } from '../Committee'
import { getMergedCollection } from '../Collection/utils'
import { Ownable } from '../Ownable'
import { ThirdPartyService } from '../ThirdParty/ThirdParty.service'
import { CollectionCuration } from './CollectionCuration'
import { ItemCuration } from './ItemCuration'

jest.mock('../Committee')
jest.mock('../Collection/Collection.model')
jest.mock('../Collection/utils')

const isOwnedBySpy = jest.spyOn(Ownable.prototype, 'isOwnedBy')
const mockIsCommitteeMember = isCommitteeMember as jest.Mock
const mockFindOneCollection = Collection.findOne as jest.Mock
const mockFindCollectionByItemId = Collection.findByItemId as jest.Mock
const mockGetMergedCollection = getMergedCollection as jest.Mock

describe('when getting the access to an element', () => {
  describe('when checking a collection', () => {
    let service: CurationService<typeof CollectionCuration>
    let collection: CollectionAttributes
    let publishedCollection: CollectionAttributes

    const testHasAccessToCollectionToBe = (hasAccess: boolean) =>
      expect(service.hasAccess('collectionId', 'address')).resolves.toBe(
        hasAccess
      )

    beforeEach(() => {
      service = new CurationService(CollectionCuration)
      collection = { id: 'aCollectionId' } as CollectionAttributes
      publishedCollection = {
        ...collection,
        eth_address: 'another address',
        is_published: true,
        managers: [],
      } as CollectionAttributes

      mockIsCommitteeMember.mockResolvedValue(false)
    })

    afterEach(() => {
      jest.resetAllMocks()
    })

    describe('when the address belongs to the committee', () => {
      beforeEach(() => {
        mockIsCommitteeMember.mockResolvedValueOnce(true)
        mockFindOneCollection.mockResolvedValueOnce(collection)
        mockGetMergedCollection.mockResolvedValueOnce(publishedCollection)
      })

      it('should resolve to true', () => {
        return testHasAccessToCollectionToBe(true)
      })
    })

    describe('when the collection belongs to the address', () => {
      beforeEach(() => {
        publishedCollection = { ...publishedCollection, eth_address: 'address' }
        mockFindOneCollection.mockResolvedValueOnce(collection)
        mockGetMergedCollection.mockResolvedValueOnce(publishedCollection)
      })

      it('should resolve to true', () => {
        return testHasAccessToCollectionToBe(true)
      })
    })

    describe('when the address is a manager of the collection', () => {
      beforeEach(() => {
        publishedCollection = { ...publishedCollection, managers: ['address'] }
        mockFindOneCollection.mockResolvedValueOnce(collection)
        mockGetMergedCollection.mockResolvedValueOnce(publishedCollection)
      })

      it('should resolve to true', () => {
        return testHasAccessToCollectionToBe(true)
      })
    })

    describe('when the none of the managers of a collection match with the provided address', () => {
      beforeEach(() => {
        publishedCollection = {
          ...publishedCollection,
          managers: ['another address'],
        }
        mockFindOneCollection.mockResolvedValueOnce(collection)
        mockGetMergedCollection.mockResolvedValueOnce(publishedCollection)
      })

      it('should resolve to false', () => {
        return testHasAccessToCollectionToBe(false)
      })
    })

    describe('when the collection was transferred on chain while the database still stores the address as its owner', () => {
      beforeEach(() => {
        isOwnedBySpy.mockResolvedValue(true)
        mockFindOneCollection.mockResolvedValueOnce(collection)
        mockGetMergedCollection.mockResolvedValueOnce(publishedCollection)
      })

      it('should resolve to false', () => {
        return testHasAccessToCollectionToBe(false)
      })
    })
  })

  describe('when checking an item', () => {
    let service: CurationService<typeof ItemCuration>
    let collection: CollectionAttributes
    let publishedCollection: CollectionAttributes

    const testHasAccessToItemToBe = (hasAccess: boolean) =>
      expect(service.hasAccess('itemId', 'address')).resolves.toBe(hasAccess)

    beforeEach(() => {
      service = new CurationService(ItemCuration)
      collection = { id: 'some-id' } as CollectionAttributes
      publishedCollection = {
        ...collection,
        eth_address: 'another address',
        is_published: true,
        managers: [],
      } as CollectionAttributes

      mockIsCommitteeMember.mockResolvedValue(false)
    })

    afterEach(() => {
      jest.resetAllMocks()
    })

    describe('when the address belongs to the committee', () => {
      beforeEach(() => {
        mockIsCommitteeMember.mockResolvedValueOnce(true)
        mockFindCollectionByItemId.mockResolvedValueOnce(collection)
        mockGetMergedCollection.mockResolvedValueOnce(publishedCollection)
      })

      it('should resolve to true', () => {
        return testHasAccessToItemToBe(true)
      })
    })

    describe('when the collection of the item belongs to the address', () => {
      beforeEach(() => {
        publishedCollection = { ...publishedCollection, eth_address: 'address' }
        mockFindCollectionByItemId.mockResolvedValueOnce(collection)
        mockGetMergedCollection.mockResolvedValueOnce(publishedCollection)
      })

      it('should resolve to true', () => {
        return testHasAccessToItemToBe(true)
      })
    })

    describe('when the address is a manager of the collection', () => {
      beforeEach(() => {
        publishedCollection = { ...publishedCollection, managers: ['address'] }
        mockFindCollectionByItemId.mockResolvedValueOnce(collection)
        mockGetMergedCollection.mockResolvedValueOnce(publishedCollection)
      })

      it('should resolve to true', () => {
        return testHasAccessToItemToBe(true)
      })
    })

    describe('when the none of the managers of a collection match with the provided address', () => {
      beforeEach(() => {
        publishedCollection = {
          ...publishedCollection,
          managers: ['another address'],
        }
        mockFindCollectionByItemId.mockResolvedValueOnce(collection)
        mockGetMergedCollection.mockResolvedValueOnce(publishedCollection)
      })

      it('should resolve to false', () => {
        return testHasAccessToItemToBe(false)
      })
    })

    describe('when the collection was transferred on chain while the database still stores the address as the item owner', () => {
      beforeEach(() => {
        isOwnedBySpy.mockResolvedValue(true)
        mockFindCollectionByItemId.mockResolvedValueOnce(collection)
        mockGetMergedCollection.mockResolvedValueOnce(publishedCollection)
      })

      it('should resolve to false', () => {
        return testHasAccessToItemToBe(false)
      })
    })

    describe('when the item belongs to a third party collection', () => {
      beforeEach(() => {
        publishedCollection = {
          ...publishedCollection,
          eth_address: '',
          third_party_id:
            'urn:decentraland:amoy:collections-thirdparty:a-third-party',
          urn_suffix: 'a-collection',
        }
        mockFindCollectionByItemId.mockResolvedValueOnce(collection)
        mockGetMergedCollection.mockResolvedValueOnce(publishedCollection)
      })

      describe('and the address is a manager of the third party', () => {
        beforeEach(() => {
          jest.spyOn(ThirdPartyService, 'isManager').mockResolvedValueOnce(true)
        })

        it('should resolve to true', () => {
          return testHasAccessToItemToBe(true)
        })
      })

      describe('and the address was removed from the third party managers while the database still stores it as the item owner', () => {
        beforeEach(() => {
          isOwnedBySpy.mockResolvedValue(true)
          jest
            .spyOn(ThirdPartyService, 'isManager')
            .mockResolvedValueOnce(false)
        })

        it('should resolve to false', () => {
          return testHasAccessToItemToBe(false)
        })
      })
    })
  })
})
