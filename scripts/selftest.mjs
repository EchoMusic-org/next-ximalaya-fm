#!/usr/bin/env node
// 开发期自测脚本（零依赖）：从 entry.mjs 按 xm-sign 标记切片出签名纯
// 函数区，在 Node 中完成验证：
//   1. ES2016 语法门禁：扫描 entry.mjs 禁用特性（QJSEngine 以 ES2016
//      解析 .mjs，async/await、可选链等直接语法错误）
//   2. MD5/SHA-1 与 node:crypto 对拍（RFC 1321/180 向量 + 二进制 + 长串）
//   3. UTF-8/Base64 与 TextEncoder/Buffer 对拍（含代理对与余数长度）
//   4. HMAC-SHA1 与 node:crypto 对拍（含超 64 字节密钥路径）
//   5. 签名链路固定参数全链对拍
//   6. 实时调用开放平台广播电台 API（分类/分类电台/按 id 批量/省份）
// 用法：node scripts/selftest.mjs
import { readFileSync } from 'node:fs'
import { createHash, createHmac } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const source = readFileSync(join(root, 'entry.mjs'), 'utf8')

let failures = 0
function check(name, actual, expected) {
  const ok = actual === expected
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : `\n  期望: ${expected}\n  实际: ${actual}`}`)
}

// ---------------- 1. ES2016 语法门禁 ----------------
// QJSEngine 以 ES2016 解析 .mjs：async/await 与可选 catch 绑定是语法错
// 错误且会被宿主日志脱敏；可选链/空值合并/对象展开属 ES2017+ 语法或与
// 宿主内建实现有语义差异（Qt.btoa），一律禁用。注释里只允许省略号字符。
const FORBIDDEN = [
  [/\basync\b/, 'async（async 函数/await 语法为 ES2017）'],
  [/\bawait\b/, 'await（入口须 Promise 链 + awaitOperation）'],
  [/\?[\w(]/, '可选链 ?.（ES2020）'],
  [/\?\?/, '空值合并 ??（ES2020）'],
  [/\.\.\./, '展开/剩余参数 ...（ES2018 语法，且易误用宿主内建）'],
  [/\.padStart\(|\.padEnd\(/, 'padStart/padEnd（ES2017 运行时方法）'],
  [/\.includes\(/, 'Array/String.includes（改用 indexOf）'],
  [/\.startsWith\(|\.endsWith\(/, 'startsWith/endsWith（改用 indexOf）'],
  [/Qt\.btoa|Qt\.atob/, 'Qt.btoa/atob（UTF-8 转换会改写高位字节，禁编二进制）'],
]

// 剥离注释后只扫代码：说明注释里出现 async/await/... 等字样不算违规。
// 手写状态机跳过字符串与正则内容，避免 'https://…' 被误当注释截断
function stripComments(text) {
  let out = ''
  let mode = 'code'
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    const next = i + 1 < text.length ? text[i + 1] : ''
    if (mode === 'code') {
      if (ch === '/' && next === '/') {
        mode = 'line'
        i++
      } else if (ch === '/' && next === '*') {
        mode = 'block'
        i++
      } else if (ch === '\'' || ch === '"' || ch === '`') {
        mode = 'str-' + ch
        out += ch
      } else {
        out += ch
      }
    } else if (mode === 'line') {
      if (ch === '\n') {
        mode = 'code'
        out += '\n'
      }
    } else if (mode === 'block') {
      if (ch === '*' && next === '/') {
        mode = 'code'
        i++
      }
      if (ch === '\n') out += '\n'
    } else {
      out += ch
      if (ch === '\\') {
        out += next
        i++
      } else if (ch === mode.slice(4)) {
        mode = 'code'
      }
    }
  }
  return out
}

const codeOnly = stripComments(source)
for (const [pattern, why] of FORBIDDEN) {
  const lines = codeOnly.split('\n')
  const hits = []
  for (let i = 0; i < lines.length; i++) {
    if (pattern.test(lines[i])) hits.push(i + 1)
  }
  check(`es2016 门禁: 无 ${why}`, hits.length === 0 ? '0 处' : `剥离注释后第 ${hits.join(', ')} 行`, '0 处')
}

