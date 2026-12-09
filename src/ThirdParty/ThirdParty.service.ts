import { thirdPartyAPI } from '../ethereum/api/thirdParty'
import { LinkedContract } from '../ethereum/api/fragments'
import { ItemCuration } from '../Curation/ItemCuration'
import {
  ThirdParty,
  ThirdPartyMetadata,
  UpdateVirtualThirdPartyBody,
} from './ThirdParty.types'
import {
  convertThirdPartyMetadataToRawMetadata,
  convertVirtualThirdPartyToThirdParty,
  hasManager,
  isSameContract,
  parseRawMetadata,
  toThirdParty,
} from './utils'
import {
  NonExistentThirdPartyError,
  OnlyDeletableIfOnGraphError,
  UnauthorizedThirdPartyManagerError,
} from './ThirdParty.errors'
import { VirtualThirdParty } from './VirtualThirdParty.model'
import { VirtualThirdPartyAttributes } from './VirtualThirdParty.types'

export class ThirdPartyService {
  // Virtual Third Party methods
  static async createVirtualThirdParty(
    id: string,
    managers: string[],
    metadata: ThirdPartyMetadata,
    isProgrammatic?: boolean
  ): Promise<ThirdParty> {
    const raw_metadata = convertThirdPartyMetadataToRawMetadata(
      metadata.name,
      metadata.description,
      metadata.contracts
    )
    await VirtualThirdParty.create({ id, managers, raw_metadata })
    return convertVirtualThirdPartyToThirdParty({
      id,
      managers,
      raw_metadata: raw_metadata,
      isProgrammatic: !!isProgrammatic,
    })
  }

  /**
   * Makes a virtual third party list `next` in place of `previous`, keeping its sibling collections' contracts, so
   * the first publish registers them all. Nothing is written when the list already reads that way. The virtual row
   * outlives on-chain registration (only a manual delete removes it) but readers ignore it once the registry has the
   * record, so the rewrite is harmless then.
   */
  static async syncVirtualThirdPartyContracts(
    thirdPartyId: string,
    previous: LinkedContract | null,
    next: LinkedContract
  ): Promise<void> {
    const virtual = await VirtualThirdParty.findOne<VirtualThirdPartyAttributes>(
      { id: thirdPartyId }
    )
    if (!virtual) {
      return
    }
    const { name, description, contracts } = parseRawMetadata(
      virtual.raw_metadata
    )
    const kept = contracts.filter(
      (contract) =>
        !previous ||
        isSameContract(previous, next) ||
        !isSameContract(contract, previous)
    )
    if (!kept.some((contract) => isSameContract(contract, next))) {
      kept.push(next)
    }
    if (
      kept.length === contracts.length &&
      kept.every((contract, i) => isSameContract(contract, contracts[i]))
    ) {
      return
    }
    await VirtualThirdParty.update(
      {
        raw_metadata: convertThirdPartyMetadataToRawMetadata(
          name,
          description,
          kept
        ),
      },
      { id: thirdPartyId }
    )
  }

  private static async getVirtualThirdParty(
    thirdPartyId: string
  ): Promise<ThirdParty | undefined> {
    const dbVirtualThirdParty = await VirtualThirdParty.findOne<VirtualThirdPartyAttributes>(
      { id: thirdPartyId }
    )

    return dbVirtualThirdParty
      ? convertVirtualThirdPartyToThirdParty(dbVirtualThirdParty)
      : undefined
  }

  private static async getVirtualThirdPartiesByManager(
    address: string
  ): Promise<ThirdParty[]> {
    const dbVirtualThirdParty = await VirtualThirdParty.findByManager(address)
    return dbVirtualThirdParty.map(convertVirtualThirdPartyToThirdParty)
  }

  // Graph Third Parties methods

  static async getThirdPartyAvailableSlots(
    thirdPartyId: ThirdParty['id']
  ): Promise<number> {
    try {
      const [thirdParty, itemCurationsCount] = await Promise.all([
        this.getThirdParty(thirdPartyId),
        ItemCuration.countByThirdPartyId(thirdPartyId),
      ])
      return Number(thirdParty.maxItems) - itemCurationsCount
    } catch (_) {
      return 0
    }
  }

  // All third parties methods

