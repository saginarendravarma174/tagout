import { getAddress, type Address } from 'viem'

// The only tokens the signer will sign payments for.
//
// `name` and `version` are the token contract's EIP-712 domain values. A
// signature made with the wrong ones is useless on chain, so they are checked
// against the contract itself (see test/onchain, not yet written) and never
// taken from the caller.
export type Token = {
  symbol: string
  chainId: number
  address: Address
  name: string
  version: string
  decimals: number
}

export const TOKENS: readonly Token[] = [
  {
    symbol: 'USDC',
    chainId: 84532, // Base Sepolia
    address: getAddress('0x036CbD53842c5426634e7929541eC2318f3dCF7e'),
    name: 'USDC',
    version: '2',
    decimals: 6,
  },
  {
    symbol: 'USDC',
    chainId: 8453, // Base
    address: getAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'),
    name: 'USD Coin',
    version: '2',
    decimals: 6,
  },
]

export function findToken(chainId: number, address: Address): Token | undefined {
  return TOKENS.find((t) => t.chainId === chainId && t.address === getAddress(address))
}
