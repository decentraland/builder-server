import { MigrationBuilder } from 'node-pg-migrate'

const tableName = 'collection_events'
const name = 'collection_events_approval_requested_idx'

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.createIndex(tableName, 'created_at', {
    name,
    where: "type = 'review.approval_requested'",
  })
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropIndex(tableName, 'created_at', { name })
}
