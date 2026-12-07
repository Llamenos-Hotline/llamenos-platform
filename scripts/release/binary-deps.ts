/**
 * What a compiled binary says it needs from the dynamic loader, read straight
 * from its bytes (#1770). Used by the desktop voice staging and the release
 * artifact check, which must judge the SHIPPED file — never a build log, a
 * cargo invocation or a workflow input.
 *
 *   - ELF (x86-64 Linux): DT_NEEDED, DT_SONAME, DT_RUNPATH, DT_RPATH.
 *   - PE (x86-64 Windows): the import directory and the delay-import directory.
 *
 * No binutils: the check runs on Linux and Windows runners alike, and a parser
 * that throws on anything it does not understand cannot report a binary it
 * misread as one that links nothing.
 */
import { readFileSync } from 'node:fs'

export interface ElfDeps {
  format: 'elf'
  needed: string[]
  soname?: string
  runpath: string[]
  rpath: string[]
}

export interface PeDeps {
  format: 'pe'
  /** Import directory DLL names, as written in the binary. */
  imports: string[]
  /** Delay-load import DLL names: loaded on first call, still a hard dependency for that call. */
  delayImports: string[]
}

export type BinaryDeps = ElfDeps | PeDeps

class Reader {
  constructor(readonly b: Buffer, readonly what: string) {}
  need(off: number, len: number): void {
    if (!Number.isSafeInteger(off) || off < 0 || off + len > this.b.length) {
      throw new Error(`${this.what}: truncated or malformed (read ${len} bytes at ${off} of ${this.b.length})`)
    }
  }
  u16(off: number): number { this.need(off, 2); return this.b.readUInt16LE(off) }
  u32(off: number): number { this.need(off, 4); return this.b.readUInt32LE(off) }
  u64(off: number): number {
    this.need(off, 8)
    const v = this.b.readBigUInt64LE(off)
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`${this.what}: 64-bit value out of range at ${off}`)
    return Number(v)
  }
  cstr(off: number): string {
    this.need(off, 1)
    const end = this.b.indexOf(0, off)
    if (end < 0) throw new Error(`${this.what}: unterminated string at ${off}`)
    return this.b.toString('latin1', off, end)
  }
}

const PT_LOAD = 1
const PT_DYNAMIC = 2
const DT_NULL = 0n
const DT_NEEDED = 1n
const DT_STRTAB = 5n
const DT_SONAME = 14n
const DT_RPATH = 15n
const DT_RUNPATH = 29n

export function parseElf(b: Buffer, what = 'ELF'): ElfDeps {
  const r = new Reader(b, what)
  r.need(0, 64)
  if (b.readUInt32BE(0) !== 0x7f454c46) throw new Error(`${what}: not an ELF file`)
  if (b[4] !== 2 || b[5] !== 1) throw new Error(`${what}: only 64-bit little-endian ELF is supported`)
  const phoff = r.u64(0x20)
  const phentsize = r.u16(0x36)
  const phnum = r.u16(0x38)
  const loads: { vaddr: number; offset: number; filesz: number }[] = []
  let dyn: { offset: number; filesz: number } | undefined
  for (let i = 0; i < phnum; i++) {
    const p = phoff + i * phentsize
    const type = r.u32(p)
    const offset = r.u64(p + 8)
    const vaddr = r.u64(p + 16)
    const filesz = r.u64(p + 32)
    if (type === PT_LOAD) loads.push({ vaddr, offset, filesz })
    if (type === PT_DYNAMIC) dyn = { offset, filesz }
  }
  // A static executable has no PT_DYNAMIC: it needs nothing from the loader.
  if (!dyn) return { format: 'elf', needed: [], runpath: [], rpath: [] }

  const entries: { tag: bigint; val: number }[] = []
  for (let off = dyn.offset; off + 16 <= dyn.offset + dyn.filesz; off += 16) {
    r.need(off, 16)
    const tag = b.readBigInt64LE(off)
    if (tag === DT_NULL) break
    entries.push({ tag, val: r.u64(off + 8) })
  }
  const strtabVaddr = entries.find((e) => e.tag === DT_STRTAB)?.val
  if (strtabVaddr === undefined) throw new Error(`${what}: dynamic section has no DT_STRTAB`)
  const seg = loads.find((l) => strtabVaddr >= l.vaddr && strtabVaddr < l.vaddr + l.filesz)
  if (!seg) throw new Error(`${what}: DT_STRTAB is outside every PT_LOAD segment`)
  const strtab = strtabVaddr - seg.vaddr + seg.offset
  const str = (v: number) => r.cstr(strtab + v)
  const split = (s: string) => s.split(':').filter(Boolean)

  const out: ElfDeps = { format: 'elf', needed: [], runpath: [], rpath: [] }
  for (const e of entries) {
    if (e.tag === DT_NEEDED) out.needed.push(str(e.val))
    else if (e.tag === DT_SONAME) out.soname = str(e.val)
    else if (e.tag === DT_RUNPATH) out.runpath.push(...split(str(e.val)))
    else if (e.tag === DT_RPATH) out.rpath.push(...split(str(e.val)))
  }
  return out
}

