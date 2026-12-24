# Database Schema Documentation

This document describes the database schema for the Builder Server. The schema uses PostgreSQL and is managed through migrations located in `migrations/`.

## Database Schema Diagram

```mermaid
erDiagram
    projects ||--o| pools : "becomes"
    projects ||--o| deployments : "has"
    pools ||--o{ pool_likes : "has"
    pools }o--o{ pool_groups : "belongs_to"

    collections ||--o{ items : "contains"
    collections ||--o{ collection_curations : "has"
    collections ||--o{ collection_events : "logs"
    collections ||--o{ collection_slack_threads : "discussed_in"
    collections ||--o| slot_usage_cheques : "uses"

    items ||--o{ item_curations : "has"

    asset_packs ||--o{ assets : "contains"

    virtual_third_parties ||--o{ collections : "provides"

    projects {
        UUID id PK
        VARCHAR title
        TEXT description
        VARCHAR thumbnail
        UUID scene_id
        VARCHAR eth_address
        INTEGER cols
        INTEGER rows
        INTEGER parcels
        INTEGER transforms
        INTEGER gltf_shapes
        INTEGER nft_shapes
        INTEGER scripts
        INTEGER entities
        BOOLEAN is_deleted
        BOOLEAN is_public
        BOOLEAN is_template
        VARCHAR creation_coords
        VARCHAR template_status
        VARCHAR video
        TIMESTAMP created_at
        TIMESTAMP updated_at
    }

    pools {
        UUID id PK
        VARCHAR title
        TEXT description
        VARCHAR thumbnail
        UUID scene_id
        VARCHAR eth_address
        INTEGER cols
        INTEGER rows
        INTEGER parcels
        INTEGER transforms
        INTEGER gltf_shapes
        INTEGER nft_shapes
        INTEGER scripts
        INTEGER entities
        UUID_ARRAY groups
        INTEGER likes
        BOOLEAN is_template
        VARCHAR video
        VARCHAR template_status
        TIMESTAMP created_at
        TIMESTAMP updated_at
    }

    pool_groups {
        UUID id PK
        VARCHAR name
        BOOLEAN is_active
        TIMESTAMP active_from
        TIMESTAMP active_until
        TIMESTAMP created_at
    }

    pool_likes {
        UUID pool_id PK
        VARCHAR eth_address PK
        TIMESTAMP created_at
    }

    collections {
        UUID id PK
        VARCHAR name
        VARCHAR eth_address
        VARCHAR salt
        VARCHAR contract_address
        VARCHAR urn_suffix
        VARCHAR third_party_id
        BOOLEAN is_published
        BOOLEAN is_approved
        VARCHAR_ARRAY minters
        VARCHAR_ARRAY managers
        VARCHAR forum_link
        INTEGER forum_id
        TIMESTAMP lock
        TIMESTAMP reviewed_at
        VARCHAR linked_contract_address
        VARCHAR linked_contract_network
        TIMESTAMP created_at
        TIMESTAMP updated_at
    }

    items {
        UUID id PK
        VARCHAR urn_suffix
        VARCHAR name
        TEXT description
        VARCHAR thumbnail
        VARCHAR video
        VARCHAR eth_address
        UUID collection_id FK
        VARCHAR blockchain_item_id
        VARCHAR local_content_hash
        VARCHAR price
        VARCHAR beneficiary
        VARCHAR rarity
        VARCHAR type
        JSONB data
        JSONB metrics
        VARCHAR utility
        JSONB contents
        JSONB mappings
        TIMESTAMP created_at
        TIMESTAMP updated_at
    }

    collection_curations {
        UUID id PK
        UUID collection_id FK
        VARCHAR assignee
        VARCHAR status
        TEXT reviewed_by
        TEXT_ARRAY rejection_reasons
        TEXT rejection_message
        TIMESTAMP created_at
        TIMESTAMP updated_at
    }

    collection_events {
        UUID id PK
        UUID collection_id FK
        TEXT type
        TEXT actor
        TEXT actor_address
        JSONB payload
        TIMESTAMP created_at
    }

    collection_slack_threads {
        UUID id PK
        UUID collection_id FK
        TEXT channel_id
        TEXT ts
        TEXT_ARRAY reactions
        TIMESTAMP created_at
    }

    item_curations {
        UUID id PK
        UUID item_id FK
        VARCHAR content_hash
        VARCHAR status
        BOOLEAN is_mapping_complete
        TIMESTAMP created_at
        TIMESTAMP updated_at
    }

    asset_packs {
        UUID id PK
        VARCHAR title
        VARCHAR thumbnail
        VARCHAR eth_address
        BOOLEAN is_deleted
        TIMESTAMP created_at
        TIMESTAMP updated_at
    }

    assets {
        UUID id PK
        UUID asset_pack_id FK
        VARCHAR legacy_id
        VARCHAR name
        VARCHAR model
        VARCHAR script
        VARCHAR thumbnail
        VARCHAR_ARRAY tags
        VARCHAR category
        JSONB metrics
        JSONB contents
        JSONB parameters
        JSONB actions
    }

    deployments {
        UUID id PK
        VARCHAR eth_address
        VARCHAR last_published_cid
        BOOLEAN is_dirty
        INTEGER x
        INTEGER y
        VARCHAR rotation
    }

    virtual_third_parties {
        VARCHAR id PK
        VARCHAR_ARRAY managers
        TEXT raw_metadata
        BOOLEAN isProgrammatic
        TIMESTAMP created_at
        TIMESTAMP updated_at
    }

    slot_usage_cheques {
        UUID id PK
        INTEGER qty
        VARCHAR salt
        VARCHAR signature
        UUID collection_id FK
        VARCHAR third_party_id
        TIMESTAMP created_at
        TIMESTAMP updated_at
    }
```

