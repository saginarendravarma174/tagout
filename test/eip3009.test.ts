import { describe, expect, it } from 'vitest'
import { Refused, parsePayment, toTypedData } from '../src/eip3009.ts'
import { OTHER, SELLER, USDC, paymentRequest, usd } from './helpers.ts'

describe('reading a signing request as a payment', () => {
  it('accepts a standard payment authorization', () => {
    const p = parsePayment(paymentRequest(OTHER))
    expect(p.token).toBe(USDC)
    expect(p.from).toBe(OTHER)
    expect(p.to).toBe(SELLER)
    expect(p.value).toBe(usd(0.01))
  })

  it('refuses a token approval dressed as a signing request', () => {
    const permit = {
      domain: { name: USDC.name, version: USDC.version, chainId: USDC.chainId, verifyingContract: USDC.address },
      types: {
        Permit: [
          { name: 'owner', type: 'address' },
          { name: 'spender', type: 'address' },
          { name: 'value', type: 'uint256' },
          { name: 'nonce', type: 'uint256' },
          { name: 'deadline', type: 'uint256' },
        ],
      },
      primaryType: 'Permit',
      message: { owner: OTHER, spender: SELLER, value: '1', nonce: '0', deadline: '9999999999' },
    }
    expect(() => parsePayment(permit)).toThrow(Refused)
  })

  it('refuses a different message under the payment name', () => {
    const req = paymentRequest(OTHER)
    const altered = {
      ...req,
      types: { TransferWithAuthorization: [...req.types.TransferWithAuthorization, { name: 'extra', type: 'address' }] },
    }
    expect(() => parsePayment(altered)).toThrow(/do not match/)
  })

  it('refuses extra types riding along', () => {
    const req = paymentRequest(OTHER)
    const altered = { ...req, types: { ...req.types, Order: [{ name: 'maker', type: 'address' }] } }
    expect(() => parsePayment(altered)).toThrow(/unexpected type/)
  })

  it('refuses a token that is not on the list', () => {
    const req = paymentRequest(OTHER)
    const altered = { ...req, domain: { ...req.domain, verifyingContract: OTHER } }
    expect(() => parsePayment(altered)).toThrow(/not on the list/)
  })

  it('refuses the right token on the wrong chain', () => {
    const req = paymentRequest(OTHER)
    expect(() => parsePayment({ ...req, domain: { ...req.domain, chainId: 1 } })).toThrow(/not on the list/)
  })

  it('refuses a wrong token name, which would make the signature useless', () => {
    const req = paymentRequest(OTHER)
    expect(() => parsePayment({ ...req, domain: { ...req.domain, name: 'Fake USD' } })).toThrow(/does not match/)
  })

  it('refuses malformed fields', () => {
    expect(() => parsePayment(paymentRequest(OTHER, { nonce: '0x1234' }))).toThrow(/nonce/)
    expect(() => parsePayment(paymentRequest(OTHER, { value: '-5' }))).toThrow(/value/)
    expect(() => parsePayment(paymentRequest(OTHER, { to: 'not-an-address' }))).toThrow(/payee/)
    expect(() => parsePayment('sign this please')).toThrow(Refused)
  })

  it('rebuilds the data to sign from the payment alone', () => {
    const req = { ...paymentRequest(OTHER), smuggled: 'ignored' }
    const rebuilt = toTypedData(parsePayment(req))
    expect(Object.keys(rebuilt).sort()).toEqual(['domain', 'message', 'primaryType', 'types'])
    expect(rebuilt.message.to).toBe(SELLER)
  })
})
