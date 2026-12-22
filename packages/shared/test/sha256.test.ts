import { createHash, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { sha256Hex } from '../src/sha256.ts'

function hex(text: string): string {
  return sha256Hex(new TextEncoder().encode(text))
}

function bytes(length: number, fill: number): Uint8Array {
  return new Uint8Array(length).fill(fill)
}

describe('sha256', () => {
  it('matches the known vectors, including the 448-bit padding boundary', () => {
    expect(hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    expect(hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    for (const length of [55, 56, 57, 63, 64, 65]) {
      const data = bytes(length, 0x61)
      expect(sha256Hex(data)).toBe(createHash('sha256').update(data).digest('hex'))
    }
  })

  it('hashes a megabyte of repeats and a string outside the BMP', () => {
    const megabyte = bytes(1024 * 1024, 0x42)
    expect(sha256Hex(megabyte)).toBe(createHash('sha256').update(megabyte).digest('hex'))
    const text = '\u4e2d\u6587\u{1f600}'
    expect(hex(text)).toBe(createHash('sha256').update(text, 'utf8').digest('hex'))
  })

  it('agrees with node crypto on 200 random inputs', () => {
    for (let n = 0; n < 200; n++) {
      const data = randomBytes(n * 17 % 300)
      expect(sha256Hex(data)).toBe(createHash('sha256').update(data).digest('hex'))
    }
  })
})
