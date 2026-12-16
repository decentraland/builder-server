import { calculateMultipleHashesADR32, keccak256Hash } from '@dcl/hashing'
import { Locale, Wearable, Emote, ThirdPartyProps } from '@dcl/schemas'
import { CollectionAttributes } from '../Collection'
import { isStandardItemPublished } from '../ItemAndCollection/utils'
import { getDecentralandItemURN, isTPCollection } from '../utils/urn'
import { ItemAttributes, ItemType } from './Item.types'
import {
  buildTPItemURN,
  isSocialEmoteData,
  isTPItem,
  VIDEO_PATH,
} from './utils'
import { sanitizeItemContents } from './sanitize'
import { EmoteData } from './emote/types'

const THUMBNAIL_PATH = 'thumbnail.png'
const IMAGE_PATH = 'image.png'
const ANIMATION_EMPTY_METRICS = {
  triangles: 0,
  materials: 0,
  textures: 0,
  meshes: 0,
  bodies: 0,
  entities: 1,
}

const IGNORE_CONTENTS_FILES = [VIDEO_PATH]

function buildStandardWearableEntityMetadata(
  item: ItemAttributes,
  collection: CollectionAttributes
): Wearable {
  if (!isStandardItemPublished(item, collection)) {
    throw new Error(
      "The item's collection must be published to build its metadata"
    )
  }

  const entity: Wearable = {
    id: getDecentralandItemURN(item, collection.contract_address!),
    name: item.name,
    description: item.description,
    collectionAddress: collection.contract_address!,
    rarity: item.rarity!,
    i18n: [{ code: Locale.EN, text: item.name }],
    data: {
      replaces: item.data.replaces,
      hides: item.data.hides,
      removesDefaultHiding: item.data.removesDefaultHiding,
      tags: item.data.tags,
      category: item.data.category!,
      representations: item.data.representations,
      blockVrmExport: item.data.blockVrmExport,
      outlineCompatible: item.data.outlineCompatible,
      ...(item.data.springBones ? { springBones: item.data.springBones } : {}),
    },
    image: IMAGE_PATH,
    thumbnail: THUMBNAIL_PATH,
    metrics: item.metrics,
  }

  return entity
}

function buildEmoteEntityMetadata(
  item: ItemAttributes,
  collection: CollectionAttributes
): Emote {
  if (!isStandardItemPublished(item, collection)) {
    throw new Error(
      "The item's collection must be published to build its metadata"
    )
  }

  const data = (item.data as unknown) as EmoteData

  const entity: Emote = {
    id: getDecentralandItemURN(item, collection.contract_address!),
    name: item.name,
    description: item.description,
    collectionAddress: collection.contract_address!,
    rarity: item.rarity!,
    i18n: [{ code: Locale.EN, text: item.name }],
    emoteDataADR74: {
      category: data.category,
      representations: data.representations,
      tags: data.tags,
      loop: data.loop,
      ...(isSocialEmoteData(data)
        ? {
            startAnimation: data.startAnimation,
            randomizeOutcomes: data.randomizeOutcomes,
            outcomes: data.outcomes,
          }
        : {}),
    },
    image: IMAGE_PATH,
    thumbnail: THUMBNAIL_PATH,
    metrics: ANIMATION_EMPTY_METRICS,
  }

  return entity
}

function buildTPWearableEntityMetadata(
  item: ItemAttributes,
  collection: CollectionAttributes
): Omit<Wearable, 'merkleProof'> & { content: ThirdPartyProps['content'] } {
  const id = buildTPItemURN(
    collection.third_party_id!,
    collection.urn_suffix!,
    item.urn_suffix!
  )

  return {
    id,
    name: item.name,
    description: item.description,
    i18n: [{ code: Locale.EN, text: item.name }],
    data: {
      replaces: item.data.replaces,
      hides: item.data.hides,
      removesDefaultHiding: item.data.removesDefaultHiding,
      tags: item.data.tags,
      category: item.data.category!,
      representations: item.data.representations,
      blockVrmExport: item.data.blockVrmExport,
      outlineCompatible: item.data.outlineCompatible,
      ...(item.data.springBones ? { springBones: item.data.springBones } : {}),
    },
    image: IMAGE_PATH,
    thumbnail: THUMBNAIL_PATH,
    metrics: item.metrics,
    content: item.contents,
    ...(item.mappings ? { mappings: item.mappings } : {}),
  }
}

/** Builds the entity metadata the Catalyst would receive for the item. */
export function buildEntityMetadata(
  item: ItemAttributes,
  collection: CollectionAttributes
) {
  if (isTPCollection(collection) && isTPItem(item)) {
    return buildTPWearableEntityMetadata(item, collection)
  }

  return item.type === ItemType.EMOTE
    ? buildEmoteEntityMetadata(item, collection)
    : buildStandardWearableEntityMetadata(item, collection)
}

export async function calculateItemContentHash(
  item: ItemAttributes,
  collection: CollectionAttributes
): Promise<string> {
  if (isTPCollection(collection) && isTPItem(item)) {
    return calculateTPItemContentHash(item, collection)
  }

  return calculateStandardItemContentHash(item, collection)
}

async function calculateTPItemContentHash(
  item: ItemAttributes,
  collection: CollectionAttributes
): Promise<string> {
  // Sanitize item contents before building metadata so directory entries
  // and 0-byte files are excluded from the hash computation. This protects
  // pre-existing dirty rows in the DB; can be removed once a backfill
  // migration cleans all stored items.
  const cleanItem = sanitizeItemContents(item)
  const metadata = await buildTPWearableEntityMetadata(cleanItem, collection)
  return keccak256Hash(metadata, Object.keys(metadata))
}

/** The files the content server receives for the item, which are the ones its hash covers. */
export function getHashedContents(
  item: ItemAttributes
): Record<string, string> {
  const contents = { ...item.contents }
  for (const file of IGNORE_CONTENTS_FILES) {
    delete contents[file]
  }
  return contents
}

async function calculateStandardItemContentHash(
  item: ItemAttributes,
  collection: CollectionAttributes
): Promise<string> {
  // Sanitize item contents before building metadata so directory entries
  // and 0-byte files are excluded from the hash computation. This protects
  // pre-existing dirty rows in the DB; can be removed once a backfill
  // migration cleans all stored items.
  const cleanItem = sanitizeItemContents(item)
  const buildMetadata =
    cleanItem.type === ItemType.EMOTE
      ? buildEmoteEntityMetadata
      : buildStandardWearableEntityMetadata
  const metadata = await buildMetadata(cleanItem, collection)
  const content = Object.entries(
    getHashedContents(cleanItem)
  ).map(([file, hash]) => ({ file, hash }))

  const { hash } = await calculateMultipleHashesADR32(content, metadata)

  return hash
}
