#!/usr/bin/env node
// 零依赖打包脚本：把插件源码打包为 dist/ximalaya-fm-<版本>.echomod。
// .echomod 是标准 ZIP 容器（根目录必须有 manifest.json），这里用
// store-only（不压缩）方式手写 ZIP 结构，避免引入 npm 依赖；
// 时间字段固定为 1980-01-01，保证产物字节可复现。
import { readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const distDir = join(root, 'dist')

// 打包清单：固定文件 + 目录递归；开发脚本与产物不进包
const INCLUDE_FILES = ['manifest.json', 'entry.mjs', 'README.md']
const INCLUDE_DIRS = ['pages']

function collectFiles() {
  const files = []
  for (const name of INCLUDE_FILES) {
    const path = join(root, name)
    try {
      if (statSync(path).isFile())
        files.push({ name, path })
    } catch {
      console.warn(`[package] 跳过缺失文件: ${name}`)
    }
  }
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry)
      if (statSync(path).isDirectory())
        walk(path, `${prefix}${entry}/`)
      else
        files.push({ name: `${prefix}${entry}`, path })
    }
  }
  for (const dir of INCLUDE_DIRS)
    walk(join(root, dir), `${dir}/`)
  return files
}

// ---------------- CRC32 ----------------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[i] = c >>> 0
  }
  return table
})()

function crc32(buffer) {
  let crc = 0xffffffff
  for (let i = 0; i < buffer.length; i++) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

// ---------------- store-only ZIP ----------------
// 固定 DOS 时间 1980-01-01 00:00（date=0x0021, time=0）
const DOS_TIME = 0
const DOS_DATE = 0x0021

function zipStore(files) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const file of files) {
    const nameBytes = Buffer.from(file.name, 'utf8')
    const data = file.data ?? readFileSync(file.path)
    const checksum = crc32(data)
    const local = Buffer.alloc(30 + nameBytes.length)
    local.writeUInt32LE(0x04034b50, 0) // 本地文件头签名
    local.writeUInt16LE(20, 4) // 兼容版本
    local.writeUInt16LE(0x0800, 6) // UTF-8 文件名标志
    local.writeUInt16LE(0, 8) // method 0 = store
    local.writeUInt16LE(DOS_TIME, 10)
    local.writeUInt16LE(DOS_DATE, 12)
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    local.writeUInt16LE(0, 28)
    nameBytes.copy(local, 30)
    locals.push(local, data)
    const central = Buffer.alloc(46 + nameBytes.length)
    central.writeUInt32LE(0x02014b50, 0) // 中央目录签名
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(DOS_TIME, 12)
    central.writeUInt16LE(DOS_DATE, 14)
    central.writeUInt32LE(checksum, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt32LE(offset, 42)
    nameBytes.copy(central, 46)
    centrals.push(central)
    offset += local.length + data.length
  }
  const centralSize = centrals.reduce((sum, buf) => sum + buf.length, 0)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(centralSize, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, ...centrals, eocd])
}

// ---------------- 产物 ----------------
const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'))
if (manifest.format !== 'echomod' || manifest.id !== 'ximalaya-fm')
  throw new Error('manifest.json 校验失败：format/id 不符合预期')

// 构建时剥离 distribution：发布态 manifest 携带 {artifact, sha256} 供插件商店
// 展示与安装校验，但宿主会直接拒绝包含该字段的包内 manifest
const published = { ...manifest }
delete published.distribution
if ('distribution' in published) throw new Error('distribution 剥离失败')
const manifestData = Buffer.from(JSON.stringify(published, null, 2) + '\n', 'utf8')

const files = collectFiles()
// manifest 以剥离后的内容入包，不读仓库原文件
const manifestIndex = files.findIndex((f) => f.name === 'manifest.json')
files[manifestIndex] = { name: 'manifest.json', data: manifestData }
if (!files.some((f) => f.name === 'manifest.json') || !files.some((f) => f.name === 'entry.mjs'))
  throw new Error('缺少 manifest.json 或 entry.mjs，无法打包')

mkdirSync(distDir, { recursive: true })
const output = join(distDir, `ximalaya-fm-${manifest.version}.echomod`)
const zip = zipStore(files)
writeFileSync(output, zip)
console.log(`[package] 已生成 ${relative(root, output)} (${(zip.length / 1024).toFixed(1)} KiB, ${files.length} 个文件)`)
