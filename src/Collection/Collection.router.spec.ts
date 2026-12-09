import supertest from 'supertest'
import { ethers } from 'ethers'
import { v4 as uuid } from 'uuid'
import { utils } from 'decentraland-commons'
import {
  createAuthHeaders,
  buildURL,
  mockExistsMiddleware,
  mockOwnableCanUpsert,
  mockCollectionAuthorizationMiddleware,
  mockIsCollectionPublished,
  mockThirdPartyCollectionIsPublished,
  mockAuthenticationSignatureValidationDate,
  mockThirdPartyCollectionURNExists,
} from '../../spec/utils'
import {
  dbCollectionMock,
  collectionDataMock,
  collectionFragmentMock,
  convertCollectionDatesToISO,
  ResultCollection,
  dbTPCollectionMock,
  toResultCollection,
  thirdPartyMock,
} from '../../spec/mocks/collections'
import { createIdentity, fakePrivateKey, wallet } from '../../spec/mocks/wallet'
import {
  convertItemDatesToISO,
  dbItemMock,
  dbTPItemMock,
  itemFragmentMock,
} from '../../spec/mocks/items'
import { itemCurationMock } from '../../spec/mocks/itemCuration'
import { generateCheque } from '../../spec/mocks/cheque'
import {
  ItemFragment,
  CollectionFragment,
  ReceiptFragment,
} from '../ethereum/api/fragments'
import { collectionAPI } from '../ethereum/api/collection'
import { Bridge } from '../ethereum/api/Bridge'
import { peerAPI } from '../ethereum/api/peer'
import { ItemCuration } from '../Curation/ItemCuration'
import {
  CollectionCuration,
  CollectionCurationAttributes,
} from '../Curation/CollectionCuration'
import { MAX_FORUM_ITEMS } from '../Item/utils'
import {
  Item,
  ItemAttributes,
  ThirdPartyItemAttributes,
  DBItemApprovalData,
} from '../Item'
import {
  buildThirdPartyCollectionForumPost,
  buildCollectionForumUpdateReply,
  createPost,
  ForumPost,
  getPost,
  updatePost,
} from '../Forum'
import {
  Cheque,
  SlotUsageCheque,
  SlotUsageChequeAttributes,
} from '../SlotUsageCheque'
import { CurationStatus, CurationStatusFilter } from '../Curation'
import { ThirdPartyService } from '../ThirdParty/ThirdParty.service'
import { ThirdParty } from '../ThirdParty/ThirdParty.types'
import { isCommitteeMember } from '../Committee'
import * as Warehouse from '../warehouse'
import { app } from '../server'
import { ForumService } from '../Forum/Forum.service'
import { CollectionService } from './Collection.service'
import { canSeeCollection, hasPublicAccess } from './access'
import {
  getChequeMessageHash,
  toFullCollection,
  toPublicCollection,
} from './utils'
import { Collection } from './Collection.model'
import {
  CollectionAttributes,
  ThirdPartyCollectionAttributes,
  FullCollection,
  CollectionSort,
  CollectionTypeFilter,
  CollectionStatus,
  CollectionStatusCounts,
  TermsOfServiceEvent,
} from './Collection.types'

import { curationNotifications } from '../Curation/notifications'
import { AutoCurationService } from '../Curation/AutoCuration.service'

const server = supertest(app.getApp())

jest.mock('../ethereum/api/collection')
jest.mock('../ethereum/api/peer')
jest.mock('../utils/eth')
jest.mock('../Forum/client')
jest.mock('../SlotUsageCheque')
jest.mock('../Curation/ItemCuration')
jest.mock('../Curation/CollectionCuration')
jest.mock('../Curation/notifications')
jest.mock('../Curation/AutoCuration.service')
jest.mock('../ThirdParty/ThirdParty.service')
jest.mock('../Committee')
jest.mock('../Item/Item.model')
jest.mock('./Collection.model')
jest.mock('./access')
jest.mock('../warehouse')

const ThirdPartyServiceMock = ThirdPartyService as jest.Mocked<
  typeof ThirdPartyService
>
const tpUrnPrefix = 'urn:decentraland:amoy:collections-v2'

