import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs'
import { ApprovalMessage } from '../Curation/AutoApproval.types'

const RECEIVE_WAIT_SECONDS = 20
const UUID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

export type QueuedApproval = {
  receiptHandle: string
  /** Undefined when the body is not an approval request. */
  message?: ApprovalMessage
}

export class WorkQueue {
  constructor(
    private url: string,
    private visibilityTimeoutSeconds: number,
    private client: Pick<SQSClient, 'send'> = new SQSClient({})
  ) {}

  async receive(): Promise<QueuedApproval | undefined> {
    const { Messages = [] } = await this.client.send(
      new ReceiveMessageCommand({
        QueueUrl: this.url,
        MaxNumberOfMessages: 1,
        WaitTimeSeconds: RECEIVE_WAIT_SECONDS,
        VisibilityTimeout: this.visibilityTimeoutSeconds,
      })
    )
    const [received] = Messages
    return received
      ? {
          receiptHandle: received.ReceiptHandle!,
          message: parseMessage(received.Body),
        }
      : undefined
  }

  /** Holds the message while it is worked on: shown again, another job would sign with the same nonce. */
  keep({ receiptHandle }: QueuedApproval): () => void {
    const timer = setInterval(() => {
      this.client
        .send(
          new ChangeMessageVisibilityCommand({
            QueueUrl: this.url,
            ReceiptHandle: receiptHandle,
            VisibilityTimeout: this.visibilityTimeoutSeconds,
          })
        )
        .catch((error: Error) =>
          console.error(`Could not hold the message: ${error.message}`)
        )
    }, (this.visibilityTimeoutSeconds * 1000) / 3)
    return () => clearInterval(timer)
  }

  async delete({ receiptHandle }: QueuedApproval): Promise<void> {
    await this.client.send(
      new DeleteMessageCommand({
        QueueUrl: this.url,
        ReceiptHandle: receiptHandle,
      })
    )
  }
}

/** The ids end up in the paths the wallet signs, so only ids pass. */
export function parseMessage(body = ''): ApprovalMessage | undefined {
  try {
    const { version, approvalId, collectionId } = JSON.parse(body)
    return version === 1 &&
      UUID_PATTERN.test(approvalId) &&
      UUID_PATTERN.test(collectionId)
      ? { version, approvalId, collectionId }
      : undefined
  } catch {
    return undefined
  }
}
