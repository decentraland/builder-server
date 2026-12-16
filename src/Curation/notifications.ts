import { isCommitteeMember } from '../Committee/utils'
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
    await postToCurationThread(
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
    await postToCurationThread(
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
    await postToCurationThread(collectionId, async (collection) => {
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
    await postToCurationThread(collectionId, async (collection) => {
      const curator = await describeAddress(curatorAddress, 'curator')
      const emoji = verdict === CurationStatus.APPROVED ? '✅' : '❌'
      return `${emoji} ${link(collection)} was ${verdict} by ${curator}.`
    })
  },

  async approvedAutomatically(collectionId: string): Promise<void> {
    await postToCurationThread(
      collectionId,
      async (collection) => `✅ ${link(collection)} was approved automatically.`
    )
  },

  async approvedDespiteRejection(collectionId: string): Promise<void> {
    await postToCurationThread(
      collectionId,
      async (collection) =>
        `⚠️ ${link(
          collection
        )} was rejected while its automatic approval was going through, and it is live. Disable it if it should not be.`
    )
  },

  async approvalFailed(collectionId: string, detail: string): Promise<void> {
    await postToCurationThread(
      collectionId,
      async (collection) =>
        `⚠️ The automatic approval of ${link(
          collection
        )} stopped (${escapeSlackText(
          toOneLine(detail)
        )}). It needs a curator, whose approval picks up where it stopped.`
    )
  },

  /** A creator wrote on the review timeline. Every line of the message is quoted, so none can pass as a channel line. */
  async commentPosted(
    collectionId: string,
    authorAddress: string,
    message: string
  ): Promise<void> {
    await postToCurationThread(collectionId, async (collection) => {
      const author = await describeAddress(authorAddress, 'creator')
      // One blank line at most between paragraphs: a comment of newlines must not flood the channel.
      const text = message
        .trim()
        .replace(/\r\n?|[\u2028\u2029]/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
      // Cut before escaping so an entity is never split.
      const cut =
        text.length > MAX_QUOTED_COMMENT_LENGTH
          ? `${text.slice(0, MAX_QUOTED_COMMENT_LENGTH)}…`
          : text
      const quote = escapeSlackText(cut)
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n')
      return `💬 New comment on ${link(collection)} by ${author}:\n${quote}`
    })
  },

  /** The automated review was not requested, so no result will follow in the channel. */
  async validationNotRequested(
    collectionId: string,
    reason: string
  ): Promise<void> {
    await postToCurationThread(
      collectionId,
      async (collection) =>
        `⚠️ No automated review for ${link(
          collection
        )}: ${reason}. It needs a curator review without it.`
    )
  },
}
