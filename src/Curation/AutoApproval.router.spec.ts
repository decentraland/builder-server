import supertest from 'supertest'
import { ethers } from 'ethers'
import { Authenticator } from '@dcl/crypto'
import { createAuthChainHeaders, createPayload } from '@dcl/crypto-middleware'
import { buildURL } from '../../spec/utils'
import { app } from '../server'
import { AutoApprovalService } from './AutoApproval.service'
import { hashBody } from './AutoApproval.types'
import {
  ApprovalNotFoundError,
  ApprovalStoppedError,
} from './AutoCuration.errors'

jest.mock('../ethereum/api/collection')
jest.mock('../ethereum/api/peer')

const server = supertest(app.getApp())
const approver = ethers.Wallet.createRandom()
const url = '/collections/collection-1/approvals/approval-1'

async function sign(
  method: string,
  path: string,
  wallet = approver,
  timestamp = Date.now(),
  body?: unknown
) {
  const metadata = body ? { bodyHash: hashBody(JSON.stringify(body)) } : {}
  const payload = createPayload(
    method,
    buildURL(path),
    String(timestamp),
    JSON.stringify(metadata)
  )
  return createAuthChainHeaders(
    Authenticator.createSimpleAuthChain(
      payload,
      wallet.address,
      await wallet.signMessage(payload)
    ),
    timestamp,
    metadata
  )
}

describe('AutoApproval router', () => {
  let getPlan: jest.SpyInstance
  let handleResult: jest.SpyInstance

  beforeEach(() => {
    process.env.CURATION_APPROVER_ADDRESS = approver.address
    getPlan = jest
      .spyOn(AutoApprovalService.prototype, 'getPlan')
      .mockResolvedValue({ approvalId: 'approval-1' } as any)
    handleResult = jest
      .spyOn(AutoApprovalService.prototype, 'handleResult')
      .mockResolvedValue(undefined)
    jest.spyOn(process.stderr, 'write').mockImplementation(() => true)
  })

  afterEach(() => {
    delete process.env.CURATION_APPROVER_ADDRESS
    jest.restoreAllMocks()
  })

  it('should give the plan to the approver', async () => {
    const response = await server
      .get(buildURL(url))
      .set(await sign('get', url))
      .expect(200)
    expect(response.body.data).toEqual({ approvalId: 'approval-1' })
    expect(getPlan).toHaveBeenCalledWith('collection-1', 'approval-1')
  })

  it('should take its result', async () => {
    await server
      .post(buildURL(`${url}/result`))
      .set(
        await sign('post', `${url}/result`, approver, Date.now(), {
          status: 'failed',
          detail: 'reverted',
        })
      )
      .send({ status: 'failed', detail: 'reverted' })
      .expect(204)
    expect(handleResult).toHaveBeenCalledWith('collection-1', 'approval-1', {
      status: 'failed',
      detail: 'reverted',
    })
  })

  it('should refuse a result other than the signed one', async () => {
    await server
      .post(buildURL(`${url}/result`))
      .set(
        await sign('post', `${url}/result`, approver, Date.now(), {
          status: 'approved',
        })
      )
      .send({ status: 'failed' })
      .expect(401)
    expect(handleResult).not.toHaveBeenCalled()
  })

  it('should refuse a malformed result', async () => {
    await server
      .post(buildURL(`${url}/result`))
      .set(
        await sign('post', `${url}/result`, approver, Date.now(), {
          status: 'maybe',
        })
      )
      .send({ status: 'maybe' })
      .expect(400)
    expect(handleResult).not.toHaveBeenCalled()
  })

  it('should tell the job why to stop', async () => {
    getPlan.mockRejectedValue(
      new ApprovalStoppedError('collection-1', 'moved on')
    )
    const response = await server
      .get(buildURL(url))
      .set(await sign('get', url))
      .expect(409)
    expect(response.body.data.reason).toBe('moved on')
  })

  it('should answer 404 to an unknown approval', async () => {
    getPlan.mockRejectedValue(new ApprovalNotFoundError('collection-1'))
    await server
      .get(buildURL(url))
      .set(await sign('get', url))
      .expect(404)
  })

  describe('when the caller is not the approver', () => {
    afterEach(() => {
      expect(getPlan).not.toHaveBeenCalled()
    })

    it('should refuse another wallet', async () => {
      const headers = await sign('get', url, ethers.Wallet.createRandom())
      await server.get(buildURL(url)).set(headers).expect(401)
    })

    it('should refuse an unsigned request', async () => {
      await server.get(buildURL(url)).expect(401)
    })

    it('should refuse an old signature', async () => {
      const headers = await sign('get', url, approver, Date.now() - 600000)
      await server.get(buildURL(url)).set(headers).expect(401)
    })

    it('should refuse the undated signature other endpoints still take', async () => {
      const payload = `get:${url}`
      const headers = createAuthChainHeaders(
        Authenticator.createSimpleAuthChain(
          payload,
          approver.address,
          await approver.signMessage(payload)
        ),
        Date.now()
      )
      await server.get(buildURL(url)).set(headers).expect(401)
    })

    it('should refuse everyone without an approver configured', async () => {
      delete process.env.CURATION_APPROVER_ADDRESS
      await server
        .get(buildURL(url))
        .set(await sign('get', url))
        .expect(401)
    })
  })
})
