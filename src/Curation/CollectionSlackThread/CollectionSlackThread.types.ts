export type CollectionSlackThreadAttributes = {
  id: string
  collection_id: string
  /** The Slack channel id (C…), as Slack answers it, not the configured name. */
  channel_id: string
  /** The root message's ts, which Slack uses as the thread id. */
  ts: string
  /** The reactions the bot set on the root, so it can remove them without reading them back. */
  reactions: string[]
  created_at: Date
}