## Tables Overview

The database contains the following main tables:

1. **`projects`** - Scene projects created by users
2. **`pools`** - Legacy public scene pools; no endpoint reads or writes them
3. **`pool_groups`** - Legacy pool categories; no endpoint reads or writes them
4. **`pool_likes`** - Legacy pool likes; no endpoint reads or writes them
5. **`collections`** - Wearable and emote collections
6. **`items`** - Individual wearables and emotes within collections
7. **`collection_curations`** - Curation status for collections
8. **`collection_events`** - Review timeline of collections
9. **`collection_slack_threads`** - The curators' Slack thread of each review
10. **`item_curations`** - Curation status for individual items
11. **`asset_packs`** - Asset pack definitions
12. **`assets`** - Individual 3D assets within packs
13. **`deployments`** - Scene deployment tracking
14. **`virtual_third_parties`** - Third-party provider definitions
15. **`slot_usage_cheques`** - Third-party slot usage records

---

## Table: `projects`

Stores scene projects created by users in the Builder.

### Columns

| Column            | Type      | Nullable | Description                                        |
| ----------------- | --------- | -------- | -------------------------------------------------- |
| `id`              | UUID      | NOT NULL | **Primary Key**. Unique identifier for the project |
| `title`           | VARCHAR   | NOT NULL | Project title                                      |
| `description`     | TEXT      | NULL     | Project description                                |
| `thumbnail`       | VARCHAR   | NULL     | Thumbnail filename                                 |
| `scene_id`        | UUID      | NOT NULL | Scene identifier                                   |
| `eth_address`     | VARCHAR   | NULL     | Owner's Ethereum address (lowercase)               |
| `cols`            | INTEGER   | NOT NULL | Number of columns (parcels X)                      |
| `rows`            | INTEGER   | NOT NULL | Number of rows (parcels Y)                         |
| `parcels`         | INTEGER   | NULL     | Total parcel count                                 |
| `transforms`      | INTEGER   | NULL     | Number of transforms                               |
| `gltf_shapes`     | INTEGER   | NULL     | Number of GLTF shapes                              |
| `nft_shapes`      | INTEGER   | NULL     | Number of NFT shapes                               |
| `scripts`         | INTEGER   | NULL     | Number of scripts                                  |
| `entities`        | INTEGER   | NULL     | Number of entities                                 |
| `is_deleted`      | BOOLEAN   | NOT NULL | Soft delete flag (default: false)                  |
| `is_public`       | BOOLEAN   | NOT NULL | Public visibility flag                             |
| `is_template`     | BOOLEAN   | NULL     | Template flag                                      |
| `creation_coords` | VARCHAR   | NULL     | Creation coordinates                               |
| `template_status` | VARCHAR   | NULL     | Template status: 'active', 'coming_soon'           |
| `video`           | VARCHAR   | NULL     | Video URL                                          |
| `created_at`      | TIMESTAMP | NOT NULL | Creation timestamp                                 |
| `updated_at`      | TIMESTAMP | NOT NULL | Last update timestamp                              |

### Indexes

- **Primary Key**: `id`
- Index on `eth_address`
- Index on `is_deleted`
- Index on `is_template`

### Business Rules

