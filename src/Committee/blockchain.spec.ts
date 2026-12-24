import { createServer, Server } from 'http'
import { AddressInfo } from 'net'
import { utils } from 'ethers'
import { ContractName, getContract } from 'decentraland-transactions'
import { getMappedChainIdForCurrentChainName } from '../ethereum/utils'
import { getRpcUrl } from '../utils/eth'
import { isCommitteeMemberOnChain } from './blockchain'

jest.mock('../ethereum/utils')
jest.mock('../utils/eth')

const AMOY = 80002
const MEMBER = '0x1111111111111111111111111111111111111111'
const OTHER = '0x2222222222222222222222222222222222222222'
const COMMITTEE = new utils.Interface([
  'function members(address) view returns (bool)',
])

describe('when asking the Committee contract for a member', () => {
  let node: Server
  let requests: number
  let status: number

  beforeEach(async () => {
    requests = 0
    status = 200
    node = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        requests++
        const { id, params } = JSON.parse(body)
        const [{ to, data }] = params
        const committee = getContract(ContractName.Committee, AMOY).address
        const [address] = COMMITTEE.decodeFunctionData('members', data)
        const result =
          to.toLowerCase() === committee.toLowerCase()
            ? COMMITTEE.encodeFunctionResult('members', [address === MEMBER])
            : '0x'
        res.statusCode = status
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
      })
    })
    await new Promise<void>((resolve) =>
      node.listen(0, '127.0.0.1', () => resolve())
    )
    const { port } = node.address() as AddressInfo
    ;(getRpcUrl as jest.Mock).mockReturnValue(`http://127.0.0.1:${port}`)
    ;(getMappedChainIdForCurrentChainName as jest.Mock).mockReturnValue(AMOY)
  })

  afterEach(async () => {
    await new Promise((resolve) => node.close(resolve))
  })

  it('should resolve to true for a member', async () => {
    await expect(isCommitteeMemberOnChain(MEMBER)).resolves.toBe(true)
  })

  it('should resolve to false for any other address', async () => {
    await expect(isCommitteeMemberOnChain(OTHER)).resolves.toBe(false)
  })

  it.each(['curator.eth', MEMBER.slice(2), ''])(
    'should resolve to false without a request for "%s", which is not an address',
    async (value) => {
      await expect(isCommitteeMemberOnChain(value)).resolves.toBe(false)
      expect(requests).toBe(0)
    }
  )

  it.each([500, 429])(
    'should reject after one request, without the node URL, when the node answers %s',
    async (failure) => {
      status = failure
      const error = await isCommitteeMemberOnChain(MEMBER).catch((e) => e)
      expect(error.message).toMatch(/^The Committee contract can't be read: \w/)
      expect(error.message).not.toContain('127.0.0.1')
      expect(requests).toBe(1)
    }
  )
})
