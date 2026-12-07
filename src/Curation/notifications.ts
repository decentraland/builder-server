import { isCommitteeMember } from '../Committee/utils'
import { CollectionAttributes } from '../Collection/Collection.types'
import { isTPCollection } from '../utils/urn'
import { CurationStatus } from './Curation.types'
import {
  collectionLink as link,
  describeAddress,
  escapeSlackText,
  toOneLine,
} from './slack'
import { postToCurationThread, ThreadPlacement } from './slackThreads'

const MAX_QUOTED_COMMENT_LENGTH = 300

export type CurationVerdict = CurationStatus.APPROVED | CurationStatus.REJECTED

/**
 * Messages for the curators' Slack channel, each in the collection's review thread. Every method is best effort and
 * never throws, so callers can fire and forget them.
 */
export const curationNotifications = {
  /** A collection (or a batch of Third Party items) was published and waits for its first review. */
  async collectionPublished(
    collectionId: string,
    itemCount: number,
    publisherAddress: string
  ): Promise<void> {
    await notify(
      collectionId,
      async (collection) => {
        const publisher = await describeAddress(publisherAddress, 'creator')
        const items = `${itemCount} ${itemCount === 1 ? 'item' : 'items'}`
        return isTPCollection(collection)
          ? `📦 New Third Party items ready for review: ${link(
              collection
            )} by ${publisher} (${items}).`
          : `🎨 New collection ready for review: ${link(
              collection
            )} by ${publisher} (${items}).`
      },
      'newThread'
    )
  },

  /**
   * A creator opened a review request after a rejection ("request review again"), which stays in the review's
   * thread, or an approval ("publish changes"), which is a new review and starts a new thread. A collection's first
   * request is announced by the publish notice instead.
   */
  async reviewRequested(
    collectionId: string,
    previousStatus: CurationStatus | undefined,
    requesterAddress: string
  ): Promise<void> {
    const placement: ThreadPlacement =
      previousStatus === CurationStatus.APPROVED ? 'newThread' : 'reply'
    await notify(
      collectionId,
      async (collection) => {
        const isOwner =
          collection.eth_address.toLowerCase() ===
          requesterAddress.toLowerCase()
        if (!isOwner && (await isCommitteeMember(requesterAddress))) {
          return undefined
        }
        const requester = await describeAddress(requesterAddress, 'creator')
        return previousStatus === CurationStatus.REJECTED
          ? `🔁 Review requested again for ${link(
              collection
            )} by ${requester} after a rejection.`
          : `✏️ Changes submitted for review on ${link(
              collection
            )} by ${requester}.`
      },
      placement
    )
  },

  async assigneeChanged(
    collectionId: string,
    assignee: string | null,
    actorAddress: string
  ): Promise<void> {
    await notify(collectionId, async (collection) => {
      if (!assignee) {
        const actor = await describeAddress(actorAddress, 'curator')
        return `👤 ${link(collection)} was unassigned by ${actor}.`
      }
      if (assignee.toLowerCase() === actorAddress.toLowerCase()) {
        const curator = await describeAddress(assignee, 'curator')
        return `👤 ${link(collection)} was assigned to ${curator}.`
      }
      const [actor, curator] = await Promise.all([
        describeAddress(actorAddress, 'curator'),
        describeAddress(assignee, 'curator'),
      ])
      return `👤 ${link(collection)} was assigned to ${curator} by ${actor}.`
    })
  },

  async verdictGiven(
    collectionId: string,
    verdict: CurationVerdict,
    curatorAddress: string
  ): Promise<void> {
    await notify(collectionId, async (collection) => {
      const curator = await describeAddress(curatorAddress, 'curator')
      const emoji = verdict === CurationStatus.APPROVED ? '✅' : '❌'
      return `${emoji} ${link(collection)} was ${verdict} by ${curator}.`
    })
  },

  /** A creator wrote on the review timeline. The message is quoted on one line so it cannot forge channel lines. */
  async commentPosted(
    collectionId: string,
    authorAddress: string,
    message: string
  ): Promise<void> {
    await notify(collectionId, async (collection) => {
      const author = await describeAddress(authorAddress, 'creator')
      const line = toOneLine(message)
      // Cut before escaping so an entity is never split.
      const quote =
        line.length > MAX_QUOTED_COMMENT_LENGTH
          ? `${line.slice(0, MAX_QUOTED_COMMENT_LENGTH)}…`
          : line
      return `💬 New comment on ${link(
        collection
      )} by ${author}: ${escapeSlackText(quote)}`
    })
  },

  /** The automated review was not requested, so no result will follow in the channel. */
  async validationNotRequested(
    collectionId: string,
    reason: string
  ): Promise<void> {
    await notify(
      collectionId,
      async (collection) =>
        `⚠️ No automated review for ${link(
          collection
        )}: ${reason}. It needs a curator review without it.`
    )
  },
}

function notify(
  collectionId: string,
  buildText: (collection: CollectionAttributes) => Promise<string | undefined>,
  placement?: ThreadPlacement
): Promise<void> {
  return postToCurationThread(collectionId, buildText, placement)
}
