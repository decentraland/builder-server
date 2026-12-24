# Automatic approval

A collection that the wearable validator passes is approved on-chain without a curator. The server decides when; a
separate job, which is the only one that can use the wallet, checks the validator's signature and does it.

## Flow

1. The validator's `passed` result arrives with an `attestation`: the collection's name and the content hash of each
   item it judged, signed with a secret this server does not have.
2. The server records `review.approval_requested` if the pass covers everything that would go live (the rules are in
   [database-schemas.md](./database-schemas.md), "Automatic approval"), puts `{ version, approvalId, collectionId }` in
   the FIFO work queue and a message in the trigger queue, which starts the job.
3. The job (`src/curation-signer.ts`) asks for the plan, `GET /collections/:id/approvals/:approvalId`, and verifies it:
   the signature, that it is a pass, its expiration, and that each item's files and texts hash to what was signed, for that contract and
   token. Opening a collection for minting puts all of it live, so it reads the chain and refuses if an item is missing
   from the plan, the name is not the signed one, or the symbol or the metadata's address are not the ones the
   creators' site writes.
4. It follows the order of a curator's approval: `rescueItems` (the new hashes), wait for the graph, deploy to the
   Catalyst, `setApproved(true)`. The last transaction writes the items again along with the approval, because until
   then the creator can change their texts through the contract. For a new collection it deploys with a timestamp 5
   minutes and 15 seconds after the block of the last `rescueItems`, a few minutes ahead of the clock: the Catalyst
   accepts a deployment its signer could have made 5 minutes before its timestamp, so every entity the creator can
   still deploy is older and the Catalyst keeps the job's. It does not wait for that time. It asks for the plan again
   before opening the collection, so a curator's rejection or the flag stop it. A collection that was open when the approval was requested
   is never opened again: if it no longer is, a curator disabled it. Steps already done are skipped, so a second attempt
   resumes the first.
5. It posts the result until the server takes it, which is once the graph shows the approval. From then on an edit or a
   decision doesn't undo it; if a curator rejected the collection in the last seconds, Slack says that it is live.

If the graph takes more than 10 minutes to show the approval, it is taken as failed and the sweep records it when it
does.

Anything else ends in `review.human_required` with `reason: 'approval_failed'` and a Slack notice: a refusal at once, a
network, relayer or Catalyst failure after four attempts, and silence after 6 hours. A curator's approval resumes
whatever was left halfway. An item edited meanwhile stops the approval too, and the sweep validates it again.

An item that the validator's AI left to a person (an item's `needsCurator` of kind `doubted` in its result, or the
`doubtedContentHash` that older validator builds sent) stays with a curator until its content changes, whatever a later
validation says.

A pass the validator did not sign carries, on each passed item a curator has to approve, `needsCurator: { kind, reason }`:
`unjudged` (no check covers part of it, such as sound or code), `doubted` (its AI asked for a person) or `incomplete`
(that check did not finish). Any other refusal of a pass records `review.approval_declined` with
`{ validationId, reason }`, such as the daily limit. Neither moves the review, which stays at the pass, and creators
see neither. The Slack notice of the pass gives the first item's reason or the refusal.

What the creator may know comes apart, on the same items: `curatorReasons: [{ code, file? }]`, such as `emote-sound` or
`smart-wearable`. The validator sends only the reasons that come from a fixed rule or that the creator can act on, so a
`doubted` or `incomplete` item, or a failure of ours, has none and the creator sees that a curator reviews it, without
why. The one AI finding told is `thumbnail-honesty`, a warning that leaves the item `unjudged` rather than `doubted`: the creator can check the
thumbnail before the curator does. The site turns each code into text and ignores the ones it doesn't know.

Only a decision stops an approval: assigning a curator doesn't, as it doesn't stop a validator's verdict.

The wallet is a member of the Curators Committee and holds no funds: it signs meta-transactions that Decentraland's
relayer pays for. Approvals run one at a time (one FIFO message group), so its nonces never collide.

The job does not take the server's word for the limits: before writing anything it reads the flag itself, and it
counts, from the Committee's `MetaTransactionExecuted` logs, the collections its wallet changed in the last 24 hours,
refusing at 50. It reads the flag again before opening a collection. The validator's signature lasts 6 hours, as long
as the server lets an approval run, so an older pass is never acted on.

## Counting approvals with warnings

Collections that pass with warnings are approved like any other. For each approval it records, the server logs one
line saying how many warnings the pass had:

```
[INFO] (AutoApproval): Collection <id> approved automatically (validation <validationId>, approval <approvalId>): 2 warnings in 1 of 3 items
```

It says `warnings unknown` when the pass can't be read. To count both groups, search the server logs for
`approved automatically` and split on `: 0 warnings` (no warnings) versus the other counts, for example:

```
grep 'approved automatically' server.log | grep -c ': 0 warnings'
grep 'approved automatically' server.log | grep 'warnings in' | grep -vc ': 0 warnings'
```

## Stopping it

The `builder-automatic-approval` flag stops new approvals and hands the ones under way to a curator, but it is read
through a 60-second cache, an `FF_AUTOMATIC_APPROVAL` variable overrides it, and while the flag service is down the
last value read stays. To stop the wallet for sure, disable its KMS key or remove its address from the Curators
Committee: either makes every transaction and Catalyst deployment of the job fail.

## Configuration

The server needs all of these, the review flow's flags, and the `builder-automatic-approval` flag, which
is also the kill switch:

| Variable                     |                                                               |
| ---------------------------- | ------------------------------------------------------------- |
| `APPROVAL_QUEUE_URL`         | FIFO work queue                                               |
| `APPROVAL_TRIGGER_QUEUE_URL` | Queue that starts the job                                     |
| `CURATION_APPROVER_ADDRESS`  | The wallet's address, the only one the job's endpoints answer |

The job runs from the same image. Its task has to override the entry point (`entryPoint: node`, `command: ./dist/src/curation-signer.js`), since the image's own runs the migrations and the server. It uses no database:

| Variable                                       |                                                                                |
| ---------------------------------------------- | ------------------------------------------------------------------------------ |
| `KMS_KEY_ID`                                   | The wallet's key (`ECC_SECG_P256K1`)                                           |
| `WORK_QUEUE_URL`, `VISIBILITY_TIMEOUT_SECONDS` | The work queue                                                                 |
| `BUILDER_API_URL`                              | This server, without the version                                               |
| `VERDICT_SIGNING_SECRET`                       | The secret the validator signs its verdicts with. Never give it to this server |
| `CHAIN_NAME`                                   | As in the server: it picks Polygon or Amoy                                     |
| `MATIC_RPC_URL`                                | A node of that chain                                                           |
| `TRANSACTIONS_API_URL`                         | The relayer, with its version (`…/v1`)                                         |
| `PEER_URL`                                     | The Catalyst to deploy to                                                      |
| `CREATORS_URL`                                 | Sent as the Referer when reading the flags, as the server does                 |
