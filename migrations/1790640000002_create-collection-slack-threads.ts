import { MigrationBuilder } from 'node-pg-migrate'
import { Collection } from '../src/Collection'

const tableName = 'collection_slack_threads'

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.createTable(tableName, {
    id: { type: 'UUID', primaryKey: true, notNull: true },
    collection_id: {
      type: 'UUID',
      notNull: true,
      references: Collection.tableName,
      onDelete: 'CASCADE',
    },
    channel_id: { type: 'TEXT', notNull: true },
    ts: { type: 'TEXT', notNull: true },
    reactions: { type: 'TEXT[]', notNull: true, default: '{}' },
    created_at: {
      type: 'TIMESTAMP',
      notNull: true,
      default: pgm.func('now()'),
    },
  })

  pgm.createIndex(
    tableName,
    ['collection_id', { name: 'created_at', sort: 'DESC' }],
    { name: 'collection_slack_threads_collection_created_idx' }
  )
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropTable(tableName)
}
