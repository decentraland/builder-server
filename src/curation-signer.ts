import { ethers } from 'ethers'
import { createFetchComponent } from '@well-known-components/fetch-component'
import { createContentClient } from 'dcl-catalyst-client/dist/client/ContentClient'
import { BuilderClient } from './CurationSigner/builder'
import { CatalystDeployer } from './CurationSigner/catalyst'
import { CommitteeChain } from './CurationSigner/chain'
import { runJob } from './CurationSigner/job'
import { KmsSigner } from './CurationSigner/kmsSigner'
import { WorkQueue } from './CurationSigner/workQueue'
import { getMappedChainIdForCurrentChainName } from './ethereum/utils'
import { AUTOMATIC_APPROVAL_FEATURE_FLAG } from './Curation/AutoApproval.types'
import { isFeatureFlagEnabled } from './utils/features'

function requireEnv(name: string): string {
  const value = process.env[name]
  if (!value) {
    throw new Error(`${name} is not configured`)
  }
  return value
}

/**
 * The job that approves collections on-chain. It runs apart from the server, from the same image, because it is the
 * only one that can use the wallet; it has no database.
 */
async function main() {
  let isStopping = false
  // The approval under way goes on; killed halfway, it is picked up again from the queue.
  process.once('SIGTERM', () => {
    isStopping = true
  })

  const chainId = getMappedChainIdForCurrentChainName()
  const builderUrl = requireEnv('BUILDER_API_URL')
  const peerUrl = requireEnv('PEER_URL')
  const fetcher = createFetchComponent()
  const signer = new KmsSigner(requireEnv('KMS_KEY_ID'))
  const provider = new ethers.providers.StaticJsonRpcProvider(
    requireEnv('MATIC_RPC_URL'),
    chainId
  )
  if (Number(await provider.send('eth_chainId', [])) !== chainId) {
    throw new Error(`MATIC_RPC_URL is not a node of chain ${chainId}`)
  }

  await runJob({
    queue: new WorkQueue(
      requireEnv('WORK_QUEUE_URL'),
      Number(requireEnv('VISIBILITY_TIMEOUT_SECONDS'))
    ),
    builder: new BuilderClient(builderUrl, signer),
    chain: new CommitteeChain(
      provider,
      signer,
      chainId,
      requireEnv('TRANSACTIONS_API_URL')
    ),
    catalyst: new CatalystDeployer(
      createContentClient({
        url: `${peerUrl}/content`,
        fetcher,
      }),
      fetcher,
      signer,
      `${builderUrl}/v1/storage/contents`
    ),
    verdictSecret: requireEnv('VERDICT_SIGNING_SECRET'),
    collectionBaseURI: `${peerUrl}/lambdas/collections/standard/erc721/`,
    // A new process has no flags cached: if the service can't be read, they read off and nothing is approved.
    isEnabled: () => isFeatureFlagEnabled(AUTOMATIC_APPROVAL_FEATURE_FLAG),
    log: (message) => console.log(message),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    shouldStop: () => isStopping,
  })
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(`The approval job failed: ${(error as Error).message}`)
    process.exit(1)
  }
)
