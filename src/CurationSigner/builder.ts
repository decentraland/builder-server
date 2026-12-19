import fetch, { Response } from 'node-fetch'
import { Authenticator } from '@dcl/crypto'
import { createAuthChainHeaders, createPayload } from '@dcl/crypto-middleware'
import {
  ApprovalMessage,
  ApprovalPlan,
  ApprovalResult,
  hashBody,
} from '../Curation/AutoApproval.types'
import { ApprovalGoneError, ApprovalRefusedError } from './errors'
import { WalletSigner } from './kmsSigner'

const REQUEST_TIMEOUT_MS = 60 * 1000

/** The Builder server's approval endpoints, signed with the approver's wallet. */
export class BuilderClient {
  constructor(private url: string, private signer: WalletSigner) {}

  async getPlan(message: ApprovalMessage): Promise<ApprovalPlan> {
    const response = await this.request('GET', getPath(message))
    const { data } = (await response.json()) as { data: ApprovalPlan }
    return data
  }

  async sendResult(
    message: ApprovalMessage,
    result: ApprovalResult
  ): Promise<void> {
    const response = await this.request(
      'POST',
      `${getPath(message)}/result`,
      result
    )
    // An unread body keeps its keep-alive socket busy.
    await response.text()
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown
  ): Promise<Response> {
    const timestamp = Date.now()
    const content = body === undefined ? undefined : JSON.stringify(body)
    const metadata =
      content === undefined ? {} : { bodyHash: hashBody(content) }
    const payload = createPayload(
      method,
      path,
      String(timestamp),
      JSON.stringify(metadata)
    )
    const authChain = Authenticator.createSimpleAuthChain(
      payload,
      await this.signer.getAddress(),
      await this.signer.signMessage(payload)
    )
    const response = await fetch(`${this.url}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...createAuthChainHeaders(authChain, timestamp, metadata),
      },
      body: content,
      timeout: REQUEST_TIMEOUT_MS,
    })
    if (response.ok) {
      return response
    }
    const answer = (await response.json().catch(() => ({}))) as {
      error?: string
      data?: { reason?: string }
    }
    if (response.status === 404) {
      throw new ApprovalGoneError()
    }
    if (response.status === 409) {
      throw new ApprovalRefusedError(
        answer.data?.reason ?? answer.error ?? 'the Builder stopped it'
      )
    }
    throw new Error(
      `the Builder answered ${response.status} to ${method} ${path}: ${
        answer.error ?? 'no reason given'
      }`
    )
  }
}

function getPath({ collectionId, approvalId }: ApprovalMessage): string {
  return `/v1/collections/${collectionId}/approvals/${approvalId}`
}