describe('Collection router', () => {
  let dbCollection: CollectionAttributes
  let dbTPCollection: ThirdPartyCollectionAttributes
  let resultingCollectionAttributes: ResultCollection
  let url: string

  beforeEach(() => {
    dbCollection = { ...dbCollectionMock }
    dbTPCollection = { ...dbTPCollectionMock }
    resultingCollectionAttributes = toResultCollection(dbCollection)
    // Publishing looks the latest curation up; no row means the collection was never reviewed.
    ;(CollectionCuration.query as jest.Mock).mockResolvedValue([])
  })

  afterEach(() => {
    jest.resetAllMocks()
  })

  describe('when upserting a collection', () => {
    const network = 'goerli'
    let urn_suffix: string
    let third_party_id: string
    let urn: string
    let collectionToUpsert: FullCollection
    let expectedCollectionToUpsert: FullCollection

    beforeEach(() => {
      urn_suffix = dbTPCollection.urn_suffix
      third_party_id = dbTPCollection.third_party_id
    })

    describe('and the collection id is different than the one provided as the collection data', () => {
      let otherId: string

      beforeEach(() => {
        url = `/collections/${dbCollection.id}`
        otherId = 'bec9eb58-2ac0-11ec-8d3d-0242ac130003'
        collectionToUpsert = {
          ...toFullCollection(dbCollectionMock),
          id: otherId,
        }
      })

      it('should respond with a bad request error', () => {
        return server
          .put(buildURL(url))
          .set(createAuthHeaders('put', url))
          .send({ collection: collectionToUpsert })
          .expect(400)
          .then((response: any) => {
            expect(response.body).toEqual({
              ok: false,
              data: {
                urlId: dbCollection.id,
                bodyId: otherId,
              },
              error: 'The body and URL collection ids do not match',
            })
          })
      })
    })

    describe('and the request is missing the collection property', () => {
      beforeEach(() => {
        url = `/collections/${dbCollection.id}`
      })
      it('should return an http error for the invalid request body', () => {
        return server
          .put(buildURL(url))
          .set(createAuthHeaders('put', url))
          .send({ notCollection: collectionToUpsert })
          .expect(400)
          .then((response: any) => {
            expect(response.body).toEqual({
              ok: false,
              data: [
                {
                  instancePath: '',
                  keyword: 'required',
                  message: "must have required property 'collection'",
                  params: {
                    missingProperty: 'collection',
                  },
                  schemaPath: '#/required',
                },
              ],
              error: 'Invalid request body',
            })
          })
      })
    })

    describe('when the collection is a third party collection', () => {
      beforeEach(() => {
        url = `/collections/${dbTPCollection.id}`
        urn = `${third_party_id}:${urn_suffix}`
        collectionToUpsert = {
          ...utils.omit(toFullCollection(dbTPCollection), [
            'created_at',
            'updated_at',
          ]),
          urn,
        }
        expectedCollectionToUpsert = {
          ...toFullCollection(dbTPCollection),
          urn,
        }
      })

      describe("and the upserted collection wasn't a third party collection before", () => {
        beforeEach(() => {
          ThirdPartyServiceMock.isManager.mockResolvedValueOnce(true)
          ;(Collection.findOne as jest.Mock).mockResolvedValueOnce({
            ...dbTPCollection,
            urn_suffix: null,
            third_party_id: null,
          })
        })

        it("should respond with a 409 and a message signaling that the collection can't be converted into a third party collection", () => {
          return server
            .put(buildURL(url))
            .set(createAuthHeaders('put', url))
            .send({ collection: collectionToUpsert })
            .expect(409)
            .then((response: any) => {
              expect(response.body).toEqual({
                ok: false,
                data: {
                  id: dbTPCollection.id,
                },
                error:
                  "The collection can't be converted into a third party collection.",
              })
            })
        })
      })

      describe('and the upserted collection is changing the urn and it already has items published', () => {
        beforeEach(() => {
          dbTPCollection = {
            ...dbTPCollection,
            urn_suffix: 'old-urn-suffix',
            third_party_id,
          }
          ThirdPartyServiceMock.isManager.mockResolvedValueOnce(true)
          ;(Collection.findOne as jest.Mock).mockResolvedValueOnce(
            dbTPCollection
          )
        })

        describe('and it already has items published', () => {
          beforeEach(() => {
            mockThirdPartyCollectionIsPublished(dbTPCollection.id, true)
          })

          it("should respond with a 409 and a message signaling that the collection can't be changed because it's already published", () => {
            return server
              .put(buildURL(url))
              .set(createAuthHeaders('put', url))
              .send({ collection: collectionToUpsert })
              .expect(409)
              .then((response: any) => {
                expect(response.body).toEqual({
                  ok: false,
                  data: {
                    id: dbTPCollection.id,
                  },
                  error:
                    "The third party collection already has published items. It can't be updated or inserted.",
                })
              })
          })
        })

        describe("and it doesn't have items already published but the new urn points to a collection that does", () => {
          beforeEach(() => {
            mockThirdPartyCollectionIsPublished(dbTPCollection.id, false)
            mockThirdPartyCollectionURNExists(
              collectionToUpsert.id,
              third_party_id,
              urn_suffix,
              true
            )
          })

          it("should respond with a 409 and a message signaling that the collection can't be changed because it's already published", () => {
            return server
              .put(buildURL(url))
              .set(createAuthHeaders('put', url))
              .send({ collection: collectionToUpsert })
              .expect(409)
              .then((response: any) => {
                expect(response.body).toEqual({
                  ok: false,
                  data: {
                    id: dbTPCollection.id,
                    urn: collectionToUpsert.urn,
                  },
                  error:
                    "The URN provided already belongs to a collection. The collection can't be updated.",
                })
              })
          })
        })
      })

      describe('and the collection exists and is locked', () => {
        beforeEach(() => {
          const currentDate = Date.now()
          mockAuthenticationSignatureValidationDate()
          ThirdPartyServiceMock.isManager.mockResolvedValueOnce(true)
          jest.spyOn(Date, 'now').mockReturnValueOnce(currentDate)
          ;(Collection.findOne as jest.Mock).mockResolvedValueOnce({
            ...dbTPCollection,
            lock: new Date(currentDate),
          })
          ;(Collection.upsertWithItemCount as jest.MockedFunction<
            typeof Collection.upsertWithItemCount
          >).mockResolvedValueOnce({
            ...dbTPCollection,
            lock: new Date(currentDate),
            item_count: 0,
          })
        })

        afterEach(() => {
          ;(Date.now as jest.Mock).mockRestore()
        })

        it('should respond with a 423 and a message saying that the collection is locked', () => {
          return server
            .put(buildURL(url))
            .set(createAuthHeaders('put', url))
            .send({ collection: collectionToUpsert })
            .expect(423)
            .then((response: any) => {
              expect(response.body).toEqual({
                ok: false,
                data: {
                  id: dbTPCollection.id,
                },
                error: "The collection is locked. It can't be updated.",
              })
            })
        })
      })

      describe('and the collection exists and the user is not a manager of the third party registry', () => {
        beforeEach(() => {
          ThirdPartyServiceMock.isManager.mockResolvedValueOnce(false)
          ;(Collection.findOne as jest.Mock).mockResolvedValueOnce(
            dbTPCollection
          )
        })

        it('should respond with a 401 and a message signaling that the user is not authorized to upsert the collection', () => {
          return server
            .put(buildURL(url))
            .set(createAuthHeaders('put', url))
            .send({ collection: collectionToUpsert })
            .expect(401)
            .then((response: any) => {
              expect(response.body).toEqual({
                ok: false,
                data: {
                  id: collectionToUpsert.id,
                  eth_address: wallet.address,
                },
                error: 'Unauthorized to upsert collection',
              })
            })
        })
      })

      describe('and the collection exists and is not locked', () => {
        beforeEach(() => {
          ThirdPartyServiceMock.isManager.mockResolvedValueOnce(true)
          ;(Collection.findOne as jest.Mock).mockResolvedValueOnce(
            dbTPCollection
          )
          ;(Collection.upsertWithItemCount as jest.MockedFunction<
            typeof Collection.upsertWithItemCount
          >).mockImplementationOnce(async (attributes) => ({
            ...dbTPCollection,
            ...attributes,
            item_count: 0,
            lock: null,
            created_at: expectedCollectionToUpsert.created_at,
            updated_at: expectedCollectionToUpsert.updated_at,
            is_mapping_complete: false,
          }))
        })

        it('should upsert the collection and respond with the upserted collection', () => {
          return server
            .put(buildURL(url))
            .set(createAuthHeaders('put', url))
            .send({ collection: collectionToUpsert })
            .expect(200)
            .then((response: any) => {
              expect(response.body).toEqual({
                ok: true,
                data: {
                  ...convertCollectionDatesToISO(expectedCollectionToUpsert),
                  item_count: 0,
                  contract_address: null,
                },
              })
            })
        })
      })

      describe('and the collection to upsert has the is_published property set', () => {
        beforeEach(() => {
          ThirdPartyServiceMock.isManager.mockResolvedValueOnce(true)
          ;(Collection.findOne as jest.Mock).mockResolvedValueOnce(
            dbTPCollection
          )
          ;(Collection.upsertWithItemCount as jest.MockedFunction<
            typeof Collection.upsertWithItemCount
          >).mockImplementationOnce(async (attributes) => ({
            ...dbTPCollection,
            ...attributes,
            item_count: 0,
            is_mapping_complete: false,
          }))
          collectionToUpsert = {
            ...collectionToUpsert,
            is_published: true,
            is_approved: true,
          }
        })

        it('should ignore it and keep the collection as unpublished', () => {
          return server
            .put(buildURL(url))
            .set(createAuthHeaders('put', url))
            .send({ collection: collectionToUpsert })
            .expect(200)
            .then((response: any) => {
              const attributes = (Collection.upsertWithItemCount as jest.Mock)
                .mock.calls[0][0]
              expect(attributes).not.toHaveProperty('is_published')
              expect(attributes).not.toHaveProperty('is_approved')
              expect(response.body.data).toEqual(
                expect.objectContaining({
                  is_published: false,
                  is_approved: false,
                })
              )
            })
        })
      })

      describe("and the collection doesn't exist", () => {
        beforeEach(() => {
          ;(Collection.findOne as jest.Mock).mockResolvedValueOnce(null)
        })

        describe('and the third party assigned to the collection does not exist', () => {
          beforeEach(() => {
            ThirdPartyServiceMock.getThirdParty.mockRejectedValueOnce(
              new Error('TP does not exist')
            )
            mockThirdPartyCollectionURNExists(
              collectionToUpsert.id,
              third_party_id,
              urn_suffix,
              false
            )
            ThirdPartyServiceMock.createVirtualThirdParty.mockResolvedValueOnce(
              { id: 'someId' } as ThirdParty
            )
            ;(Collection.upsertWithItemCount as jest.MockedFunction<
              typeof Collection.upsertWithItemCount
            >).mockImplementationOnce(async (attributes) => ({
              ...dbTPCollection,
              ...attributes,
              item_count: 0,
              lock: null,
              created_at: expectedCollectionToUpsert.created_at,
              updated_at: expectedCollectionToUpsert.updated_at,
              is_mapping_complete: false,
            }))
          })

          it('should respond with a 200 and create a virtual third party based on the URN', () => {
            return
          })
        })

        describe('and the third party assigned to the collection exists', () => {
          let mockedThirdParty: ThirdParty
          beforeEach(() => {
            mockedThirdParty = { ...thirdPartyMock }
          })

          describe('and the user is not a manager of the third party registry given in the URN', () => {
            beforeEach(() => {
              mockedThirdParty.managers = ['0x0']
              ThirdPartyServiceMock.getThirdParty.mockResolvedValueOnce(
                mockedThirdParty
              )
            })

            it('should respond with a 401 and a message signaling that the user is not authorized to upsert the collection', () => {
              return server
                .put(buildURL(url))
                .set(createAuthHeaders('put', url))
                .send({ collection: collectionToUpsert })
                .expect(401)
                .then((response: any) => {
                  expect(response.body).toEqual({
                    ok: false,
                    data: {
                      id: collectionToUpsert.id,
                      eth_address: wallet.address,
                    },
                    error: 'Unauthorized to upsert collection',
                  })
                })
            })
          })

          describe('and the user is a manger of the third party registry given in the URN', () => {
            beforeEach(() => {
              mockedThirdParty.managers = [wallet.address]
              ThirdPartyServiceMock.getThirdParty.mockResolvedValueOnce(
                mockedThirdParty
              )
              ThirdPartyServiceMock.isManager.mockResolvedValue(true)
            })

            describe('and there are items already published with the collection id', () => {
              beforeEach(() => {
                mockThirdPartyCollectionURNExists(
                  collectionToUpsert.id,
                  third_party_id,
                  urn_suffix,
                  true
                )
              })

              it('should respond with a 409 and a message saying that the there is a collection with that urn already published', () => {
                return server
                  .put(buildURL(url))
                  .set(createAuthHeaders('put', url))
                  .send({ collection: collectionToUpsert })
                  .expect(409)
                  .then((response: any) => {
                    expect(response.body).toEqual({
                      ok: false,
                      data: {
                        id: dbTPCollection.id,
                        urn: collectionToUpsert.urn,
                      },
                      error:
                        "The URN provided already belongs to a collection. The collection can't be updated or inserted.",
                    })
                  })
              })
            })

            describe("and there aren't any items published with the collection id", () => {
              beforeEach(() => {
                mockThirdPartyCollectionURNExists(
                  collectionToUpsert.id,
                  third_party_id,
                  urn_suffix,
                  false
                )
                ;(Collection.upsertWithItemCount as jest.MockedFunction<
                  typeof Collection.upsertWithItemCount
                >).mockImplementationOnce(async (attributes) => ({
                  ...dbTPCollection,
                  ...attributes,
                  item_count: 0,
                  lock: null,
                  created_at: expectedCollectionToUpsert.created_at,
                  updated_at: expectedCollectionToUpsert.updated_at,
                  is_mapping_complete: false,
                }))
              })

              it('should respond with a 200, the inserted collection and have upserted the collection with the sent collection', () => {
                return server
                  .put(buildURL(url))
                  .set(createAuthHeaders('put', url))
                  .send({ collection: collectionToUpsert })
                  .expect(200)
                  .then((response: any) => {
                    expect(response.body).toEqual({
                      ok: true,
                      data: convertCollectionDatesToISO({
                        ...expectedCollectionToUpsert,
                        item_count: 0,
                      }),
                    })
                  })
              })
            })
          })
        })
      })
    })

    describe('when the collection is a decentraland collection', () => {
      beforeEach(() => {
        url = `/collections/${dbCollection.id}`
        urn = `urn:decentraland:${network}:collections-v2:${dbCollection.contract_address}`
      })

      describe('and the collection to upsert has the is_published property', () => {
        beforeEach(() => {
          collectionToUpsert = {
            ...toFullCollection(dbCollection),
            is_published: true,
            is_approved: false,
            urn,
          }
        })

        it("should respond with a 409 and an error saying that the property can't be changed", () => {
          return server
            .put(buildURL(url))
            .set(createAuthHeaders('put', url))
            .send({ collection: collectionToUpsert, data: 'someString' })
            .expect(409)
            .then((response: any) => {
              expect(response.body).toEqual({
                ok: false,
                data: {
                  id: dbCollection.id,
                  eth_address: wallet.address,
                },
                error: 'Cannot change the is_published or is_approved property',
              })
            })
        })
      })

      describe('and the collection to upsert has the is_approved property set', () => {
        beforeEach(() => {
          collectionToUpsert = {
            ...toFullCollection(dbCollection),
            is_published: false,
            is_approved: true,
            urn,
          }
        })

        it("should respond with a 409 and an error saying that the property can't be changed", () => {
          return server
            .put(buildURL(url))
            .set(createAuthHeaders('put', url))
            .send({ collection: collectionToUpsert, data: 'someString' })
            .expect(409)
            .then((response: any) => {
              expect(response.body).toEqual({
                ok: false,
                data: {
                  id: dbCollection.id,
                  eth_address: wallet.address,
                },
                error: 'Cannot change the is_published or is_approved property',
              })
            })
        })
      })

      describe("and the user doesn't own the collection", () => {
        beforeEach(() => {
          collectionToUpsert = {
            ...toFullCollection(dbCollection),
            urn,
          }
          mockOwnableCanUpsert(
            Collection,
            dbCollection.id,
            wallet.address,
            false
          )
        })

        it('should respond with a 401 and an error saying that the user is not authorized', () => {
          return server
            .put(buildURL(url))
            .set(createAuthHeaders('put', url))
            .send({ collection: collectionToUpsert, data: 'someString' })
            .expect(401)
            .then((response: any) => {
              expect(response.body).toEqual({
                ok: false,
                data: {
                  id: dbCollection.id,
                  eth_address: wallet.address,
                },
                error: 'Unauthorized to upsert collection',
              })
            })
        })
      })

      describe('and the collection name is not valid', () => {
        beforeEach(() => {
          collectionToUpsert = {
            ...toFullCollection(dbCollection),
            urn,
          }
          mockOwnableCanUpsert(
            Collection,
            dbCollection.id,
            wallet.address,
            true
          )
          ;(Collection.isValidName as jest.Mock).mockResolvedValueOnce(false)
        })

        it('should respond with a 409 and an error saying that the name is already in use', () => {
          return server
            .put(buildURL(url))
            .set(createAuthHeaders('put', url))
            .send({ collection: collectionToUpsert, data: 'someString' })
            .expect(409)
            .then((response: any) => {
              expect(response.body).toEqual({
                ok: false,
                data: {
                  id: dbCollection.id,
                  name: collectionToUpsert.name,
                },
                error: 'Name already in use',
              })
            })
        })
      })

      describe('and the collection already exists and is published', () => {
        beforeEach(() => {
          collectionToUpsert = {
            ...toFullCollection(dbCollection),
            urn,
          }
          mockOwnableCanUpsert(
            Collection,
            dbCollection.id,
            wallet.address,
            true
          )
          ;(Collection.findOne as jest.MockedFunction<
            typeof Collection.findOne
          >).mockResolvedValueOnce(dbCollection)
          ;(Collection.isValidName as jest.Mock).mockResolvedValueOnce(true)
          ;(Collection.findOne as jest.Mock).mockResolvedValueOnce(dbCollection)
          ;(collectionAPI.fetchCollection as jest.Mock).mockResolvedValueOnce(
            {}
          )
        })

        it('should respond with a 409 and an error saying that the collection is already published', () => {
          return server
            .put(buildURL(url))
            .set(createAuthHeaders('put', url))
            .send({ collection: collectionToUpsert, data: 'someString' })
            .expect(409)
            .then((response: any) => {
              expect(response.body).toEqual({
                ok: false,
                data: {
                  id: dbCollection.id,
                },
                error: "The collection is published. It can't be updated.",
              })
            })
        })
      })

      describe('and the collection already already exists and is locked', () => {
        beforeEach(() => {
          const currentDate = Date.now()
          mockAuthenticationSignatureValidationDate()
          collectionToUpsert = {
            ...toFullCollection(dbCollection),
            urn,
          }
          mockOwnableCanUpsert(
            Collection,
            dbCollection.id,
            wallet.address,
            true
          )
          ;(Collection.isValidName as jest.Mock).mockResolvedValueOnce(true)
          ;(Collection.findOne as jest.Mock).mockResolvedValueOnce({
            ...dbCollection,
            lock: currentDate,
          })
          mockIsCollectionPublished(dbCollection.id, false)
          jest.spyOn(Date, 'now').mockReturnValueOnce(currentDate)
        })

        afterEach(() => {
          ;(Date.now as jest.Mock).mockRestore()
        })

        it('should respond with a 423 and an error saying that the collection is locked', () => {
          return server
            .put(buildURL(url))
            .set(createAuthHeaders('put', url))
            .send({ collection: collectionToUpsert, data: 'someString' })
            .expect(423)
            .then((response: any) => {
              expect(response.body).toEqual({
                ok: false,
                data: {
                  id: dbCollection.id,
                },
                error: "The collection is locked. It can't be updated.",
              })
            })
        })
      })

      describe('and the collection to upsert has a forum link that is not an https url', () => {
        beforeEach(() => {
          collectionToUpsert = {
            ...toFullCollection(dbCollection),
            forum_link: 'javascript:doSomething()',
            urn,
          }
        })

        it('should respond with a 400 and not store the collection', () => {
          return server
            .put(buildURL(url))
            .set(createAuthHeaders('put', url))
            .send({ collection: collectionToUpsert, data: collectionDataMock })
            .expect(400)
            .then((response: any) => {
              expect(response.body.ok).toBe(false)
              expect(response.body.error).toBe('Invalid request body')
              expect(Collection.upsertWithItemCount).not.toHaveBeenCalled()
            })
        })
      })

      describe('and the collection to upsert has a linked contract address that is not a hex address', () => {
        beforeEach(() => {
          collectionToUpsert = {
            ...toFullCollection(dbCollection),
            linked_contract_address: 'mainnet-0x1;matic-0x2',
            urn,
          }
        })

        it('should respond with a 400 and not store the collection', () => {
          return server
            .put(buildURL(url))
            .set(createAuthHeaders('put', url))
            .send({ collection: collectionToUpsert, data: collectionDataMock })
            .expect(400)
            .then((response: any) => {
              expect(response.body.ok).toBe(false)
              expect(response.body.error).toBe('Invalid request body')
              expect(Collection.upsertWithItemCount).not.toHaveBeenCalled()
            })
        })
      })

      describe('and the collection is upserted', () => {
        beforeEach(() => {
          collectionToUpsert = {
            ...utils.omit(toFullCollection(dbCollectionMock), [
              'created_at',
              'updated_at',
            ]),
            urn,
          }
          expectedCollectionToUpsert = {
            ...toFullCollection(dbCollectionMock),
            urn,
          }
          mockOwnableCanUpsert(
            Collection,
            dbCollection.id,
            wallet.address,
            true
          )
          ;(Collection.findOne as jest.MockedFunction<
            typeof Collection.findOne
          >).mockResolvedValueOnce(dbCollection)
          ;(Collection.upsertWithItemCount as jest.MockedFunction<
            typeof Collection.upsertWithItemCount
          >).mockImplementationOnce(async (attributes) => ({
            ...dbCollection,
            ...attributes,
            item_count: 0,
            lock: null,
            created_at: expectedCollectionToUpsert.created_at,
            updated_at: expectedCollectionToUpsert.updated_at,
            is_mapping_complete: false,
          }))
          ;(Collection.isValidName as jest.Mock).mockResolvedValueOnce(true)
          ;(Collection.findOne as jest.Mock).mockResolvedValueOnce({
            ...dbCollection,
            lock: null,
          })
          mockIsCollectionPublished(dbCollection.id, false)
        })

        it('should upsert the collection and respond with a 200 and the upserted collection', () => {
          const urnRegex = `${tpUrnPrefix}:0[xX][0-9a-fA-F]{40}`
          return server
            .put(buildURL(url))
            .set(createAuthHeaders('put', url))
            .send({
              collection: collectionToUpsert,
              data: collectionDataMock,
            })
            .expect(200)
            .then((response: any) => {
              expect(response.body).toEqual({
                ok: true,
                data: convertCollectionDatesToISO({
                  ...expectedCollectionToUpsert,
                  item_count: 0,
                  salt: expect.stringMatching(/0[xX][0-9a-fA-F]{64}/),
                  contract_address: expect.stringMatching(
                    /0[xX][0-9a-fA-F]{40}/
                  ),
                  eth_address: wallet.address,
                  urn: expect.stringMatching(new RegExp(urnRegex)),
                }),
              })
            })
        })

        describe('and the collection to upsert has the server managed properties set', () => {
          beforeEach(() => {
            ;(Collection.upsertWithItemCount as jest.Mock).mockReset()
            ;(Collection.upsertWithItemCount as jest.MockedFunction<
              typeof Collection.upsertWithItemCount
            >).mockImplementationOnce(async (attributes) => ({
              ...dbCollection,
              ...attributes,
              item_count: 0,
              is_mapping_complete: false,
            }))
            collectionToUpsert = {
              ...collectionToUpsert,
              forum_link: 'https://forum.decentraland.org/t/a-collection/1',
              forum_id: 1234,
              reviewed_at: new Date(0),
            }
          })

          it('should ignore them and keep the values stored in the database', () => {
            return server
              .put(buildURL(url))
              .set(createAuthHeaders('put', url))
              .send({
                collection: collectionToUpsert,
                data: collectionDataMock,
              })
              .expect(200)
              .then((response: any) => {
                const attributes = (Collection.upsertWithItemCount as jest.Mock)
                  .mock.calls[0][0]
                expect(attributes).not.toHaveProperty('forum_link')
                expect(attributes).not.toHaveProperty('forum_id')
                expect(attributes).not.toHaveProperty('reviewed_at')
                expect(attributes).not.toHaveProperty('is_published')
                expect(attributes).not.toHaveProperty('is_approved')
                expect(response.body.data).toEqual(
                  expect.objectContaining({
                    forum_link: dbCollection.forum_link,
                    forum_id: dbCollection.forum_id,
                    reviewed_at: dbCollection.reviewed_at!.toISOString(),
                  })
                )
              })
          })
        })

        describe('and the collection to upsert omits the reviewed_at property', () => {
          beforeEach(() => {
            collectionToUpsert = utils.omit(collectionToUpsert, ['reviewed_at'])
          })

          it('should not require it and upsert the collection with a 200', () => {
            return server
              .put(buildURL(url))
              .set(createAuthHeaders('put', url))
              .send({
                collection: collectionToUpsert,
                data: collectionDataMock,
              })
              .expect(200)
              .then(() => {
                expect(Collection.upsertWithItemCount).toHaveBeenCalled()
              })
          })
        })

        describe('and the urn supplied is null', () => {
          beforeEach(() => {
            collectionToUpsert = {
              ...toFullCollection(dbCollection),
              urn: null,
            }
          })

          it('should upsert the collection and respond with a 200 and the upserted collection', () => {
            const urnRegex = `${tpUrnPrefix}:0[xX][0-9a-fA-F]{40}`
            return server
              .put(buildURL(url))
              .set(createAuthHeaders('put', url))
              .send({
                collection: collectionToUpsert,
                data: collectionDataMock,
              })
              .expect(200)
              .then((response: any) => {
                expect(response.body).toEqual({
                  ok: true,
                  data: convertCollectionDatesToISO({
                    ...collectionToUpsert,
                    item_count: 0,
                    salt: expect.stringMatching(/0[xX][0-9a-fA-F]{64}/),
                    contract_address: expect.stringMatching(
                      /0[xX][0-9a-fA-F]{40}/
                    ),
                    urn: expect.stringMatching(new RegExp(urnRegex)),
                  }),
                })
              })
          })
        })
      })
    })
  })

  describe('when retrieving all the collections', () => {
    describe('and its not a committee member and is not sending the query params "q" and "isPublished', () => {
      let baseUrl: string
      beforeEach(() => {
        ;(isCommitteeMember as jest.Mock).mockResolvedValueOnce(false)
        url = '/collections'
      })
      it('should return a 401 and a message saying that the user is not authorized', () => {
        return server
          .get(buildURL(url))
          .set(createAuthHeaders('get', baseUrl))
          .expect(401)
          .then((response: any) => {
            expect(response.body).toEqual({
              error: 'Unauthorized',
              data: { eth_address: '' },
              ok: false,
            })
          })
      })
    })

    describe('and its not a committee member but the request has the params "q" for a search term and "isPublished"', () => {
      let q: string
      let isPublished: boolean
      beforeEach(() => {
        ;(isCommitteeMember as jest.Mock).mockResolvedValueOnce(false)
        ;(Collection.findByContractAddresses as jest.Mock).mockResolvedValueOnce(
          []
        )
        ;(collectionAPI.fetchCollections as jest.Mock).mockResolvedValueOnce([])
        ThirdPartyServiceMock.getThirdParties.mockResolvedValueOnce([])
      })
      describe('and sending pagination params', () => {
        let page: number, limit: number
        let baseUrl: string
        let totalCollectionsFromDb: number
        beforeEach(() => {
          ;(page = 1), (limit = 3), (q = 'searchTerm'), (isPublished = true)
          totalCollectionsFromDb = 1
          baseUrl = '/collections'
          url = `${baseUrl}?limit=${limit}&page=${page}&q=${q}&is_published=${isPublished}`
          ;(Collection.findAll as jest.Mock).mockResolvedValueOnce([
            { ...dbCollection, collection_count: totalCollectionsFromDb },
          ])
        })
        it('should respond with pagination data and should have call the findAll method with the params', () => {
          return server
            .get(buildURL(url))
            .set(createAuthHeaders('get', baseUrl))
            .expect(200)
            .then((response: any) => {
              expect(response.body).toEqual({
                data: {
                  total: totalCollectionsFromDb,
                  pages: totalCollectionsFromDb,
                  page,
                  limit,
                  results: [
                    toPublicCollection(({
                      ...resultingCollectionAttributes,
                      urn: `${tpUrnPrefix}:${dbCollection.contract_address}`,
                    } as unknown) as FullCollection),
                  ],
                },

                ok: true,
              })
              expect(Collection.findAll).toHaveBeenCalledWith({
                assignees: undefined,
                statuses: undefined,
                reviewType: undefined,
                isPublished,
                q,
                sort: undefined,
                type: undefined,
                limit,
                offset: page - 1, // it's the offset,
                thirdPartyIds: [],
                remoteIds: [],
                approvedRemoteIds: [],
                reviewedRemoteIds: [],
              })
            })
        })
      })

      describe('and sending pagination params plus filtering options', () => {
        let page: number,
          limit: number,
          baseUrl: string,
          totalCollectionsFromDb: number,
          q: string,
          assignee: string,
          status: string,
          type: string,
          sort: string,
          isPublished: string
        beforeEach(() => {
          ;(page = 1), (limit = 3)
          assignee = '0x1234567890123456789012345678901234567890'
          status = 'to_review'
          type = 'standard'
          sort = 'NAME_DESC'
          isPublished = 'true'
          q = 'collection name 1'
          totalCollectionsFromDb = 1
          baseUrl = '/collections'
          url = `${baseUrl}?limit=${limit}&page=${page}&assignee=${assignee}&status=${status}&type=${type}&sort=${sort}&is_published=${isPublished}&q=${q}`
          ;(Collection.findAll as jest.Mock).mockResolvedValueOnce([
            { ...dbCollection, collection_count: totalCollectionsFromDb },
          ])
        })
        it('should respond with pagination data and should have call the findAll method with the right params', () => {
          return server
            .get(buildURL(url))
            .set(createAuthHeaders('get', baseUrl))
            .expect(200)
            .then((response: any) => {
              expect(response.body).toEqual({
                data: {
                  total: totalCollectionsFromDb,
                  pages: totalCollectionsFromDb,
                  page,
                  limit,
                  results: [
                    toPublicCollection(({
                      ...resultingCollectionAttributes,
                      urn: `${tpUrnPrefix}:${dbCollection.contract_address}`,
                    } as unknown) as FullCollection),
                  ],
                },

                ok: true,
              })
              expect(Collection.findAll).toHaveBeenCalledWith({
                q,
                assignees: [assignee],
                statuses: [status],
                reviewType: undefined,
                type,
                sort,
                isPublished: true,
                offset: page - 1, // it's the offset
                limit,
                thirdPartyIds: [],
                remoteIds: [],
                approvedRemoteIds: [],
                reviewedRemoteIds: [],
                itemTags: undefined,
              })
            })
        })
      })

      describe('and sending pagination params plus filtering with array tag options', () => {
        let page: number,
          limit: number,
          baseUrl: string,
          totalCollectionsFromDb: number,
          q: string,
          assignee: string,
          status: string,
          type: string,
          sort: string,
          isPublished: string,
          itemTag: string,
          itemTag2: string
        beforeEach(() => {
          ;(page = 1), (limit = 3)
          assignee = '0x1234567890123456789012345678901234567890'
          status = 'to_review'
          type = 'standard'
          sort = 'NAME_DESC'
          isPublished = 'true'
          q = 'collection name 1'
          itemTag = 'TAG'
          itemTag2 = 'TAG2'
          totalCollectionsFromDb = 1
          baseUrl = '/collections'
          url = `${baseUrl}?limit=${limit}&page=${page}&assignee=${assignee}&status=${status}&type=${type}&sort=${sort}&is_published=${isPublished}&q=${q}&tag=${itemTag}&tag=${itemTag2}`
          ;(Collection.findAll as jest.Mock).mockResolvedValueOnce([
            { ...dbCollection, collection_count: totalCollectionsFromDb },
          ])
        })
        it('should respond with pagination data and should have call the findAll method with the right params', () => {
          return server
            .get(buildURL(url))
            .set(createAuthHeaders('get', baseUrl))
            .expect(200)
            .then((response: any) => {
              expect(response.body).toEqual({
                data: {
                  total: totalCollectionsFromDb,
                  pages: totalCollectionsFromDb,
                  page,
                  limit,
                  results: [
                    toPublicCollection(({
                      ...resultingCollectionAttributes,
                      urn: `${tpUrnPrefix}:${dbCollection.contract_address}`,
                    } as unknown) as FullCollection),
                  ],
                },
                ok: true,
              })
              expect(Collection.findAll).toHaveBeenCalledWith({
                q,
                assignees: [assignee],
                statuses: [status],
                reviewType: undefined,
                type,
                sort,
                isPublished: true,
                offset: page - 1, // it's the offset
                limit,
                thirdPartyIds: [],
                remoteIds: [],
                approvedRemoteIds: [],
                reviewedRemoteIds: [],
                itemTags: [itemTag.toLowerCase(), itemTag2.toLowerCase()],
              })
            })
        })
      })

      describe('and not sending any pagination params ', () => {
        beforeEach(() => {
          url = `/collections?q=${q}&is_published=${isPublished}`
          ;(Collection.findAll as jest.Mock)
            .mockResolvedValueOnce([dbCollection])
            .mockResolvedValueOnce([])
        })
        it('should respond with all the collections with the URN and the legacy response', () => {
          return server
            .get(buildURL(url))
            .set(createAuthHeaders('get', url))
            .expect(200)
            .then((response: any) => {
              expect(response.body).toEqual({
                data: [
                  toPublicCollection(({
                    ...resultingCollectionAttributes,
                    urn: `${tpUrnPrefix}:${dbCollection.contract_address}`,
                  } as unknown) as FullCollection),
                ],
                ok: true,
              })
            })
        })
      })
    })

    describe('and its a request from a committee member', () => {
      beforeEach(() => {
        ;(isCommitteeMember as jest.Mock).mockResolvedValueOnce(true)
        ;(Collection.findByContractAddresses as jest.Mock).mockResolvedValueOnce(
          []
        )
        ;(collectionAPI.fetchCollections as jest.Mock).mockResolvedValueOnce([])
        ThirdPartyServiceMock.getThirdParties.mockResolvedValueOnce([])
      })
      describe('and sending pagination params', () => {
        let page: number, limit: number
        let baseUrl: string
        let totalCollectionsFromDb: number
        beforeEach(() => {
          ;(page = 1), (limit = 3)
          totalCollectionsFromDb = 1
          baseUrl = '/collections'
          url = `${baseUrl}?limit=${limit}&page=${page}`
          ;(Collection.findAll as jest.Mock).mockResolvedValueOnce([
            { ...dbCollection, collection_count: totalCollectionsFromDb },
          ])
        })
        it('should respond with pagination data and should have call the findAll method with the params', () => {
          return server
            .get(buildURL(url))
            .set(createAuthHeaders('get', baseUrl))
            .expect(200)
            .then((response: any) => {
              expect(response.body).toEqual({
                data: {
                  total: totalCollectionsFromDb,
                  pages: totalCollectionsFromDb,
                  page,
                  limit,
                  results: [
                    {
                      ...resultingCollectionAttributes,
                      urn: `${tpUrnPrefix}:${dbCollection.contract_address}`,
                    },
                  ],
                },

                ok: true,
              })
              expect(Collection.findAll).toHaveBeenCalledWith({
                assignees: undefined,
                statuses: undefined,
                reviewType: undefined,
                isPublished: undefined,
                q: undefined,
                sort: undefined,
                type: undefined,
                limit,
                offset: page - 1, // it's the offset,
                thirdPartyIds: [],
                remoteIds: [],
                approvedRemoteIds: [],
                reviewedRemoteIds: [],
              })
            })
        })
      })

      describe('and filtering by several statuses, several assignees and a review type', () => {
        let baseUrl: string
        let curator: string
        beforeEach(() => {
          curator = '0x1234567890123456789012345678901234567890'
          baseUrl = '/collections'
          url = `${baseUrl}?status=to_review&status=under_review&assignee=unassigned&assignee=${curator.toUpperCase()}&review_type=updates`
          ;(Collection.findAll as jest.Mock).mockResolvedValueOnce([])
        })
        it('should pass every status and assignee, the assignee addresses lowercased, and the review type', () => {
          return server
            .get(buildURL(url))
            .set(createAuthHeaders('get', baseUrl))
            .expect(200)
            .then(() => {
              expect(Collection.findAll).toHaveBeenCalledWith(
                expect.objectContaining({
                  statuses: ['to_review', 'under_review'],
                  assignees: ['unassigned', curator],
                  reviewType: 'updates',
                })
              )
            })
        })
      })

      describe('and filtering by the auto reviewing status', () => {
        let baseUrl: string
        beforeEach(() => {
          baseUrl = '/collections'
          url = `${baseUrl}?status=auto_reviewing`
          ;(Collection.findAll as jest.Mock).mockResolvedValueOnce([])
        })
        it('should accept it and pass it on', () => {
          return server
            .get(buildURL(url))
            .set(createAuthHeaders('get', baseUrl))
            .expect(200)
            .then(() => {
              expect(Collection.findAll).toHaveBeenCalledWith(
                expect.objectContaining({ statuses: ['auto_reviewing'] })
              )
            })
        })
      })

      describe('and the on-chain collections are approved, reviewed or untouched', () => {
        let baseUrl: string
        beforeEach(() => {
          baseUrl = '/collections'
          url = baseUrl
          ;(collectionAPI.fetchCollections as jest.Mock).mockReset()
          ;(collectionAPI.fetchCollections as jest.Mock).mockResolvedValueOnce([
            {
              id: 'approved',
              isApproved: true,
              createdAt: '1',
              reviewedAt: '2',
            },
            {
              id: 'reviewed',
              isApproved: false,
              createdAt: '1',
              reviewedAt: '2',
            },
            { id: 'new', isApproved: false, createdAt: '1', reviewedAt: '1' },
          ])
          ;(Collection.findAll as jest.Mock).mockResolvedValueOnce([])
        })
        it('should split the remote ids into every, approved and reviewed collections', () => {
          return server
            .get(buildURL(url))
            .set(createAuthHeaders('get', baseUrl))
            .expect(200)
            .then(() => {
              expect(Collection.findAll).toHaveBeenCalledWith(
                expect.objectContaining({
                  remoteIds: ['approved', 'reviewed', 'new'],
                  approvedRemoteIds: ['approved'],
                  reviewedRemoteIds: ['reviewed'],
                })
              )
            })
        })
      })

      describe('and the filters repeat values or carry blanks', () => {
        let baseUrl: string
        beforeEach(() => {
          baseUrl = '/collections'
          url = `${baseUrl}?status=&status=approved&status=approved&assignee=&assignee=unassigned&assignee=unassigned`
          ;(Collection.findAll as jest.Mock).mockResolvedValueOnce([])
        })
        it('should drop the blanks and the duplicates', () => {
          return server
            .get(buildURL(url))
            .set(createAuthHeaders('get', baseUrl))
            .expect(200)
            .then(() => {
              expect(Collection.findAll).toHaveBeenCalledWith(
                expect.objectContaining({
                  statuses: ['approved'],
                  assignees: ['unassigned'],
                })
              )
            })
        })
      })

      describe('and the status filter is only blanks', () => {
        let baseUrl: string
        beforeEach(() => {
          baseUrl = '/collections'
          url = `${baseUrl}?status=&status=`
          ;(Collection.findAll as jest.Mock).mockResolvedValueOnce([])
        })
        it('should not filter by status', () => {
          return server
            .get(buildURL(url))
            .set(createAuthHeaders('get', baseUrl))
            .expect(200)
            .then(() => {
              expect(Collection.findAll).toHaveBeenCalledWith(
                expect.objectContaining({ statuses: undefined })
              )
            })
        })
      })

      describe.each([
        ['status', 'published', 'Invalid status'],
        ['review_type', 'changes', 'Invalid review type'],
        ['assignee', 'garbage', 'Invalid assignee'],
        [
          'assignee',
          Array.from(
            { length: 21 },
            (_, i) => `0x${String(i).padStart(40, '0')}`
          ).join('&assignee='),
          'Too many assignees',
        ],
      ])('and the %s filter is not a valid one', (param, value, error) => {
        let baseUrl: string
        beforeEach(() => {
          baseUrl = '/collections'
          url = `${baseUrl}?${param}=${value}`
        })
        it('should respond with a 400', () => {
          return server
            .get(buildURL(url))
            .set(createAuthHeaders('get', baseUrl))
            .expect(400)
            .then((response: any) => {
              expect(response.body.error).toEqual(error)
              expect(Collection.findAll).not.toHaveBeenCalled()
            })
        })
      })

      describe('and sending pagination params plus filtering options', () => {
        let page: number,
          limit: number,
          baseUrl: string,
          totalCollectionsFromDb: number,
          q: string,
          assignee: string,
          status: string,
          type: string,
          sort: string,
          isPublished: string
        beforeEach(() => {
          ;(page = 1), (limit = 3)
          assignee = '0x1234567890123456789012345678901234567890'
          status = 'to_review'
          type = 'standard'
          sort = 'NAME_DESC'
          isPublished = 'true'
          q = 'collection name 1'
          totalCollectionsFromDb = 1
          baseUrl = '/collections'
          url = `${baseUrl}?limit=${limit}&page=${page}&assignee=${assignee}&status=${status}&type=${type}&sort=${sort}&is_published=${isPublished}&q=${q}`
          ;(Collection.findAll as jest.Mock).mockResolvedValueOnce([
            { ...dbCollection, collection_count: totalCollectionsFromDb },
          ])
        })
        it('should respond with pagination data and should have call the findAll method with the right params', () => {
          return server
            .get(buildURL(url))
            .set(createAuthHeaders('get', baseUrl))
            .expect(200)
            .then((response: any) => {
              expect(response.body).toEqual({
                data: {
                  total: totalCollectionsFromDb,
                  pages: totalCollectionsFromDb,
                  page,
                  limit,
                  results: [
                    {
                      ...resultingCollectionAttributes,
                      urn: `${tpUrnPrefix}:${dbCollection.contract_address}`,
                    },
                  ],
                },

                ok: true,
              })
              expect(Collection.findAll).toHaveBeenCalledWith({
                q,
                assignees: [assignee],
                statuses: [status],
                reviewType: undefined,
                type,
                sort,
                isPublished: true,
                offset: page - 1, // it's the offset
                limit,
                thirdPartyIds: [],
                remoteIds: [],
                approvedRemoteIds: [],
                reviewedRemoteIds: [],
                itemTags: undefined,
              })
            })
        })
      })

      describe('and sending pagination params plus filtering with array tag options', () => {
        let page: number,
          limit: number,
          baseUrl: string,
          totalCollectionsFromDb: number,
          q: string,
          assignee: string,
          status: string,
          type: string,
          sort: string,
          isPublished: string,
          itemTag: string,
          itemTag2: string
        beforeEach(() => {
          ;(page = 1), (limit = 3)
          assignee = '0x1234567890123456789012345678901234567890'
          status = 'to_review'
          type = 'standard'
          sort = 'NAME_DESC'
          isPublished = 'true'
          q = 'collection name 1'
          itemTag = 'TAG'
          itemTag2 = 'TAG2'
          totalCollectionsFromDb = 1
          baseUrl = '/collections'
          url = `${baseUrl}?limit=${limit}&page=${page}&assignee=${assignee}&status=${status}&type=${type}&sort=${sort}&is_published=${isPublished}&q=${q}&tag=${itemTag}&tag=${itemTag2}`
          ;(Collection.findAll as jest.Mock).mockResolvedValueOnce([
            { ...dbCollection, collection_count: totalCollectionsFromDb },
          ])
        })
        it('should respond with pagination data and should have call the findAll method with the right params', () => {
          return server
            .get(buildURL(url))
            .set(createAuthHeaders('get', baseUrl))
            .expect(200)
            .then((response: any) => {
              expect(response.body).toEqual({
                data: {
                  total: totalCollectionsFromDb,
                  pages: totalCollectionsFromDb,
                  page,
                  limit,
                  results: [
                    {
                      ...resultingCollectionAttributes,
                      urn: `${tpUrnPrefix}:${dbCollection.contract_address}`,
                    },
                  ],
                },
                ok: true,
              })
              expect(Collection.findAll).toHaveBeenCalledWith({
                q,
                assignees: [assignee],
                statuses: [status],
                reviewType: undefined,
                type,
                sort,
                isPublished: true,
                offset: page - 1, // it's the offset
                limit,
                thirdPartyIds: [],
                remoteIds: [],
                approvedRemoteIds: [],
                reviewedRemoteIds: [],
                itemTags: [itemTag.toLowerCase(), itemTag2.toLowerCase()],
              })
            })
        })
      })

      describe('and not sending any pagination params ', () => {
        beforeEach(() => {
          url = `/collections`
          ;(Collection.findAll as jest.Mock)
            .mockResolvedValueOnce([dbCollection])
            .mockResolvedValueOnce([])
        })
        it('should respond with all the collections with the URN and the legacy response', () => {
          return server
            .get(buildURL(url))
            .set(createAuthHeaders('get', url))
            .expect(200)
            .then((response: any) => {
              expect(response.body).toEqual({
                data: [
                  {
                    ...resultingCollectionAttributes,
                    urn: `${tpUrnPrefix}:${dbCollection.contract_address}`,
                  },
                ],
                ok: true,
              })
            })
        })
      })
    })
  })

  describe('when retrieving the collections of an address', () => {
    let statusCounts: CollectionStatusCounts

    beforeEach(() => {
      statusCounts = {
        [CollectionStatus.DRAFT]: 1,
        [CollectionStatus.UNDER_REVIEW]: 0,
        [CollectionStatus.PUBLISHED]: 0,
        [CollectionStatus.REJECTED]: 0,
        [CollectionStatus.DISABLED]: 0,
      }
      ;(collectionAPI.fetchCollectionsByAuthorizedUser as jest.Mock).mockReturnValueOnce(
        []
      )
      ;(collectionAPI.fetchCollections as jest.Mock).mockResolvedValueOnce([])
      ;(Collection.countByStatus as jest.Mock).mockResolvedValueOnce(
        statusCounts
      )
      url = `/${wallet.address}/collections`
    })

    describe('sending pagination params plus filtering options', () => {
      let page: number,
        limit: number,
        isPublished: string,
        totalCollectionsFromDb: number,
        sort: string

      beforeEach(() => {
        ;(page = 1),
          (limit = 3),
          (isPublished = 'true'),
          (totalCollectionsFromDb = 1),
          (sort = CollectionSort.NAME_ASC)
        ;(Collection.findAll as jest.Mock).mockReturnValueOnce([
          { ...dbCollection, collection_count: totalCollectionsFromDb },
        ])
        ;(Collection.findByThirdPartyIds as jest.Mock).mockReturnValueOnce([])
        ;(ThirdPartyService.getThirdParties as jest.Mock).mockReturnValueOnce(
          []
        )
      })

      it('should respond with pagination data and the status counts and should have call the findAll method with the right params', () => {
        return server
          .get(
            buildURL(
              `${url}?limit=${limit}&page=${page}&is_published=${isPublished}&sort=${sort}`
            )
          )
          .set(createAuthHeaders('get', url))
          .expect(200)
          .then((response: any) => {
            expect(response.body).toEqual({
              data: {
                total: totalCollectionsFromDb,
                pages: totalCollectionsFromDb,
                page,
                limit,
                results: [
                  {
                    ...resultingCollectionAttributes,
                    urn: `${tpUrnPrefix}:${dbCollection.contract_address}`,
                  },
                ],
                counts: statusCounts,
              },

              ok: true,
            })
            expect(Collection.findAll).toHaveBeenCalledWith({
              address: wallet.address,
              limit,
              offset: page - 1,
              sort,
              isPublished: true,
              thirdPartyIds: [],
              remoteIds: [],
              approvedRemoteIds: [],
              reviewedRemoteIds: [],
            })
          })
      })
    })

    describe('and the on-chain creator of a listed collection is not the stored owner', () => {
      beforeEach(() => {
        dbCollection.eth_address = '0x00000000000000000000000000000000000000bb'
        jest
          .spyOn(Collection, 'findAll')
          .mockResolvedValueOnce([
            { ...dbCollection, item_count: 0, collection_count: 1 },
          ])
        jest.spyOn(Collection, 'findByThirdPartyIds').mockResolvedValueOnce([])
        jest
          .spyOn(ThirdPartyService, 'getThirdParties')
          .mockResolvedValueOnce([])
        jest
          .spyOn(collectionAPI, 'fetchCollectionsByAuthorizedUser')
          .mockReset()
          .mockResolvedValueOnce([
            {
              ...collectionFragmentMock,
              id: dbCollection.contract_address!,
              creator: wallet.address,
            },
          ])
      })

      it('should respond with the on-chain creator as the owner without storing it', () => {
        return server
          .get(buildURL(url))
          .set(createAuthHeaders('get', url))
          .expect(200)
          .then((response: any) => {
            expect(response.body.data[0].eth_address).toEqual(wallet.address)
            expect(Collection.update).not.toHaveBeenCalled()
            expect(Item.update).not.toHaveBeenCalled()
          })
      })
    })

    describe('and not sending any pagination params ', () => {
      beforeEach(() => {
        ;(Collection.findAll as jest.Mock).mockReturnValueOnce([
          dbCollection,
          dbTPCollection,
        ])
        ;(Collection.findByThirdPartyIds as jest.Mock).mockReturnValueOnce([
          dbTPCollection,
        ])
        ;(ThirdPartyService.getThirdParties as jest.Mock).mockReturnValueOnce([
          { id: dbTPCollection.third_party_id },
        ])
        ;(ItemCuration.findLastByCollectionId as jest.Mock).mockReturnValueOnce(
          itemCurationMock
        )
        mockThirdPartyCollectionIsPublished(dbTPCollection.id, false)
      })

      it('should return the requested collections with the URN', () => {
        return server
          .get(buildURL(url))
          .set(createAuthHeaders('get', url))
          .expect(200)
          .then((response: any) => {
            expect(Collection.findAll).toHaveBeenCalledWith({
              address: wallet.address,
              limit: undefined,
              offset: undefined,
              sort: CollectionSort.CREATED_AT_DESC,
              thirdPartyIds: [dbTPCollection.third_party_id],
              remoteIds: [],
              approvedRemoteIds: [],
              reviewedRemoteIds: [],
            })
            expect(Collection.countByStatus).not.toHaveBeenCalled()
            expect(response.body).toEqual({
              data: [
                {
                  ...resultingCollectionAttributes,
                  urn: `${tpUrnPrefix}:${dbCollection.contract_address}`,
                },
                {
                  ...toResultCollection(dbTPCollection),
                  is_published: true,
                  urn: `${dbTPCollection.third_party_id}:${dbTPCollection.urn_suffix}`,
                  reviewed_at: itemCurationMock.updated_at.toISOString(),
                  created_at: itemCurationMock.created_at.toISOString(),
                  updated_at: itemCurationMock.updated_at.toISOString(),
                },
              ],
              ok: true,
            })
          })
      })
    })

    describe('and sending search query param', () => {
      let search: string

      beforeEach(() => {
        search = 'text'
        ;(Collection.findAll as jest.Mock).mockReturnValueOnce([
          { ...dbCollection, collection_count: 1 },
        ])
        ;(Collection.findByThirdPartyIds as jest.Mock).mockReturnValueOnce([])
        ;(ThirdPartyService.getThirdParties as jest.Mock).mockReturnValueOnce(
          []
        )
      })

      it('should search the collections and count their statuses with the same search', () => {
        return server
          .get(buildURL(`${url}?q=${search}&page=1&limit=8`))
          .set(createAuthHeaders('get', url))
          .expect(200)
          .then((response: any) => {
            expect(response.body).toEqual({
              data: {
                total: 1,
                pages: 1,
                page: 1,
                limit: 8,
                results: [
                  {
                    ...resultingCollectionAttributes,
                    urn: `${tpUrnPrefix}:${dbCollection.contract_address}`,
                  },
                ],
                counts: statusCounts,
              },
              ok: true,
            })
            const expectedParams = {
              address: wallet.address,
              limit: 8,
              offset: 0,
              sort: CollectionSort.CREATED_AT_DESC,
              thirdPartyIds: [],
              remoteIds: [],
              approvedRemoteIds: [],
              reviewedRemoteIds: [],
              q: 'text',
              isPublished: undefined,
            }
            expect(Collection.findAll).toHaveBeenCalledWith(expectedParams)
            expect(Collection.countByStatus).toHaveBeenCalledWith(
              expectedParams
            )
          })
      })
    })

    describe('and sending a contract address', () => {
      let contractAddress: string

      beforeEach(() => {
        contractAddress = '0x1D9FB685C257E74F869BA302E260C0B68F5EBB37'
        ;(Collection.findAll as jest.Mock).mockReturnValueOnce([
          { ...dbCollection, collection_count: 1 },
        ])
        ;(Collection.findByThirdPartyIds as jest.Mock).mockReturnValueOnce([])
        ;(ThirdPartyService.getThirdParties as jest.Mock).mockReturnValueOnce(
          []
        )
      })

      it("should look the address's collections up by that contract, keeping the pagination", () => {
        return server
          .get(
            buildURL(
              `${url}?contract_address=${contractAddress}&page=1&limit=1`
            )
          )
          .set(createAuthHeaders('get', url))
          .expect(200)
          .then((response: any) => {
            expect(response.body.data.results).toHaveLength(1)
            expect(Collection.findAll).toHaveBeenCalledWith(
              expect.objectContaining({
                address: wallet.address,
                contractAddress,
                limit: 1,
                offset: 0,
              })
            )
          })
      })
    })

    describe.each([
      ['more than once', 'contract_address=0xaa&contract_address=0xbb'],
      ['empty', 'contract_address='],
      ['as an object', 'contract_address[a]=b'],
      ['in a format that is not an address', 'contract_address=foo'],
    ])('and sending the contract address %s', (_, query) => {
      it('should respond with a 400 without looking the collections up', () => {
        return server
          .get(buildURL(`${url}?${query}`))
          .set(createAuthHeaders('get', url))
          .expect(400)
          .then((response: any) => {
            expect(response.body.error).toBe('Invalid contract address')
            expect(Collection.findAll).not.toHaveBeenCalled()
          })
      })
    })

    describe('and the user has approved, disabled and never approved remote collections', () => {
      let approvedRemoteCollection: CollectionFragment
      let reviewedRemoteCollection: CollectionFragment
      let neverApprovedRemoteCollection: CollectionFragment

      beforeEach(() => {
        approvedRemoteCollection = {
          ...collectionFragmentMock,
          id: 'approved-remote-id',
          isApproved: true,
          reviewedAt: '200',
          createdAt: '100',
        }
        reviewedRemoteCollection = {
          ...collectionFragmentMock,
          id: 'reviewed-remote-id',
          isApproved: false,
          reviewedAt: '200',
          createdAt: '100',
        }
        neverApprovedRemoteCollection = {
          ...collectionFragmentMock,
          id: 'never-approved-remote-id',
          isApproved: false,
          reviewedAt: '100',
          createdAt: '100',
        }
        ;(collectionAPI.fetchCollectionsByAuthorizedUser as jest.Mock)
          .mockReset()
          .mockResolvedValueOnce([
            approvedRemoteCollection,
            reviewedRemoteCollection,
            neverApprovedRemoteCollection,
          ])
        ;(Collection.findAll as jest.Mock).mockReturnValueOnce([
          { ...dbCollection, collection_count: 1 },
        ])
        ;(Collection.findByThirdPartyIds as jest.Mock).mockReturnValueOnce([])
        ;(ThirdPartyService.getThirdParties as jest.Mock).mockReturnValueOnce(
          []
        )
      })

      describe.each(Object.values(CollectionStatus))(
        'and filtering by the %s status',
        (status) => {
          it('should call the findAll method with the status and the remote ids split by on-chain state', () => {
            return server
              .get(buildURL(`${url}?status=${status}`))
              .set(createAuthHeaders('get', url))
              .expect(200)
              .then(() => {
                expect(Collection.findAll).toHaveBeenCalledWith({
                  address: wallet.address,
                  limit: undefined,
                  offset: undefined,
                  sort: CollectionSort.CREATED_AT_DESC,
                  thirdPartyIds: [],
                  collectionStatus: status,
                  remoteIds: [
                    approvedRemoteCollection.id,
                    reviewedRemoteCollection.id,
                    neverApprovedRemoteCollection.id,
                  ],
                  approvedRemoteIds: [approvedRemoteCollection.id],
                  reviewedRemoteIds: [reviewedRemoteCollection.id],
                  isPublished: undefined,
                })
              })
          })
        }
      )
    })

    describe('and sorting by last activity', () => {
      beforeEach(() => {
        ;(Collection.findAll as jest.Mock).mockReturnValueOnce([
          { ...dbCollection, collection_count: 1 },
        ])
        ;(Collection.findByThirdPartyIds as jest.Mock).mockReturnValueOnce([])
        ;(ThirdPartyService.getThirdParties as jest.Mock).mockReturnValueOnce(
          []
        )
      })

      it('should call the findAll method with the last activity sort', () => {
        return server
          .get(buildURL(`${url}?sort=${CollectionSort.LAST_ACTIVITY_DESC}`))
          .set(createAuthHeaders('get', url))
          .expect(200)
          .then(() => {
            expect(Collection.findAll).toHaveBeenCalledWith(
              expect.objectContaining({
                sort: CollectionSort.LAST_ACTIVITY_DESC,
              })
            )
          })
      })
    })

    describe('and filtering by an unknown status', () => {
      it('should respond with a 400 and the valid statuses', () => {
        return server
          .get(buildURL(`${url}?status=${CurationStatusFilter.TO_REVIEW}`))
          .set(createAuthHeaders('get', url))
          .expect(400)
          .then((response: any) => {
            expect(response.body).toEqual({
              ok: false,
              error: 'Invalid status',
              data: {
                status: CurationStatusFilter.TO_REVIEW,
                validStatuses: Object.values(CollectionStatus),
              },
            })
            expect(Collection.findAll).not.toHaveBeenCalled()
          })
      })
    })
  })

  describe('when retrieving a single collection', () => {
    beforeEach(() => {
      mockExistsMiddleware(Collection, dbCollection.id)
      ;(hasPublicAccess as jest.Mock).mockResolvedValueOnce(true)
      ;(canSeeCollection as jest.Mock).mockResolvedValue(true)
      ;(Collection.findByIds as jest.Mock).mockReturnValueOnce([dbCollection])
      ;(collectionAPI.fetchCollection as jest.Mock).mockReturnValueOnce(null)
      url = `/collections/${dbCollection.id}`
    })

    describe('and the caller is a public reader without a relationship to the collection', () => {
      beforeEach(() => {
        ;(canSeeCollection as jest.Mock).mockResolvedValue(false)
      })

      it('should keep the id but strip internal fields', () => {
        return server
          .get(buildURL(url))
          .set(createAuthHeaders('get', url))
          .expect(200)
          .then((response: any) => {
            expect(response.body.data).toHaveProperty('id')
            expect(response.body.data).not.toHaveProperty('salt')
            expect(response.body.data).not.toHaveProperty('forum_link')
            expect(response.body.data).not.toHaveProperty('forum_id')
            expect(response.body.data).not.toHaveProperty('lock')
            expect(response.body.data.urn).toBeDefined()
          })
      })
    })

    it('should return the requested collection with the URN', () => {
      return server
        .get(buildURL(url))
        .set(createAuthHeaders('get', url))
        .expect(200)
        .then((response: any) => {
          expect(response.body).toEqual({
            data: {
              ...resultingCollectionAttributes,
              urn: `${tpUrnPrefix}:${dbCollection.contract_address}`,
            },
            ok: true,
          })
          expect(Collection.findByIds).toHaveBeenCalledWith([dbCollection.id])
        })
    })
  })

  describe('when locking a collection', () => {
    let now: number
    let lock: Date

    beforeEach(() => {
      now = 1633022119407
      lock = new Date(now)
      mockAuthenticationSignatureValidationDate()
      jest.spyOn(Date, 'now').mockReturnValue(now)
      mockExistsMiddleware(Collection, dbCollection.id)
      mockCollectionAuthorizationMiddleware(dbCollection.id, wallet.address)
      ;(Collection.findByIds as jest.MockedFunction<
        typeof Collection.findOne
      >).mockResolvedValueOnce([dbCollection])
      url = `/collections/${dbCollection.id}/lock`
    })

    afterEach(() => {
      ;(Date.now as jest.Mock).mockRestore()
    })

    describe('when the lock update succeeds', () => {
      it('should update the lock with .now() on the supplied collection id for the owner', () => {
        return server
          .post(buildURL(url))
          .set(createAuthHeaders('post', url))
          .expect(200)
          .then((response: any) => {
            expect(response.body).toEqual({
              data: lock.toISOString(),
              ok: true,
            })
            expect(Collection.update).toHaveBeenCalledWith(
              { lock },
              { id: dbCollection.id, eth_address: wallet.address }
            )
          })
      })
    })

    describe('when the lock update fails', () => {
      const errorMessage = 'Error message'

      beforeEach(() => {
        ;(Collection.update as jest.Mock).mockRejectedValueOnce(
          new Error(errorMessage)
        )
        ;(Collection.count as jest.MockedFunction<
          typeof Collection.count
        >).mockResolvedValueOnce(1)
        ;(Collection.findByIds as jest.MockedFunction<
          typeof Collection.findOne
        >).mockResolvedValueOnce([dbCollection])
      })

      it('should fail with an error if the update throws', () => {
        return server
          .post(buildURL(url))
          .set(createAuthHeaders('post', url))
          .expect(500)
          .then((response: any) => {
            expect(response.body).toEqual({
              ok: false,
              data: {
                id: dbCollection.id,
                eth_address: wallet.address,
                error: errorMessage,
              },
              error: "The collection couldn't be updated",
            })
          })
      })
    })
  })

  describe('when syncing the owner of a collection from chain', () => {
    const newOwner = '0x00000000000000000000000000000000000000aa'

    beforeEach(() => {
      url = `/collections/${dbCollection.id}/owner/sync`
    })

    describe('and the caller neither owns nor manages the collection', () => {
      beforeEach(() => {
        mockExistsMiddleware(Collection, dbCollection.id)
        mockCollectionAuthorizationMiddleware(
          dbCollection.id,
          wallet.address,
          false,
          false
        )
      })

      it('should respond with a 401', () => {
        return server
          .post(buildURL(url))
          .set(createAuthHeaders('post', url))
          .expect(401)
      })
    })

    describe('and the collection is a TP collection', () => {
      beforeEach(() => {
        url = `/collections/${dbTPCollection.id}/owner/sync`
        mockExistsMiddleware(Collection, dbTPCollection.id)
        mockCollectionAuthorizationMiddleware(
          dbTPCollection.id,
          wallet.address,
          true
        )
        ;(Collection.findByIds as jest.Mock).mockResolvedValueOnce([
          dbTPCollection,
        ])
      })

      it('should respond with a 400', () => {
        return server
          .post(buildURL(url))
          .set(createAuthHeaders('post', url))
          .expect(400)
          .then((response: any) => {
            expect(response.body).toEqual({
              ok: false,
              data: { id: dbTPCollection.id },
              error: 'Third party collections have no on-chain owner',
            })
          })
      })
    })

    describe('and the caller is the stored owner', () => {
      beforeEach(() => {
        mockExistsMiddleware(Collection, dbCollection.id)
        mockCollectionAuthorizationMiddleware(dbCollection.id, wallet.address)
        ;(Collection.findByIds as jest.Mock).mockResolvedValueOnce([
          dbCollection,
        ])
      })

      describe('and the collection was transferred on-chain', () => {
        beforeEach(() => {
          ;(collectionAPI.fetchCollection as jest.Mock).mockResolvedValueOnce({
            ...collectionFragmentMock,
            creator: newOwner,
          })
        })

        it('should store the new owner on the collection and its items and respond with it', () => {
          return server
            .post(buildURL(url))
            .set(createAuthHeaders('post', url))
            .expect(200)
            .then((response: any) => {
              expect(response.body).toEqual({
                ok: true,
                data: expect.objectContaining({
                  id: dbCollection.id,
                  eth_address: newOwner,
                }),
              })
              expect(Item.update).toHaveBeenCalledWith(
                { eth_address: newOwner },
                { collection_id: dbCollection.id }
              )
              expect(Collection.update).toHaveBeenCalledWith(
                { eth_address: newOwner },
                { id: dbCollection.id }
              )
            })
        })
      })

      describe('and the subgraph has not indexed the transfer yet', () => {
        beforeEach(() => {
          ;(collectionAPI.fetchCollection as jest.Mock).mockResolvedValueOnce(
            collectionFragmentMock
          )
        })

        it('should respond with the current owner without touching the database', () => {
          return server
            .post(buildURL(url))
            .set(createAuthHeaders('post', url))
            .expect(200)
            .then((response: any) => {
              expect(response.body.data).toEqual(
                expect.objectContaining({
                  eth_address: dbCollection.eth_address,
                })
              )
              expect(Collection.update).not.toHaveBeenCalled()
            })
        })
      })

      describe('and storing the new owner fails', () => {
        beforeEach(() => {
          ;(collectionAPI.fetchCollection as jest.Mock).mockResolvedValueOnce({
            ...collectionFragmentMock,
            creator: newOwner,
          })
          ;(Item.update as jest.Mock).mockRejectedValueOnce(
            new Error('timeout')
          )
          jest.spyOn(console, 'error').mockImplementation(() => undefined)
        })

        it('should respond with a 500 without the database error', () => {
          return server
            .post(buildURL(url))
            .set(createAuthHeaders('post', url))
            .expect(500)
            .then((response: any) => {
              expect(response.body).toEqual({
                ok: false,
                data: { id: dbCollection.id },
                error: "The collection owner couldn't be synced",
              })
            })
        })
      })
    })
  })

  describe('when deleting a collection', () => {
    describe('and the collection is a TP collection', () => {
      beforeEach(() => {
        url = `/collections/${dbTPCollection.id}`
        mockExistsMiddleware(Collection, dbTPCollection.id)
      })

      describe('and the user is not a manager of the TP collection', () => {
        beforeEach(() => {
          mockCollectionAuthorizationMiddleware(
            dbTPCollection.id,
            wallet.address,
            true,
            false
          )
        })

        it('should respond with a 401 and a message signaling that the user is not authorized', () => {
          return server
            .delete(buildURL(url))
            .set(createAuthHeaders('delete', url))
            .expect(401)
            .then((response: any) => {
              expect(response.body).toEqual({
                ok: false,
                data: {
                  ethAddress: wallet.address,
                  tableName: Collection.tableName,
                },
                error: `Unauthorized user ${wallet.address} for collections ${dbTPCollection.id}`,
              })
            })
        })
      })

      describe('and the user is a manager of the TP collection', () => {
        beforeEach(() => {
          mockCollectionAuthorizationMiddleware(
            dbTPCollection.id,
            wallet.address,
            true
          )
          ;(Collection.findByIds as jest.MockedFunction<
            typeof Collection.findOne
          >).mockResolvedValueOnce([dbTPCollection])
        })

        describe('and it has third party items already published', () => {
          beforeEach(() => {
            mockThirdPartyCollectionIsPublished(dbTPCollection.id, true)
          })

          it('should respond with a 409 and a message signaling that the collection has already published items', () => {
            return server
              .delete(buildURL(url))
              .set(createAuthHeaders('delete', url))
              .expect(409)
              .then((response: any) => {
                expect(response.body).toEqual({
                  error:
                    "The third party collection already has published items. It can't be deleted.",
                  data: {
                    id: dbTPCollection.id,
                  },
                  ok: false,
                })
              })
          })
        })

        describe('and it is locked', () => {
          beforeEach(() => {
            const lockDate = new Date()
            mockAuthenticationSignatureValidationDate()
            dbTPCollection.lock = lockDate
            mockThirdPartyCollectionIsPublished(dbTPCollection.id, false)
            jest.spyOn(Date, 'now').mockReturnValueOnce(lockDate.getTime())
          })

          beforeEach(() => {
            ;(Date.now as jest.Mock).mockRestore()
          })

          it('should respond with a 423 and a message signaling that the collection is locked', () => {
            return server
              .delete(buildURL(url))
              .set(createAuthHeaders('delete', url))
              .expect(423)
              .then((response: any) => {
                expect(response.body).toEqual({
                  error: "The collection is locked. It can't be deleted.",
                  data: {
                    id: dbTPCollection.id,
                  },
                  ok: false,
                })
              })
          })
        })

        describe('and its neither locked nor some of its items published', () => {
          beforeEach(() => {
            const lockDate = new Date()
            mockAuthenticationSignatureValidationDate()
            dbTPCollection.lock = lockDate
            mockThirdPartyCollectionIsPublished(dbTPCollection.id, false)
            jest
              .spyOn(Date, 'now')
              .mockReturnValue(lockDate.getTime() + 1000 * 60 * 60 * 24)
          })

          afterEach(() => {
            ;(Date.now as jest.Mock).mockRestore()
          })

          it('should respond with a 200 and deleted the collection and the items of the collection', () => {
            return server
              .delete(buildURL(url))
              .set(createAuthHeaders('delete', url))
              .expect(200)
              .then((response: any) => {
                expect(response.body).toEqual({
                  data: true,
                  ok: true,
                })

                expect(Collection.delete).toHaveBeenCalledWith({
                  id: dbTPCollection.id,
                })
                expect(Item.delete).toHaveBeenCalledWith({
                  collection_id: dbTPCollection.id,
                })
              })
          })
        })
      })
    })

    describe('and the collection is a DCL collection', () => {
      beforeEach(() => {
        url = `/collections/${dbCollection.id}`
        mockExistsMiddleware(Collection, dbCollection.id)
        mockCollectionAuthorizationMiddleware(dbCollection.id, wallet.address)
        ;(Collection.findByIds as jest.MockedFunction<
          typeof Collection.findOne
        >).mockResolvedValueOnce([dbCollection])
      })

      describe('and it is already published', () => {
        beforeEach(() => {
          ;(collectionAPI.fetchCollection as jest.MockedFunction<
            typeof collectionAPI.fetchCollection
          >).mockResolvedValue(collectionFragmentMock)
        })

        it('should respond with a 409 and a message signaling that the collection is already published', () => {
          return server
            .delete(buildURL(url))
            .set(createAuthHeaders('delete', url))
            .expect(409)
            .then((response: any) => {
              expect(response.body).toEqual({
                error: "The collection is published. It can't be deleted.",
                data: {
                  id: dbCollection.id,
                },
                ok: false,
              })
            })
        })
      })

      describe('and it is not published but locked', () => {
        beforeEach(() => {
          const lockDate = new Date()
          mockAuthenticationSignatureValidationDate()
          dbCollection.lock = lockDate
          mockIsCollectionPublished(dbCollection.id, false)
          jest.spyOn(Date, 'now').mockReturnValueOnce(lockDate.getTime())
        })

        afterEach(() => {
          ;(Date.now as jest.Mock).mockRestore()
        })

        it('should respond with a 423 and a message signaling that the collection is locked', () => {
          return server
            .delete(buildURL(url))
            .set(createAuthHeaders('delete', url))
            .expect(423)
            .then((response: any) => {
              expect(response.body).toEqual({
                error: "The collection is locked. It can't be deleted.",
                data: {
                  id: dbCollection.id,
                },
                ok: false,
              })
            })
        })
      })

      describe('and its neither locked nor published', () => {
        beforeEach(() => {
          const lockDate = new Date()
          mockAuthenticationSignatureValidationDate()
          dbCollection.lock = lockDate
          mockIsCollectionPublished(dbCollection.id, false)
          jest
            .spyOn(Date, 'now')
            .mockReturnValue(lockDate.getTime() + 1000 * 60 * 60 * 24)
        })

        afterEach(() => {
          ;(Date.now as jest.Mock).mockRestore()
        })

        it('should respond with a 200 and deleted the collection and the items of the collection', () => {
          return server
            .delete(buildURL(url))
            .set(createAuthHeaders('delete', url))
            .expect(200)
            .then((response: any) => {
              expect(response.body).toEqual({
                data: true,
                ok: true,
              })

              expect(Collection.delete).toHaveBeenCalledWith({
                id: dbCollection.id,
              })
              expect(Item.delete).toHaveBeenCalledWith({
                collection_id: dbCollection.id,
              })
            })
        })
      })
    })
  })

  describe('when publishing a collection', () => {
    describe('and the caller is not authorized to manage the collection', () => {
      describe('and the collection is a TP collection', () => {
        beforeEach(() => {
          url = `/collections/${dbTPCollection.id}/publish`
          mockExistsMiddleware(Collection, dbTPCollection.id)
          mockCollectionAuthorizationMiddleware(
            dbTPCollection.id,
            wallet.address,
            true,
            false
          )
        })

        it('should respond with a 401 and not create any publication records', () => {
          return server
            .post(buildURL(url))
            .set(createAuthHeaders('post', url))
            .send({
              itemIds: [dbTPItemMock.id],
              cheque: { signature: 'signature', qty: 1, salt: '0xsalt' },
            })
            .expect(401)
            .then(() => {
              expect(SlotUsageCheque.create).not.toHaveBeenCalled()
              expect(ItemCuration.create).not.toHaveBeenCalled()
              expect(CollectionCuration.create).not.toHaveBeenCalled()
            })
        })

        describe('and the caller is a committee member', () => {
          beforeEach(() => {
            ;(isCommitteeMember as jest.Mock).mockResolvedValue(true)
          })

          it('should respond with a 401 and not create any publication records', () => {
            return server
              .post(buildURL(url))
              .set(createAuthHeaders('post', url))
              .send({
                itemIds: [dbTPItemMock.id],
                cheque: { signature: 'signature', qty: 1, salt: '0xsalt' },
              })
              .expect(401)
              .then(() => {
                expect(SlotUsageCheque.create).not.toHaveBeenCalled()
                expect(ItemCuration.create).not.toHaveBeenCalled()
                expect(CollectionCuration.create).not.toHaveBeenCalled()
              })
          })
        })
      })

      describe('and the collection is a Standard collection', () => {
        beforeEach(() => {
          url = `/collections/${dbCollection.id}/publish`
          mockExistsMiddleware(Collection, dbCollection.id)
          mockCollectionAuthorizationMiddleware(
            dbCollection.id,
            wallet.address,
            false,
            false
          )
        })

        it('should respond with a 401 and not update any items', () => {
          return server
            .post(buildURL(url))
            .set(createAuthHeaders('post', url))
            .send({
              itemIds: [],
              cheque: { signature: 'signature', qty: 1, salt: '0xsalt' },
            })
            .expect(401)
            .then(() => {
              expect(Item.update).not.toHaveBeenCalled()
            })
        })

        describe('and the caller is a committee member', () => {
          let unsyncedItem: ItemAttributes

          beforeEach(() => {
            unsyncedItem = { ...dbItemMock, blockchain_item_id: null }
            ;(Collection.findOne as jest.Mock)
              .mockReset()
              .mockResolvedValueOnce({
                ...dbCollection,
                eth_address: '0x1111111111111111111111111111111111111111',
              })
            ;(isCommitteeMember as jest.Mock).mockResolvedValueOnce(true)
            ;(Collection.findByIds as jest.Mock)
              .mockResolvedValueOnce([dbCollection])
              .mockResolvedValueOnce([{ ...dbCollection, item_count: 1 }])
            ;(Item.findOrderedByCollectionId as jest.Mock).mockResolvedValueOnce(
              [unsyncedItem]
            )
            ;(collectionAPI.fetchCollection as jest.Mock).mockResolvedValueOnce(
              collectionFragmentMock
            )
            ;(collectionAPI.fetchItemsByContractAddress as jest.MockedFunction<
              typeof collectionAPI.fetchItemsByContractAddress
            >).mockResolvedValueOnce([itemFragmentMock])
            ;(peerAPI.fetchItems as jest.MockedFunction<
              typeof peerAPI.fetchItems
            >).mockResolvedValueOnce([])
          })

          it('should respond with a 200 and store the blockchain item id of the items missing it', () => {
            return server
              .post(buildURL(url))
              .set(createAuthHeaders('post', url))
              .expect(200)
              .then(() => {
                expect(Item.update).toHaveBeenCalledWith(
                  { blockchain_item_id: itemFragmentMock.blockchainId },
                  { id: unsyncedItem.id }
                )
              })
          })

          it('should notify the curators about the new collection, crediting its owner', () => {
            ;(Collection.findByIds as jest.Mock).mockReset().mockResolvedValue([
              {
                ...dbCollection,
                eth_address: '0x1111111111111111111111111111111111111111',
              },
            ])
            return server
              .post(buildURL(url))
              .set(createAuthHeaders('post', url))
              .expect(200)
              .then(() => {
                expect(
                  curationNotifications.collectionPublished
                ).toHaveBeenCalledWith(
                  dbCollection.id,
                  1,
                  '0x1111111111111111111111111111111111111111'
                )
              })
          })

          it('should request the automated review of the published collection and its items', () => {
            return server
              .post(buildURL(url))
              .set(createAuthHeaders('post', url))
              .expect(200)
              .then(() => {
                expect(
                  AutoCurationService.prototype.onStandardCollectionPublished
                ).toHaveBeenCalledWith(
                  expect.objectContaining({ id: dbCollection.id }),
                  wallet.address
                )
              })
          })

          describe('and the collection was reviewed before', () => {
            beforeEach(() => {
              ;(CollectionCuration.query as jest.Mock).mockResolvedValueOnce([
                { id: 'curationId' },
              ])
            })

            it('should not notify the curators nor request the automated review', () => {
              return server
                .post(buildURL(url))
                .set(createAuthHeaders('post', url))
                .expect(200)
                .then(() => {
                  expect(
                    curationNotifications.collectionPublished
                  ).not.toHaveBeenCalled()
                  expect(
                    AutoCurationService.prototype.onStandardCollectionPublished
                  ).not.toHaveBeenCalled()
                })
            })
          })
        })

        describe('and the items already have their blockchain ids', () => {
          beforeEach(() => {
            ;(Collection.findOne as jest.Mock)
              .mockReset()
              .mockResolvedValueOnce({ ...dbCollection })
            ;(isCommitteeMember as jest.Mock).mockResolvedValueOnce(true)
            ;(Collection.findByIds as jest.Mock)
              .mockResolvedValueOnce([dbCollection])
              .mockResolvedValueOnce([{ ...dbCollection, item_count: 1 }])
            ;(Item.findOrderedByCollectionId as jest.Mock).mockResolvedValueOnce(
              [{ ...dbItemMock, blockchain_item_id: '0' }]
            )
            ;(collectionAPI.fetchCollection as jest.Mock).mockResolvedValueOnce(
              collectionFragmentMock
            )
            ;(peerAPI.fetchItems as jest.MockedFunction<
              typeof peerAPI.fetchItems
            >).mockResolvedValueOnce([])
          })

          it('should respond with a 200 and not notify the curators nor request the automated review again', () => {
            return server
              .post(buildURL(url))
              .set(createAuthHeaders('post', url))
              .expect(200)
              .then(() => {
                expect(
                  curationNotifications.collectionPublished
                ).not.toHaveBeenCalled()
                expect(
                  AutoCurationService.prototype.onStandardCollectionPublished
                ).not.toHaveBeenCalled()
              })
          })
        })
      })
    })

    describe('and the collection is a TP collection', () => {
      beforeEach(() => {
        url = `/collections/${dbTPCollection.id}/publish`
        mockExistsMiddleware(Collection, dbTPCollection.id)
        ;(Collection.findOne as jest.Mock).mockResolvedValue(dbTPCollection)
        ThirdPartyServiceMock.isManager.mockResolvedValue(true)
      })

      describe('when sending an empty item ids array', () => {
        beforeEach(() => {
          ;(Item.findByIds as jest.Mock).mockResolvedValueOnce([])
          ;(Collection.findByIds as jest.Mock).mockResolvedValueOnce([
            dbTPCollection,
          ])
        })

        it('should respond with a 400 and a message signaling the item ids should not be empty', () => {
          return server
            .post(buildURL(url))
            .set(createAuthHeaders('post', url))
            .send({
              itemIds: [],
              cheque: {
                signature: 'signature',
                qty: 1,
                salt: '0xsalt',
              },
            })
            .expect(400)
            .then((response: any) => {
              expect(response.body).toEqual({
                ok: false,
                data: { id: dbTPCollection.id },
                error: 'Tried to publish no TP items',
              })
            })
        })
      })

      describe('when sending more items than the available slots in the tp registry', () => {
        let items: ItemAttributes[]
        let availableSlots: number

        beforeEach(() => {
          ;(Collection.findByIds as jest.Mock).mockResolvedValueOnce([
            dbTPCollection,
          ])
          items = [
            { ...dbTPItemMock, id: 'c241ef7c-4466-41b0-bf94-be1b8c331fdb' },
            { ...dbTPItemMock, id: 'anotherId' },
            { ...dbTPItemMock, id: 'yetAnotherId' },
          ]
          ;(Item.findByIds as jest.Mock).mockResolvedValueOnce(items)
          availableSlots = 2
          ThirdPartyServiceMock.getThirdPartyAvailableSlots.mockResolvedValueOnce(
            availableSlots
          )
        })

        it('should respond with a 400 and a message signaling the amount of items to publish exceeds the available slots', () => {
          return server
            .post(buildURL(url))
            .set(createAuthHeaders('post', url))
            .send({
              itemIds: items.map((item) => item.id),
              cheque: {
                signature: 'signature',
                qty: 1,
                salt: '0xsalt',
              },
            })
            .expect(409)
            .then((response: any) => {
              expect(response.body).toEqual({
                ok: false,
                data: { id: dbTPCollection.id },
                error:
                  'The amount of items to publish exceeds the available slots.',
              })
            })
        })
      })

      describe('when sending cheque with an amount of slots different than the amount items published', () => {
        let items: ItemAttributes[]

        beforeEach(() => {
          ;(Collection.findByIds as jest.Mock).mockResolvedValueOnce([
            dbTPCollection,
          ])
          items = [
            { ...dbTPItemMock, id: 'c241ef7c-4466-41b0-bf94-be1b8c331fdb' },
            { ...dbTPItemMock, id: 'anotherId' },
          ]
          ;(Item.findByIds as jest.Mock).mockResolvedValueOnce(items)
        })

        it('should respond with a 400 and a message signaling the item ids should not be empty', () => {
          return server
            .post(buildURL(url))
            .set(createAuthHeaders('post', url))
            .send({
              itemIds: items.map((item) => item.id),
              cheque: {
                signature: 'signature',
                qty: 1,
                salt: '0xsalt',
              },
            })
            .expect(400)
            .then((response: any) => {
              expect(response.body).toEqual({
                ok: false,
                data: { id: dbTPCollection.id },
                error:
                  'The check quantity is different from the amount of published items',
              })
            })
        })
      })

      describe('when sending an invalid signature', () => {
        beforeEach(() => {
          ;(Collection.findByIds as jest.Mock).mockResolvedValueOnce([
            dbTPCollection,
          ])
          ;(Item.findByIds as jest.Mock).mockResolvedValueOnce([dbTPItemMock])
        })

        it('should respond with a 400 and a message signaling an address missmatch in the signature and sender', () => {
          return server
            .post(buildURL(url))
            .set(createAuthHeaders('post', url))
            .send({
              itemIds: [dbTPItemMock.id],
              cheque: {
                signature:
                  '0x692d14c3d04572ef9b8fe6694ea1d796159b8b2839d9ce0553042d45dcf17da475a750823f3a552f349f6b82802f37506a022c8ea3791c6d2966223134011a5c1b',
                qty: 1, // this is the field that is wrong
                salt:
                  '0x866023072516cda998ccd2b696fbbed3912fa5ecea8b474af6e40dadc5352ce4',
              },
            })
            .expect(400)
            .then((response: any) => {
              expect(response.body).toEqual({
                ok: false,
                data: { id: dbTPCollection.id },
                error:
                  'Tried to publish TP items with an invalid signed message or signature. Error: Address missmatch',
              })
            })
        })
      })

      describe('when the items do not share the same collection id', () => {
        let items: ThirdPartyItemAttributes[]
        let itemIds: string[]

        beforeEach(() => {
          ;(Collection.findByIds as jest.Mock).mockResolvedValueOnce([
            dbTPCollection,
          ])
          items = [
            { ...dbTPItemMock, id: uuid(), collection_id: '1' },
            { ...dbTPItemMock, id: uuid(), collection_id: '1' },
            { ...dbTPItemMock, id: uuid(), collection_id: '2' },
            { ...dbTPItemMock, id: uuid(), collection_id: '3' },
            { ...dbTPItemMock, id: uuid(), collection_id: '1' },
          ]
          itemIds = items.map((item) => item.id)
          ;(Item.findByIds as jest.Mock).mockResolvedValueOnce(items)
          jest
            .spyOn(ethers.utils, 'verifyTypedData')
            .mockReturnValue(wallet.address)
        })
        afterEach(() => {
          jest.restoreAllMocks() // to reset the verifyTypedData mock from above
        })

        it('should respond with a 400 and a message signaling that all item collections should be the same', () => {
          return server
            .post(buildURL(url))
            .set(createAuthHeaders('post', url))
            .send({
              itemIds,
              cheque: {
                signature: 'signature',
                qty: items.length,
                salt: '0xsalt',
              },
            })
            .expect(400)
            .then((response: any) => {
              expect(response.body).toEqual({
                ok: false,
                data: { id: dbTPCollection.id },
                error:
                  'Cannot publish items that belong to different collections',
              })
            })
        })
      })

      describe('when the collection already has a pending ItemCuration', () => {
        beforeEach(() => {
          ;(Collection.findByIds as jest.Mock).mockResolvedValueOnce([
            dbTPCollection,
          ])
          ;(Item.findByIds as jest.Mock).mockResolvedValueOnce([
            { ...dbItemMock, collection_id: dbTPCollection.id },
          ])
          ;(ItemCuration.findLastCreatedByCollectionIdAndStatus as jest.Mock).mockResolvedValueOnce(
            itemCurationMock
          )
          jest
            .spyOn(ethers.utils, 'verifyTypedData')
            .mockReturnValue(wallet.address)
        })
        afterEach(() => {
          jest.restoreAllMocks() // to reset the verifyTypedData mock from above
        })

        it('should respond with a 409 and a message signaling that you cannot publish items twice', () => {
          return server
            .post(buildURL(url))
            .set(createAuthHeaders('post', url))
            .send({
              itemIds: [dbItemMock.id],
              cheque: {
                signature: 'signature',
                qty: 1,
                salt: '0xsalt',
              },
            })
            .expect(409)
            .then((response: any) => {
              expect(response.body).toEqual({
                ok: false,
                data: { id: dbTPCollection.id },
                error:
                  "The third party collection already has published items. It can't be updated.",
              })
            })
        })
      })

      describe('and interacting with the database fails', () => {
        let dbItems: ItemAttributes[]
        let dbItemIds: string[]
        let createdItemCurationIds: string[]
        let slotUsageCheque: SlotUsageChequeAttributes

        beforeEach(() => {
          ;(Collection.findByIds as jest.Mock).mockResolvedValueOnce([
            dbTPCollection,
          ])
          dbItems = [
            { ...dbItemMock, id: uuid(), collection_id: dbTPCollection.id },
            { ...dbItemMock, id: uuid(), collection_id: dbTPCollection.id },
          ]
          dbItemIds = dbItems.map((item) => item.id)
          slotUsageCheque = { id: uuid() } as SlotUsageChequeAttributes
          createdItemCurationIds = []
          ;(Item.findByIds as jest.Mock).mockResolvedValueOnce(dbItems)
          ;(ItemCuration.findLastCreatedByCollectionIdAndStatus as jest.Mock).mockResolvedValueOnce(
            undefined
          )
          ;(ItemCuration.create as jest.Mock).mockImplementationOnce(
            (attributes) => {
              createdItemCurationIds.push(attributes.id)
              return Promise.resolve(attributes)
            }
          )
          ;(ItemCuration.create as jest.Mock).mockImplementationOnce(
            (attributes) => {
              createdItemCurationIds.push(attributes.id)
              return Promise.reject(new Error('Database error'))
            }
          )
          ;(ItemCuration.deleteByIds as jest.Mock).mockResolvedValueOnce([])

          jest
            .spyOn(SlotUsageCheque, 'create')
            .mockResolvedValueOnce(slotUsageCheque)
          jest.spyOn(SlotUsageCheque, 'delete').mockResolvedValueOnce('')

          jest
            .spyOn(ethers.utils, 'verifyTypedData')
            .mockReturnValue(wallet.address)
        })

        afterEach(() => {
          jest.restoreAllMocks() // to reset the verifyTypedData mock from above
        })

        it('should respond with a 400 and a message signaling that the database errored out', () => {
          return server
            .post(buildURL(url))
            .set(createAuthHeaders('post', url))
            .send({
              itemIds: dbItemIds,
              cheque: {
                signature: 'signature',
                qty: dbItemIds.length,
                salt: '0xsalt',
              },
            })
            .expect(400)
            .then((response: any) => {
              expect(response.body).toEqual({
                ok: false,
                data: { id: dbTPCollection.id },
                error: 'An error occurred trying to publish: Database error',
              })
            })
        })

        it('should rollback the created data', () => {
          return server
            .post(buildURL(url))
            .set(createAuthHeaders('post', url))
            .send({
              itemIds: dbItemIds,
              cheque: {
                signature: 'signature',
                qty: dbItemIds.length,
                salt: '0xsalt',
              },
            })
            .expect(400)
            .then(() => {
              expect(SlotUsageCheque.delete).toHaveBeenCalledWith({
                id: slotUsageCheque.id,
              })
              expect(ItemCuration.deleteByIds).toHaveBeenCalledWith(
                createdItemCurationIds
              )
            })
        })
      })

      describe('when the supplied data and signature are correct', () => {
        let items: ThirdPartyItemAttributes[]
        let itemIds: string[]
        let forumId: number
        let forumLink: string
        let authHeaders: Record<string, string>
        let mockedWallet: ethers.Wallet
        let cheque: Cheque
        let availableSlots: number

        beforeEach(async () => {
          mockedWallet = new ethers.Wallet(fakePrivateKey)
          cheque = await generateCheque(
            dbTPCollection.third_party_id,
            3,
            mockedWallet
          )
          authHeaders = createAuthHeaders(
            'post',
            url,
            await createIdentity(mockedWallet, mockedWallet, 1)
          )
          items = [
            { ...dbTPItemMock, id: uuid(), local_content_hash: 'hash1' },
            { ...dbTPItemMock, id: uuid(), local_content_hash: 'hash2' },
            { ...dbTPItemMock, id: uuid(), local_content_hash: 'hash3' },
          ]
          itemIds = items.map((item) => item.id)
          forumId = 1234
          forumLink = 'https://forum.com/some/forum/link'
          ;(Item.findByIds as jest.Mock).mockResolvedValueOnce(items)
          ;(ItemCuration.findLastByCollectionId as jest.Mock).mockResolvedValueOnce(
            undefined
          )
          ;(ItemCuration.create as jest.Mock).mockResolvedValue(
            itemCurationMock
          )
          ;(createPost as jest.Mock).mockResolvedValueOnce({
            id: forumId,
            link: forumLink,
          })
          ;(SlotUsageCheque.create as jest.Mock).mockResolvedValueOnce({})
          jest
            .spyOn(Bridge, 'consolidateTPItems')
            .mockResolvedValueOnce(items as any)
          availableSlots = 3
          ThirdPartyServiceMock.getThirdPartyAvailableSlots.mockResolvedValueOnce(
            availableSlots
          )
        })

        describe('and the item collection does not have a virtual curation', () => {
          beforeEach(() => {
            ;(Collection.findByIds as jest.Mock).mockResolvedValueOnce([
              dbTPCollection,
            ])
          })

          it('should create a SlotUsageCheque record with the request data', () => {
            return server
              .post(buildURL(url))
              .set(authHeaders)
              .send({
                itemIds,
                cheque,
              })
              .expect(200)
              .then(() => {
                expect(SlotUsageCheque.create).toHaveBeenCalledWith({
                  id: expect.any(String),
                  signature: cheque.signature,
                  collection_id: dbTPCollection.id,
                  third_party_id: dbTPCollection.third_party_id,
                  created_at: expect.any(Date),
                  updated_at: expect.any(Date),
                  qty: cheque.qty,
                  salt: cheque.salt,
                })
              })
          })

          it('should notify the curators about the published items', () => {
            return server
              .post(buildURL(url))
              .set(authHeaders)
              .send({
                itemIds,
                cheque,
              })
              .expect(200)
              .then(() => {
                expect(
                  curationNotifications.collectionPublished
                ).toHaveBeenCalledWith(
                  dbTPCollection.id,
                  items.length,
                  mockedWallet.address.toLowerCase()
                )
                expect(
                  AutoCurationService.prototype.onStandardCollectionPublished
                ).not.toHaveBeenCalled()
              })
          })

          it('should create a pending ItemCuration for each item id supplied', () => {
            return server
              .post(buildURL(url))
              .set(authHeaders)
              .send({
                itemIds,
                cheque,
              })
              .expect(200)
              .then(() => {
                const itemCurationCalls = items.map((item) => [
                  {
                    id: expect.any(String),
                    item_id: item.id,
                    status: CurationStatus.PENDING,
                    created_at: expect.any(Date),
                    updated_at: expect.any(Date),
                    content_hash: item.local_content_hash,
                    is_mapping_complete: false,
                  },
                ])
                expect((ItemCuration.create as jest.Mock).mock.calls).toEqual(
                  itemCurationCalls
                )
              })
          })

          it('should create the virtual collection curation', () => {
            return server
              .post(buildURL(url))
              .set(authHeaders)
              .send({
                itemIds,
                cheque,
              })
              .expect(200)
              .then(() => {
                expect(CollectionCuration.create).toHaveBeenCalledWith({
                  id: expect.any(String),
                  collection_id: dbTPCollection.id,
                  status: CurationStatus.PENDING,
                  created_at: expect.any(Date),
                  updated_at: expect.any(Date),
                  assignee: null,
                  reviewed_by: null,
                  rejection_reasons: null,
                  rejection_message: null,
                })
              })
          })
        })

        describe('and the item collection already has a virtual curation', () => {
          let collectionCuration: CollectionCurationAttributes

          beforeEach(() => {
            ;(Collection.findByIds as jest.Mock).mockResolvedValueOnce([
              dbTPCollection,
            ])
            collectionCuration = { id: uuid() } as CollectionCurationAttributes
            ;(CollectionCuration.findOne as jest.Mock).mockResolvedValueOnce(
              collectionCuration
            )
            ;(CollectionCuration.update as jest.Mock).mockResolvedValueOnce({})
          })

          it('should update the virtual collection curation updated at column', () => {
            return server
              .post(buildURL(url))
              .set(authHeaders)
              .send({
                itemIds,
                cheque,
              })
              .expect(200)
              .then(() => {
                expect(CollectionCuration.update).toHaveBeenCalledWith(
                  { updated_at: expect.any(Date) },
                  { id: collectionCuration.id }
                )
              })
          })
        })

        describe('and the server responds correctly', () => {
          let post: ForumPost
          beforeEach(() => {
            post = {
              raw: 'The raw text from the post',
            } as ForumPost

            // Using CollectionCuration-less items here wihtout any particular reason
            // This describe is here to avoid having to repeat these tests, which run for both casses
            ;(CollectionCuration.findOne as jest.Mock).mockResolvedValueOnce(
              undefined
            )
            ;(CollectionCuration.create as jest.Mock).mockResolvedValueOnce({})
            ;(getPost as jest.Mock).mockResolvedValueOnce(post)
          })

          describe('and the collection is being published for the first time', () => {
            beforeEach(() => {
              ;(Collection.findByIds as jest.Mock).mockResolvedValueOnce([
                dbTPCollection,
              ])
            })
            it('should create a forum post with the response data', () => {
              return server
                .post(buildURL(url))
                .set(authHeaders)
                .send({
                  itemIds,
                  cheque,
                })
                .expect(200)
                .then(() => {
                  expect(createPost).toHaveBeenCalledWith(
                    buildThirdPartyCollectionForumPost(
                      dbTPCollection,
                      items.slice(0, MAX_FORUM_ITEMS) as any
                    )
                  )
                })
            })
            it('should update the collection forum_link property with the post creation', () => {
              return server
                .post(buildURL(url))
                .set(authHeaders)
                .send({
                  itemIds,
                  cheque,
                })
                .expect(200)
                .then(() => {
                  expect(Collection.update).toHaveBeenCalledWith(
                    { forum_id: forumId, forum_link: forumLink },
                    { id: dbTPCollection.id }
                  )
                })
            })
            it('should return the collection and items already consolidated', () => {
              return server
                .post(buildURL(url))
                .set(authHeaders)
                .send({
                  itemIds,
                  cheque,
                })
                .expect(200)
                .then((response: any) => {
                  expect(response.body).toEqual({
                    data: {
                      collection: {
                        ...toFullCollection(dbTPCollection),
                        is_published: true,
                        reviewed_at: itemCurationMock.updated_at.toISOString(),
                        created_at: itemCurationMock.created_at.toISOString(),
                        updated_at: itemCurationMock.updated_at.toISOString(),
                      },
                      items: items.map((item) => ({
                        ...item,
                        created_at: item.created_at.toISOString(),
                        updated_at: item.updated_at.toISOString(),
                      })),
                      itemCurations: Array(3).fill({
                        ...itemCurationMock,
                        created_at: itemCurationMock.created_at.toISOString(),
                        updated_at: itemCurationMock.updated_at.toISOString(),
                      }),
                    },
                    ok: true,
                  })
                })
            })
          })

          describe('and the collection has been published before', () => {
            let forumId: number
            beforeEach(() => {
              forumId = 1
              ;(Collection.findByIds as jest.Mock).mockResolvedValueOnce([
                {
                  ...dbTPCollection,
                  forum_id: forumId,
                },
              ])
            })
            it('should update the forum post with the response data', () => {
              return server
                .post(buildURL(url))
                .set(authHeaders)
                .send({
                  itemIds,
                  cheque,
                })
                .expect(200)
                .then(() => {
                  expect(updatePost).toHaveBeenCalledWith(
                    forumId,
                    buildCollectionForumUpdateReply(
                      post.raw,
                      items.slice(0, MAX_FORUM_ITEMS) as any
                    )
                  )
                })
            })
          })
        })
      })
    })

    describe('and the collection is a Standard collection', () => {
      beforeEach(() => {
        url = `/collections/${dbCollection.id}/publish`
        ;(Collection.findByIds as jest.Mock).mockResolvedValueOnce([
          dbCollection,
        ])
        mockExistsMiddleware(Collection, dbCollection.id)
        mockCollectionAuthorizationMiddleware(
          dbCollection.id,
          wallet.address,
          false,
          true
        )
      })

      describe("and the remote collection doesn't exist yet", () => {
        beforeEach(() => {
          ;(Item.findOrderedByCollectionId as jest.Mock).mockResolvedValueOnce(
            []
          )
          ;(collectionAPI.fetchCollection as jest.Mock).mockResolvedValueOnce(
            undefined
          )
        })

        it('should respond with a 401 and a message signaling that the collection was not published yet', () => {
          return server
            .post(buildURL(url))
            .set(createAuthHeaders('post', url))
            .expect(401)
            .then((response: any) => {
              expect(response.body).toEqual({
                error: 'The collection is not published.',
                data: { id: dbCollection.id },
                ok: false,
              })
            })
        })
      })

      describe("and the collection exists and there are items that don't have their blockchain id", () => {
        let anotherDBItem: ItemAttributes

        beforeEach(() => {
          anotherDBItem = {
            ...dbItemMock,
            blockchain_item_id: null,
            created_at: new Date(),
            id: '2f161c60-aee6-4bae-97fa-4642b3680a5c',
          }
          dbItemMock.blockchain_item_id = null
          ;(Item.findOrderedByCollectionId as jest.Mock).mockResolvedValueOnce([
            dbItemMock,
            anotherDBItem,
          ])
          ;(collectionAPI.fetchCollection as jest.Mock).mockResolvedValue(
            collectionFragmentMock
          )
        })

        describe('and some items are missing in the blockchain', () => {
          beforeEach(() => {
            ;(collectionAPI.fetchItemsByContractAddress as jest.MockedFunction<
              typeof collectionAPI.fetchItemsByContractAddress
            >).mockResolvedValueOnce([])
          })

          it("should respond with a 409 and a message signaling that a remote items that matched the stored items couldn't be found", () => {
            return server
              .post(buildURL(url))
              .set(createAuthHeaders('post', url))
              .expect(409)
              .then((response: any) => {
                expect(response.body).toEqual({
                  error: 'The item is not published.',
                  data: { id: dbItemMock.id },
                  ok: false,
                })
              })
          })
        })

        describe('and all the items are in the blockchain', () => {
          beforeEach(() => {
            const anotherItemFragment: ItemFragment = {
              ...itemFragmentMock,
              blockchainId: '1',
            }

            ;(Item.findOrderedByCollectionId as jest.Mock).mockResolvedValueOnce(
              [dbItemMock, anotherDBItem]
            )
            // Items are reverted in order in the response that comes from the graph
            ;(collectionAPI.fetchItemsByContractAddress as jest.MockedFunction<
              typeof collectionAPI.fetchItemsByContractAddress
            >).mockResolvedValueOnce([anotherItemFragment, itemFragmentMock])
            ;(Item.findByBlockchainIdsAndContractAddresses as jest.MockedFunction<
              typeof Item.findByBlockchainIdsAndContractAddresses
            >).mockResolvedValueOnce([dbItemMock, anotherDBItem])
            ;(Collection.findByIds as jest.MockedFunction<
              typeof Collection.findByIds
            >).mockResolvedValueOnce([{ ...dbCollection, item_count: 1 }])
            ;(peerAPI.fetchItems as jest.MockedFunction<
              typeof peerAPI.fetchItems
            >).mockResolvedValueOnce([])
          })

          it('should update the items in the DB with the blockchain item id and respond with the updated items', () => {
            return server
              .post(buildURL(url))
              .set(createAuthHeaders('post', url))
              .expect(200)
              .then((response: any) => {
                expect(response.body).toEqual({
                  data: {
                    collection: convertCollectionDatesToISO(
                      toFullCollection(
                        Bridge.mergeCollection(
                          dbCollection,
                          collectionFragmentMock as CollectionFragment
                        )
                      )
                    ),
                    items: [
                      convertItemDatesToISO(
                        Bridge.toFullItem({
                          ...dbItemMock,
                          blockchain_item_id: '0',
                        })
                      ),
                      convertItemDatesToISO(
                        Bridge.toFullItem({
                          ...anotherDBItem,
                          blockchain_item_id: '1',
                        })
                      ),
                    ],
                  },
                  ok: true,
                })

                expect(Item.update).toHaveBeenCalledWith(
                  { blockchain_item_id: '0' },
                  { id: dbItemMock.id }
                )

                expect(Item.update).toHaveBeenCalledWith(
                  { blockchain_item_id: '1' },
                  { id: anotherDBItem.id }
                )
              })
          })
        })
      })
    })
  })

  describe('when publishing a collection with the auto curation flag', () => {
    let forumSpy: jest.SpyInstance
    let tpHookSpy: jest.SpyInstance
    let standardHookSpy: jest.SpyInstance

    beforeEach(() => {
      forumSpy = jest
        .spyOn(ForumService.prototype, 'upsertThirdPartyCollectionForumPost')
        .mockResolvedValue('link')
      tpHookSpy = jest
        .spyOn(AutoCurationService.prototype, 'onThirdPartyCollectionPublished')
        .mockResolvedValue(undefined)
      standardHookSpy = jest
        .spyOn(AutoCurationService.prototype, 'onStandardCollectionPublished')
        .mockResolvedValue(undefined)
    })

    afterEach(() => {
      jest.restoreAllMocks()
    })

    describe('and the collection is a TP collection', () => {
      beforeEach(() => {
        url = `/collections/${dbTPCollection.id}/publish`
        mockExistsMiddleware(Collection, dbTPCollection.id)
        ;(Collection.findOne as jest.Mock).mockResolvedValue(dbTPCollection)
        ;(Collection.findByIds as jest.Mock).mockResolvedValueOnce([
          dbTPCollection,
        ])
        ThirdPartyServiceMock.isManager.mockResolvedValue(true)
        jest
          .spyOn(CollectionService.prototype, 'publishTPCollection')
          .mockResolvedValue({
            collection: dbTPCollection,
            items: [],
            itemCurations: [],
          })
      })

      it('should hand the collection to the human review hook and still post to the forum', () => {
        return server
          .post(buildURL(url))
          .set(createAuthHeaders('post', url))
          .send({ itemIds: [dbTPItemMock.id], cheque: {} })
          .expect(200)
          .then(() => {
            expect(forumSpy).toHaveBeenCalled()
            expect(tpHookSpy).toHaveBeenCalledWith(dbTPCollection)
          })
      })
    })

    describe('and the collection is a Standard collection', () => {
      let publishedCollection: CollectionAttributes

      beforeEach(() => {
        url = `/collections/${dbCollection.id}/publish`
        publishedCollection = { ...dbCollection, is_published: true }
        mockExistsMiddleware(Collection, dbCollection.id)
        mockCollectionAuthorizationMiddleware(
          dbCollection.id,
          wallet.address,
          false,
          true
        )
        ;(Collection.findByIds as jest.Mock).mockResolvedValueOnce([
          dbCollection,
        ])
        jest
          .spyOn(CollectionService.prototype, 'publishDCLCollection')
          .mockResolvedValue({ collection: publishedCollection, items: [] })
      })

      describe('and the flag is on', () => {
        beforeEach(() => {
          jest
            .spyOn(AutoCurationService.prototype, 'isEnabled')
            .mockResolvedValue(true)
        })

        describe('and it is the first publication', () => {
          beforeEach(() => {
            ;(Item.findOrderedByCollectionId as jest.Mock).mockResolvedValueOnce(
              [{ ...dbItemMock, blockchain_item_id: null }]
            )
          })

          it('should start the auto curation with the published collection', () => {
            return server
              .post(buildURL(url))
              .set(createAuthHeaders('post', url))
              .send({})
              .expect(200)
              .then(() => {
                expect(standardHookSpy).toHaveBeenCalledWith(
                  publishedCollection,
                  wallet.address
                )
              })
          })
        })

        describe('and the collection was published before', () => {
          beforeEach(() => {
            ;(Item.findOrderedByCollectionId as jest.Mock).mockResolvedValueOnce(
              [{ ...dbItemMock, blockchain_item_id: '0' }]
            )
          })

          it('should not start the auto curation again', () => {
            return server
              .post(buildURL(url))
              .set(createAuthHeaders('post', url))
              .send({})
              .expect(200)
              .then(() => {
                expect(standardHookSpy).not.toHaveBeenCalled()
              })
          })
        })
      })

      describe('and the flag is off', () => {
        beforeEach(() => {
          ;(Item.findOrderedByCollectionId as jest.Mock).mockResolvedValueOnce([
            { ...dbItemMock, blockchain_item_id: null },
          ])
          jest
            .spyOn(AutoCurationService.prototype, 'isEnabled')
            .mockResolvedValue(false)
        })

        it('should leave the decision to the hook, which checks the flag itself', () => {
          return server
            .post(buildURL(url))
            .set(createAuthHeaders('post', url))
            .send({})
            .expect(200)
            .then(() => {
              expect(standardHookSpy).toHaveBeenCalledTimes(1)
            })
        })
      })
    })
  })

  describe('when getting the collection approval data', () => {
    let url: string

    describe('and the collection is a TP collection', () => {
      beforeEach(() => {
        url = `/collections/${dbTPCollection.id}/approvalData`
      })

      describe('and the user is not a commitee member', () => {
        beforeEach(() => {
          ;(isCommitteeMember as jest.Mock).mockResolvedValueOnce(false)
          ;(Collection.findByIds as jest.Mock).mockResolvedValueOnce([
            dbTPCollection,
          ])
        })

        it('should respond with a 401 and a message signaling that the user is not authorized to upsert the collection', () => {
          return server
            .get(buildURL(url))
            .set(createAuthHeaders('get', url))
            .expect(401)
            .then((response: any) => {
              expect(response.body).toEqual({
                ok: false,
                data: {
                  eth_address: wallet.address,
                },
                error: 'Unauthorized',
              })
            })
        })
      })

      describe('and collection does not exist', () => {
        beforeEach(() => {
          ;(Collection.count as jest.Mock).mockResolvedValueOnce(0)
        })

        it('should respond with a 404 and a message signaling that the collection does not exist', () => {
          return server
            .get(buildURL(url))
            .set(createAuthHeaders('get', url))
            .expect(404)
            .then((response: any) => {
              expect(response.body).toEqual({
                ok: false,
                data: {
                  id: dbTPCollection.id,
                  tableName: Collection.tableName,
                },
                error: `Couldn't find "${dbTPCollection.id}" on ${Collection.tableName}`,
              })
            })
        })
      })

      describe('and the item approval data is empty', () => {
        beforeEach(() => {
          ;(isCommitteeMember as jest.Mock).mockResolvedValueOnce(true)
          ;(Collection.findByIds as jest.Mock).mockResolvedValueOnce([
            dbTPCollection,
          ])
          ;(Item.findDBApprovalDataByCollectionId as jest.Mock).mockResolvedValueOnce(
            []
          )
          ;(SlotUsageCheque.findLastByCollectionId as jest.Mock).mockResolvedValueOnce(
            {}
          )
        })

        it('should respond with a 401 and a message signaling that the collection is not published', () => {
          return server
            .get(buildURL(url))
            .set(createAuthHeaders('get', url))
            .expect(401)
            .then((response: any) => {
              expect(response.body).toEqual({
                ok: false,
                data: {
                  id: dbTPCollection.id,
                },
                error: 'The collection is not published.',
              })
            })
        })
      })

      describe('and the slot usage cheque is missing', () => {
        beforeEach(() => {
          ;(isCommitteeMember as jest.Mock).mockResolvedValueOnce(true)
          ;(Collection.findByIds as jest.Mock).mockResolvedValueOnce([
            dbTPCollection,
          ])
          ;(Item.findDBApprovalDataByCollectionId as jest.Mock).mockResolvedValueOnce(
            [{}]
          )
          ;(SlotUsageCheque.findLastByCollectionId as jest.Mock).mockResolvedValueOnce(
            undefined
          )
        })

        it('should respond with a 401 and a message signaling that the collection is not published', () => {
          return server
            .get(buildURL(url))
            .set(createAuthHeaders('get', url))
            .expect(401)
            .then((response: any) => {
              expect(response.body).toEqual({
                ok: false,
                data: {
                  id: dbTPCollection.id,
                },
                error: 'The collection is not published.',
              })
            })
        })
      })

      describe('and the collection has approval data', () => {
        let itemApprovalData: DBItemApprovalData[]

        describe('when the approval data is missing properties', () => {
          beforeEach(() => {
            itemApprovalData = [
              {
                id: uuid(),
                content_hash: 'Qm1abababa',
              },
              { id: uuid(), content_hash: '' },
              {
                id: uuid(),
                content_hash: 'Qm3rererer',
              },
            ]
            ;(isCommitteeMember as jest.Mock).mockResolvedValueOnce(true)
            ;(Collection.findByIds as jest.Mock).mockResolvedValueOnce([
              dbTPCollection,
            ])
            ;(Item.findDBApprovalDataByCollectionId as jest.Mock).mockResolvedValueOnce(
              itemApprovalData
            )
            ;(SlotUsageCheque.findLastByCollectionId as jest.Mock).mockResolvedValueOnce(
              {}
            )
            ThirdPartyServiceMock.getThirdParty.mockResolvedValueOnce({
              root: 'aRootValue',
            } as ThirdParty)
            ThirdPartyServiceMock.fetchReceiptById.mockResolvedValueOnce(
              undefined
            )
          })

          it('should respond with a 500 saying that the item is missing some properties', () => {
            return server
              .get(buildURL(url))
              .set(createAuthHeaders('get', url))
              .expect(500)
              .then((response: any) => {
                expect(response.body).toEqual({
                  ok: false,
                  data: {
                    id: dbTPCollection.id,
                    eth_address: wallet.address,
                  },
                  error: 'Item missing the content_hash needed to approve it',
                })
              })
          })
        })

        describe('when the approval data and permissions are correct', () => {
          let slotUsageCheque: SlotUsageChequeAttributes

          beforeEach(async () => {
            itemApprovalData = [
              {
                id: uuid(),
                content_hash: 'Qm1abababa',
              },
              {
                id: uuid(),
                content_hash: 'Qm2bdbdbdb',
              },
              {
                id: uuid(),
                content_hash: 'Qm3rererer',
              },
            ]
            slotUsageCheque = {
              ...(await generateCheque(
                dbTPCollection.third_party_id,
                3,
                ethers.Wallet.createRandom()
              )),
              third_party_id: dbTPCollection.third_party_id,
            } as SlotUsageChequeAttributes
            ;(isCommitteeMember as jest.Mock).mockResolvedValueOnce(true)
            ;(Collection.findByIds as jest.Mock).mockResolvedValueOnce([
              dbTPCollection,
            ])
            ;(Item.findDBApprovalDataByCollectionId as jest.Mock).mockResolvedValueOnce(
              itemApprovalData
            )
            ;(SlotUsageCheque.findLastByCollectionId as jest.Mock).mockResolvedValueOnce(
              slotUsageCheque
            )
          })

          describe("and the cheque doesn't exist in the blockcahin", () => {
            beforeEach(() => {
              ThirdPartyServiceMock.fetchReceiptById.mockResolvedValueOnce(
                undefined
              )
              ThirdPartyServiceMock.getThirdParty.mockResolvedValueOnce({
                root: 'aRootValue',
              } as ThirdParty)
            })

            it('should return an array with the data for pending curations, indicating that the cheque was not used', () => {
              return server
                .get(buildURL(url))
                .set(createAuthHeaders('get', url))
                .expect(200)
                .then((response: any) => {
                  expect(response.body).toEqual({
                    ok: true,
                    data: {
                      cheque: {
                        qty: slotUsageCheque.qty,
                        salt: slotUsageCheque.salt,
                        signature: slotUsageCheque.signature,
                      },
                      content_hashes: {
                        [itemApprovalData[0].id]: 'Qm1abababa',
                        [itemApprovalData[1].id]: 'Qm2bdbdbdb',
                        [itemApprovalData[2].id]: 'Qm3rererer',
                      },
                      chequeWasConsumed: false,
                      root: 'aRootValue',
                    },
                  })
                })
            })
          })

          describe('and the cheque exists in the blockchain', () => {
            beforeEach(async () => {
              ThirdPartyServiceMock.fetchReceiptById.mockResolvedValueOnce({
                id: await getChequeMessageHash(
                  slotUsageCheque,
                  dbTPCollection.third_party_id
                ),
              } as ReceiptFragment)
              ThirdPartyServiceMock.getThirdParty.mockResolvedValueOnce({
                root: 'aRootValue',
              } as ThirdParty)
            })

            it('should return an array with the data for pending curations, indicating that the cheque was used', () => {
              return server
                .get(buildURL(url))
                .set(createAuthHeaders('get', url))
                .expect(200)
                .then((response: any) => {
                  expect(response.body).toEqual({
                    ok: true,
                    data: {
                      cheque: {
                        qty: slotUsageCheque.qty,
                        salt: slotUsageCheque.salt,
                        signature: slotUsageCheque.signature,
                      },
                      content_hashes: {
                        [itemApprovalData[0].id]: 'Qm1abababa',
                        [itemApprovalData[1].id]: 'Qm2bdbdbdb',
                        [itemApprovalData[2].id]: 'Qm3rererer',
                      },
                      chequeWasConsumed: true,
                      root: 'aRootValue',
                    },
                  })
                })
            })
          })
        })
      })
    })

    describe('and the collection is not a TP collection', () => {
      beforeEach(() => {
        url = `/collections/${dbCollection.id}/approvalData`
        ;(isCommitteeMember as jest.Mock).mockResolvedValueOnce(true)
        ;(Collection.findByIds as jest.Mock).mockResolvedValueOnce([
          dbCollection,
        ])
        ;(SlotUsageCheque.findLastByCollectionId as jest.Mock).mockResolvedValueOnce(
          {}
        )
      })

      it('should respond with a 409 and a message signaling that the collection is not third party', () => {
        return server
          .get(buildURL(url))
          .set(createAuthHeaders('get', url))
          .expect(409)
          .then((response: any) => {
            expect(response.body).toEqual({
              ok: false,
              data: {
                id: dbCollection.id,
              },
              error: 'Collection is not Third Party',
            })
          })
      })
    })
  })

  describe('when retrieving all the collections addresses', () => {
    beforeEach(() => {
      ;(isCommitteeMember as jest.Mock).mockResolvedValueOnce(true)
      ;(Collection.findByContractAddresses as jest.Mock).mockResolvedValueOnce(
        []
      )
      ;(collectionAPI.fetchCollections as jest.Mock).mockResolvedValueOnce([])
      ThirdPartyServiceMock.getThirdParties.mockResolvedValueOnce([])
    })

    describe('and filtering by several statuses, several assignees and a review type', () => {
      let baseUrl: string
      beforeEach(() => {
        baseUrl = '/addresses'
        url = `${baseUrl}?status=to_review&status=under_review&assignee=unassigned&assignee=0xABCDEF0123456789ABCDEF0123456789ABCDEF01&review_type=new`
        ;(Collection.findAll as jest.Mock).mockResolvedValueOnce([])
      })
      it('should pass every status and assignee, the assignee addresses lowercased, and the review type', () => {
        return server
          .get(buildURL(url))
          .set(createAuthHeaders('get', baseUrl))
          .expect(200)
          .then(() => {
            expect(Collection.findAll).toHaveBeenCalledWith(
              expect.objectContaining({
                statuses: ['to_review', 'under_review'],
                assignees: [
                  'unassigned',
                  '0xabcdef0123456789abcdef0123456789abcdef01',
                ],
                reviewType: 'new',
              })
            )
          })
      })
    })

    describe('and sorting by the request date', () => {
      let baseUrl: string
      beforeEach(() => {
        baseUrl = '/addresses'
        url = `${baseUrl}?sort=REQUESTED_AT_ASC`
        ;(Collection.findAll as jest.Mock).mockResolvedValueOnce([])
      })
      it('should pass the sort through', () => {
        return server
          .get(buildURL(url))
          .set(createAuthHeaders('get', baseUrl))
          .expect(200)
          .then(() => {
            expect(Collection.findAll).toHaveBeenCalledWith(
              expect.objectContaining({ sort: 'REQUESTED_AT_ASC' })
            )
          })
      })
    })

    describe.each([
      ['status', 'published', 'Invalid status'],
      ['status[a]', 'rejected', 'Invalid status'],
      ['review_type', 'changes', 'Invalid review type'],
      [
        'review_type',
        'new&review_type=updates',
        'Only one review type can be given',
      ],
      ['assignee', 'garbage', 'Invalid assignee'],
      ['assignee[a]', 'unassigned', 'Invalid assignee'],
      [
        'assignee',
        Array.from(
          { length: 21 },
          (_, i) => `0x${String(i).padStart(40, '0')}`
        ).join('&assignee='),
        'Too many assignees',
      ],
    ])('and the %s filter is not a valid one', (param, value, error) => {
      let baseUrl: string
      beforeEach(() => {
        baseUrl = '/addresses'
        url = `${baseUrl}?${param}=${value}`
      })
      it('should respond with a 400', () => {
        return server
          .get(buildURL(url))
          .set(createAuthHeaders('get', baseUrl))
          .expect(400)
          .then((response: any) => {
            expect(response.body.error).toEqual(error)
            expect(Collection.findAll).not.toHaveBeenCalled()
          })
      })
    })

    describe('and sending pagination params', () => {
      let page: number, limit: number
      let baseUrl: string
      let totalCollectionsFromDb: number
      beforeEach(() => {
        ;(page = 1), (limit = 3)
        totalCollectionsFromDb = 1
        baseUrl = '/addresses'
        url = `${baseUrl}?limit=${limit}&page=${page}`
        ;(Collection.findAll as jest.Mock).mockResolvedValueOnce([
          { ...dbCollection, collection_count: totalCollectionsFromDb },
        ])
      })
      it('should respond with pagination data and should have call the findAll method with the params', () => {
        return server
          .get(buildURL(url))
          .set(createAuthHeaders('get', baseUrl))
          .expect(200)
          .then((response: any) => {
            expect(response.body).toEqual({
              data: {
                total: totalCollectionsFromDb,
                pages: totalCollectionsFromDb,
                page,
                limit,
                results: [resultingCollectionAttributes.contract_address],
              },
              ok: true,
            })
            expect(Collection.findAll).toHaveBeenCalledWith({
              assignees: undefined,
              statuses: undefined,
              reviewType: undefined,
              isPublished: undefined,
              q: undefined,
              sort: undefined,
              limit,
              offset: page - 1, // it's the offset,
              type: CollectionTypeFilter.STANDARD,
              thirdPartyIds: [],
              remoteIds: [],
              approvedRemoteIds: [],
              reviewedRemoteIds: [],
              itemTags: undefined,
            })
          })
      })
    })

    describe('and sending pagination params plus filtering options', () => {
      let page: number,
        limit: number,
        baseUrl: string,
        totalCollectionsFromDb: number,
        q: string,
        assignee: string,
        status: string,
        sort: string,
        isPublished: string,
        itemTag: string
      beforeEach(() => {
        ;(page = 1), (limit = 3)
        assignee = '0x1234567890123456789012345678901234567890'
        status = 'to_review'
        sort = 'NAME_DESC'
        isPublished = 'true'
        q = 'collection name 1'
        itemTag = 'TAG'
        totalCollectionsFromDb = 1
        baseUrl = '/addresses'
        url = `${baseUrl}?limit=${limit}&page=${page}&assignee=${assignee}&status=${status}&sort=${sort}&is_published=${isPublished}&q=${q}&tag=${itemTag}`
        ;(Collection.findAll as jest.Mock).mockResolvedValueOnce([
          { ...dbCollection, collection_count: totalCollectionsFromDb },
        ])
      })
      it('should respond with pagination data and should have call the findAll method with the right params', () => {
        return server
          .get(buildURL(url))
          .set(createAuthHeaders('get', baseUrl))
          .expect(200)
          .then((response: any) => {
            expect(response.body).toEqual({
              data: {
                total: totalCollectionsFromDb,
                pages: totalCollectionsFromDb,
                page,
                limit,
                results: [resultingCollectionAttributes.contract_address],
              },
              ok: true,
            })
            expect(Collection.findAll).toHaveBeenCalledWith({
              q,
              assignees: [assignee],
              statuses: [status],
              reviewType: undefined,
              sort,
              isPublished: true,
              offset: page - 1, // it's the offset
              limit,
              thirdPartyIds: [],
              remoteIds: [],
              approvedRemoteIds: [],
              reviewedRemoteIds: [],
              type: CollectionTypeFilter.STANDARD,
              itemTags: [itemTag.toLowerCase()],
            })
          })
      })
    })

    describe('and sending pagination params plus filtering with array tag options', () => {
      let page: number,
        limit: number,
        baseUrl: string,
        totalCollectionsFromDb: number,
        q: string,
        assignee: string,
        status: string,
        sort: string,
        isPublished: string,
        itemTag: string,
        itemTag2: string
      beforeEach(() => {
        ;(page = 1), (limit = 3)
        assignee = '0x1234567890123456789012345678901234567890'
        status = 'to_review'
        sort = 'NAME_DESC'
        isPublished = 'true'
        q = 'collection name 1'
        itemTag = 'TAG'
        itemTag2 = 'TAG2'
        totalCollectionsFromDb = 1
        baseUrl = '/addresses'
        url = `${baseUrl}?limit=${limit}&page=${page}&assignee=${assignee}&status=${status}&sort=${sort}&is_published=${isPublished}&q=${q}&tag=${itemTag}&tag=${itemTag2}`
        ;(Collection.findAll as jest.Mock).mockResolvedValueOnce([
          { ...dbCollection, collection_count: totalCollectionsFromDb },
        ])
      })
      it('should respond with pagination data and should have call the findAll method with the right params', () => {
        return server
          .get(buildURL(url))
          .set(createAuthHeaders('get', baseUrl))
          .expect(200)
          .then((response: any) => {
            expect(response.body).toEqual({
              data: {
                total: totalCollectionsFromDb,
                pages: totalCollectionsFromDb,
                page,
                limit,
                results: [resultingCollectionAttributes.contract_address],
              },
              ok: true,
            })
            expect(Collection.findAll).toHaveBeenCalledWith({
              q,
              assignees: [assignee],
              statuses: [status],
              reviewType: undefined,
              sort,
              isPublished: true,
              offset: page - 1, // it's the offset
              limit,
              thirdPartyIds: [],
              remoteIds: [],
              approvedRemoteIds: [],
              reviewedRemoteIds: [],
              type: CollectionTypeFilter.STANDARD,
              itemTags: [itemTag.toLowerCase(), itemTag2.toLowerCase()],
            })
          })
      })
    })

    describe('and not sending any pagination params ', () => {
      beforeEach(() => {
        url = `/addresses`
        ;(Collection.findAll as jest.Mock)
          .mockResolvedValueOnce([dbCollection])
          .mockResolvedValueOnce([])
      })
      it('should respond with all the collections addresses', () => {
        return server
          .get(buildURL(url))
          .set(createAuthHeaders('get', url))
          .expect(200)
          .then((response: any) => {
            expect(response.body).toEqual({
              data: [resultingCollectionAttributes.contract_address],
              ok: true,
            })
          })
      })
    })
  })

  describe('when saving the ToS', () => {
    let body: any

    beforeEach(() => {
      url = `/collections/${dbCollectionMock.id}/tos`
    })

    describe('and the collection does not exist', () => {
      beforeEach(() => {
        ;(Collection.count as jest.Mock).mockResolvedValueOnce(0)
        body = {
          email: 'email@company.com',
        }
      })

      it('should throw a 404 error', () => {
        return server
          .post(buildURL(url))
          .set(createAuthHeaders('post', url))
          .send(body)
          .expect(404)
          .then((response: any) => {
            expect(response.body).toEqual({
              data: { id: dbCollection.id, tableName: Collection.tableName },
              error: `Couldn't find "${dbCollection.id}" on ${Collection.tableName}`,
              ok: false,
            })
          })
      })
    })

    describe('and the caller is not authorized for the collection', () => {
      beforeEach(() => {
        ;(Collection.count as jest.Mock).mockResolvedValueOnce(1)
        mockCollectionAuthorizationMiddleware(
          dbCollectionMock.id,
          wallet.address,
          false,
          false
        )
        body = {
          email: 'email@company.com',
          event: TermsOfServiceEvent.PUBLISH_THIRD_PARTY_ITEMS,
          hashes: ['hash1', 'hash2'],
        }
      })

      it('should respond with a 401 and not send data to the warehouse', () => {
        return server
          .post(buildURL(url))
          .set(createAuthHeaders('post', url))
          .send(body)
          .expect(401)
          .then(() => {
            expect(Warehouse.sendDataToWarehouse).not.toHaveBeenCalled()
          })
      })
    })

    describe('and the collection exists', () => {
      beforeEach(() => {
        ;(Collection.count as jest.Mock).mockResolvedValueOnce(1)
        mockCollectionAuthorizationMiddleware(
          dbCollectionMock.id,
          wallet.address,
          false,
          true
        )
      })

      describe("and the ToS don't follow the schema", () => {
        beforeEach(() => {
          body = {
            email: 'This is not an email',
          }
        })

        it('should throw a 400 error', () => {
          return server
            .post(buildURL(url))
            .set(createAuthHeaders('post', url))
            .send(body)
            .expect(400)
            .then((response: any) => {
              expect(response.body).toEqual({
                data: expect.any(Object),
                error: 'Invalid request body',
                ok: false,
              })
            })
        })
      })

      describe('and the ToS is correct', () => {
        beforeEach(() => {
          ;(Collection.findByIds as jest.Mock).mockResolvedValueOnce([
            dbCollection,
          ])
          ;(Warehouse.sendDataToWarehouse as jest.Mock).mockResolvedValueOnce(
            undefined
          )
          body = {
            email: 'email@company.com',
            event: TermsOfServiceEvent.PUBLISH_THIRD_PARTY_ITEMS,
            hashes: ['hash1', 'hash2'],
          }
        })

        it('should save the ToS and return a 200', () => {
          return server
            .post(buildURL(url))
            .set(createAuthHeaders('post', url))
            .send(body)
            .expect(200)
            .then((response: any) => {
              expect(response.body).toEqual({
                ok: true,
              })
            })
        })
      })
    })
  })
})