export function parsePe(b: Buffer, what = 'PE'): PeDeps {
  const r = new Reader(b, what)
  if (r.u16(0) !== 0x5a4d) throw new Error(`${what}: not a PE file (no MZ header)`)
  const pe = r.u32(0x3c)
  if (r.u32(pe) !== 0x00004550) throw new Error(`${what}: no PE signature`)
  const nsections = r.u16(pe + 6)
  const optSize = r.u16(pe + 20)
  const opt = pe + 24
  const magic = r.u16(opt)
  let ddir: number
  let ndirs: number
  if (magic === 0x20b) { ndirs = r.u32(opt + 108); ddir = opt + 112 }
  else if (magic === 0x10b) { ndirs = r.u32(opt + 92); ddir = opt + 96 }
  else throw new Error(`${what}: unknown optional header magic 0x${magic.toString(16)}`)

  const sections: { va: number; vsize: number; raw: number; rawsize: number }[] = []
  const shdr = opt + optSize
  for (let i = 0; i < nsections; i++) {
    const s = shdr + i * 40
    sections.push({ vsize: r.u32(s + 8), va: r.u32(s + 12), rawsize: r.u32(s + 16), raw: r.u32(s + 20) })
  }
  const off = (rva: number): number => {
    const s = sections.find((x) => rva >= x.va && rva < x.va + Math.max(x.vsize, x.rawsize))
    if (!s) throw new Error(`${what}: RVA 0x${rva.toString(16)} is in no section`)
    return rva - s.va + s.raw
  }
  const dir = (i: number) => (i < ndirs ? { rva: r.u32(ddir + i * 8), size: r.u32(ddir + i * 8 + 4) } : { rva: 0, size: 0 })

  const imports: string[] = []
  const imp = dir(1)
  if (imp.rva) {
    for (let d = off(imp.rva); ; d += 20) {
      const nameRva = r.u32(d + 12)
      const allZero = [0, 4, 8, 12, 16].every((k) => r.u32(d + k) === 0)
      if (allZero) break
      if (!nameRva) throw new Error(`${what}: import descriptor with no name`)
      imports.push(r.cstr(off(nameRva)))
    }
  }
  const delayImports: string[] = []
  const delay = dir(13)
  if (delay.rva) {
    for (let d = off(delay.rva); ; d += 32) {
      const nameRva = r.u32(d + 4)
      if (!nameRva) break
      delayImports.push(r.cstr(off(nameRva)))
    }
  }
  return { format: 'pe', imports, delayImports }
}

export function readBinaryDeps(path: string): BinaryDeps {
  const b = readFileSync(path)
  if (b.length >= 4 && b.readUInt32BE(0) === 0x7f454c46) return parseElf(b, path)
  if (b.length >= 2 && b.readUInt16LE(0) === 0x5a4d) return parsePe(b, path)
  throw new Error(`${path}: neither ELF nor PE`)
}

/** Every library name a binary will ask the loader for. */
export function dependencyNames(d: BinaryDeps): string[] {
  return d.format === 'elf' ? d.needed : [...d.imports, ...d.delayImports]
}
