import { dbItemMock } from '../../spec/mocks/items'
import { wallet } from '../../spec/mocks/wallet'
import { Bridge } from '../ethereum/api/Bridge'
import {
  dbCollectionMock,
  dbTPCollectionMock,
} from '../../spec/mocks/collections'
import { CollectionAttributes } from '../Collection'
import {
  canSeeCollection,
  hasAccess as hasCollectionAccess,
} from '../Collection/access'
import { Ownable } from '../Ownable'
import { isCommitteeMember } from '../Committee'
import { canSeeItem, hasPublicAccess, hasAccess } from './access'
import { FullItem } from './Item.types'

jest.mock('../Committee')
jest.mock('../Collection/access')
jest.mock('../ethereum/api/thirdParty')
jest.mock('../ThirdParty/ThirdParty.service')

const isOwnedBySpy = jest.spyOn(Ownable.prototype, 'isOwnedBy')
const mockIsCommitteeMember = isCommitteeMember as jest.Mock
const mockHasCollectionAccess = hasCollectionAccess as jest.Mock
const mockCanSeeCollection = canSeeCollection as jest.Mock

describe('when getting the public access for an item', () => {
  let item: FullItem

  describe('when the item is published', () => {
    beforeEach(() => {
      item = { ...Bridge.toFullItem(dbItemMock), is_published: true }
    })

    it('should return true if the item is published', async () => {
      expect(await hasPublicAccess(wallet.address, item)).toBe(true)
    })
  })
})

describe('when getting access for an item', () => {
  let item: FullItem

  beforeEach(() => {
    item = Bridge.toFullItem(dbItemMock)
  })

  afterEach(() => {
    jest.resetAllMocks()
  })

  describe('when the items collection is not supplied', () => {
    describe('and the user neither owns the item nor is part of the committee', () => {
      beforeEach(() => {
        isOwnedBySpy.mockResolvedValueOnce(false)
        mockIsCommitteeMember.mockResolvedValueOnce(false)
      })

      it('should return false', async () => {
        expect(await hasAccess(wallet.address, item.id)).toBe(false)
      })
    })

    describe('and the user owns the item', () => {
      beforeEach(() => {
        isOwnedBySpy.mockResolvedValueOnce(true)
        mockIsCommitteeMember.mockResolvedValueOnce(false)
      })

      it('should return true', async () => {
        expect(await hasAccess(wallet.address, item.id)).toBe(true)
      })
    })

    describe('and the user is part of the committee', () => {
      beforeEach(() => {
        isOwnedBySpy.mockResolvedValueOnce(false)
        mockIsCommitteeMember.mockResolvedValueOnce(true)
      })

      it('should return true', async () => {
        expect(await hasAccess(wallet.address, item.id)).toBe(true)
      })
    })
  })

  describe('when supplying the items collection', () => {
    let collection: CollectionAttributes

    beforeEach(() => {
      collection = { ...dbCollectionMock, is_published: true }
      isOwnedBySpy.mockResolvedValue(false)
      mockIsCommitteeMember.mockResolvedValue(false)
    })

    describe('and the user has access to the collection', () => {
      beforeEach(() => {
        mockHasCollectionAccess.mockResolvedValueOnce(true)
      })

      it('should return true', async () => {
        expect(await hasAccess(wallet.address, item.id, collection)).toBe(true)
      })

      it('should check the access of the user against the supplied collection', async () => {
        await hasAccess(wallet.address, item.id, collection)
        expect(mockHasCollectionAccess).toHaveBeenCalledWith(
          wallet.address,
          collection
        )
      })
    })

    describe('and the user does not have access to the collection', () => {
      beforeEach(() => {
        mockHasCollectionAccess.mockResolvedValueOnce(false)
      })

      it('should return false', async () => {
        expect(await hasAccess(wallet.address, item.id, collection)).toBe(false)
      })
    })

    describe('and the user was removed as a manager of the TP collection while the database still stores them as the item owner', () => {
      beforeEach(() => {
        collection = { ...dbTPCollectionMock }
        isOwnedBySpy.mockResolvedValue(true)
        mockHasCollectionAccess.mockResolvedValueOnce(false)
      })

      it('should return false', async () => {
        expect(await hasAccess(wallet.address, item.id, collection)).toBe(false)
      })
    })
  })
})

describe('when checking whether the caller can see the full item', () => {
  let item: FullItem

  beforeEach(() => {
    item = Bridge.toFullItem(dbItemMock)
  })

  afterEach(() => {
    jest.resetAllMocks()
  })

  describe('and the item is an orphan (no collection) and the caller is a committee member', () => {
    beforeEach(() => {
      isOwnedBySpy.mockResolvedValueOnce(false)
      mockIsCommitteeMember.mockResolvedValueOnce(true)
    })

    it('should return true', async () => {
      expect(await canSeeItem(wallet.address, item)).toBe(true)
    })
  })

  describe('and the item is an orphan and the caller owns it', () => {
    beforeEach(() => {
      isOwnedBySpy.mockResolvedValueOnce(true)
      mockIsCommitteeMember.mockResolvedValueOnce(false)
    })

    it('should return true', async () => {
      expect(await canSeeItem(wallet.address, item)).toBe(true)
    })
  })

  describe('and the item is an orphan and the caller is neither owner nor committee', () => {
    beforeEach(() => {
      isOwnedBySpy.mockResolvedValueOnce(false)
      mockIsCommitteeMember.mockResolvedValueOnce(false)
    })

    it('should return false', async () => {
      expect(await canSeeItem(wallet.address, item)).toBe(false)
    })
  })

  describe('and the item belongs to a collection', () => {
    let collection: CollectionAttributes

    beforeEach(() => {
      collection = { ...dbTPCollectionMock }
      mockIsCommitteeMember.mockResolvedValue(false)
    })

    describe('and the caller can see the collection', () => {
      beforeEach(() => {
        isOwnedBySpy.mockResolvedValue(false)
        mockCanSeeCollection.mockResolvedValueOnce(true)
      })

      it('should return true', async () => {
        expect(await canSeeItem(wallet.address, item, collection)).toBe(true)
      })
    })

    describe('and the caller cannot see the collection while the database still stores them as the item owner', () => {
      beforeEach(() => {
        isOwnedBySpy.mockResolvedValue(true)
        mockCanSeeCollection.mockResolvedValueOnce(false)
      })

      it('should return false', async () => {
        expect(await canSeeItem(wallet.address, item, collection)).toBe(false)
      })
    })
  })
})