- **Soft delete**: Projects are never hard deleted; `is_deleted` is set to true
- **Address normalization**: `eth_address` is stored in lowercase

---

## Table: `pools`

Legacy table. Stored public scene pools derived from projects; the pool endpoints are removed and the data is kept.

### Columns

| Column            | Type      | Nullable | Description                         |
| ----------------- | --------- | -------- | ----------------------------------- |
| `id`              | UUID      | NOT NULL | **Primary Key**. Same as project ID |
| `title`           | VARCHAR   | NOT NULL | Pool title                          |
| `description`     | TEXT      | NULL     | Pool description                    |
| `thumbnail`       | VARCHAR   | NULL     | Thumbnail filename                  |
| `scene_id`        | UUID      | NOT NULL | Scene identifier                    |
| `eth_address`     | VARCHAR   | NULL     | Owner's Ethereum address            |
| `cols`            | INTEGER   | NOT NULL | Number of columns                   |
| `rows`            | INTEGER   | NOT NULL | Number of rows                      |
| `parcels`         | INTEGER   | NULL     | Total parcel count                  |
| `transforms`      | INTEGER   | NULL     | Number of transforms                |
| `gltf_shapes`     | INTEGER   | NULL     | Number of GLTF shapes               |
| `nft_shapes`      | INTEGER   | NULL     | Number of NFT shapes                |
| `scripts`         | INTEGER   | NULL     | Number of scripts                   |
| `entities`        | INTEGER   | NULL     | Number of entities                  |
| `groups`          | UUID[]    | NULL     | Array of pool group IDs             |
| `likes`           | INTEGER   | NOT NULL | Like count (default: 0)             |
| `is_template`     | BOOLEAN   | NULL     | Template flag                       |
| `video`           | VARCHAR   | NULL     | Video URL                           |
| `template_status` | VARCHAR   | NULL     | Template status                     |
| `created_at`      | TIMESTAMP | NOT NULL | Creation timestamp                  |
| `updated_at`      | TIMESTAMP | NOT NULL | Last update timestamp               |

### Indexes

- **Primary Key**: `id`

---

## Table: `pool_groups`

Legacy table. Stored categories for organizing pools; the pool endpoints are removed and the data is kept.

### Columns

| Column         | Type      | Nullable | Description                       |
| -------------- | --------- | -------- | --------------------------------- |
| `id`           | UUID      | NOT NULL | **Primary Key**. Group identifier |
| `name`         | VARCHAR   | NOT NULL | Group name                        |
| `is_active`    | BOOLEAN   | NULL     | Active status                     |
| `active_from`  | TIMESTAMP | NOT NULL | Active start date                 |
| `active_until` | TIMESTAMP | NOT NULL | Active end date                   |
| `created_at`   | TIMESTAMP | NOT NULL | Creation timestamp                |

### Business Rules

- **Active window**: Groups are active between `active_from` and `active_until`

---

## Table: `pool_likes`

Legacy table. Stored user likes on pools; the pool endpoints are removed and the data is kept.

### Columns

| Column        | Type      | Nullable | Description                               |
| ------------- | --------- | -------- | ----------------------------------------- |
| `pool_id`     | UUID      | NOT NULL | **Composite Primary Key**. Pool reference |
| `eth_address` | VARCHAR   | NOT NULL | **Composite Primary Key**. User address   |
| `created_at`  | TIMESTAMP | NOT NULL | Like timestamp                            |

### Constraints

- **Composite Primary Key**: (`pool_id`, `eth_address`)
- **One like per user per pool**: Enforced by primary key

---

## Table: `collections`

Stores wearable and emote collections.

### Columns

| Column                    | Type      | Nullable | Description                                       |
| ------------------------- | --------- | -------- | ------------------------------------------------- |
| `id`                      | UUID      | NOT NULL | **Primary Key**. Collection identifier            |
| `name`                    | VARCHAR   | NOT NULL | Collection name                                   |
| `eth_address`             | VARCHAR   | NOT NULL | Owner's Ethereum address                          |
| `salt`                    | VARCHAR   | NULL     | Random salt for contract address generation       |
| `contract_address`        | VARCHAR   | NULL     | Deployed contract address (lowercase)             |
| `urn_suffix`              | VARCHAR   | NULL     | URN suffix for third-party collections            |
| `third_party_id`          | VARCHAR   | NULL     | Third-party provider ID                           |
| `is_published`            | BOOLEAN   | NOT NULL | Publication status                                |
| `is_approved`             | BOOLEAN   | NOT NULL | Approval status                                   |
| `minters`                 | VARCHAR[] | NOT NULL | Array of minter addresses                         |
| `managers`                | VARCHAR[] | NOT NULL | Array of manager addresses                        |
| `forum_link`              | VARCHAR   | NULL     | Forum post URL                                    |
| `forum_id`                | INTEGER   | NULL     | Forum post ID                                     |
| `lock`                    | TIMESTAMP | NULL     | Lock timestamp (prevents edits until publication) |
| `reviewed_at`             | TIMESTAMP | NULL     | Last review timestamp                             |
| `linked_contract_address` | VARCHAR   | NULL     | Linked contract for third-party                   |
| `linked_contract_network` | VARCHAR   | NULL     | Network of linked contract                        |
| `created_at`              | TIMESTAMP | NOT NULL | Creation timestamp                                |
| `updated_at`              | TIMESTAMP | NOT NULL | Last update timestamp                             |

