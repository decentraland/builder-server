import { wallet } from '../../spec/mocks/wallet'
import {
  dbCollectionMock,
  dbTPCollectionMock,
} from '../../spec/mocks/collections'
import { ThirdPartyService } from '../ThirdParty/ThirdParty.service'
import { Ownable } from '../Ownable'
import { isCommitteeMember } from '../Committee'
import {
  canSeeCollection,
  hasAccess,
  hasPublicAccess,
  isAdminUser,
  isManager,
  isMinter,
} from './access'
import { CollectionAttributes } from './Collection.types'

jest.mock('../Committee')
jest.mock('../ethereum/api/thirdParty')
jest.mock('../ThirdParty/ThirdParty.service')

const isOwnedBySpy = jest.spyOn(Ownable.prototype, 'isOwnedBy')
const mockIsCommitteeMember = isCommitteeMember as jest.Mock

describe('when getting the public access for a collection', () => {
  let collection: CollectionAttributes

  describe('when the collection is published', () => {
    beforeEach(() => {
      collection = { ...dbCollectionMock, is_published: true }
    })

    it('should return true if the collection is published', async () => {
      const result = await hasPublicAccess(wallet.address, collection)
      expect(result).toBe(true)
    })
  })
})

describe('when getting access for a collection', () => {
  let collection: CollectionAttributes
  let anotherAddress: string

  beforeEach(() => {
    anotherAddress = '0x1111111111111111111111111111111111111111'
    mockIsCommitteeMember.mockResolvedValue(false)
  })

  afterEach(() => {
    jest.resetAllMocks()
  })

  describe('when the collection is standard', () => {
    beforeEach(() => {
      collection = {
        ...dbCollectionMock,
        eth_address: anotherAddress,
        managers: [],
      }
    })

    describe('and the user has no relationship to the collection', () => {
      it('should return false', async () => {
        expect(await hasAccess(wallet.address, collection)).toBe(false)
      })
    })

    describe('and the user is part of the committee', () => {
      beforeEach(() => {
        mockIsCommitteeMember.mockResolvedValue(true)
      })

      it('should return true', async () => {
        expect(await hasAccess(wallet.address, collection)).toBe(true)
      })
    })

    describe('and the user is the owner of the collection', () => {
      beforeEach(() => {
        collection = { ...collection, eth_address: wallet.address }
      })

      it('should return true', async () => {
        expect(await hasAccess(wallet.address, collection)).toBe(true)
      })
    })

    describe('and the owner of the collection is a checksummed address', () => {
      beforeEach(() => {
        collection = {
          ...collection,
          eth_address: '0x1563915e194D8CfBA1943570603F7606A3115508',
        }
      })

      it('should return true', async () => {
        expect(await hasAccess(wallet.address, collection)).toBe(true)
      })
    })

    describe('and the user is a manager of the collection', () => {
      beforeEach(() => {
        collection = { ...collection, managers: [wallet.address] }
      })

      describe('and the collection is published', () => {
        beforeEach(() => {
          collection = { ...collection, is_published: true }
        })

        it('should return true', async () => {
          expect(await hasAccess(wallet.address, collection)).toBe(true)
        })
      })

      describe('and the collection is not published', () => {
        beforeEach(() => {
          collection = { ...collection, is_published: false }
        })

        it('should return false', async () => {
          expect(await hasAccess(wallet.address, collection)).toBe(false)
        })
      })
    })

    describe('and the collection was transferred on chain', () => {
      beforeEach(() => {
        collection = { ...collection, is_published: true }
      })

      describe('and the database still stores the user as the owner', () => {
        beforeEach(() => {
          isOwnedBySpy.mockResolvedValue(true)
        })

        it('should return false', async () => {
          expect(await hasAccess(wallet.address, collection)).toBe(false)
        })
      })

      describe('and the user is the new on-chain creator', () => {
        beforeEach(() => {
          collection = { ...collection, eth_address: wallet.address }
          isOwnedBySpy.mockResolvedValue(false)
        })

        it('should return true', async () => {
          expect(await hasAccess(wallet.address, collection)).toBe(true)
        })
      })
    })
  })

  describe('when the collection is TP', () => {
    beforeEach(() => {
      collection = { ...dbTPCollectionMock }
    })

    describe('and the user is a manager of the third party', () => {
      beforeEach(() => {
        jest.spyOn(ThirdPartyService, 'isManager').mockResolvedValueOnce(true)
      })

      it('should return true', async () => {
        expect(await hasAccess(wallet.address, collection)).toBe(true)
      })
    })

    describe('and the user is not a manager of the third party', () => {
      beforeEach(() => {
        jest.spyOn(ThirdPartyService, 'isManager').mockResolvedValueOnce(false)
      })

      it('should return false', async () => {
        expect(await hasAccess(wallet.address, collection)).toBe(false)
      })
    })

    describe('and the user was removed as a manager while the database still stores them as the owner', () => {
      beforeEach(() => {
        isOwnedBySpy.mockResolvedValue(true)
        jest.spyOn(ThirdPartyService, 'isManager').mockResolvedValueOnce(false)
      })

      it('should return false', async () => {
        expect(await hasAccess(wallet.address, collection)).toBe(false)
      })
    })
  })
})

