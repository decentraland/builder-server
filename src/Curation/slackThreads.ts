import { env } from 'decentraland-commons'
import { createConsoleLogComponent } from '@well-known-components/logger'
import { Collection } from '../Collection/Collection.model'
import { CollectionAttributes } from '../Collection/Collection.types'
import {
  addReaction,
  isMissingMessageError,
  postSlackMessage,
  removeReaction,
} from '../Slack'
import { isTPCollection } from '../utils/urn'
import {
  CollectionSlackThread,
  CollectionSlackThreadAttributes,
} from './CollectionSlackThread'
import { withCollectionLock } from './collectionLock'
import { ValidationSlackThread } from './AutoCuration.types'
import { collectionLink, describeAddress } from './slack'
import { getCurationReactions } from './slackReactions'

const CHANNEL_KEY = 'SLACK_CURATION_CHANNEL'
// The validator request waits this long for a notice being posted; past it the run goes without the thread.
const VALIDATION_THREAD_WAIT_MS = 2000
const CHANNEL_ID_PATTERN = /^[CG][A-Z0-9]{6,}$/
const logger = createConsoleLogComponent().getLogger('CurationSlackThreads')

/**
 * `reply` posts in the collection's current review thread; `newThread` posts the notice as the root of a new one,
 * which becomes the current thread.
 */
export type ThreadPlacement = 'reply' | 'newThread'

// The configured channel may be a name, and Slack only answers ids: learned from every post to it.
const channelIds = new Map<string, string>()

/**
 * Posts a curation notice in the collection's review thread and syncs the root's reactions, also when there is no
 * text to post. Best effort, never throws. The thread lock is taken before the first await, so notices fired in
 * order within a request are posted in that order.
 */
export function postToCurationThread(
  collectionId: string,
  buildText: (collection: CollectionAttributes) => Promise<string | undefined>,
  placement: ThreadPlacement = 'reply'
): Promise<void> {
  const channel = env.get(CHANNEL_KEY, '')
  if (!channel) {
    return Promise.resolve()
  }
  return withThreadLock(collectionId, 'posting a notice', async () => {
    const collection = await Collection.findOne<CollectionAttributes>(
      collectionId
    )
    if (!collection) {
      return
    }
    const text = await buildText(collection)
    // A new review with nothing to announce has no thread of its own: the previous review's root keeps its final state.
    if (!text && placement === 'newThread') {
      return
    }
    const thread = !text
      ? await CollectionSlackThread.findLatestByCollectionId(collectionId)
      : placement === 'newThread'
      ? await startThread(collection, channel, text)
      : await reply(collection, channel, text)
    if (thread) {
      await syncThreadReactions(collection, thread)
    }
  }).then(() => undefined)
}

export function notifyCurationSlack(
  collectionId: string,
  text: string
): Promise<void> {
  return postToCurationThread(collectionId, async () => text)
}

/** Recomputes the current thread's reactions from the collection's state. Best effort, never throws. */
export function syncCurationThread(collectionId: string): Promise<void> {
  if (!env.get(CHANNEL_KEY, '')) {
    return Promise.resolve()
  }
  return withThreadLock(collectionId, 'syncing its reactions', async () => {
    const [collection, thread] = await Promise.all([
      Collection.findOne<CollectionAttributes>(collectionId),
      CollectionSlackThread.findLatestByCollectionId(collectionId),
    ])
    if (collection && thread) {
      await syncThreadReactions(collection, thread)
    }
  }).then(() => undefined)
}

/**
 * The thread the validator job replies in: the stored one, waiting briefly for a notice being posted so a new review's
 * root is there. It posts nothing to Slack, since it delays the request to the validator. Undefined without a thread.
 */
export async function getValidationThread(
  collectionId: string
): Promise<ValidationSlackThread | undefined> {
  const channel = env.get(CHANNEL_KEY, '')
  if (!channel) {
    return undefined
  }
  const lookup = withThreadLock(
    collectionId,
    'preparing the validation thread',
    async () => {
      const collection = await Collection.findOne<CollectionAttributes>(
        collectionId
      )
      return collection ? findCurrentThread(collection.id, channel) : undefined
    }
  )
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), VALIDATION_THREAD_WAIT_MS)
  })
  const thread = await Promise.race([lookup, timeout]).finally(
    () => timer && clearTimeout(timer)
  )
  return thread
    ? { channel: thread.channel_id, threadTs: thread.ts }
    : undefined
}

/**
 * Its own lock key: Slack calls take seconds and must not hold the collection's curation writes, and a notice may be
 * sent while that lock is held.
 */