// ---------------- 切片签名纯函数区 ----------------
const BEGIN = source.indexOf('xm-sign-begin')
const END = source.indexOf('xm-sign-end')
if (BEGIN < 0 || END < 0 || END <= BEGIN) throw new Error('未找到 xm-sign 切片标记')
const section = source.slice(source.indexOf('*/', BEGIN) + 2, source.lastIndexOf('/*', END))

// 切片内容为插件函数体内声明，包一层函数还原作用域并导出待测函数
const factory = new Function(`${section}
return { APP_KEY, APP_SECRET, SERVER_AUTH_KEY, utf8Bytes, base64FromBytes, utf8Base64,
  md5Bytes, sha1Raw, sha1HexToBytes, hmacSha1Raw, signParams, randomNonce }`)
const api = factory()

function utf8(text) {
  return new TextEncoder().encode(text)
}

// ---------------- 2. MD5 对拍 ----------------
const vectors = [
  ['', 'd41d8cd98f00b204e9800998ecf8427e'],
  ['a', '0cc175b9c0f1b6a831c399e269772661'],
  ['abc', '900150983cd24fb0d6963f7d28e17f72'],
  ['message digest', 'f96b697d7cb7938d525a2f31aaf161d0'],
  ['abcdefghijklmnopqrstuvwxyz', 'c3fcd3d76192e4007dfb496cca67e13b'],
  ['ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789', 'd174ab98d277d9f5a5611c2c9f419d9f'],
  ['聪明与智慧', null],
  ['x'.repeat(1000), null],
]
for (const [text, expected] of vectors) {
  const bytes = utf8(text)
  const actual = api.md5Bytes(bytes)
  check(`md5(${text.length > 24 ? `${text.slice(0, 24)}…(${text.length}B)` : JSON.stringify(text)})`,
    actual, expected || createHash('md5').update(bytes).digest('hex'))
}
// 二进制对拍（含 >127 字节，覆盖 Int32 组装路径）
const binary = new Uint8Array(256)
for (let i = 0; i < 256; i++) binary[i] = i
check('md5(0x00..0xff)', api.md5Bytes(binary), createHash('md5').update(binary).digest('hex'))

// ---------------- SHA-1 对拍 ----------------
const sha1Vectors = [
  ['', 'da39a3ee5e6b4b0d3255bfef95601890afd80709'],
  ['abc', 'a9993e364706816aba3e25717850c26c9cd0d89d'],
  ['abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq', '84983e441c3bd26ebaae4aa1f95129e5e54670f1'],
  ['聪明与智慧', null],
  ['x'.repeat(1000), null],
]
for (const [text, expected] of sha1Vectors) {
  const bytes = utf8(text)
  const actual = api.sha1Raw(bytes)
  check(`sha1(${text.length > 24 ? `${text.slice(0, 24)}…(${text.length}B)` : JSON.stringify(text)})`,
    actual, expected || createHash('sha1').update(bytes).digest('hex'))
}
check('sha1(0x00..0xff)', api.sha1Raw(binary), createHash('sha1').update(binary).digest('hex'))

// ---------------- 3. UTF-8 / Base64 对拍 ----------------
const utf8Samples = ['abc', '聪明与智慧', '音乐🎵电台', '混合A1中2文', '\u00e9\u4e2d']
for (const text of utf8Samples) {
  const actual = Array.from(api.utf8Bytes(text)).join(',')
  const expected = Array.from(utf8(text)).join(',')
  check(`utf8Bytes(${JSON.stringify(text)})`, actual, expected)
}
// Base64 覆盖余数 0/1/2 三种分组长度与高位字节
const base64Samples = [
  new Uint8Array(0),
  new Uint8Array([0x00]),
  new Uint8Array([0x00, 0x01]),
  new Uint8Array([0x00, 0x01, 0x02]),
  new Uint8Array([0xff, 0xd8, 0xff]),
  binary,
  utf8('聪明与智慧与喜马拉雅'),
]
for (const bytes of base64Samples) {
  const actual = api.base64FromBytes(bytes)
  const expected = Buffer.from(bytes).toString('base64')
  check(`base64(${bytes.length}B)`, actual, expected)
}

