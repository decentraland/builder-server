import fetch from 'node-fetch'
import { Contract, ethers, utils } from 'ethers'
import { ContractName, getContract } from 'decentraland-transactions'
import { WalletSigner } from './kmsSigner'

const RECEIPT_TIMEOUT_MS = 5 * 60 * 1000
const RELAYER_TIMEOUT_MS = 2 * 60 * 1000
// Public nodes cap a log query's range; a day on Polygon is about 43k blocks.
const LOG_BLOCK_RANGE = 2000
const FIND_BLOCK_ATTEMPTS = 5

const META_TRANSACTION_TYPES = {
  MetaTransaction: [
    { name: 'nonce', type: 'uint256' },
    { name: 'from', type: 'address' },
    { name: 'functionSignature', type: 'bytes' },
  ],
}
const COMMITTEE_INTERFACE = new utils.Interface([
  'function getNonce(address user) view returns (uint256)',
  'function manageCollection(address collectionManager, address forwarder, address collection, bytes[] data)',
  'function executeMetaTransaction(address userAddress, bytes functionSignature, bytes32 sigR, bytes32 sigS, uint8 sigV) payable returns (bytes)',
])
const COMMITTEE_EVENTS = new utils.Interface([
  'event MetaTransactionExecuted(address userAddress, address relayerAddress, bytes functionSignature)',
])
const COLLECTION_EVENTS = new utils.Interface([
  'event RescueItem(uint256 indexed _itemId, string _contentHash, string _metadata)',
])
const COLLECTION_INTERFACE = new utils.Interface([
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function baseURI() view returns (string)',
  'function isApproved() view returns (bool)',
  'function itemsCount() view returns (uint256)',
  'function items(uint256) view returns (string rarity, uint256 maxSupply, uint256 totalSupply, uint256 price, address beneficiary, string metadata, string contentHash)',
  'function setApproved(bool value)',
  'function rescueItems(uint256[] itemIds, string[] contentHashes, string[] metadatas)',
])

export type OnChainCollection = {
  name: string
  symbol: string
  baseURI: string
  isApproved: boolean
  /** The content hash of every item, by token id. */
  contentHashes: Map<string, string>
}

export type RescueEntry = {
  tokenId: string
  contentHash: string
  metadata: string
}

function encodeRescue(entries: RescueEntry[]): string {
  return COLLECTION_INTERFACE.encodeFunctionData('rescueItems', [
    entries.map((entry) => entry.tokenId),
    entries.map((entry) => entry.contentHash),
    entries.map((entry) => entry.metadata),
  ])
}

/**
 * Reads the collection from the chain, and writes to it as a member of the Curators Committee. The wallet holds no
 * funds: Decentraland's relayer pays for what it signs.
 */
export class CommitteeChain {
  constructor(
    private provider: ethers.providers.BaseProvider,
    private signer: WalletSigner,
    private chainId: number,
    private relayerUrl: string
  ) {}

  async readCollection(address: string): Promise<OnChainCollection> {
    const contract = new Contract(address, COLLECTION_INTERFACE, this.provider)
    const [name, symbol, baseURI, isApproved, itemsCount] = await Promise.all([
      contract.name() as Promise<string>,
      contract.symbol() as Promise<string>,
      contract.baseURI() as Promise<string>,
      contract.isApproved() as Promise<boolean>,
      contract.itemsCount() as Promise<ethers.BigNumber>,
    ])
    const contentHashes = new Map<string, string>()
    for (let tokenId = 0; tokenId < itemsCount.toNumber(); tokenId++) {
      const item = await contract.items(tokenId)
      contentHashes.set(String(tokenId), item.contentHash)
    }
    return { name, symbol, baseURI, isApproved, contentHashes }
  }

  /** The collections this wallet changed through the Committee since `since`, as the chain records them. */
  async collectionsManagedSince(since: number): Promise<Set<string>> {
    const committee = getContract(ContractName.Committee, this.chainId).address
    const wallet = (await this.signer.getAddress()).toLowerCase()
    const latest = await this.provider.getBlockNumber()
    const topic = COMMITTEE_EVENTS.getEventTopic('MetaTransactionExecuted')
    const collections = new Set<string>()
    for (
      let fromBlock = await this.findBlockBefore(since, latest);
      fromBlock <= latest;
      fromBlock += LOG_BLOCK_RANGE
    ) {
      const logs = await this.provider.getLogs({
        address: committee,
        topics: [topic],
        fromBlock,
        toBlock: Math.min(fromBlock + LOG_BLOCK_RANGE - 1, latest),
      })
      for (const log of logs) {
        const { userAddress, functionSignature } = COMMITTEE_EVENTS.parseLog(
          log
        ).args
        if (String(userAddress).toLowerCase() === wallet) {
          const [, , collection] = COMMITTEE_INTERFACE.decodeFunctionData(
            'manageCollection',
            functionSignature
          )
          collections.add(String(collection).toLowerCase())
        }
      }
    }
    return collections
  }

