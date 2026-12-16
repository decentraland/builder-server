import { Authenticator } from '@dcl/crypto'
import { Entity, EntityType } from '@dcl/schemas'
import { IFetchComponent } from '@well-known-components/interfaces'
import {
  ContentClient,
  downloadContent,
} from 'dcl-catalyst-client/dist/client/ContentClient'
import { buildEntityAndFile } from 'dcl-catalyst-client/dist/client/utils/DeploymentBuilder'
import { ApprovalPlanItem } from '../Curation/AutoApproval.types'
import { WalletSigner } from './kmsSigner'
import { hashEntity } from './verdict'

/** Deploys items to the Catalyst, which takes them from a Committee member once the chain has their hash. */
export class CatalystDeployer {
  constructor(
    private content: ContentClient,
    private fetcher: IFetchComponent,
    private signer: WalletSigner,
    private builderFilesUrl: string
  ) {}

  /** The items whose deployed entity is missing or is not the approved one. */
  async findItemsToDeploy(
    items: ApprovalPlanItem[]
  ): Promise<ApprovalPlanItem[]> {
    const entities = await this.content.fetchEntitiesByPointers(
      items.map((item) => item.metadata.id)
    )
    const entityByUrn = new Map<string, Entity>()
    for (const entity of entities) {
      for (const pointer of entity.pointers) {
        entityByUrn.set(pointer.toLowerCase(), entity)
      }
    }
    const toDeploy: ApprovalPlanItem[] = []
    for (const item of items) {
      const entity = entityByUrn.get(item.metadata.id.toLowerCase())
      if (!entity || (await hashDeployed(entity)) !== item.contentHash) {
        toDeploy.push(item)
      }
    }
    return toDeploy
  }

  async deploy(item: ApprovalPlanItem): Promise<void> {
    const { entity, entityFile } = await buildEntityAndFile({
      type: item.type === 'emote' ? EntityType.EMOTE : EntityType.WEARABLE,
      pointers: [item.metadata.id],
      timestamp: Date.now(),
      content: Object.entries(item.contents).map(([file, hash]) => ({
        file,
        hash,
      })),
      metadata: item.metadata,
    })
    const files = await this.downloadMissingFiles(item)
    files.set(entity.id, entityFile)
    await this.content.deploy({
      entityId: entity.id,
      files,
      authChain: Authenticator.createSimpleAuthChain(
        entity.id,
        await this.signer.getAddress(),
        await this.signer.signMessage(entity.id)
      ),
    })
  }

  private async downloadMissingFiles(
    item: ApprovalPlanItem
  ): Promise<Map<string, Uint8Array>> {
    const hashes = Array.from(new Set(Object.values(item.contents)))
    const files = new Map<string, Uint8Array>()
    for (const { cid, available } of await this.content.isContentAvailable(
      hashes
    )) {
      if (!available) {
        files.set(
          cid,
          await downloadContent(this.fetcher, this.builderFilesUrl, cid)
        )
      }
    }
    return files
  }
}

function hashDeployed(entity: Entity): Promise<string> {
  return hashEntity(
    entity.metadata,
    Object.fromEntries(entity.content.map(({ file, hash }) => [file, hash]))
  )
}
