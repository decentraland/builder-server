import { v4 as uuid } from 'uuid'
import { Model, raw, SQL } from 'decentraland-server'
import { CollectionSlackThreadAttributes } from './CollectionSlackThread.types'

/** One row per review thread in the curators' channel; a collection's current thread is its newest row. */
export class CollectionSlackThread extends Model<CollectionSlackThreadAttributes> {
  static tableName = 'collection_slack_threads'
  static withTimestamps = false

  /** created_at comes from the database clock, so the newest thread is the same whichever instance recorded it. */
  static async record(
    collectionId: string,
    channelId: string,
    ts: string
  ): Promise<CollectionSlackThreadAttributes> {
    const rows = await this.query<CollectionSlackThreadAttributes>(SQL`
      INSERT INTO ${raw(
        this.tableName
      )} (id, collection_id, channel_id, ts, reactions)
        VALUES (${uuid()}, ${collectionId}, ${channelId}, ${ts}, ${[]})
        RETURNING *`)
    return rows[0]
  }

  static async findLatestByCollectionId(
    collectionId: string
  ): Promise<CollectionSlackThreadAttributes | undefined> {
    const threads = await this.query<CollectionSlackThreadAttributes>(SQL`
      SELECT *
        FROM ${raw(this.tableName)}
        WHERE collection_id = ${collectionId}
        ORDER BY created_at DESC, id DESC
        LIMIT 1`)
    return threads[0]
  }

  static async updateReactions(id: string, reactions: string[]): Promise<void> {
    await this.query(SQL`
      UPDATE ${raw(this.tableName)}
        SET reactions = ${reactions}
        WHERE id = ${id}`)
  }
}
