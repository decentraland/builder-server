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
  let isNodeFailing: boolean

  beforeEach(async () => {
    requests = 0
    isNodeFailing = false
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
        res.statusCode = isNodeFailing ? 500 : 200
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

  it('should resolve to false without a request for something that is not an address', async () => {
    await expect(isCommitteeMemberOnChain('curator.eth')).resolves.toBe(false)
    expect(requests).toBe(0)
  })

  it('should reject when the node fails', async () => {
    isNodeFailing = true
    await expect(isCommitteeMemberOnChain(MEMBER)).rejects.toThrow()
  })
})
