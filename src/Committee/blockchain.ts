import { ContractName, getContract } from 'decentraland-transactions'
import { Contract, providers, utils } from 'ethers'
import { getMappedChainIdForCurrentChainName } from '../ethereum/utils'
import { getRpcUrl } from '../utils/eth'

// ethers waits two minutes by default, longer than the requests that depend on this answer.
const RPC_TIMEOUT_MS = 5000

/** Asks the Committee contract, which tells if an address is a member but can't list its members. */
export async function isCommitteeMemberOnChain(
  address: string
): Promise<boolean> {
  // ethers would resolve anything else as an ENS name.
  if (!utils.isHexString(address, 20)) {
    return false
  }

  const chainId = getMappedChainIdForCurrentChainName()
  const committee = getContract(ContractName.Committee, chainId)
  const provider = new providers.StaticJsonRpcProvider(
    // A single attempt: ethers keeps retrying a throttled request even after the timeout.
    { url: getRpcUrl(), timeout: RPC_TIMEOUT_MS, throttleLimit: 1 },
    chainId
  )
  const contract = new Contract(committee.address, committee.abi, provider)

  try {
    return await contract.members(address)
  } catch (error) {
    // ethers reports a failing node as a reverted call, with the node's URL in the message.
    const { reason, code } = (error as any).error ?? error
    throw new Error(`The Committee contract can't be read: ${reason ?? code}`)
  }
}