### Indexes

- **Primary Key**: `id`
- Unique index on (`third_party_id`, `urn_suffix`)
- Index on `eth_address`
- Index on `contract_address`

### Business Rules

- **Standard vs Third-Party**: Standard collections have `third_party_id = NULL`; third-party collections have both `third_party_id` and `urn_suffix` set
- **Lock mechanism**: When `lock` is set, the collection cannot be modified until published
- **Address normalization**: All addresses are stored in lowercase

---

## Table: `items`

Stores individual wearables and emotes within collections.

### Columns

| Column               | Type      | Nullable | Description                                                     |
| -------------------- | --------- | -------- | --------------------------------------------------------------- |
| `id`                 | UUID      | NOT NULL | **Primary Key**. Item identifier                                |
| `urn_suffix`         | VARCHAR   | NULL     | URN suffix for third-party items                                |
| `name`               | VARCHAR   | NOT NULL | Item name                                                       |
| `description`        | TEXT      | NOT NULL | Item description                                                |
| `thumbnail`          | VARCHAR   | NOT NULL | Thumbnail hash                                                  |
| `video`              | VARCHAR   | NULL     | Video hash for smart wearables                                  |
| `eth_address`        | VARCHAR   | NOT NULL | Creator's Ethereum address                                      |
| `collection_id`      | UUID      | NULL     | **Foreign Key** to collections                                  |
| `blockchain_item_id` | VARCHAR   | NULL     | Blockchain item ID after publication                            |
| `local_content_hash` | VARCHAR   | NULL     | Local content hash for sync detection                           |
| `price`              | VARCHAR   | NULL     | Item price in wei                                               |
| `beneficiary`        | VARCHAR   | NULL     | Beneficiary address for sales                                   |
| `rarity`             | VARCHAR   | NOT NULL | Rarity: common, uncommon, rare, epic, legendary, mythic, unique |
| `type`               | VARCHAR   | NOT NULL | Type: wearable, emote                                           |
| `data`               | JSONB     | NOT NULL | Type-specific data (wearable/emote metadata)                    |
| `metrics`            | JSONB     | NOT NULL | Model metrics (triangles, materials, etc.)                      |
| `utility`            | VARCHAR   | NULL     | Utility description                                             |
| `contents`           | JSONB     | NOT NULL | Content file hashes                                             |
| `mappings`           | JSONB     | NULL     | Third-party mappings                                            |
| `created_at`         | TIMESTAMP | NOT NULL | Creation timestamp                                              |
| `updated_at`         | TIMESTAMP | NOT NULL | Last update timestamp                                           |

### Indexes

- **Primary Key**: `id`
- Index on `collection_id`
- Index on `eth_address`
- Unique index on (`urn_suffix`) within same third-party

### Business Rules

- **Orphan items**: Items without `collection_id` are orphan items not yet assigned to a collection
- **Publication**: Items are published when `blockchain_item_id` is set
- **Content sync**: `local_content_hash` is compared with curation `content_hash` to detect changes

---

## Table: `collection_curations`

Stores curation status for collections.

### Columns

| Column              | Type      | Nullable | Description                                                                     |
| ------------------- | --------- | -------- | ------------------------------------------------------------------------------- |
| `id`                | UUID      | NOT NULL | **Primary Key**. Curation identifier                                            |
| `collection_id`     | UUID      | NOT NULL | **Foreign Key** to collections                                                  |
| `assignee`          | VARCHAR   | NULL     | Committee member assigned                                                       |
| `status`            | VARCHAR   | NOT NULL | Status: pending, approved, rejected                                             |
| `reviewed_by`       | TEXT      | NULL     | `validator` or the curator's lowercase address. Null while pending              |
| `rejection_reasons` | TEXT[]    | NULL     | Optional reject reason codes chosen by a curator. Null for validator rejections |
| `rejection_message` | TEXT      | NULL     | Optional free text written by the curator, shown to the creator                 |
| `created_at`        | TIMESTAMP | NOT NULL | Creation timestamp                                                              |
| `updated_at`        | TIMESTAMP | NOT NULL | Last update timestamp                                                           |

