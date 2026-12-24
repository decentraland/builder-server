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
  if (!utils.isAddress(address)) {
    return false
  }

  const chainId = getMappedChainIdForCurrentChainName()
  const committee = getContract(ContractName.Committee, chainId)
  const provider = new providers.StaticJsonRpcProvider(
    { url: getRpcUrl(), timeout: RPC_TIMEOUT_MS },
    chainId
  )

  return new Contract(committee.address, committee.abi, provider).members(
    address
  )
}