// ---------------- 4. HMAC-SHA1 对拍 ----------------
{
  const key = '4d8e605fa7ed546c4bcb33dee1381179z0hh5l9A'
  const data = api.utf8Base64('app_key=test&client_os_type=4&timestamp=1533203363618')
  const actual = Buffer.from(api.hmacSha1Raw(key, data)).toString('hex')
  const expected = createHmac('sha1', Buffer.from(key, 'utf8'))
    .update(Buffer.from(data, 'utf8'))
    .digest('hex')
  check('hmacSha1Raw（真实密钥）', actual, expected)

  // 超 64 字节密钥：先 SHA-1 压缩路径
  const longKey = 'k'.repeat(80)
  const actualLong = Buffer.from(api.hmacSha1Raw(longKey, data)).toString('hex')
  const expectedLong = createHmac('sha1', Buffer.from(longKey, 'utf8'))
    .update(Buffer.from(data, 'utf8'))
    .digest('hex')
  check('hmacSha1Raw（80 字节密钥）', actualLong, expectedLong)
}

// ---------------- 5. 签名链路全链对拍 ----------------
{
  const params = {
    app_key: 'b617866c20482d133d5de66fceb37da3',
    client_os_type: '4',
    device_id: '32cc6f279c7a11e9a26e0235d2b38928',
    device_id_type: 'UUID',
    nonce: '0123456789abcdef',
    server_api_version: '1.0.0',
    timestamp: '1533203363618',
  }
  const actual = api.signParams(params)
  // Node 侧按同一契约复算：字典序拼接 → Base64(utf8) → HMAC-SHA1 → MD5
  const joined = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('&')
  const expected = createHash('md5')
    .update(createHmac('sha1', Buffer.from('4d8e605fa7ed546c4bcb33dee1381179z0hh5l9A', 'utf8'))
      .update(Buffer.from(Buffer.from(joined, 'utf8').toString('base64'), 'utf8'))
      .digest())
    .digest('hex')
  check('signParams 全链', actual, expected)
}

// ---------------- 6. 实时 API 验证 ----------------
function nodeNonce() {
  return createHash('md5').update(String(Math.random())).digest('hex').slice(0, 16)
}

// 插件运行时使用持久化 UUID + device_id_type=UUID，这里同链路验证
const deviceId = '32cc6f279c7a11e9a26e0235d2b38928'

async function liveRequest(path, extra = {}) {
  const params = {
    app_key: api.APP_KEY,
    client_os_type: '4',
    nonce: nodeNonce(),
    timestamp: String(Date.now()),
    server_api_version: '1.0.0',
    device_id: deviceId,
    device_id_type: 'UUID',
    ...extra,
  }
  const sig = api.signParams(params)
  const query = Object.keys(params).map((k) => `${k}=${encodeURIComponent(params[k])}`).join('&')
  const res = await fetch(`https://api.ximalaya.com${path}?${query}&sig=${sig}`)
  const text = await res.text()
  if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 200)}`)
  const data = JSON.parse(text)
  if (data && data.error_code) throw new Error(`${data.error_code} ${data.error_desc || ''}`)
  return data
}

try {
  const categories = await liveRequest('/live/radio_categories')
  check('radio_categories 返回分类数组', String(Array.isArray(categories) && categories.length > 0), 'true')
  console.log(`  分类: ${categories.slice(0, 4).map((c) => c.radio_category_name).join('/')} … 共 ${categories.length} 个`)

  const categoryId = String(categories[0].id)
  const radios = await liveRequest('/live/get_radios_by_category', { radio_category_id: categoryId, count: '5' })
  check('get_radios_by_category 返回电台列表', String(Array.isArray(radios.radios) && radios.radios.length > 0), 'true')
  const first = radios.radios[0]
  console.log(`  ${categories[0].radio_category_name}: ${first.radio_name} -> ${(first.rate64_aac_url || '').slice(0, 48)}…`)

  const byIds = await liveRequest('/live/get_radios_by_ids', { ids: String(first.id) })
  check('get_radios_by_ids 返回单台详情', String(byIds.radios && byIds.radios.length > 0), 'true')

  const provinces = await liveRequest('/live/provinces')
  check('provinces 返回省份数组', String(Array.isArray(provinces) && provinces.length > 0), 'true')
  console.log(`  省份: ${provinces.slice(0, 4).map((p) => p.province_name).join('/')} … 共 ${provinces.length} 个`)
} catch (err) {
  failures++
  console.log(`FAIL 实时 API 调用: ${err.message}`)
}

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exit(failures === 0 ? 0 : 1)
