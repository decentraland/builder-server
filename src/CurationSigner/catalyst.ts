import { Authenticator } from '@dcl/crypto'
import { EmoteDataADR74, Entity, EntityType } from '@dcl/schemas'
import { IFetchComponent } from '@well-known-components/interfaces'
import {
  ContentClient,
  downloadContent,
} from 'dcl-catalyst-client/dist/client/ContentClient'
import { buildEntityAndFile } from 'dcl-catalyst-client/dist/client/utils/DeploymentBuilder'
import { ApprovalPlanItem } from '../Curation/AutoApproval.types'
import { ApprovalRefusedError } from './errors'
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

  /** The items whose deployed entity is missing, is not the approved one, or is older than `notBefore`. */
  async findItemsToDeploy(
    items: ApprovalPlanItem[],
    notBefore = 0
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
      if (
        !entity ||
        entity.timestamp < notBefore ||
        (await hashDeployed(entity)) !== item.contentHash
      ) {
        toDeploy.push(item)
      }
    }
    return toDeploy
  }

  /** Whether an emote's models have a prop armature, read from its validated files: the on-chain metadata says it. */
  async hasProps(item: ApprovalPlanItem): Promise<boolean> {
    if (item.type !== 'emote') {
      return false
    }
    const data = (item.metadata as { emoteDataADR74: EmoteDataADR74 })
      .emoteDataADR74
    for (const { mainFile } of data.representations) {
      const hash = item.contents[mainFile]
      const file =
        hash &&
        (await downloadContent(this.fetcher, this.builderFilesUrl, hash))
      if (file && readsAsPropArmature(item, file)) {
        return true
      }
    }
    return false
  }

  async deploy(item: ApprovalPlanItem, timestamp: number): Promise<void> {
    const { entity, entityFile } = await buildEntityAndFile({
      type: item.type === 'emote' ? EntityType.EMOTE : EntityType.WEARABLE,
      pointers: [item.metadata.id],
      timestamp,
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
      // `@dcl/crypto` and `dcl-catalyst-client` resolve different copies of `@dcl/schemas`, so their
      // `AuthChain` types are structurally distinct though the value is identical. Cast across that
      // boundary; the runtime shape is the same.
      authChain: Authenticator.createSimpleAuthChain(
        entity.id,
        await this.signer.getAddress(),
        await this.signer.signMessage(entity.id)
      ) as any,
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

const PROP_ARMATURE_NAME = 'Armature_Prop'

function readsAsPropArmature(
  item: ApprovalPlanItem,
  file: Uint8Array
): boolean {
  try {
    return hasPropArmature(file)
  } catch (error) {
    // Reading it again gives the same answer.
    throw new ApprovalRefusedError(
      `the model of item ${item.itemId} could not be read: ${
        (error as Error).message
      }`
    )
  }
}

/** Reads the node names of a binary or text glTF. */
export function hasPropArmature(file: Uint8Array): boolean {
  const bytes = Buffer.from(file)
  const isBinary = bytes.toString('utf8', 0, 4) === 'glTF'
  const json = isBinary
    ? bytes.toString('utf8', 20, 20 + bytes.readUInt32LE(12))
    : bytes.toString('utf8')
  const { nodes = [] } = JSON.parse(json) as { nodes?: { name?: string }[] }
  return nodes.some(({ name }) => name === PROP_ARMATURE_NAME)
}

function hashDeployed(entity: Entity): Promise<string> {
  return hashEntity(
    entity.metadata,
    Object.fromEntries(entity.content.map(({ file, hash }) => [file, hash]))
  )
}