  static async getThirdParties(manager?: string): Promise<ThirdParty[]> {
    const [fragments, virtualThirdParties] = await Promise.all([
      thirdPartyAPI.fetchThirdPartiesByManager(manager),
      manager
        ? this.getVirtualThirdPartiesByManager(manager)
        : ([] as ThirdParty[]),
    ])
    const managerAddress = manager?.toLowerCase()
    const virtualById = managerAddress
      ? await VirtualThirdParty.findByIds(fragments.map((f) => f.id))
      : new Map<string, VirtualThirdPartyAttributes>()
    const graphThirdParties = fragments
      .filter((fragment) => {
        if (fragment.isApproved) {
          return true
        }
        const virtual = virtualById.get(fragment.id)
        if (!virtual) {
          return true
        }
        return hasManager(virtual.managers, managerAddress)
      })
      .map(toThirdParty)
    const virtualThirdPartiesNotInTheGraph = virtualThirdParties.filter(
      (virtualThirdParty) =>
        !graphThirdParties.some(
          (graphThirdParty) => graphThirdParty.id === virtualThirdParty.id
        )
    )
    const indexedRecords = virtualThirdPartiesNotInTheGraph.length
      ? await thirdPartyAPI.fetchThirdPartiesByIds(
          virtualThirdPartiesNotInTheGraph.map(({ id }) => id)
        )
      : []
    const approvedIds = new Set(
      indexedRecords
        .filter((indexedRecord) => indexedRecord.isApproved)
        .map((indexedRecord) => indexedRecord.id)
    )
    return graphThirdParties.concat(
      virtualThirdPartiesNotInTheGraph.filter(
        (virtualThirdParty) => !approvedIds.has(virtualThirdParty.id)
      )
    )
  }

  static async fetchReceiptById(hash: string) {
    return thirdPartyAPI.fetchReceiptById(hash)
  }

  static async getThirdParty(
    thirdPartyId: ThirdParty['id']
  ): Promise<ThirdParty> {
    const thirdParty = await thirdPartyAPI.fetchThirdParty(thirdPartyId)

    if (thirdParty) {
      return toThirdParty(thirdParty)
    }

    const virtualThirdParty = await this.getVirtualThirdParty(thirdPartyId)
    if (virtualThirdParty) {
      return virtualThirdParty
    }

    throw new NonExistentThirdPartyError(thirdPartyId)
  }

  static async isManager(
    thirdPartyId: string,
    address: string
  ): Promise<boolean> {
    const fragment = await thirdPartyAPI.fetchThirdParty(thirdPartyId)
    const isApprovedOnChain = !!fragment?.isApproved
    if (!isApprovedOnChain) {
      const virtual = await this.getVirtualThirdParty(thirdPartyId)
      if (virtual) {
        return hasManager(virtual.managers, address)
      }
    }
    return hasManager(fragment?.managers ?? [], address)
  }

  static async removeVirtualThirdParty(thirdPartyId: string, manager: string) {
    const virtualThirdParty = await VirtualThirdParty.findOne<VirtualThirdPartyAttributes>(
      { id: thirdPartyId }
    )
    if (!virtualThirdParty) {
      throw new NonExistentThirdPartyError(thirdPartyId)
    }
    if (!hasManager(virtualThirdParty.managers, manager)) {
      throw new UnauthorizedThirdPartyManagerError(thirdPartyId)
    }
    const graphThirdParty = await thirdPartyAPI.fetchThirdParty(thirdPartyId)
    if (graphThirdParty) {
      await VirtualThirdParty.delete({ id: thirdPartyId })
    } else {
      throw new OnlyDeletableIfOnGraphError(thirdPartyId)
    }
  }

  static async updateVirtualThirdParty(
    thirdPartyId: string,
    manager: string,
    updateParameters: UpdateVirtualThirdPartyBody
  ) {
    const virtualThirdParty = await VirtualThirdParty.findOne<VirtualThirdPartyAttributes>(
      { id: thirdPartyId }
    )
    if (!virtualThirdParty) {
      throw new NonExistentThirdPartyError(thirdPartyId)
    }
    if (!hasManager(virtualThirdParty.managers, manager)) {
      throw new UnauthorizedThirdPartyManagerError(thirdPartyId)
    }
    await VirtualThirdParty.update(
      { isProgrammatic: updateParameters.isProgrammatic },
      { id: thirdPartyId }
    )
  }
}