### Indexes

- **Primary Key**: `id`
- Index on `collection_id`

### Constraints

- `collection_curations_rejection_reasons_check`: `rejection_reasons` may only contain `clipping`, `thumbnail`, `category_hides`, `rigging`, `triangle_count`, `emote`, `file_size`, `textures_materials`, `reversed_faces`, `smart_wearable_files`, `content_policy_ip`, `other`

### Business Rules

- **Latest curation**: The most recent curation (by `created_at`) is the active one
- **Assignee**: Only committee members can be assigned
- **Rejection feedback**: A curator rejection may carry `rejection_reasons` and `rejection_message`; validator rejections leave them null and keep their findings in the `review.automated_rejected` event

---

## Table: `collection_events`

Append-only review timeline of a collection. Rows are never updated or deleted by the application.

### Columns

| Column          | Type      | Nullable | Description                                                                            |
| --------------- | --------- | -------- | -------------------------------------------------------------------------------------- |
| `id`            | UUID      | NOT NULL | **Primary Key**. Event identifier                                                      |
| `collection_id` | UUID      | NOT NULL | **Foreign Key** to collections (cascade delete)                                        |
| `type`          | TEXT      | NOT NULL | Event type (see below), validated in code                                              |
| `actor`         | TEXT      | NOT NULL | Who produced it: `creator`, `curator`, `validator` or `system`                         |
| `actor_address` | TEXT      | NULL     | Address of the creator or curator, also on a start the creator retried; null otherwise |
| `payload`       | JSONB     | NOT NULL | Event data, defaults to `{}`                                                           |
| `created_at`    | TIMESTAMP | NOT NULL | Creation timestamp, defaults to `now()`                                                |

### Indexes

- **Primary Key**: `id`
- `collection_events_collection_created_idx` on (`collection_id`, `created_at DESC`): timeline, latest event, stale-callback check and attempt count
- `collection_events_automated_started_idx` on `created_at` where `type = 'review.automated_started'`: the sweep of validations without a verdict
- `collection_events_approval_requested_idx` on `created_at` where `type = 'review.approval_requested'`: the daily limit of automatic approvals and the sweep of the unfinished ones
- `collection_events_verdict_validation_idx` (unique) on (`collection_id`, `type`, `payload->>'validationId'`, `COALESCE(payload->>'reason', '')`) for the verdict types: one verdict per validation

### Event Types

| Type                        | Actor               | Payload                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `collection.published`      | creator             | `{}`                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `review.human_required`     | system              | `{ reason: 'third_party' }`, `{ reason: 'limit_reached' }`, `{ reason: 'unsupported_items', validationId, rulesVersion, items }` when the validator cannot check some items (`items` is the result of every item it was sent), `{ reason: 'validator_error', validationId, rulesVersion, items }` when it failed for good, or `{ reason: 'approval_failed', approvalId, detail }` when an automatic approval stopped |
| `review.automated_started`  | validator           | `{ validationId, trigger: 'publish' \| 'retry' \| 'changes' \| 'sweep' \| 'edit', itemIds, contentHashes, informational? }`                                                                                                                                                                                                                                                                                          |
| `review.automated_passed`   | validator           | The validator callback body, plus `staleItemIds` and `informational` when they apply                                                                                                                                                                                                                                                                                                                                 |
| `review.automated_rejected` | validator           | The validator callback body, plus `staleItemIds` and `informational` when they apply                                                                                                                                                                                                                                                                                                                                 |
| `review.automated_error`    | validator / system  | The validator callback body (retryable), plus `informational` when it applies, or `{ reason: 'sweep_exhausted', validationId }`; `system` for `{ reason: 'too_large' \| 'publish_failed', validationId, ... }`                                                                                                                                                                                                       |
| `review.appeal_requested`   | creator             | `{ note }`                                                                                                                                                                                                                                                                                                                                                                                                           |
| `review.approval_requested` | system              | `{ approvalId, validationId, itemIds, wasApproved? }`                                                                                                                                                                                                                                                                                                                                                                |
| `review.approval_declined`  | system              | `{ validationId, reason }`: why a pass is not approved automatically. Curators only                                                                                                                                                                                                                                                                                                                                  |
| `review.assigned`           | curator             | `{ assignee }`                                                                                                                                                                                                                                                                                                                                                                                                       |
| `review.approved`           | curator / validator | `{}` or `{ note }`; `{ approvalId }` when it was automatic                                                                                                                                                                                                                                                                                                                                                           |
| `review.rejected`           | curator             | `{ rejectionReasons, rejectionMessage }`                                                                                                                                                                                                                                                                                                                                                                             |
| `changes.submitted`         | creator             | `{ itemIds }` or `{ itemIds, note }`                                                                                                                                                                                                                                                                                                                                                                                 |
| `review.comment`            | creator / curator   | `{ message }` or `{ message, itemId }`                                                                                                                                                                                                                                                                                                                                                                               |

