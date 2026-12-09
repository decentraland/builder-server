import {
  collectionFragmentMock,
  dbCollectionMock as baseDbCollectionMock,
  dbTPCollectionMock as baseDbTPCollectionMock,
  thirdPartyFragmentMock,
} from '../../spec/mocks/collections'
import {
  dbItemMock,
  dbTPItemMock,
  dbItemEmoteMock,
  itemFragmentMock,
} from '../../spec/mocks/items'
import { itemCurationMock } from '../../spec/mocks/itemCuration'
import { wearableMock } from '../../spec/mocks/peer'
import {
  mockFetchCatalystItems,
  mockFetchCollectionWithItem,
  mockOwnableCanUpsert,
} from '../../spec/utils'
import { CollectionAttributes } from '../Collection'
import { Collection } from '../Collection/Collection.model'
import { CollectionService } from '../Collection/Collection.service'
import { ItemCuration, ItemCurationAttributes } from '../Curation/ItemCuration'
import { Bridge } from '../ethereum/api/Bridge'
import { collectionAPI } from '../ethereum/api/collection'
import { peerAPI } from '../ethereum/api/peer'
import { thirdPartyAPI } from '../ethereum/api/thirdParty'
import {
  ItemCantBeMovedFromCollectionError,
  MaximunAmountOfTagsReachedError,
  MaximumAmountOfOutcomesReachedError,
  ThirdPartyItemInsertByURNError,
} from './Item.errors'
import { Item, MAX_TAGS_LENGTH, MAX_OUTCOMES_LENGTH } from './Item.model'
import { ItemService } from './Item.service'
import { ItemAttributes, ItemType } from './Item.types'
import { VIDEO_PATH } from './utils'

jest.mock('../ethereum/api/collection')
jest.mock('../Collection/Collection.model')
jest.mock('../ethereum/api/peer')
jest.mock('../ethereum/api/thirdParty')
jest.mock('./Item.model')
jest.mock('../Curation/ItemCuration/ItemCuration.model')
jest.mock('../ThirdParty/VirtualThirdParty.model')

const thirdPartyAPIMock = thirdPartyAPI as jest.Mocked<typeof thirdPartyAPI>

