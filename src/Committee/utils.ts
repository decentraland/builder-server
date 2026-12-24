import { createConsoleLogComponent } from '@well-known-components/logger'
import { HTTPError, STATUS_CODES } from '../common/HTTPError'
import { collectionAPI } from '../ethereum/api/collection'
import { AccountFragment } from '../ethereum/api/fragments'
import { isErrorWithMessage } from '../utils/errors'
import { isCommitteeMemberOnChain } from './blockchain'

const UPDATE_FREQUENCY = 1 * 60 * 60 * 1000 // An hour

const logger = createConsoleLogComponent().getLogger('Committee')

let committee: AccountFragment[] = []
let updatedAt = 0

async function updateCommittee(): Promise<AccountFragment[]> {
  committee = await collectionAPI.fetchCommittee()
  updatedAt = Date.now()
  return committee
}

function logFailure(message: string, error: unknown) {
  logger.error(
    `${message}: ${isErrorWithMessage(error) ? error.message : error}`
  )
}

/** The current members. While the subgraph fails, the last known ones that the contract still recognizes. */
export async function getCommittee(): Promise<AccountFragment[]> {
  try {
    return await updateCommittee()
  } catch (error) {
    logFailure('Could not fetch the committee from the subgraph', error)
  }

  const lastKnown = committee
  if (lastKnown.length > 0) {
    try {
      const areMembers = await Promise.all(
        lastKnown.map(({ address }) => isCommitteeMemberOnChain(address))
      )
      return lastKnown.filter((_, index) => areMembers[index])
    } catch (error) {
      logFailure('Could not check the committee on chain', error)
    }
  }

  throw new HTTPError(
    'The committee is not available',
    {},
    STATUS_CODES.serviceUnavailable
  )
}

/** Nobody is a member when neither the subgraph nor the contract can tell, so owners keep their own access. */
export async function isCommitteeMember(address: string): Promise<boolean> {
  if (Date.now() - updatedAt >= UPDATE_FREQUENCY) {
    try {
      await updateCommittee()
    } catch (error) {
      logFailure('Could not fetch the committee from the subgraph', error)
      try {
        return await isCommitteeMemberOnChain(address)
      } catch (error) {
        logFailure('Could not check the committee on chain', error)
        return false
      }
    }
  }

  return committee.some((member) => member.address === address)
}
