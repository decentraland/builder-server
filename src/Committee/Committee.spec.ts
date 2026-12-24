import supertest from 'supertest'
import { buildURL } from '../../spec/utils'
import { collectionAPI } from '../ethereum/api/collection'
import { app } from '../server'
import { isCommitteeMemberOnChain } from './blockchain'
import { isCommitteeMember } from './utils'

jest.mock('./blockchain')

const HOUR = 60 * 60 * 1000
const CURATOR = '0x1111111111111111111111111111111111111111'
const REMOVED_CURATOR = '0x2222222222222222222222222222222222222222'
const NEW_CURATOR = '0x3333333333333333333333333333333333333333'
const CREATOR = '0x4444444444444444444444444444444444444444'

const server = supertest(app.getApp())
const url = buildURL('/committee')
const mockIsMemberOnChain = isCommitteeMemberOnChain as jest.MockedFunction<
  typeof isCommitteeMemberOnChain
>

const toAccount = (address: string) => ({
  id: address,
  address,
  isCommitteeMember: true,
})
const toMember = (address: string) => ({ id: address, address })

describe('Committee', () => {
  let query: jest.SpyInstance
  let now: number

  const graphAnswers = (addresses: string[]) =>
    query.mockResolvedValue({ data: { accounts: addresses.map(toAccount) } })
  const graphFails = () => query.mockResolvedValue({ data: {} })
  const graphTimesOut = () =>
    query.mockRejectedValue(new Error('The user aborted a request.'))
  const chainAnswers = (addresses: string[]) =>
    mockIsMemberOnChain.mockImplementation(async (address) =>
      addresses.includes(address)
    )
  const chainFails = () =>
    mockIsMemberOnChain.mockRejectedValue(new Error('timeout'))

  beforeEach(() => {
    now = Date.now()
    jest.spyOn(Date, 'now').mockImplementation(() => now)
    query = jest.spyOn(collectionAPI as any, 'query')
    chainAnswers([])
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('when the subgraph fails before ever answering', () => {
    let committee: typeof import('./utils')

    beforeEach(() => {
      jest.isolateModules(() => {
        const graph: typeof import('../ethereum/api/collection') = require('../ethereum/api/collection')
        const chain: jest.Mocked<
          typeof import('./blockchain')
        > = require('./blockchain')
        jest
          .spyOn(graph.collectionAPI as any, 'query')
          .mockResolvedValue({ data: {} })
        chain.isCommitteeMemberOnChain.mockImplementation(
          async (address) => address === CURATOR
        )
        committee = require('./utils')
      })
    })

    it('should answer that the committee is unavailable instead of an empty one', async () => {
      await expect(committee.getCommittee()).rejects.toMatchObject({
        statusCode: 503,
      })
    })

    it('should ask the contract who is a member', async () => {
      expect(await committee.isCommitteeMember(CURATOR)).toBe(true)
      expect(await committee.isCommitteeMember(CREATOR)).toBe(false)
    })
  })

  describe('when the subgraph answers', () => {
    beforeEach(() => {
      graphAnswers([CURATOR, REMOVED_CURATOR])
      chainFails()
    })

    it('should return its members without asking the contract', async () => {
      const response = await server.get(url).expect(200)

      expect(response.body.data).toEqual(
        [CURATOR, REMOVED_CURATOR].map(toMember)
      )
      expect(mockIsMemberOnChain).not.toHaveBeenCalled()
    })

    it('should tell the members apart without asking the contract', async () => {
      expect(await isCommitteeMember(CURATOR)).toBe(true)
      expect(await isCommitteeMember(CREATOR)).toBe(false)
      expect(mockIsMemberOnChain).not.toHaveBeenCalled()
    })
  })

  describe('when the subgraph fails within an hour of answering', () => {
    beforeEach(async () => {
      graphAnswers([CURATOR])
      await server.get(url).expect(200)
      now += HOUR - 1
      graphFails()
      chainFails()
      query.mockClear()
    })

    it('should tell the members apart without asking the subgraph again', async () => {
      expect(await isCommitteeMember(CURATOR)).toBe(true)
      expect(await isCommitteeMember(CREATOR)).toBe(false)
      expect(query).not.toHaveBeenCalled()
    })
  })

  describe('when the subgraph stops answering', () => {
    beforeEach(async () => {
      graphAnswers([CURATOR, REMOVED_CURATOR])
      await server.get(url).expect(200)
      now += HOUR
    })

    describe.each([
      ['fails', () => graphFails()],
      ['answers no members', () => graphAnswers([])],
      ['times out', () => graphTimesOut()],
    ])('because it %s', (_, breakGraph) => {
      beforeEach(() => {
        breakGraph()
        chainAnswers([CURATOR, NEW_CURATOR])
      })

      it('should return the last known members the contract still recognizes', async () => {
        const response = await server.get(url).expect(200)
        expect(response.body.data).toEqual([toMember(CURATOR)])
      })

      it('should follow the contract on who is a member', async () => {
        expect(await isCommitteeMember(CURATOR)).toBe(true)
        expect(await isCommitteeMember(NEW_CURATOR)).toBe(true)
        expect(await isCommitteeMember(REMOVED_CURATOR)).toBe(false)
      })

      it('should return the whole committee again once the subgraph recovers', async () => {
        await server.get(url).expect(200)
        graphAnswers([CURATOR, NEW_CURATOR])

        const response = await server.get(url).expect(200)
        expect(response.body.data).toEqual([CURATOR, NEW_CURATOR].map(toMember))
      })
    })

    describe('and the contract can not be read either', () => {
      beforeEach(() => {
        graphFails()
        chainFails()
      })

      it('should answer that the committee is unavailable', async () => {
        await server.get(url).expect(503)
      })

      it('should treat nobody as a member', async () => {
        expect(await isCommitteeMember(CURATOR)).toBe(false)
      })
    })
  })
})