### Business Rules

- **Latest event**: The most recent event decides the review stage shown to creators together with the latest curation
- **Comments**: `review.comment` rows are conversation only; they are skipped when reading the latest event and never count as an attempt or a decision
- **Attempts**: every `review.automated_started` the creator caused (`publish`, `retry`, `changes` triggers; never `sweep` nor `edit`) counts as an automated review; creators get 5 per UTC day, reset by a `review.approved` or `review.rejected`
- **Sweep**: A validation start with no `review.automated_passed`, `review.automated_rejected` or `review.human_required` for its `validationId` is re-sent every 10 minutes once it is 2 hours old, or right away after a retryable `review.automated_error` (`reason: 'publish_failed'` when the request never reached the topic); after 3 consecutive sweep re-sends a `review.automated_error` with `reason: 'sweep_exhausted'` stops it until someone acts
- **Edits under review**: every sweep, a standard collection whose latest curation is pending and whose review stands at a `review.automated_passed` or at a `review.automated_rejected` that left the request pending, as an informational one does, at a `review.human_required` with `reason: 'approval_failed'` or at the appeal of a curator's rejection (no later start, error, hand-off or decision; assignments and comments don't count) gets an `edit` run when the stored hash of an on-chain item differs from the one a run last judged, or from the chain's when no run judged it, up to 5 a UTC day; while it runs the collection reads as in automated review, out of the curators' queue, unless the run is informational; a run the server started (`edit` or a `sweep` re-send) never blocks a creator's own request
- **Coverage**: every run carries each item that differs from the chain, also the ones already judged as they are, so a pass covers all that would go live; when the graph can't be read, a creator's request carries every on-chain item and the sweep's runs wait for the next one
- **Informational runs**: a run started while the last curator decision is a rejection carries `informational: true` on its start and its passed, rejected or error verdict; so does the verdict of a run a curator rejected the collection during. The verdict neither rejects nor reopens the request, and a curator decides. Only a later curator approval ends this; an appeal or a resubmission doesn't
- **Attestation**: a verdict may carry the validator's `attestation` (`{ payload, signature }`), stored as it came and never shown to creators
- **Curators only**: creators never read `review.approval_declined`, nor the `validationId`, `attestation`, `doubtedContentHash` and `detail` of an event, nor an item's `error` and `needsCurator`
- **Needs a curator**: on an unsigned pass, a passed item may carry `needsCurator: { kind: 'unjudged' | 'doubted' | 'incomplete', reason }` (reason up to 1,000 characters), the validator's reason for leaving it to a curator. A `doubted` item's `contentHash`, like the `doubtedContentHash` older validator builds sent, blocks the automatic approval until the item changes
- **Creator's reasons**: the same items may carry `curatorReasons: [{ code, file? }]` (up to 50), which creators do read: codes such as `emote-sound` that the site turns into text. An item with `needsCurator` and no `curatorReasons` is one whose reason the creator is not told
- **Declined approval**: `review.approval_declined` records why the server did not request the approval of a pass (not for an unsigned pass, whose items say why, nor with the flag off or when the request itself failed). It is not a review stage: the review stays at the pass
- **Automatic approval**: with the `builder-automatic-approval` flag on, a signed pass that is neither informational nor stale records `review.approval_requested` when it covers, with their current hashes, every item that differs from the chain (every item, if the collection is not approved yet), none of them a smart wearable, and fewer than 50 were requested in the last 24 hours. While it is the latest review event the collection is out of the curators' queue and takes no changes. It ends with a `review.approved` by the `validator` (and `reviewed_by = 'validator'` on the request) once the graph shows it, or with a `review.human_required` with `reason: 'approval_failed'`, also after 6 hours without an answer. See `docs/automatic-approval.md`
- **Unchanged resubmission**: a creator's request after a rejection that changes nothing since the last run records `review.appeal_requested` instead of a new run
- **Verdict rows**: unless its run is informational, a `rejected` verdict lands on the pending `collection_curations` row (`reviewed_by = 'validator'`), or opens a rejected one when the collection has no request (legacy Builder publishes); a row a curator already decided is left alone. A `passed` verdict whose items changed while it ran carries `staleItemIds`