describe('when checking if the user is an admin user', () => {
  beforeEach(() => {
    process.env.ADMIN_ADDRESSES = '0x0'
  })

  it('should return true if the user is an admin user', () => {
    expect(isAdminUser('0x0')).toBe(true)
  })

  it('should return false if the user is not an admin user', () => {
    expect(isAdminUser('0x1')).toBe(false)
  })
})

describe('when checking if the user is a manager of a collection', () => {
  const lowercased = wallet.address
  const checksummed = '0x1563915e194D8CfBA1943570603F7606A3115508'

  it('should match the caller against the managers case-insensitively', () => {
    const collection = { ...dbCollectionMock, managers: [lowercased] }
    expect(isManager(checksummed, collection)).toBe(true)
  })

  it('should return false when the caller is not a manager', () => {
    const collection = { ...dbCollectionMock, managers: [lowercased] }
    expect(
      isManager('0x1111111111111111111111111111111111111111', collection)
    ).toBe(false)
  })
})

describe('when checking if the user is a minter of a collection', () => {
  const lowercased = wallet.address
  const checksummed = '0x1563915e194D8CfBA1943570603F7606A3115508'

  it('should match the caller against the minters case-insensitively', () => {
    const collection = { ...dbCollectionMock, minters: [lowercased] }
    expect(isMinter(checksummed, collection)).toBe(true)
  })

  it('should return false when the caller is not a minter', () => {
    const collection = { ...dbCollectionMock, minters: [lowercased] }
    expect(
      isMinter('0x1111111111111111111111111111111111111111', collection)
    ).toBe(false)
  })
})

describe('when checking if the user can see the full collection', () => {
  afterEach(() => {
    jest.resetAllMocks()
    delete process.env.ADMIN_ADDRESSES
  })

  it('should return true for a minter, even without other access', async () => {
    const collection = {
      ...dbCollectionMock,
      minters: [wallet.address],
      managers: [],
      is_published: true,
    }
    expect(await canSeeCollection(wallet.address, collection)).toBe(true)
  })

  it('should return true for an admin user', async () => {
    process.env.ADMIN_ADDRESSES = wallet.address
    const collection = { ...dbCollectionMock, minters: [], managers: [] }
    expect(await canSeeCollection(wallet.address, collection)).toBe(true)
  })

  it('should return false for a caller with no relationship to the collection', async () => {
    mockIsCommitteeMember.mockResolvedValueOnce(false)
    const collection = {
      ...dbCollectionMock,
      eth_address: '0x1111111111111111111111111111111111111111',
      minters: [],
      managers: [],
      is_published: true,
    }
    expect(await canSeeCollection(wallet.address, collection)).toBe(false)
  })

  describe('and the caller is only a minter stored in the database', () => {
    let collection: CollectionAttributes

    beforeEach(() => {
      mockIsCommitteeMember.mockResolvedValueOnce(false)
    })

    describe('and the collection is a published third party collection', () => {
      beforeEach(() => {
        collection = {
          ...dbTPCollectionMock,
          minters: [wallet.address],
          is_published: true,
        }
        jest.spyOn(ThirdPartyService, 'isManager').mockResolvedValueOnce(false)
      })

      it('should return false', async () => {
        expect(await canSeeCollection(wallet.address, collection)).toBe(false)
      })
    })

    describe('and the collection is a standard collection that is not published', () => {
      beforeEach(() => {
        collection = {
          ...dbCollectionMock,
          eth_address: '0x1111111111111111111111111111111111111111',
          minters: [wallet.address],
          managers: [],
          is_published: false,
        }
      })

      it('should return false', async () => {
        expect(await canSeeCollection(wallet.address, collection)).toBe(false)
      })
    })
  })
})