async function withThreadLock<T>(
  collectionId: string,
  action: string,
  task: () => Promise<T>
): Promise<T | undefined> {
  try {
    return await withCollectionLock(`slack-thread:${collectionId}`, task)
  } catch (error) {
    logger.warn(
      `Error ${action} in the Slack thread of collection ${collectionId}: ${
        (error as Error).message
      }`
    )
    return undefined
  }
}

function getChannelId(channel: string): string | undefined {
  return CHANNEL_ID_PATTERN.test(channel) ? channel : channelIds.get(channel)
}

/** The newest thread, unless it is known to be in another channel than the configured one. */
async function findCurrentThread(
  collectionId: string,
  channel: string
): Promise<CollectionSlackThreadAttributes | undefined> {
  const thread = await CollectionSlackThread.findLatestByCollectionId(
    collectionId
  )
  const channelId = getChannelId(channel)
  return thread && (!channelId || channelId === thread.channel_id)
    ? thread
    : undefined
}

async function findOrStartThread(
  collection: CollectionAttributes,
  channel: string
): Promise<CollectionSlackThreadAttributes | undefined> {
  return (
    (await findCurrentThread(collection.id, channel)) ??
    startThread(collection, channel, await buildRootText(collection))
  )
}

async function startThread(
  collection: CollectionAttributes,
  channel: string,
  text: string
): Promise<CollectionSlackThreadAttributes | undefined> {
  const root = await postSlackMessage({ channel, text })
  if (!root.ok) {
    return undefined
  }
  channelIds.set(channel, root.channel)
  return CollectionSlackThread.record(collection.id, root.channel, root.ts)
}

/** A collection published before threads existed, or whose thread is gone, gets a short root to reply under. */
async function buildRootText(
  collection: CollectionAttributes
): Promise<string> {
  const emoji = isTPCollection(collection) ? '📦' : '🎨'
  const creator = await describeAddress(collection.eth_address, 'creator')
  return `${emoji} Review of ${collectionLink(collection)} by ${creator}`
}

async function reply(
  collection: CollectionAttributes,
  channel: string,
  text: string
): Promise<CollectionSlackThreadAttributes | undefined> {
  let thread = await findOrStartThread(collection, channel)
  if (!thread) {
    return undefined
  }
  let posted = await postSlackMessage({ channel, text, thread_ts: thread.ts })
  if (!posted.ok && isMissingMessageError(posted.error)) {
    logger.info(
      `The Slack thread ${thread.ts} of collection ${collection.id} is gone (${posted.error}): starting a new one`
    )
    await CollectionSlackThread.delete({ id: thread.id })
    thread = await startThread(
      collection,
      channel,
      await buildRootText(collection)
    )
    if (!thread) {
      return undefined
    }
    posted = await postSlackMessage({ channel, text, thread_ts: thread.ts })
  }
  if (!posted.ok) {
    return thread
  }
  channelIds.set(channel, posted.channel)
  // Replies go to the configured channel, so only Slack's answer tells that it moved since the thread started: the
  // message landed in the new channel without its thread, and becomes the root of the next one.
  if (posted.channel !== thread.channel_id) {
    return CollectionSlackThread.record(
      collection.id,
      posted.channel,
      posted.ts
    )
  }
  return thread
}

/** Diffs the reactions the collection's state calls for against the ones the bot set, and stores what Slack took. */
async function syncThreadReactions(
  collection: CollectionAttributes,
  thread: CollectionSlackThreadAttributes
): Promise<void> {
  const wanted: string[] = await getCurationReactions(collection)
  const current = thread.reactions ?? []
  const reactions = current.filter((name) => wanted.includes(name))
  const target = { channel: thread.channel_id, timestamp: thread.ts }

  for (const name of current.filter((name) => !wanted.includes(name))) {
    const result = await removeReaction({ ...target, name })
    if (!result.ok) {
      if (isMissingMessageError(result.error)) {
        return dropThread(collection, thread, result.error)
      }
      reactions.push(name)
    }
  }
  for (const name of wanted.filter((name) => !current.includes(name))) {
    const result = await addReaction({ ...target, name })
    if (result.ok) {
      reactions.push(name)
    } else if (isMissingMessageError(result.error)) {
      return dropThread(collection, thread, result.error)
    }
  }

  const changed =
    reactions.length !== current.length ||
    reactions.some((name) => !current.includes(name))
  if (changed) {
    await CollectionSlackThread.updateReactions(thread.id, reactions)
  }
}

/** The next notice starts a new thread. */
async function dropThread(
  collection: CollectionAttributes,
  thread: CollectionSlackThreadAttributes,
  error: string
): Promise<void> {
  logger.info(
    `The Slack thread ${thread.ts} of collection ${collection.id} is gone (${error}): dropping it`
  )
  await CollectionSlackThread.delete({ id: thread.id })
}
