import { Request, Response, NextFunction } from 'express'
import { server } from 'decentraland-server'
import { env } from 'decentraland-commons'
import { verify } from '@dcl/crypto-middleware'
import { Router } from '../common/Router'
import { RawBodyRequest } from '../common/ExpressApp'
import { asyncHandler } from '../common/asyncHandler'
import { STATUS_CODES } from '../common/HTTPError'
import { withSchemaValidation } from '../middleware'
import { AutoApprovalService, getApproverAddress } from './AutoApproval.service'
import {
  ApprovalResult,
  approvalResultSchema,
  hashBody,
} from './AutoApproval.types'
import { toAutoCurationHTTPError } from './AutoCuration.errors'

const API_VERSION = env.get('API_VERSION', 'v1')
const SIGNATURE_MAX_AGE_MS = 5 * 60 * 1000

/**
 * Only the approval job's wallet. Unlike withAuthentication it takes no `method:path` signature: one has no date, so
 * a leaked one would work forever.
 */
export const withApproverAuthentication = asyncHandler(
  async (req: Request, res: Response, next: NextFunction) => {
    const approver = getApproverAddress()
    const signer = approver
      ? await verify(
          req.method,
          `/${API_VERSION}${req.path}`,
          req.headers as Record<string, string | string[] | undefined>,
          { expiration: SIGNATURE_MAX_AGE_MS }
        ).then(
          ({ auth, authMetadata }) =>
            req.method === 'GET' ||
            authMetadata.bodyHash ===
              hashBody((req as RawBodyRequest).rawBody ?? '')
              ? auth.toLowerCase()
              : undefined,
          () => undefined
        )
      : undefined
    if (!signer || signer !== approver) {
      res
        .status(STATUS_CODES.unauthorized)
        .json(server.sendError({}, 'Unauthorized'))
      return
    }
    next()
  }
)

/** What the approval job calls; no browser does, so there is no CORS. */
export class AutoApprovalRouter extends Router {
  public service = new AutoApprovalService()

  mount() {
    this.router.get(
      '/collections/:id/approvals/:approvalId',
      withApproverAuthentication,
      server.handleRequest(this.getPlan)
    )

    this.router.post(
      '/collections/:id/approvals/:approvalId/result',
      withApproverAuthentication,
      withSchemaValidation(approvalResultSchema),
      asyncHandler(this.receiveResult)
    )
  }

  getPlan = async (req: Request) => {
    const id = server.extractFromReq(req, 'id')
    const approvalId = server.extractFromReq(req, 'approvalId')
    try {
      return await this.service.getPlan(id, approvalId)
    } catch (error) {
      throw toAutoCurationHTTPError(error, id)
    }
  }

  receiveResult = async (req: Request, res: Response) => {
    const id = server.extractFromReq(req, 'id')
    const approvalId = server.extractFromReq(req, 'approvalId')
    try {
      await this.service.handleResult(
        id,
        approvalId,
        req.body as ApprovalResult
      )
    } catch (error) {
      throw toAutoCurationHTTPError(error, id)
    }
    res.status(204).end()
  }
}
