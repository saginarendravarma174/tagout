import { readFileSync, writeFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parsePayment } from '../src/eip3009.ts'
import { Journal } from '../src/journal.ts'
import { NOW, OTHER, paymentRequest, tempFile, usd } from './helpers.ts'

const pay = (over: Record<string, unknown> = {}) => parsePayment(paymentRequest(OTHER, over))

describe('the journal', () => {
  it('survives being closed and reopened', () => {
    const path = tempFile('j.journal.jsonl')
    const a = new Journal(path)
    a.append('signed', NOW, '', pay())
    a.append('refused', NOW, 'already expired', pay())
    const b = new Journal(path)
    expect(b.all()).toHaveLength(2)
    expect(b.all()[1]?.prev).toBe(b.all()[0]?.hash)
  })

  it('notices an edited line', () => {
    const path = tempFile('j.journal.jsonl')
    const j = new Journal(path)
    j.append('signed', NOW, '', pay({ value: usd(0.5).toString() }))
    j.append('signed', NOW, '', pay())
    writeFileSync(path, readFileSync(path, 'utf8').replace('"value":"500000"', '"value":"5"'))
    expect(() => new Journal(path)).toThrow(/broken at line 1/)
  })

  it('notices a removed line', () => {
    const path = tempFile('j.journal.jsonl')
    const j = new Journal(path)
    j.append('signed', NOW, '', pay())
    j.append('signed', NOW, '', pay())
    j.append('signed', NOW, '', pay())
    const lines = readFileSync(path, 'utf8').split('\n')
    writeFileSync(path, [lines[0], lines[2], ''].join('\n'))
    expect(() => new Journal(path)).toThrow(/broken at line 2/)
  })

  it('adds up the last 24 hours and remembers each payee', () => {
    const j = new Journal(tempFile('j.journal.jsonl'))
    j.append('signed', NOW - 90_000, '', pay({ value: usd(1).toString() })) // older than a day
    j.append('signed', NOW - 3_600, '', pay({ value: usd(0.25).toString() }))
    j.append('signed', NOW - 60, '', pay({ value: usd(0.5).toString() }))
    j.append('signed', NOW - 30, '', pay({ value: usd(20).toString() }), true) // funded from the phone
    j.append('held', NOW - 10, 'too big', pay({ value: usd(9).toString() })) // never signed
    j.append('signed', NOW - 5, '', pay({ value: usd(0.1).toString(), to: '0x3333333333333333333333333333333333333333' }))

    const h = j.history(pay(), NOW)
    expect(h.spentLastDay).toBe(usd(0.85)) // 0.25 + 0.5 + 0.1; not the old, funded or held ones
    expect(h.pastAmountsToPayee).toEqual([usd(1), usd(0.25), usd(0.5), usd(20)])
  })
})
