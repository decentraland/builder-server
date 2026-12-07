import fetch from 'node-fetch'
import { env } from 'decentraland-commons'
import { createConsoleLogComponent } from '@well-known-components/logger'

const SLACK_API_URL = 'https://slack.com/api'
const REQUEST_TIMEOUT_MS = 10 * 1000
const logger = createConsoleLogComponent().getLogger('Slack')

export type SlackBlock = {
  type: 'section' | 'header' | 'divider' | 'context' | 'actions'
  text?: { type: 'mrkdwn' | 'plain_text'; text: string }
  fields?: { type: 'mrkdwn' | 'plain_text'; text: string }[]
  elements?: Record<string, unknown>[]
}

export type SlackMessage = {
  /** Channel name or id. The bot must be a member of it. */
  channel: string
  /** Shown in notifications and by clients that cannot render blocks. */
  text: string
  blocks?: SlackBlock[]
  /** Posts the message as a reply in the thread of this root message. */
  thread_ts?: string
}

/** Where a posted message lives: the channel id (also when it was posted by name) and its ts. */
export type SlackMessageRef = { channel: string; ts: string }

export type SlackResult<T = {}> =
  | ({ ok: true } & T)
  | { ok: false; error: string }

export type SlackReaction = {
  /** Channel id: reactions do not take a channel name. */
  channel: string
  /** The ts of the message to react to. */
  timestamp: string
  /** Emoji name without colons. */
  name: string
}

// The thread's root is gone (deleted in Slack) or is not in that channel.
const MISSING_MESSAGE_ERRORS = ['thread_not_found', 'message_not_found']

export function isMissingMessageError(error: string): boolean {
  return MISSING_MESSAGE_ERRORS.includes(error)
}

/** Linear, unlike a whitespace regex around line breaks: the text is user input. */
export function toOneLine(text: string): string {
  return text
    .split(/[\r\n\u2028\u2029]/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' ')
}

/** Escapes the characters Slack parses as markup so user text cannot ping channels or disguise links. */
export function escapeSlackText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * Posts a message with the bot token in SLACK_BOT_TOKEN and answers where it landed, or undefined when it was not
 * posted. Best effort: an unset token skips the send, and any failure is logged, never thrown.
 */
export async function sendSlackMessage(
  message: SlackMessage
): Promise<SlackMessageRef | undefined> {
  const result = await postSlackMessage(message)
  return result.ok ? { channel: result.channel, ts: result.ts } : undefined
}

/** sendSlackMessage with Slack's error code, for callers that react to a missing thread. */
export async function postSlackMessage(
  message: SlackMessage
): Promise<SlackResult<SlackMessageRef>> {
  // The links name the collection and the person; Slack's previews of those pages only add noise.
  const result = await callSlack('chat.postMessage', message.channel, {
    ...message,
    unfurl_links: false,
    unfurl_media: false,
  })
  if (!result.ok) {
    return result
  }
  return { ok: true, channel: String(result.channel), ts: String(result.ts) }
}

/** Best effort; a reaction that is already there counts as added. */
export async function addReaction(
  reaction: SlackReaction
): Promise<SlackResult> {
  return callSlack('reactions.add', reaction.channel, reaction, [
    'already_reacted',
  ])
}

/** Best effort; a reaction that is not there counts as removed. */
export async function removeReaction(
  reaction: SlackReaction
): Promise<SlackResult> {
  return callSlack('reactions.remove', reaction.channel, reaction, [
    'no_reaction',
  ])
}

async function callSlack(
  method: string,
  channel: string,
  body: object,
  harmlessErrors: string[] = []
): Promise<SlackResult<Record<string, unknown>>> {
  const token = env.get('SLACK_BOT_TOKEN', '')
  if (!token) {
    return { ok: false, error: 'not_configured' }
  }

  try {
    const response = await fetch(`${SLACK_API_URL}/${method}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify(body),
      timeout: REQUEST_TIMEOUT_MS,
    })
    const result = parseSlackResponse(await response.text())
    if (result?.error && harmlessErrors.includes(result.error)) {
      return { ok: true }
    }
    if (!response.ok || !result?.ok) {
      const error = result?.error ?? `http_${response.status}`
      logger.warn(`Slack refused ${method} for ${channel}: ${error}`)
      return { ok: false, error }
    }
    return { ...result, ok: true }
  } catch (error) {
    logger.warn(
      `Error calling Slack's ${method} for ${channel}: ${
        (error as Error).message
      }`
    )
    return { ok: false, error: 'request_failed' }
  }
}

/** Slack answers JSON, but a proxy or outage can answer HTML; that still reads as a refusal. */
function parseSlackResponse(
  body: string
): ({ ok: boolean; error?: string } & Record<string, unknown>) | undefined {
  try {
    return JSON.parse(body)
  } catch (error) {
    return undefined
  }
}