---

## Table: `collection_slack_threads`

One row per review thread in the curators' Slack channel (`SLACK_CURATION_CHANNEL`). A collection's current thread is its newest row.

### Columns

| Column          | Type      | Nullable | Description                                           |
| --------------- | --------- | -------- | ----------------------------------------------------- |
| `id`            | UUID      | NOT NULL | **Primary Key**. Thread identifier                    |
| `collection_id` | UUID      | NOT NULL | **Foreign Key** to collections (cascade delete)       |
| `channel_id`    | TEXT      | NOT NULL | Slack channel id (`C…`) the root was posted in        |
| `ts`            | TEXT      | NOT NULL | The root message's ts, Slack's thread id              |
| `reactions`     | TEXT[]    | NOT NULL | Emoji names the bot set on the root, defaults to `{}` |
| `created_at`    | TIMESTAMP | NOT NULL | Creation timestamp, defaults to `now()`               |

### Indexes

- **Primary Key**: `id`
- `collection_slack_threads_collection_created_idx` on (`collection_id`, `created_at DESC`): the current thread

### Business Rules

- **New thread**: the publish notice is the root of the first thread (each Third Party batch starts its own); changes submitted on an approved collection start a new one. Every other notice, a re-request after a rejection included, replies in the current thread, which is started with a short root when there is none (collections published before threads existed), its root is gone (the row is deleted), or it is in another channel than the configured one
- **Validator**: the `collection-validation-requested` message carries `slack: { channel, threadTs }` of the current thread, so the validator job posts its run there
- **Reactions**: recomputed from the latest curation and the latest automated run after every notice, start and verdict, and diffed against `reactions`. Curator: `review-pls` (a custom workspace emoji) while waiting for one and no automated run is in progress, `eyes` assigned, `white_check_mark` approved, `x` rejected by a curator. Automated: `hourglass_flowing_sand` running, `large_green_circle` passed, `large_yellow_circle` passed with warnings, `red_circle` rejected, `white_circle` could not judge. A Third Party collection's curator state is its items' latest curations (pending while any waits, rejected once none waits and any was rejected, approved otherwise) with the assignee of its collection request, and its threads also follow every item curation change

---

## Table: `item_curations`

Stores curation status for individual items (third-party items).

### Columns

| Column                | Type      | Nullable | Description                          |
| --------------------- | --------- | -------- | ------------------------------------ |
| `id`                  | UUID      | NOT NULL | **Primary Key**. Curation identifier |
| `item_id`             | UUID      | NOT NULL | **Foreign Key** to items             |
| `content_hash`        | VARCHAR   | NOT NULL | Content hash at time of curation     |
| `status`              | VARCHAR   | NOT NULL | Status: pending, approved, rejected  |
| `is_mapping_complete` | BOOLEAN   | NULL     | Whether mappings are complete        |
| `created_at`          | TIMESTAMP | NOT NULL | Creation timestamp                   |
| `updated_at`          | TIMESTAMP | NOT NULL | Last update timestamp                |

### Indexes

- **Primary Key**: `id`
- Index on `item_id`

---

## Table: `asset_packs`

Stores asset pack definitions.

### Columns

| Column        | Type      | Nullable | Description                            |
| ------------- | --------- | -------- | -------------------------------------- |
| `id`          | UUID      | NOT NULL | **Primary Key**. Asset pack identifier |
| `title`       | VARCHAR   | NOT NULL | Pack title (3-20 characters)           |
| `thumbnail`   | VARCHAR   | NULL     | Thumbnail filename                     |
| `eth_address` | VARCHAR   | NULL     | Owner's Ethereum address               |
| `is_deleted`  | BOOLEAN   | NOT NULL | Soft delete flag                       |
| `created_at`  | TIMESTAMP | NOT NULL | Creation timestamp                     |
| `updated_at`  | TIMESTAMP | NOT NULL | Last update timestamp                  |

### Indexes

