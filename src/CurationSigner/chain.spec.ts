import { ethers, Wallet } from 'ethers'
import fetch from 'node-fetch'
import { ContractName, getContract } from 'decentraland-transactions'
import { CommitteeChain } from './chain'

jest.mock('node-fetch')

const AMOY = 80002
const COLLECTION = '0x1111111111111111111111111111111111111111'
const TX_HASH = `0x${'ab'.repeat(32)}`
const COMMITTEE = new ethers.utils.Interface([
  'function getNonce(address) view returns (uint256)',
  'function manageCollection(address,address,address,bytes[])',
  'function executeMetaTransaction(address,bytes,bytes32,bytes32,uint8) returns (bytes)',
])
const COLLECTION_CALLS = new ethers.utils.Interface([
  'function setApproved(bool)',
  'function rescueItems(uint256[],string[],string[])',
])
const ENTRIES = [
  { tokenId: '0', contentHash: 'bafkreiexample123', metadata: '1:w:Hat:A hat' },
]

describe('the Committee chain', () => {
  const wallet = new Wallet(`0x${'11'.repeat(32)}`)
  const signer = {
    getAddress: async () => wallet.address,
    signMessage: (message: string) => wallet.signMessage(message),
    signTypedData: (domain: any, types: any, value: any) =>
      wallet._signTypedData(domain, types, value),
  }
  const mockFetch = (fetch as unknown) as jest.Mock
  let provider: ethers.providers.StaticJsonRpcProvider
  let chain: CommitteeChain
  let simulate: jest.Mock

  beforeEach(() => {
    provider = new ethers.providers.StaticJsonRpcProvider('http://node', AMOY)
    simulate = jest.fn(() => '0x')
    jest.spyOn(provider, 'call').mockImplementation(async (tx) => {
      const data = String(await tx.data)
      return data.startsWith(COMMITTEE.getSighash('getNonce'))
        ? COMMITTEE.encodeFunctionResult('getNonce', [7])
        : simulate(tx)
    })
    jest
      .spyOn(provider, 'waitForTransaction')
      .mockResolvedValue({ status: 1 } as any)
    mockFetch.mockReset().mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, txHash: TX_HASH }),
    })
    chain = new CommitteeChain(provider, signer, AMOY, 'http://relayer/v1')
  })

  it('should send the relayer the items and the approval in one transaction, signed by the wallet with its nonce', async () => {
    await chain.approve(COLLECTION, ENTRIES)

    const [url, { body }] = mockFetch.mock.calls[0]
    const { from, params } = JSON.parse(body).transactionData
    const committee = getContract(ContractName.Committee, AMOY)
    expect(url).toBe('http://relayer/v1/transactions')
    expect(from).toBe(wallet.address)
    expect(params[0]).toBe(committee.address)

    const [user, call, r, s, v] = COMMITTEE.decodeFunctionData(
      'executeMetaTransaction',
      params[1]
    )
    const [, , collection, calls] = COMMITTEE.decodeFunctionData(
      'manageCollection',
      call
    )
    expect(collection).toBe(COLLECTION)
    expect(calls).toEqual([
      COLLECTION_CALLS.encodeFunctionData('rescueItems', [
        ['0'],
        ['bafkreiexample123'],
        ['1:w:Hat:A hat'],
      ]),
      COLLECTION_CALLS.encodeFunctionData('setApproved', [true]),
    ])
    expect(
      ethers.utils.verifyTypedData(
        {
          name: committee.name,
          version: committee.version,
          verifyingContract: committee.address,
          salt: ethers.utils.hexZeroPad(ethers.utils.hexlify(AMOY), 32),
        },
        {
          MetaTransaction: [
            { name: 'nonce', type: 'uint256' },
            { name: 'from', type: 'address' },
            { name: 'functionSignature', type: 'bytes' },
          ],
        },
        { nonce: 7, from: user, functionSignature: call },
        { r, s, v }
      )
    ).toBe(wallet.address)
    expect(provider.waitForTransaction).toHaveBeenCalledWith(
      TX_HASH,
      1,
      expect.any(Number)
    )
  })

  describe('when counting the collections the wallet changed', () => {
    const EVENTS = new ethers.utils.Interface([
      'event MetaTransactionExecuted(address userAddress, address relayerAddress, bytes functionSignature)',
    ])
    const executed = (
      user: string,
      collection: string,
      blockNumber: number
    ) => {
      const fragment = EVENTS.getEvent('MetaTransactionExecuted')
      const data = COMMITTEE.encodeFunctionData('manageCollection', [
        COLLECTION,
        COLLECTION,
        collection,
        [],
      ])
      return {
        ...EVENTS.encodeEventLog(fragment, [user, COLLECTION, data]),
        blockNumber,
      }
    }

    it("should read the wallet's own transactions from a block old enough, in ranges a node accepts", async () => {
      const now = Date.now()
      const since = now - 24 * 3600 * 1000
      const latest = 100000
      jest.spyOn(provider, 'getBlockNumber').mockResolvedValue(latest)
      // Blocks every 2 s up to now, so the first guess lands on `since` itself.
      const getBlock = jest.spyOn(provider, 'getBlock').mockImplementation(
        async (block: any) =>
          ({
            timestamp: Math.floor((now - (latest - block) * 2000) / 1000),
          } as any)
      )
      const other = '0x2222222222222222222222222222222222222222'
      const getLogs = jest
        .spyOn(provider, 'getLogs')
        // `Date.now()` moves on during the call, so the ranges may start a block later than the test computes
        .mockImplementation(async ({ fromBlock, toBlock }: any) =>
          fromBlock <= latest - 43200 && toBlock >= latest - 43200
            ? ([
                executed(wallet.address, COLLECTION, latest - 43200),
                executed(wallet.address, COLLECTION, latest - 43200),
                executed(other, other, latest - 43200),
              ] as any)
            : []
        )

      const collections = await chain.collectionsManagedSince(since)

      expect(collections).toEqual(new Set([COLLECTION]))
      expect(getBlock).toHaveBeenCalled()
      const ranges = getLogs.mock.calls.map(([filter]: any) => filter)
      expect(ranges[0].fromBlock).toBeLessThanOrEqual(latest - 43200)
      expect(ranges[ranges.length - 1].toBlock).toBe(latest)
      for (const { fromBlock, toBlock, address } of ranges) {
        expect(toBlock - fromBlock).toBeLessThan(2000)
        expect(address).toBe(getContract(ContractName.Committee, AMOY).address)
      }
    })

    it('should go back further when blocks came faster than expected', async () => {
      const now = Date.now()
      const latest = 100000
      jest.spyOn(provider, 'getBlockNumber').mockResolvedValue(latest)
      // One block a second: the first guess covers only half the day.
      jest.spyOn(provider, 'getBlock').mockImplementation(
        async (block: any) =>
          ({
            timestamp: Math.floor((now - (latest - block) * 1000) / 1000),
          } as any)
      )
      const getLogs = jest.spyOn(provider, 'getLogs').mockResolvedValue([])
      await chain.collectionsManagedSince(now - 24 * 3600 * 1000)
      expect((getLogs.mock.calls[0][0] as any).fromBlock).toBeLessThanOrEqual(
        latest - 86400
      )
    })
  })

  describe('when finding when the items were last rescued', () => {
    const latest = 100000
    let now: number

    beforeEach(() => {
      now = Date.now()
      jest.spyOn(provider, 'getBlockNumber').mockResolvedValue(latest)
      // a block every 2 s
      jest.spyOn(provider, 'getBlock').mockImplementation(
        async (block: any) =>
          ({
            timestamp: Math.floor((now - (latest - block) * 2000) / 1000),
          } as any)
      )
    })

    it("should give the time of the latest rescue's block on the collection", async () => {
      const getLogs = jest
        .spyOn(provider, 'getLogs')
        .mockResolvedValue([
          { blockNumber: latest - 30 },
          { blockNumber: latest - 90 },
        ] as any)
      const rescuedAt = await chain.lastRescuedAt(
        COLLECTION,
        now - 30 * 60 * 1000
      )
      expect(rescuedAt).toBe(Math.floor((now - 60 * 1000) / 1000) * 1000)
      const filter = getLogs.mock.calls[0][0] as any
      expect(filter.address).toBe(COLLECTION)
      expect(filter.topics).toEqual([
        ethers.utils.id('RescueItem(uint256,string,string)'),
      ])
      expect(filter.fromBlock).toBeLessThanOrEqual(latest - 900)
    })

    it('should look through every log range for the latest rescue', async () => {
      const getLogs = jest
        .spyOn(provider, 'getLogs')
        .mockImplementation(async ({ toBlock }: any) =>
          toBlock === latest ? [] : ([{ blockNumber: latest - 2500 }] as any)
        )
      const rescuedAt = await chain.lastRescuedAt(
        COLLECTION,
        now - 2 * 3600 * 1000
      )
      expect(getLogs.mock.calls.length).toBeGreaterThan(1)
      expect(rescuedAt).toBe(Math.floor((now - 5000 * 1000) / 1000) * 1000)
    })

    it('should give the time of the block that wrote the items when it rescues them', async () => {
      jest
        .spyOn(provider, 'waitForTransaction')
        .mockResolvedValue({ status: 1, blockNumber: latest - 10 } as any)
      await expect(chain.rescueItems(COLLECTION, ENTRIES)).resolves.toBe(
        Math.floor((now - 20 * 1000) / 1000) * 1000
      )
    })

    it('should give nothing when the items were not rescued in that time', async () => {
      jest.spyOn(provider, 'getLogs').mockResolvedValue([])
      await expect(
        chain.lastRescuedAt(COLLECTION, now - 30 * 60 * 1000)
      ).resolves.toBeUndefined()
    })
  })

  it('should send nothing when the simulation fails', async () => {
    simulate.mockImplementation(() => {
      throw new Error('CALLER_IS_NOT_A_MEMBER')
    })
    await expect(chain.approve(COLLECTION, ENTRIES)).rejects.toThrow(
      'NOT_A_MEMBER'
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('should fail with the reason when the relayer refuses', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ ok: false, message: 'quota exceeded' }),
    })
    await expect(chain.approve(COLLECTION, ENTRIES)).rejects.toThrow(
      'quota exceeded'
    )
  })

  it('should fail when the transaction reverts or is not mined in time', async () => {
    const wait = provider.waitForTransaction as jest.Mock
    wait.mockResolvedValueOnce({ status: 0 })
    await expect(chain.approve(COLLECTION, ENTRIES)).rejects.toThrow('reverted')
    wait.mockRejectedValueOnce(new Error('timeout exceeded'))
    await expect(chain.approve(COLLECTION, ENTRIES)).rejects.toThrow('timeout')
  })
})
