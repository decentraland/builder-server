import { GetPublicKeyCommand } from '@aws-sdk/client-kms'
import { BigNumber, ethers, utils } from 'ethers'
import { decodeDerSignature, KmsSigner } from './kmsSigner'

const CURVE_ORDER = BigNumber.from(
  '0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141'
)

function toDerInteger(value: BigNumber): number[] {
  const bytes = Array.from(utils.arrayify(value))
  const padded = bytes[0] >= 0x80 ? [0, ...bytes] : bytes
  return [0x02, padded.length, ...padded]
}

function toDer(r: BigNumber, s: BigNumber): Uint8Array {
  const content = [...toDerInteger(r), ...toDerInteger(s)]
  return Uint8Array.from([0x30, content.length, ...content])
}

describe('KmsSigner', () => {
  const wallet = ethers.Wallet.createRandom()
  let useHighS: boolean
  let signer: KmsSigner

  beforeEach(() => {
    useHighS = false
    signer = new KmsSigner('alias/example', {
      send: async (command: any) => {
        if (command instanceof GetPublicKeyCommand) {
          return {
            PublicKey: Uint8Array.from([
              ...new Array(23).fill(0),
              ...Array.from(utils.arrayify(wallet.publicKey)),
            ]),
          }
        }
        const { r, s } = wallet._signingKey().signDigest(command.input.Message)
        return {
          Signature: toDer(
            BigNumber.from(r),
            useHighS ? CURVE_ORDER.sub(s) : BigNumber.from(s)
          ),
        }
      },
    } as any)
  })

  it('should derive the address from the public key', async () => {
    await expect(signer.getAddress()).resolves.toBe(wallet.address)
  })

  it.each([false, true])(
    'should sign as the wallet itself would (high s: %s)',
    async (highS) => {
      useHighS = highS
      await expect(signer.signMessage('hello')).resolves.toBe(
        await wallet.signMessage('hello')
      )
      const domain = { name: 'Example', version: '1' }
      const types = { Message: [{ name: 'text', type: 'string' }] }
      await expect(
        signer.signTypedData(domain, types, { text: 'hello' })
      ).resolves.toBe(
        await wallet._signTypedData(domain, types, { text: 'hello' })
      )
    }
  )

  it('should read integers shorter than 32 bytes', () => {
    const { r, s } = decodeDerSignature(
      toDer(BigNumber.from(5), BigNumber.from(200))
    )
    expect([r.toNumber(), s.toNumber()]).toEqual([5, 200])
  })

  it.each([
    ['truncated', (der: Uint8Array) => der.slice(0, -1)],
    ['of another type', (der: Uint8Array) => Uint8Array.from([1, ...der])],
  ])('should refuse a signature that is %s', (_, change) => {
    const der = toDer(BigNumber.from(5), BigNumber.from(7))
    expect(() => decodeDerSignature(change(der))).toThrow('Invalid DER')
  })
})
