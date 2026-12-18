import { Model, raw, SQL } from 'decentraland-server'
import { Item } from '../../Item'
import { VALIDATOR_REVIEWER } from '../AutoCuration.types'
import { CurationStatus, CurationType } from '../Curation.types'
import { CollectionCurationAttributes } from './CollectionCuration.types'

export class CollectionCuration extends Model<CollectionCurationAttributes> {
  static tableName = 'collection_curations'
  static type = CurationType.COLLECTION

  static async findLatestByCollectionId(
    collectionId: string
  ): Promise<CollectionCurationAttributes | undefined> {
    const curations = await this.query<CollectionCurationAttributes>(SQL`
      SELECT *
        FROM ${raw(this.tableName)}
        WHERE collection_id = ${collectionId}
        ORDER BY created_at DESC
        LIMIT 1`)
    return curations[0]
  }

  /** The latest request a curator approved or rejected. Rows older than `reviewed_by` were all decided by curators. */
  static async findLatestDecidedByCurator(
    collectionId: string
  ): Promise<CollectionCurationAttributes | undefined> {
    const curations = await this.query<CollectionCurationAttributes>(SQL`
      SELECT *
        FROM ${raw(this.tableName)}
        WHERE collection_id = ${collectionId}
          AND status = ANY(${[
            CurationStatus.APPROVED,
            CurationStatus.REJECTED,
          ]})
          AND reviewed_by IS DISTINCT FROM ${VALIDATOR_REVIEWER}
        ORDER BY created_at DESC
        LIMIT 1`)
    return curations[0]
  }

  static async updateByItemId(itemId: string): Promise<{ rowCount: number }> {
    const columns = await this.query(SQL`
      UPDATE ${raw(CollectionCuration.tableName)} as collection_curations
      SET updated_at = ${new Date()}
      FROM ${raw(Item.tableName)} as items
      WHERE collection_curations.collection_id = items.collection_id
        AND items.id = ${itemId}`)

    return columns.length > 0 ? columns[0].rowCount : 0
  }
}