- **Primary Key**: `id`
- Index on `eth_address`

### Business Rules

- **Default packs**: Packs with the default eth address are available to all users
- **Soft delete**: Asset packs are soft deleted
- **Asset limit**: Max 80 assets per pack (for packs created after limit split date)

---

## Table: `assets`

Stores individual 3D assets within packs.

### Columns

| Column          | Type      | Nullable | Description                       |
| --------------- | --------- | -------- | --------------------------------- |
| `id`            | UUID      | NOT NULL | **Primary Key**. Asset identifier |
| `asset_pack_id` | UUID      | NOT NULL | **Foreign Key** to asset_packs    |
| `legacy_id`     | VARCHAR   | NULL     | Legacy identifier for migration   |
| `name`          | VARCHAR   | NOT NULL | Asset name (3-50 characters)      |
| `model`         | VARCHAR   | NOT NULL | Model filename                    |
| `script`        | VARCHAR   | NULL     | Script filename                   |
| `thumbnail`     | VARCHAR   | NULL     | Thumbnail filename                |
| `tags`          | VARCHAR[] | NOT NULL | Search tags                       |
| `category`      | VARCHAR   | NOT NULL | Asset category                    |
| `metrics`       | JSONB     | NOT NULL | Model metrics                     |
| `contents`      | JSONB     | NOT NULL | Content file mappings             |
| `parameters`    | JSONB     | NULL     | Configurable parameters           |
| `actions`       | JSONB     | NULL     | Available actions                 |

### Indexes

- **Primary Key**: `id`
- Index on `asset_pack_id`

---

## Table: `deployments`

Stores scene deployment tracking.

### Columns

| Column               | Type    | Nullable | Description                             |
| -------------------- | ------- | -------- | --------------------------------------- |
| `id`                 | UUID    | NOT NULL | **Primary Key**. Same as project ID     |
| `eth_address`        | VARCHAR | NULL     | Deployer's address                      |
| `last_published_cid` | VARCHAR | NULL     | Last published content ID               |
| `is_dirty`           | BOOLEAN | NOT NULL | Whether project has unpublished changes |
| `x`                  | INTEGER | NOT NULL | Parcel X coordinate                     |
| `y`                  | INTEGER | NOT NULL | Parcel Y coordinate                     |
| `rotation`           | VARCHAR | NOT NULL | Rotation: north, east, south, west      |

### Indexes

- **Primary Key**: `id`

---

## Table: `virtual_third_parties`

Stores third-party provider definitions created through the Builder.

### Columns

| Column           | Type      | Nullable | Description                             |
| ---------------- | --------- | -------- | --------------------------------------- |
| `id`             | VARCHAR   | NOT NULL | **Primary Key**. Third-party URN        |
| `managers`       | VARCHAR[] | NOT NULL | Manager addresses                       |
| `raw_metadata`   | TEXT      | NOT NULL | Raw metadata JSON                       |
| `isProgrammatic` | BOOLEAN   | NOT NULL | Whether it's a programmatic third party |
| `created_at`     | TIMESTAMP | NOT NULL | Creation timestamp                      |
| `updated_at`     | TIMESTAMP | NOT NULL | Last update timestamp                   |

### Indexes

- **Primary Key**: `id`

### Business Rules

- **Virtual vs On-chain**: Virtual third parties exist only in the database until added to the blockchain
- **Deletion**: Can only be deleted after being added to the graph

---

## Table: `slot_usage_cheques`

Stores third-party slot usage cheques for item publication.

### Columns

| Column           | Type      | Nullable | Description                        |
| ---------------- | --------- | -------- | ---------------------------------- |
| `id`             | UUID      | NOT NULL | **Primary Key**. Cheque identifier |
| `qty`            | INTEGER   | NOT NULL | Number of slots used               |
| `salt`           | VARCHAR   | NOT NULL | Random salt for signature          |
| `signature`      | VARCHAR   | NOT NULL | Cryptographic signature            |
| `collection_id`  | UUID      | NOT NULL | **Foreign Key** to collections     |
| `third_party_id` | VARCHAR   | NOT NULL | Third-party identifier             |
| `created_at`     | TIMESTAMP | NOT NULL | Creation timestamp                 |
| `updated_at`     | TIMESTAMP | NOT NULL | Last update timestamp              |

### Indexes

- **Primary Key**: `id`
- Index on `collection_id`
- Index on `third_party_id`

### Business Rules

- **One cheque per collection**: Each collection has at most one active cheque
- **Signature verification**: Signature is verified against third-party manager
