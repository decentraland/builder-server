import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs'
import { env } from 'decentraland-commons'
import { ApprovalMessage } from './AutoApproval.types'

const SEND_TIMEOUT_MS = 5 * 1000
// One group for every collection: the job's wallet signs consecutive nonces, so approvals run one at a time.
const MESSAGE_GROUP_ID = 'approvals'

let client: SQSClient | undefined

function getClient(): SQSClient {
  if (!client) {
    client = new SQSClient({
      region: env.get('AWS_REGION', '') || undefined,
      endpoint: env.get('AWS_SQS_ENDPOINT', '') || undefined,
      maxAttempts: 2,
      requestHandler: {
        connectionTimeout: SEND_TIMEOUT_MS,
        requestTimeout: SEND_TIMEOUT_MS,
        throwOnRequestTimeout: true,
      },
    })
  }
  return client
}

export function isApprovalQueueConfigured(): boolean {
  return (
    !!env.get('APPROVAL_QUEUE_URL', '') &&
    !!env.get('APPROVAL_TRIGGER_QUEUE_URL', '')
  )
}

/** Starts the job when it is not running: the queue it works from does not start it. */
export async function wakeApprovalJob(): Promise<void> {
  await getClient().send(
    new SendMessageCommand({
      QueueUrl: env.get('APPROVAL_TRIGGER_QUEUE_URL', ''),
      MessageBody: JSON.stringify({ type: 'approval-requested' }),
    })
  )
}

export async function enqueueApproval(message: ApprovalMessage): Promise<void> {
  await getClient().send(
    new SendMessageCommand({
      QueueUrl: env.get('APPROVAL_QUEUE_URL', ''),
      MessageBody: JSON.stringify(message),
      MessageGroupId: MESSAGE_GROUP_ID,
      MessageDeduplicationId: message.approvalId,
    })
  )
}
