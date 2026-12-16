import {
  GetPublicKeyCommand,
  KMSClient,
  SignCommand,
} from '@aws-sdk/client-kms'
import { BigNumber, TypedDataDomain, TypedDataField, utils } from 'ethers'

const KMS_TIMEOUT_MS = 10 * 1000

const SECP256K1_N = BigNumber.from(
  '0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141'
)
const SECP256K1_HALF_N = SECP256K1_N.div(2)
const UNCOMPRESSED_POINT_BYTES = 65

export interface WalletSigner {
  getAddress(): Promise<string>
  signMessage(message: string): Promise<string>
  signTypedData(
    domain: TypedDataDomain,
    types: Record<string, TypedDataField[]>,
    value: Record<string, unknown>
  ): Promise<string>
}

/** A wallet whose secp256k1 private key never leaves AWS KMS: every signature is a request to it. */
export class KmsSigner implements WalletSigner {
  private address?: string

  constructor(
    private keyId: string,
    private client: Pick<KMSClient, 'send'> = new KMSClient({
      requestHandler: {
        connectionTimeout: KMS_TIMEOUT_MS,
        requestTimeout: KMS_TIMEOUT_MS,
        throwOnRequestTimeout: true,
      },
    })
  ) {}

  async getAddress(): Promise<string> {
    if (!this.address) {
      const { PublicKey } = await this.client.send(
        new GetPublicKeyCommand({ KeyId: this.keyId })
      )
      if (!PublicKey) {
        throw new Error('KMS returned no public key')
      }
      // The DER public key ends with the uncompressed point the address is derived from.
      this.address = utils.computeAddress(
        PublicKey.slice(PublicKey.length - UNCOMPRESSED_POINT_BYTES)
      )
    }
    return this.address
  }

  signMessage(message: string): Promise<string> {
    return this.signDigest(utils.hashMessage(message))
  }

  signTypedData(
    domain: TypedDataDomain,
    types: Record<string, TypedDataField[]>,
    value: Record<string, unknown>
  ): Promise<string> {
    return this.signDigest(utils._TypedDataEncoder.hash(domain, types, value))
  }

  private async signDigest(digest: string): Promise<string> {
    const { Signature } = await this.client.send(
      new SignCommand({
        KeyId: this.keyId,
        Message: utils.arrayify(digest),
        MessageType: 'DIGEST',
        SigningAlgorithm: 'ECDSA_SHA_256',
      })
    )
    if (!Signature) {
      throw new Error('KMS returned no signature')
    }
    const { r, s: anyS } = decodeDerSignature(Signature)
    // Ethereum only takes the lower of the two valid values of s, and KMS returns either.
    const s = anyS.gt(SECP256K1_HALF_N) ? SECP256K1_N.sub(anyS) : anyS
    const address = await this.getAddress()
    // KMS doesn't return the recovery id either: it is the one that gives back the wallet.
    for (const v of [27, 28]) {
      const signature = { r: toBytes32(r), s: toBytes32(s), v }
      if (utils.recoverAddress(digest, signature) === address) {
        return utils.joinSignature(signature)
      }
    }
    throw new Error('The KMS signature does not match its public key')
  }
}

function toBytes32(value: BigNumber): string {
  return utils.hexZeroPad(value.toHexString(), 32)
}

/** SEQUENCE { INTEGER r, INTEGER s }, short enough for every length to fit in one byte. */
export function decodeDerSignature(
  der: Uint8Array
): { r: BigNumber; s: BigNumber } {
  if (der[0] !== 0x30 || der[1] !== der.length - 2) {
    throw new Error('Invalid DER signature')
  }
  const readInteger = (offset: number) => {
    const end = offset + 2 + der[offset + 1]
    if (der[offset] !== 0x02 || end > der.length) {
      throw new Error('Invalid DER signature')
    }
    return { value: BigNumber.from(der.slice(offset + 2, end)), end }
  }
  const r = readInteger(2)
  const s = readInteger(r.end)
  if (s.end !== der.length) {
    throw new Error('Invalid DER signature')
  }
  return { r: r.value, s: s.value }
}
