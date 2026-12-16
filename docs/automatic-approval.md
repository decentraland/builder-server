# Automatic approval

A collection that the wearable validator passes is approved on-chain without a curator. The server decides when; a
separate job, which is the only one that can use the wallet, checks the validator's signature and does it.

## Flow

1. The validator's `passed` result arrives with an `attestation`: the content hash of each item it judged, signed with a
   secret this server does not have.
2. The server records `review.approval_requested` if the pass covers everything that would go live (the rules are in
   [database-schemas.md](./database-schemas.md), "Automatic approval"), puts `{ version, approvalId, collectionId }` in
   the FIFO work queue and a message in the trigger queue, which starts the job.
3. The job (`src/curation-signer.ts`) asks for the plan, `GET /collections/:id/approvals/:approvalId`, and verifies it:
   the signature, its expiration, and that each item's files and texts hash to what was signed, for that contract and
   token. Opening a collection for minting puts all its items live, so it reads them from the chain and refuses if any is
   missing from the plan.
4. It follows the order of a curator's approval: `rescueItems` (the new hashes), wait for the graph, deploy to the
   Catalyst, `setApproved(true)`. It asks for the plan again before opening the collection, so a curator's rejection or
   the flag stop it. Steps already done are skipped, so a second attempt resumes the first.
5. It posts the result. The server records `review.approved` only once the graph shows it.

Anything else ends in `review.human_required` with `reason: 'approval_failed'` and a Slack notice: a refusal at once, a
network, relayer or Catalyst failure after four attempts, and silence after 6 hours. A curator's approval resumes
whatever was left halfway.

The wallet is a member of the Curators Committee and holds no funds: it signs meta-transactions that Decentraland's
relayer pays for. Approvals run one at a time (one FIFO message group), so its nonces never collide.

## Configuration

The server needs all of these, and the `builder-automatic-approval` flag, which is also the kill switch:

| Variable                     |                                                               |
| ---------------------------- | ------------------------------------------------------------- |
| `APPROVAL_QUEUE_URL`         | FIFO work queue                                               |
| `APPROVAL_TRIGGER_QUEUE_URL` | Queue that starts the job                                     |
| `CURATION_APPROVER_ADDRESS`  | The wallet's address, the only one the job's endpoints answer |

The job runs from the same image with `node ./dist/src/curation-signer.js`. It uses no database:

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