  /** When the collection's items were last rescued, if it was after `since`: the time of that block. */
  async lastRescuedAt(
    address: string,
    since: number
  ): Promise<number | undefined> {
    const latest = await this.provider.getBlockNumber()
    let lastBlock: number | undefined
    for (
      let fromBlock = await this.findBlockBefore(since, latest);
      fromBlock <= latest;
      fromBlock += LOG_BLOCK_RANGE
    ) {
      const logs = await this.provider.getLogs({
        address,
        topics: [COLLECTION_EVENTS.getEventTopic('RescueItem')],
        fromBlock,
        toBlock: Math.min(fromBlock + LOG_BLOCK_RANGE - 1, latest),
      })
      for (const log of logs) {
        lastBlock = Math.max(lastBlock ?? 0, log.blockNumber)
      }
    }
    if (lastBlock === undefined) {
      return undefined
    }
    const { timestamp } = await this.provider.getBlock(lastBlock)
    return timestamp * 1000
  }

  /** Returns the time of the block that wrote them. */
  async rescueItems(address: string, entries: RescueEntry[]): Promise<number> {
    const block = await this.manageCollection(address, [encodeRescue(entries)])
    return (await this.provider.getBlock(block)).timestamp * 1000
  }

  /**
   * Opens the collection and, in the same transaction, writes all its items again: until then its creator can change
   * their texts through the contract.
   */
  async approve(address: string, entries: RescueEntry[]): Promise<void> {
    await this.manageCollection(address, [
      encodeRescue(entries),
      COLLECTION_INTERFACE.encodeFunctionData('setApproved', [true]),
    ])
  }

  private async manageCollection(
    address: string,
    calls: string[]
  ): Promise<number> {
    const committee = getContract(ContractName.Committee, this.chainId)
    const from = await this.signer.getAddress()
    const contract = new Contract(
      committee.address,
      COMMITTEE_INTERFACE,
      this.provider
    )
    const args = [
      getContract(ContractName.CollectionManager, this.chainId).address,
      getContract(ContractName.Forwarder, this.chainId).address,
      address,
      calls,
    ]
    // The relayer only says that a transaction would fail; simulated here, the contract says why.
    await contract.callStatic.manageCollection(...args, { from })

    const functionSignature = COMMITTEE_INTERFACE.encodeFunctionData(
      'manageCollection',
      args
    )
    const nonce = await contract.getNonce(from)
    const { r, s, v } = utils.splitSignature(
      await this.signer.signTypedData(
        {
          name: committee.name,
          version: committee.version,
          verifyingContract: committee.address,
          salt: utils.hexZeroPad(utils.hexlify(this.chainId), 32),
        },
        META_TRANSACTION_TYPES,
        { nonce, from, functionSignature }
      )
    )
    const txHash = await this.relay(
      from,
      committee.address,
      COMMITTEE_INTERFACE.encodeFunctionData('executeMetaTransaction', [
        from,
        functionSignature,
        r,
        s,
        v,
      ])
    )
    const receipt = await this.provider.waitForTransaction(
      txHash,
      1,
      RECEIPT_TIMEOUT_MS
    )
    if (receipt.status !== 1) {
      throw new Error(`the transaction ${txHash} reverted`)
    }
    return receipt.blockNumber
  }

  private async relay(
    from: string,
    contract: string,
    data: string
  ): Promise<string> {
    const response = await fetch(`${this.relayerUrl}/transactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        transactionData: { from, params: [contract, data] },
      }),
      timeout: RELAYER_TIMEOUT_MS,
    })
    const body = (await response.json().catch(() => ({}))) as {
      ok?: boolean
      message?: string
      txHash?: string
    }
    if (!response.ok || body.ok === false || !body.txHash) {
      throw new Error(
        `the relayer refused the transaction (${response.status}): ${
          body.message ?? 'no reason given'
        }`
      )
    }
    return body.txHash
  }

  /** A block mined no later than `since`, so the window read is never shorter than asked. */
  private async findBlockBefore(
    since: number,
    latest: number
  ): Promise<number> {
    // Polygon mines a block about every 2 s; stepping back a block a second overshoots whatever is missing.
    let block = Math.max(0, latest - Math.ceil((Date.now() - since) / 2000))
    for (let attempt = 0; attempt < FIND_BLOCK_ATTEMPTS; attempt++) {
      const { timestamp } = await this.provider.getBlock(block)
      const missingMs = timestamp * 1000 - since
      if (missingMs <= 0 || block === 0) {
        return block
      }
      block = Math.max(0, block - Math.ceil(missingMs / 1000))
    }
    throw new Error(
      `could not find a block mined before ${new Date(since).toISOString()}`
    )
  }
}
