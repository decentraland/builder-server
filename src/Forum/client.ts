import fetch, { RequestInit, Response } from 'node-fetch'
import { env } from 'decentraland-commons'
import { DuplicatedForumPostTitleError } from './Forum.errors'
import {
  CreateResponse,
  CreateSuccess,
  ForumPost,
  UpsertPostResult,
} from './Forum.types'

const FORUM_URL = env.get('FORUM_URL', '')
const FORUM_API_KEY = env.get('FORUM_API_KEY', '')
const FORUM_API_USERNAME = env.get('FORUM_API_USERNAME', '')
const FORUM_CATEGORY = env.get('FORUM_CATEGORY')
const FORUM_REQUEST_TIMEOUT_MS = 10000
const DUPLICATED_TITLE_ERROR = 'Title has already been used'
const FORUM_CONNECT_RETRIES = 2
const FORUM_CONNECT_RETRY_DELAY_MS = 500
// Failures raised before a connection exists, so the forum never received the request and a retry cannot duplicate it:
// a refused or timed out `connect`, a DNS failure, or a dual-stack attempt, which rejects with an empty reason.
// Request timeouts, resets and read errors are left out: the forum may have processed those.
const CONNECT_FAILURE = /^ failed, reason: ($|connect |getaddrinfo )/

type SystemFetchError = Error & { type?: string; code?: string }

// The message must name the requested URL: a failure on a redirect's target means the forum already answered.
const isConnectError = (error: unknown, url: string): boolean => {
  const prefix = `request to ${url}`
  return (
    error instanceof Error &&
    (error as SystemFetchError).type === 'system' &&
    error.message.startsWith(prefix) &&
    CONNECT_FAILURE.test(error.message.slice(prefix.length))
  )
}

async function fetchForum(url: string, init: RequestInit): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetch(url, init)
    } catch (error) {
      if (isConnectError(error, url) && attempt < FORUM_CONNECT_RETRIES) {
        await new Promise((resolve) =>
          setTimeout(resolve, FORUM_CONNECT_RETRY_DELAY_MS * (attempt + 1))
        )
        continue
      }
      // The code is the only clue left when the reason is empty.
      const code = (error as SystemFetchError | undefined)?.code
      if (error instanceof Error && code && !error.message.includes(code)) {
        error.message = `${error.message} (${code})`
      }
      throw error
    }
  }
}

const postLink = ({ topic_slug, topic_id }: CreateSuccess) =>
  `${FORUM_URL}/t/${topic_slug}/${topic_id}`

async function readForumResponse(response: Response): Promise<CreateResponse> {
  const body = await response.text()
  try {
    return JSON.parse(body)
  } catch {
    return {
      action: 'error',
      errors: [body.slice(0, 200) || response.statusText],
    }
  }
}

export async function createPost(
  post: Pick<ForumPost, 'title' | 'raw'>
): Promise<UpsertPostResult> {
  const forumPost = {
    title: sanitizeTitle(post.title),
    raw: post.raw,
    category: FORUM_CATEGORY,
  }

  const response: Response = await fetchForum(`${FORUM_URL}/posts.json`, {
    timeout: FORUM_REQUEST_TIMEOUT_MS,
    headers: {
      'Api-Key': FORUM_API_KEY,
      'Content-Type': 'application/json',
    },
    method: 'POST',
    body: JSON.stringify(forumPost),
  })

  const result = await readForumResponse(response)

  if (result.errors?.some((error) => error.includes(DUPLICATED_TITLE_ERROR))) {
    throw new DuplicatedForumPostTitleError(forumPost.title)
  }

  if (!response.ok || result.errors !== undefined) {
    throw new Error(
      `Error creating the post: ${
        result.errors?.join(', ') ?? response.statusText
      }`
    )
  }

  return { id: result.id, link: postLink(result) }
}

export async function createAssigneeEventPost(
  topicId: number,
  raw: string
): Promise<void> {
  const response: Response = await fetchForum(`${FORUM_URL}/posts.json`, {
    timeout: FORUM_REQUEST_TIMEOUT_MS,
    headers: {
      'Api-Key': FORUM_API_KEY,
      'Content-Type': 'application/json',
    },
    method: 'POST',
    body: JSON.stringify({ topic_id: topicId, raw }),
  })

  const result = await readForumResponse(response)

  if (!response.ok || result.errors !== undefined) {
    throw new Error(
      `Error creating the assignee post for topic ${topicId}: ${
        result.errors?.join(', ') ?? response.statusText
      }`
    )
  }
}

export async function getPost(
  id: number
): Promise<Pick<ForumPost, 'raw' | 'topic_id'>> {
  const response: Response = await fetchForum(`${FORUM_URL}/posts/${id}.json`, {
    timeout: FORUM_REQUEST_TIMEOUT_MS,
    headers: {
      'Api-Key': FORUM_API_KEY,
      'Api-Username': FORUM_API_USERNAME,
      'Content-Type': 'application/json',
    },
  })

  if (!response.ok) {
    throw new Error(`Error fetching the post ${id}: ${response.statusText}`)
  }

  try {
    return await response.json()
  } catch {
    throw new Error(`Error fetching the post ${id}: invalid response body`)
  }
}

export async function updatePost(
  id: number,
  rawPost: ForumPost['raw']
): Promise<UpsertPostResult> {
  const response: Response = await fetchForum(`${FORUM_URL}/posts/${id}.json`, {
    timeout: FORUM_REQUEST_TIMEOUT_MS,
    headers: {
      'Api-Key': FORUM_API_KEY,
      'Api-Username': FORUM_API_USERNAME,
      'Content-Type': 'application/json',
    },
    method: 'PUT',
    body: JSON.stringify({ raw: rawPost }),
  })

  const result = await readForumResponse(response)

  if (!response.ok || result.errors !== undefined) {
    throw new Error(
      `Error updating the post ${JSON.stringify(id)}: ${
        result.errors?.join(', ') ?? response.statusText
      }`
    )
  }

  return { id, link: postLink(result) }
}

function sanitizeTitle(title: string) {
  return removeEmojis(title)
}

export function removeEmojis(text: string) {
  return text.replace(
    /([\u2700-\u27BF]|[\uE000-\uF8FF]|\uD83C[\uDC00-\uDFFF]|\uD83D[\uDC00-\uDFFF]|[\u2011-\u26FF]|\uD83E[\uDD10-\uDDFF])/g,
    ''
  )
}