describe('Item Service', () => {
  let dbItem: ItemAttributes
  let dbTPItem: ItemAttributes
  let service: ItemService
  let dbCollectionMock: CollectionAttributes
  let dbTPCollectionMock: CollectionAttributes

  beforeEach(() => {
    service = new ItemService()
    jest.resetAllMocks()
    dbCollectionMock = { ...baseDbCollectionMock }
    dbTPCollectionMock = { ...baseDbTPCollectionMock }
  })

  describe('isOwnedOrManagedBy', () => {
    describe('when the owner is the same as the one in the DB', () => {
      beforeEach(() => {
        dbItem = { ...dbItemMock, eth_address: '0xoriginalAddress' }
        ;(Item.findOne as jest.Mock).mockResolvedValueOnce(dbItem)
        ;(Collection.findOne as jest.Mock).mockResolvedValueOnce({
          ...dbCollectionMock,
          eth_address: '0xoriginalAddress',
        })
      })

      it('should return true', async () => {
        expect(
          await service.isOwnedOrManagedBy(dbItem.id, '0xoriginalAddress')
        ).toBe(true)
      })
    })

    describe('when the owner is not the same as the one in the DB', () => {
      beforeEach(() => {
        dbItem = { ...dbItemMock, eth_address: '0xanotherAddress' }
        ;(Item.findOne as jest.Mock).mockResolvedValueOnce(dbItem)
      })

      it('should return false', async () => {
        expect(
          await service.isOwnedOrManagedBy(dbItem.id, '0xoriginalAddress')
        ).toBe(false)
      })
    })
  })

  describe('upsertItem', () => {
    describe('and the item is being moved from a TP collection to a DCL collection', () => {
      beforeEach(() => {
        dbItem = { ...dbItemMock, collection_id: dbCollectionMock.id }
        dbTPItem = { ...dbItemMock, collection_id: dbTPCollectionMock.id }
        ;(Item.findOne as jest.Mock).mockResolvedValueOnce(dbItem)
        ;(Collection.findByIds as jest.Mock).mockImplementation((ids) =>
          [dbCollectionMock, dbTPCollectionMock].filter((collection) =>
            ids.includes(collection.id)
          )
        )
        thirdPartyAPIMock.fetchThirdParty.mockResolvedValueOnce(
          thirdPartyFragmentMock
        )
      })

      it('should throw the ItemCantBeMovedFromCollectionError error', () => {
        return expect(
          service.upsertItem(
            Bridge.toFullItem(dbTPItem, dbTPCollectionMock),
            '0xnewCreator'
          )
        ).rejects.toThrowError(ItemCantBeMovedFromCollectionError)
      })
    })

    describe('and the item is being moved from a DCL collection to a TP collection', () => {
      beforeEach(() => {
        dbItem = { ...dbItemMock, collection_id: dbCollectionMock.id }
        dbTPItem = { ...dbItemMock, collection_id: dbTPCollectionMock.id }
        ;(Item.findOne as jest.Mock).mockResolvedValueOnce(dbTPItem)
        ;(Collection.findByIds as jest.Mock).mockImplementation((ids) =>
          [dbCollectionMock, dbTPCollectionMock].filter((collection) =>
            ids.includes(collection.id)
          )
        )
        thirdPartyAPIMock.fetchThirdParty.mockResolvedValueOnce(
          thirdPartyFragmentMock
        )
      })

      it('should throw the ItemCantBeMovedFromCollectionError error', () => {
        return expect(
          service.upsertItem(Bridge.toFullItem(dbItem), '0xnewCreator')
        ).rejects.toThrowError(ItemCantBeMovedFromCollectionError)
      })
    })

    describe('and the item being inserted only contains a URN', () => {
      beforeEach(() => {
        dbTPItem = { ...dbTPItemMock, id: null as any }
        ;(Item.findByURNSuffix as jest.Mock).mockResolvedValueOnce(undefined)
      })

      it('should throw the ThirdPartyItemInsertByURNError error', () => {
        return expect(
          service.upsertItem(
            Bridge.toFullItem(dbTPItem, dbTPCollectionMock),
            '0xnewCreator'
          )
        ).rejects.toThrowError(ThirdPartyItemInsertByURNError)
      })
    })

    describe('and the item belongs to a published collection that was transferred on-chain', () => {
      let newOwner: string

      beforeEach(() => {
        newOwner = '0x00000000000000000000000000000000000000bb'
        dbItem = {
          ...dbItemMock,
          eth_address: '0x00000000000000000000000000000000000000aa',
          blockchain_item_id: null,
        }
        jest.spyOn(Item, 'findOne').mockResolvedValueOnce(dbItem)
        jest
          .spyOn(CollectionService.prototype, 'getDBCollection')
          .mockResolvedValueOnce(dbCollectionMock)
        jest.spyOn(collectionAPI, 'fetchCollection').mockResolvedValueOnce({
          ...collectionFragmentMock,
          creator: newOwner,
        })
        jest
          .spyOn(CollectionService.prototype, 'isDCLPublished')
          .mockResolvedValueOnce(true)
        jest.spyOn(Item, 'upsert').mockResolvedValueOnce(dbItem)
        mockFetchCollectionWithItem(null, null)
        mockFetchCatalystItems([])
      })

      it('should save the item with the on-chain creator as its owner', async () => {
        await service.upsertItem(
          Bridge.toFullItem(dbItem, dbCollectionMock),
          newOwner
        )
        expect(Item.upsert).toHaveBeenCalledWith(
          expect.objectContaining({ eth_address: newOwner })
        )
      })
    })

    describe('and the item being upserted contains tags', () => {
      describe('and it is an insert operation', () => {
        beforeEach(() => {
          ;(Item.findByURNSuffix as jest.Mock).mockResolvedValueOnce(undefined)
        })

        describe('and it is inserting less than the maximun amount of tags', () => {
          beforeEach(() => {
            dbItem = {
              ...dbItemMock,
              eth_address: '0xAddress',
              data: {
                ...dbItemMock.data,
                tags: Array(MAX_TAGS_LENGTH - 1).fill('tag'),
              },
            }
            dbCollectionMock.eth_address = dbItem.eth_address
            mockOwnableCanUpsert(Item, dbItem.id, dbItem.eth_address, true)
            mockOwnableCanUpsert(
              Collection,
              dbCollectionMock.id,
              dbItem.eth_address,
              true
            )
            jest
              .spyOn(CollectionService.prototype, 'getDBCollection')
              .mockResolvedValueOnce(dbCollectionMock)
            ;(Item.upsert as jest.Mock).mockResolvedValueOnce(dbItem)
            jest
              .spyOn(CollectionService.prototype, 'isDCLPublished')
              .mockResolvedValueOnce(false)
            // Mock get item
            mockFetchCollectionWithItem(null, null)
            mockFetchCatalystItems([])
          })

          it('should not throw any errors and return the inserted item', () => {
            const result = service.upsertItem(
              Bridge.toFullItem(dbItem, dbTPCollectionMock),
              dbItem.eth_address
            )
            return expect(result).resolves.toEqual(
              Bridge.toFullItem(dbItem, dbCollectionMock)
            )
          })
        })

        describe('and it is inserting more than the maximun amount of tags', () => {
          beforeEach(() => {
            dbItem = {
              ...dbItemMock,
              data: {
                ...dbItemMock.data,
                tags: Array(MAX_TAGS_LENGTH + 1).fill('tag'),
              },
            }
          })
          it('should throw the MaximunAmountOfTagsReachedError error', () => {
            return expect(
              service.upsertItem(
                Bridge.toFullItem(dbItem, dbTPCollectionMock),
                dbItem.eth_address
              )
            ).rejects.toThrowError(MaximunAmountOfTagsReachedError)
          })
        })
      })

      describe('and it is an update operation', () => {
        beforeEach(() => {
          ;(Item.findByURNSuffix as jest.Mock).mockResolvedValueOnce(dbItem)
        })
        describe('and the item already has the maximum amount of tags', () => {
          it('should throw the MaximunAmountOfTagsReachedError error', () => {
            return expect(
              service.upsertItem(
                Bridge.toFullItem(dbItem, dbCollectionMock),
                dbItem.eth_address
              )
            ).rejects.toThrowError(MaximunAmountOfTagsReachedError)
          })
        })

        describe('and the item has less than the maximum amount of tags', () => {
          beforeEach(() => {
            dbItem = {
              ...dbItemMock,
              eth_address: '0xAddress',
              data: {
                ...dbItemMock.data,
                tags: Array(MAX_TAGS_LENGTH - 1).fill('tag'),
              },
            }
            dbCollectionMock.eth_address = dbItem.eth_address
            mockOwnableCanUpsert(Item, dbItem.id, dbItem.eth_address, true)
            mockOwnableCanUpsert(
              Collection,
              dbCollectionMock.id,
              dbItem.eth_address,
              true
            )
            jest
              .spyOn(CollectionService.prototype, 'getDBCollection')
              .mockResolvedValueOnce(dbCollectionMock)
            jest
              .spyOn(CollectionService.prototype, 'isDCLPublished')
              .mockResolvedValueOnce(false)
            ;(Item.upsert as jest.Mock).mockResolvedValueOnce(dbItem)
            // Mock get item
            mockFetchCollectionWithItem(null, null)
            mockFetchCatalystItems([])
          })

          it('should not throw any error and return the inserted item', () => {
            const result = service.upsertItem(
              Bridge.toFullItem(dbItem, dbCollectionMock),
              dbItem.eth_address
            )
            return expect(result).resolves.toEqual(
              Bridge.toFullItem(dbItem, dbCollectionMock)
            )
          })
        })
      })
    })

    describe('and the item being upserted is an emote with outcomes', () => {
      let dbEmoteItem: ItemAttributes<ItemType.EMOTE>

      describe('and it is an insert operation', () => {
        beforeEach(() => {
          ;(Item.findByURNSuffix as jest.Mock).mockResolvedValueOnce(undefined)
        })

        describe('and it is inserting less than the maximum amount of outcomes', () => {
          beforeEach(() => {
            dbEmoteItem = {
              ...dbItemEmoteMock,
              eth_address: '0xAddress',
              data: {
                ...dbItemEmoteMock.data,
                outcomes: Array(MAX_OUTCOMES_LENGTH - 1).fill({
                  animation: 'animation',
                  loop: true,
                  randomize: false,
                }),
              },
            }
            dbCollectionMock.eth_address = dbEmoteItem.eth_address
            mockOwnableCanUpsert(
              Item,
              dbEmoteItem.id,
              dbEmoteItem.eth_address,
              true
            )
            mockOwnableCanUpsert(
              Collection,
              dbCollectionMock.id,
              dbEmoteItem.eth_address,
              true
            )
            jest
              .spyOn(CollectionService.prototype, 'getDBCollection')
              .mockResolvedValueOnce(dbCollectionMock)
            ;(Item.upsert as jest.Mock).mockResolvedValueOnce(dbEmoteItem)
            jest
              .spyOn(CollectionService.prototype, 'isDCLPublished')
              .mockResolvedValueOnce(false)
            // Mock get item
            mockFetchCollectionWithItem(null, null)
            mockFetchCatalystItems([])
          })

          it('should not throw any errors and return the inserted item', () => {
            const result = service.upsertItem(
              Bridge.toFullItem(
                (dbEmoteItem as unknown) as ItemAttributes,
                dbCollectionMock
              ),
              dbEmoteItem.eth_address
            )
            return expect(result).resolves.toEqual(
              Bridge.toFullItem(
                (dbEmoteItem as unknown) as ItemAttributes,
                dbCollectionMock
              )
            )
          })
        })

        describe('and it is inserting more than the maximum amount of outcomes', () => {
          beforeEach(() => {
            dbEmoteItem = {
              ...dbItemEmoteMock,
              data: {
                ...dbItemEmoteMock.data,
                outcomes: Array(MAX_OUTCOMES_LENGTH + 1).fill({
                  animation: 'animation',
                  loop: true,
                  randomize: false,
                }),
              },
            }
          })

          it('should throw the MaximumAmountOfOutcomesReachedError error', () => {
            return expect(
              service.upsertItem(
                Bridge.toFullItem(
                  (dbEmoteItem as unknown) as ItemAttributes,
                  dbCollectionMock
                ),
                dbEmoteItem.eth_address
              )
            ).rejects.toThrowError(MaximumAmountOfOutcomesReachedError)
          })
        })
      })

      describe('and it is an update operation', () => {
        beforeEach(() => {
          ;(Item.findByURNSuffix as jest.Mock).mockResolvedValueOnce(
            dbEmoteItem
          )
        })

        describe('and the emote already has the maximum amount of outcomes', () => {
          beforeEach(() => {
            dbEmoteItem = {
              ...dbItemEmoteMock,
              data: {
                ...dbItemEmoteMock.data,
                outcomes: Array(MAX_OUTCOMES_LENGTH + 1).fill({
                  animation: 'animation',
                  loop: true,
                  randomize: false,
                }),
              },
            }
          })

          it('should throw the MaximumAmountOfOutcomesReachedError error', () => {
            return expect(
              service.upsertItem(
                Bridge.toFullItem(
                  (dbEmoteItem as unknown) as ItemAttributes,
                  dbCollectionMock
                ),
                dbEmoteItem.eth_address
              )
            ).rejects.toThrowError(MaximumAmountOfOutcomesReachedError)
          })
        })

        describe('and the emote has less than the maximum amount of outcomes', () => {
          beforeEach(() => {
            dbEmoteItem = {
              ...dbItemEmoteMock,
              eth_address: '0xAddress',
              data: {
                ...dbItemEmoteMock.data,
                outcomes: Array(MAX_OUTCOMES_LENGTH - 1).fill({
                  animation: 'start_loop',
                  loop: true,
                  randomize: false,
                }),
              },
            }
            dbCollectionMock.eth_address = dbEmoteItem.eth_address
            mockOwnableCanUpsert(
              Item,
              dbEmoteItem.id,
              dbEmoteItem.eth_address,
              true
            )
            mockOwnableCanUpsert(
              Collection,
              dbCollectionMock.id,
              dbEmoteItem.eth_address,
              true
            )
            jest
              .spyOn(CollectionService.prototype, 'getDBCollection')
              .mockResolvedValueOnce(dbCollectionMock)
            jest
              .spyOn(CollectionService.prototype, 'isDCLPublished')
              .mockResolvedValueOnce(false)
            ;(Item.upsert as jest.Mock).mockResolvedValueOnce(dbEmoteItem)
            // Mock get item
            mockFetchCollectionWithItem(null, null)
            mockFetchCatalystItems([])
          })

          it('should not throw any error and return the updated item', () => {
            const result = service.upsertItem(
              Bridge.toFullItem(
                (dbEmoteItem as unknown) as ItemAttributes,
                dbCollectionMock
              ),
              dbEmoteItem.eth_address
            )
            return expect(result).resolves.toEqual(
              Bridge.toFullItem(
                (dbEmoteItem as unknown) as ItemAttributes,
                dbCollectionMock
              )
            )
          })
        })
      })
    })
  })

  describe('when getting an item that belongs to a collection and has no blockchain item id', () => {
    beforeEach(() => {
      dbItem = {
        ...dbItemMock,
        collection_id: dbCollectionMock.id,
        blockchain_item_id: null,
      }
      jest.spyOn(Item, 'findOne').mockResolvedValueOnce(dbItem)
      jest
        .spyOn(Collection, 'findByIds')
        .mockResolvedValueOnce([{ ...dbCollectionMock, item_count: 1 }])
    })

    describe('and the collection was transferred on-chain', () => {
      let newOwner: string

      beforeEach(() => {
        newOwner = '0x00000000000000000000000000000000000000aa'
        jest.spyOn(collectionAPI, 'fetchCollection').mockResolvedValueOnce({
          ...collectionFragmentMock,
          creator: newOwner,
        })
      })

      it('should return the collection owned by the on-chain creator', () => {
        return expect(service.getItem(dbItem.id)).resolves.toEqual(
          expect.objectContaining({
            collection: expect.objectContaining({ eth_address: newOwner }),
          })
        )
      })
    })

    describe('and the collection is not on-chain', () => {
      beforeEach(() => {
        jest.spyOn(collectionAPI, 'fetchCollection').mockResolvedValueOnce(null)
      })

      it('should return the item without a collection', () => {
        return expect(service.getItem(dbItem.id)).resolves.toEqual(
          expect.objectContaining({ collection: undefined })
        )
      })
    })
  })

  describe('when getting an item utility by its contract address and blockchain item id', () => {
    beforeEach(() => {
      dbItem = {
        ...dbItemMock,
        collection_id: dbCollectionMock.id,
        utility: 'utility',
      }
    })

    describe('when the item is not found', () => {
      beforeEach(() => {
        ;(Item.findByBlockchainIdsAndContractAddresses as jest.Mock).mockResolvedValueOnce(
          []
        )
      })

      it('should throw a NonExistentItemError error with the collectionAddress and the blockchainId', () => {
        return expect(
          service.getItemByContractAddressAndTokenId('0xa', '1')
        ).rejects.toThrow("The item doesn't exist.")
      })
    })

    describe('when the item is found', () => {
      beforeEach(() => {
        ;(Item.findByBlockchainIdsAndContractAddresses as jest.Mock).mockResolvedValueOnce(
          [dbItem]
        )
      })

      it('should return the utility', () => {
        return expect(
          service.getItemUtilityByContractAddressAndTokenId('0xa', '1')
        ).resolves.toEqual('utility')
      })
    })
  })

  describe('when getting a third party item whose collection has a submitted sibling', () => {
    let siblingCuration: ItemCurationAttributes

    beforeEach(() => {
      dbTPItem = { ...dbTPItemMock, collection_id: dbTPCollectionMock.id }
      siblingCuration = { ...itemCurationMock, item_id: 'aSubmittedSiblingId' }
      jest.spyOn(Item, 'findOne').mockResolvedValueOnce(dbTPItem)
      jest
        .spyOn(Collection, 'findOne')
        .mockResolvedValueOnce(dbTPCollectionMock)
      jest
        .spyOn(ItemCuration, 'findLastByCollectionId')
        .mockResolvedValueOnce(siblingCuration)
      jest.spyOn(peerAPI, 'fetchWearables').mockResolvedValueOnce([])
    })

    describe('and the item was never submitted', () => {
      beforeEach(() => {
        jest
          .spyOn(ItemCuration, 'findByCollectionAndItemIds')
          .mockResolvedValueOnce([])
      })

      it('should return the item as not published', async () => {
        const { item } = await service.getItem(dbTPItem.id)
        expect(item.is_published).toBe(false)
      })

      it('should return the collection as published', async () => {
        const { collection } = await service.getItem(dbTPItem.id)
        expect(collection?.is_published).toBe(true)
      })

      it('should look for the curation of the requested item', async () => {
        await service.getItem(dbTPItem.id)
        expect(
          ItemCuration.findByCollectionAndItemIds
        ).toHaveBeenCalledWith(dbTPCollectionMock.id, [dbTPItem.id])
      })
    })

    describe('and the item was submitted too', () => {
      beforeEach(() => {
        jest
          .spyOn(ItemCuration, 'findByCollectionAndItemIds')
          .mockResolvedValueOnce([
            { ...itemCurationMock, item_id: dbTPItem.id, total_count: 1 },
          ])
      })

      it('should return the item as published', async () => {
        const { item } = await service.getItem(dbTPItem.id)
        expect(item.is_published).toBe(true)
      })
    })
  })

  describe('getItemByContractAddressAndTokenId', () => {
    beforeEach(() => {
      dbItem = {
        ...dbItemMock,
        collection_id: dbCollectionMock.id,
        blockchain_item_id: '0',
      }
    })

    describe('when the item is found', () => {
      beforeEach(() => {
        ;(Item.findByBlockchainIdsAndContractAddresses as jest.Mock).mockResolvedValueOnce(
          [dbItem]
        )
        ;(Collection.findOne as jest.Mock).mockResolvedValueOnce(
          dbCollectionMock
        )
        ;(collectionAPI.fetchCollectionWithItem as jest.Mock).mockResolvedValueOnce(
          { collection: itemFragmentMock.collection, item: itemFragmentMock }
        )
        ;(peerAPI.fetchItems as jest.Mock).mockResolvedValueOnce([wearableMock])
      })

      it('should return the merged item', () => {
        return expect(
          service.getItemByContractAddressAndTokenId('0xa', '1')
        ).resolves.toEqual({
          item: Bridge.mergeItem(
            dbItem,
            itemFragmentMock,
            itemFragmentMock.collection,
            wearableMock
          ),
          collection: Bridge.mergeCollection(
            dbCollectionMock,
            itemFragmentMock.collection
          ),
        })
      })
    })

    describe('when the item is not found', () => {
      beforeEach(() => {
        ;(Item.findByBlockchainIdsAndContractAddresses as jest.Mock).mockResolvedValueOnce(
          []
        )
      })

      it('should throw a NonExistentItemError error with the collectionAddress and the blockchainId', () => {
        return expect(
          service.getItemByContractAddressAndTokenId('0xa', '1')
        ).rejects.toThrow("The item doesn't exist.")
      })
    })
  })

  describe('updateDCLItemsContent', () => {
    describe('when the collection contains smart wearables', () => {
      beforeEach(() => {
        dbItem = {
          ...dbItemMock,
          contents: {
            ...dbItemMock.contents,
            'male/game.js': 'hash1',
            [VIDEO_PATH]: 'videoHash',
          },
          video: 'videoHash',
        }
        ;(Item.upsert as jest.Mock).mockRestore()
        ;(Item.findByCollectionId as jest.Mock).mockResolvedValueOnce([dbItem])
      })

      describe('and the item has an updated video', () => {
        beforeEach(() => {
          dbItem = {
            ...dbItem,
            video: '',
          }
          ;(Item.findByCollectionId as jest.Mock).mockRestore()
          ;(Item.findByCollectionId as jest.Mock).mockResolvedValueOnce([
            dbItem,
          ])
        })

        it('should update only the video of the item with the new video content hash', async () => {
          await service.updateDCLItemsContent('collectionId')
          expect(Item.update).toHaveBeenCalledWith(
            { video: 'videoHash' },
            { id: dbItem.id }
          )
        })

        it('should not write the rest of the item back', async () => {
          await service.updateDCLItemsContent('collectionId')
          expect(Item.upsert).not.toHaveBeenCalled()
        })
      })

      describe('and the item does not have an updated video', () => {
        it('should not update the item video', async () => {
          await service.updateDCLItemsContent('collectionId')
          expect(Item.update).not.toHaveBeenCalled()
        })
      })

      describe('and the item has a video stored but none in its contents', () => {
        beforeEach(() => {
          dbItem = {
            ...dbItemMock,
            contents: { ...dbItemMock.contents, 'male/game.js': 'hash1' },
            video: 'videoHash',
          }
          jest
            .spyOn(Item, 'findByCollectionId')
            .mockReset()
            .mockResolvedValueOnce([{ ...dbItem, total_count: 1 }])
        })

        it('should clear the video of the item', async () => {
          await service.updateDCLItemsContent('collectionId')
          expect(Item.update).toHaveBeenCalledWith(
            { video: null },
            { id: dbItem.id }
          )
        })
      })

      describe('and the item has no video stored nor in its contents', () => {
        beforeEach(() => {
          dbItem = {
            ...dbItemMock,
            contents: { ...dbItemMock.contents, 'male/game.js': 'hash1' },
            video: null as any,
          }
          jest
            .spyOn(Item, 'findByCollectionId')
            .mockReset()
            .mockResolvedValueOnce([{ ...dbItem, total_count: 1 }])
        })

        it('should not update the item video', async () => {
          await service.updateDCLItemsContent('collectionId')
          expect(Item.update).not.toHaveBeenCalled()
        })
      })
    })

    describe('when the collection does not contain smart wearables', () => {
      beforeEach(() => {
        dbItem = { ...dbItemMock }
        ;(Item.upsert as jest.Mock).mockRestore()
        ;(Item.findByCollectionId as jest.Mock).mockResolvedValueOnce([dbItem])
      })

      it('should not update the item', async () => {
        await service.updateDCLItemsContent('collectionId')
        expect(Item.update).not.toHaveBeenCalled()
      })
    })
  })
})
