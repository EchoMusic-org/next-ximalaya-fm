// ============================================================
// 喜马拉雅电台 —— EchoMusicNext 插件入口
//
// 数据层：喜马拉雅开放平台广播电台 API（api.ximalaya.com）。请求公共
//         参数 app_key/client_os_type/nonce/timestamp/server_api_version/
//         device_id/device_id_type + sig 签名：除 sig 外所有参数按参数名
//         字典序拼接 key1=val1&… → Base64(utf8) → 以 app_secret 拼接
//         serverAuthenticateStaticKey 为密钥做 HMAC-SHA1（取原始字节）
//         → 对字节求 MD5。密钥沿用开放平台文档公开的官方测试应用。签名
//         所需的 UTF-8/Base64/SHA-1/HMAC 均为纯 JS 实现：QJSEngine 没
//         有 Web Crypto/TextEncoder/btoa，且 QML 环境禁止用 Qt.btoa 编
//         二进制（Qt 6.11+ 该重载先做 UTF-8 转换，高位字节会被改写）；
//         MD5 沿用旧版插件的 RFC 1321 纯 JS 实现。目录分类/省份/国家
//         台/网络台列表在激活后后台预取，ctx.io 按 UTC 自然日缓存（当
//         日命中跳过联网，过期回写）；省市台电台在选中省份时按需加载。
//         搜索为内存索引本地过滤（无电台搜索接口）。
// 播放层：点台时把电台曲目交给宿主队列，音源解析器在宿主加载时按电台
//         id 实时调 /live/get_radios_by_ids 取候选直播流（64k aac m3u8
//         优先，24k aac、ts 转码跟随），候选列表以 urls 数组整体交给宿
//         主——首个流解码/加载失败时宿主自动切换下一个，全部失败才由
//         宿主提示播放失败，插件不做任何主动探测。
// 界面层：页面 QML 只读绑定 ctx.ui.state（xmMeta/xmBrowse/xmSaved/
//         xmSearch）。为守住 ui.state 单值 1MiB 上限，browse 只发布当
//         前激活页签（或选中省份）的电台列表，全量内存索引仅用于入口
//         侧搜索；动作通过内部命令回到本文件执行。收藏以插件私有存储为
//         权威源，并向宿主注册收藏提供者：播放栏红心与「我的电台」双向
//         同步，页内增删后 invalidate 让宿主重读缓存状态。
//
// 注意：宿主插件入口约定为 ES2016（.mjs 由 QJSEngine 以 ES2016 解析），
// 全文件禁止 async/await 与可选 catch 绑定，异步一律使用 Promise 链，
// 等待宿主操作统一走 SDK 的 awaitOperation。
// ============================================================
import { awaitOperation } from 'echo:plugin-sdk'

const API_BASE = 'https://api.ximalaya.com'
const API_TIMEOUT_MS = 15000
// 分页拉取防御性上限：单页 count=200，最多 10 页（2000 台）足够覆盖
const MAX_PAGES = 10
// 宿主把曲目 sourceId 自动限定为 "<插件ID>/..."；resolver 与页面都按
// 限定后的身份匹配，本地仅负责 'station/<电台id>' 段
const SOURCE_PREFIX = 'ximalaya-fm/station/'
const QUEUE_KEY = 'ximalaya-fm'
const QUEUE_TITLE = '喜马拉雅电台'
// 搜索结果发布上限：ui.state 单值 1MiB，防御性截断
const SEARCH_LIMIT = 200
// ctx.io 单值上限 1MiB：缓存条目序列化超限时跳过（下次仍走远端）；
// 台名多为 CJK，UTF-8 膨胀后仍需留出余量
const CACHE_LIMIT = 450 * 1024

// tab 结构：kind type（radio_type 1-国家台 3-网络台）/ category（分类
// id）/ province（省市台容器，选中省份后按需加载）
const TYPE_TABS = [
  { key: 'type:1', name: '国家台', kind: 'type', value: '1' },
  { key: 'type:3', name: '网络台', kind: 'type', value: '3' },
]

let ctx = null
let deviceId = ''
// device_id 就绪 promise：激活期生成，所有网络请求统一链在其后，避免
// 激活瞬间的请求拿到空 device_id
let deviceReady = null
// 目录元数据：分类与省份列表（provincesState 为省份列表加载状态）
const categories = []
const provinces = []
let provincesState = 'idle'
// tab 电台：key -> 站点列表（含空列表，表示已加载）；加载中标志表
const tabStations = new Map()
let tabLoading = {}
const provStations = new Map()
let provLoading = {}
let refreshing = false
// 当前浏览位置：页签 key（'province' 表示省市台）与选中省份 code
let activeTabKey = 'type:1'
let activeProvinceCode = ''
// 全量电台内存索引：id -> station，供收藏元数据解析与本地搜索使用；
// allStations 保持发布顺序供枚举，非响应式
const stationIndex = new Map()
const allStations = []
// 收藏：[{id, addedAt, title, cover}]，渲染时优先回填内存索引最新数据
let savedStations = []
// 搜索状态：入口侧全量索引过滤后发布给页面
let searchKeyword = ''
let searchResults = []
let searchDone = false
// 会话级流地址缓存：电台 id -> 候选流列表；m3u8 地址按电台 id 固定，
// 会话内复用
const streamCache = new Map()
// 注册租约：停用/卸载时宿主统一撤销，这里兜底显式释放
const leases = []
// 收藏存储首次读取 promise：provider 与页面动作共用，避免激活早期用空
// 列表覆盖已存收藏（宿主恢复播放后会立即查询收藏状态）
let savedReady = null
// 收藏提供者句柄：宿主据此把播放栏红心路由到本插件；旧宿主注册失败为 null
let favoriteProvider = null

/* ================= xm-sign-begin（scripts/selftest.mjs 依此切片独立验证，勿改动标记） ================= */
// 开放平台官方测试应用密钥（文档《签名生成算法》公开的示例密钥）
const APP_KEY = 'b617866c20482d133d5de66fceb37da3'
const APP_SECRET = '4d8e605fa7ed546c4bcb33dee1381179'
// 服务端 API 接入（client_os_type=4）时 HMAC 密钥需拼接的静态因子
const SERVER_AUTH_KEY = 'z0hh5l9A'

// utf8 字符串 → 字节数组：QJSEngine 无 TextEncoder，手写 UTF-8 编码，
// 含 UTF-16 代理对合并（BMP 外字符）
function utf8Bytes(text) {
  const out = []
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const lo = text.charCodeAt(i + 1)
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (lo - 0xdc00)
        i++
      }
    }
    if (code < 0x80) {
      out.push(code)
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 63))
    } else if (code < 0x10000) {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63))
    } else {
      out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63))
    }
  }
  return new Uint8Array(out)
}

// 字节数组 → Base64：查表 + 3 字节组，纯 JS 实现。禁用 Qt.btoa：QML
// 环境该重载会先做 UTF-8 转换，字节 ≥0x80 全被改写（见旧版教训）
function base64FromBytes(bytes) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  let out = ''
  let i = 0
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2]
    out += chars[(n >> 18) & 63] + chars[(n >> 12) & 63] + chars[(n >> 6) & 63] + chars[n & 63]
  }
  const rem = bytes.length - i
  if (rem === 1) {
    const n = bytes[i] << 16
    out += chars[(n >> 18) & 63] + chars[(n >> 12) & 63] + '=='
  } else if (rem === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8)
    out += chars[(n >> 18) & 63] + chars[(n >> 12) & 63] + chars[(n >> 6) & 63] + '='
  }
  return out
}

// utf8 字符串 → Base64（签名中间步骤：拼接串先转 Base64 再做 HMAC）
function utf8Base64(text) {
  return base64FromBytes(utf8Bytes(text))
}

// 纯 JS MD5（RFC 1321）：签名最后一步需要对 HMAC-SHA1 的原始字节数组
// 求 MD5。输入 Uint8Array，输出 32 位小写十六进制。
const MD5_SHIFTS = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21]
const MD5_SINE = new Int32Array(64)
for (let i = 0; i < 64; i++) MD5_SINE[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296)

function md5Roll(x, c) {
  return (x << c) | (x >>> (32 - c))
}

function md5WordHex(word) {
  let out = ''
  for (let i = 0; i < 4; i++) {
    const byte = (word >>> (i * 8)) & 0xff
    out += (byte < 16 ? '0' : '') + byte.toString(16)
  }
  return out
}

function md5Bytes(input) {
  const len = input.length
  // 消息填充：末尾补 0x80 与零至 56 (mod 64)，再写 64 位小端比特长度
  const total = len + 9 + (((55 - len) % 64 + 64) % 64)
  const msg = new Uint8Array(total)
  msg.set(input)
  msg[len] = 0x80
  const bitLen = len * 8
  const lo = bitLen % 4294967296
  const hi = Math.floor(bitLen / 4294967296)
  msg[total - 8] = lo & 0xff
  msg[total - 7] = (lo >>> 8) & 0xff
  msg[total - 6] = (lo >>> 16) & 0xff
  msg[total - 5] = (lo >>> 24) & 0xff
  msg[total - 4] = hi & 0xff
  msg[total - 3] = (hi >>> 8) & 0xff
  msg[total - 2] = (hi >>> 16) & 0xff
  msg[total - 1] = (hi >>> 24) & 0xff

  let a0 = 0x67452301 | 0
  let b0 = 0xefcdab89 | 0
  let c0 = 0x98badcfe | 0
  let d0 = 0x10325476 | 0
  const words = new Int32Array(16)
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4
      words[i] = msg[j] | (msg[j + 1] << 8) | (msg[j + 2] << 16) | (msg[j + 3] << 24)
    }
    let a = a0
    let b = b0
    let c = c0
    let d = d0
    for (let i = 0; i < 64; i++) {
      const round = i >> 4
      let f
      let g
      if (round === 0) {
        f = (b & c) | (~b & d)
        g = i
      } else if (round === 1) {
        f = (d & b) | (~d & c)
        g = (5 * i + 1) % 16
      } else if (round === 2) {
        f = b ^ c ^ d
        g = (3 * i + 5) % 16
      } else {
        f = c ^ (b | ~d)
        g = (7 * i) % 16
      }
      const tmp = d
      d = c
      c = b
      b = (b + md5Roll((f + a + MD5_SINE[i] + words[g]) | 0, MD5_SHIFTS[round * 4 + (i & 3)])) | 0
      a = tmp
    }
    a0 = (a0 + a) | 0
    b0 = (b0 + b) | 0
    c0 = (c0 + c) | 0
    d0 = (d0 + d) | 0
  }
  return md5WordHex(a0) + md5WordHex(b0) + md5WordHex(c0) + md5WordHex(d0)
}

// 纯 JS SHA-1（FIPS 180-4）：QJSEngine 无 Web Crypto，HMAC-SHA1 的内
// 外层散列都需要它。输入 Uint8Array，输出 40 位小写十六进制（大端）。
const SHA1_K = [0x5a827999, 0x6ed9eba1, 0x8f1bbcdc, 0xca62c1d6]

function sha1Roll(x, c) {
  return ((x << c) | (x >>> (32 - c))) | 0
}

function sha1WordHex(word) {
  let out = ''
  for (let i = 0; i < 4; i++) {
    const byte = (word >>> (24 - i * 8)) & 0xff
    out += (byte < 16 ? '0' : '') + byte.toString(16)
  }
  return out
}

function sha1Raw(input) {
  const len = input.length
  // 消息填充与 MD5 同构：末尾补 0x80 与零至 56 (mod 64)，再写 64 位
  // 大端比特长度
  const total = len + 9 + (((55 - len) % 64 + 64) % 64)
  const msg = new Uint8Array(total)
  msg.set(input)
  msg[len] = 0x80
  const bitLen = len * 8
  const lo = bitLen % 4294967296
  const hi = Math.floor(bitLen / 4294967296)
  msg[total - 8] = (hi >>> 24) & 0xff
  msg[total - 7] = (hi >>> 16) & 0xff
  msg[total - 6] = (hi >>> 8) & 0xff
  msg[total - 5] = hi & 0xff
  msg[total - 4] = (lo >>> 24) & 0xff
  msg[total - 3] = (lo >>> 16) & 0xff
  msg[total - 2] = (lo >>> 8) & 0xff
  msg[total - 1] = lo & 0xff

  let h0 = 0x67452301 | 0
  let h1 = 0xefcdab89 | 0
  let h2 = 0x98badcfe | 0
  let h3 = 0x10325476 | 0
  let h4 = 0xc3d2e1f0 | 0
  const w = new Int32Array(80)
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4
      w[i] = ((msg[j] << 24) | (msg[j + 1] << 16) | (msg[j + 2] << 8) | msg[j + 3]) | 0
    }
    for (let i = 16; i < 80; i++) {
      w[i] = sha1Roll(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1)
    }
    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    for (let i = 0; i < 80; i++) {
      let f
      let k
      if (i < 20) {
        f = (b & c) | (~b & d)
        k = SHA1_K[0]
      } else if (i < 40) {
        f = b ^ c ^ d
        k = SHA1_K[1]
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d)
        k = SHA1_K[2]
      } else {
        f = b ^ c ^ d
        k = SHA1_K[3]
      }
      const temp = (sha1Roll(a, 5) + f + e + k + w[i]) | 0
      e = d
      d = c
      c = sha1Roll(b, 30)
      b = a
      a = temp
    }
    h0 = (h0 + a) | 0
    h1 = (h1 + b) | 0
    h2 = (h2 + c) | 0
    h3 = (h3 + d) | 0
    h4 = (h4 + e) | 0
  }
  return sha1WordHex(h0) + sha1WordHex(h1) + sha1WordHex(h2) + sha1WordHex(h3) + sha1WordHex(h4)
}

// 40 位十六进制 → 20 原始字节（HMAC 内层摘要需以字节形式回填外层输入）
function sha1HexToBytes(hex) {
  const out = new Uint8Array(20)
  for (let i = 0; i < 20; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

// HMAC-SHA1：返回原始 20 字节（签名算法明确要求不要转成十六进制，随
// 后直接对字节求 MD5）。密钥超 64 字节时先做 SHA-1 压缩。
function hmacSha1Raw(keyText, dataText) {
  let key = utf8Bytes(keyText)
  if (key.length > 64) key = sha1HexToBytes(sha1Raw(key))
  const data = utf8Bytes(dataText)
  const ipad = new Uint8Array(64)
  const opad = new Uint8Array(64)
  for (let i = 0; i < 64; i++) {
    const b = i < key.length ? key[i] : 0
    ipad[i] = b ^ 0x36
    opad[i] = b ^ 0x5c
  }
  const inner = new Uint8Array(64 + data.length)
  inner.set(ipad)
  inner.set(data, 64)
  const outer = new Uint8Array(84)
  outer.set(opad)
  outer.set(sha1HexToBytes(sha1Raw(inner)), 64)
  return sha1HexToBytes(sha1Raw(outer))
}

// 签名生成：除 sig 外所有参数按参数名字典序拼接 key1=val1&…（原始值
// 不做 URL 编码）→ Base64(utf8) → HMAC-SHA1 → MD5 十六进制小写
function signParams(params) {
  const keys = Object.keys(params).sort()
  const parts = []
  for (let i = 0; i < keys.length; i++) parts.push(keys[i] + '=' + params[keys[i]])
  const joined = parts.join('&')
  return md5Bytes(hmacSha1Raw(APP_SECRET + SERVER_AUTH_KEY, utf8Base64(joined)))
}

// 请求随机数：8 字节十六进制。QJSEngine 无 crypto.getRandomValues，
// nonce 仅防重放排序用，Math.random 足够
function randomNonce() {
  let out = ''
  for (let i = 0; i < 16; i++) out += Math.floor(Math.random() * 16).toString(16)
  return out
}
/* =================== xm-sign-end =================== */

// ---------------- 通用工具 ----------------
function message(err) {
  return err && err.message ? err.message : String(err)
}

function notify(kind, text) {
  try {
    const api = ctx && ctx.toast ? ctx.toast[kind] : null
    if (api) api(text)
  } catch (err) {
    console.warn('[XmFM] 提示发送失败:', message(err))
  }
}

function todayStr() {
  return new Date().toISOString().slice(0, 10)
}

function readIo(key, fallback) {
  return awaitOperation(ctx.io.readValue(key)).then(
    (value) => (value === undefined ? fallback : value),
    () => fallback,
  )
}

function writeIo(key, value) {
  return awaitOperation(ctx.io.writeValue(key, value))
}

function copyParams(params) {
  const out = {}
  if (params) {
    const keys = Object.keys(params)
    for (let i = 0; i < keys.length; i++) out[keys[i]] = params[keys[i]]
  }
  return out
}

// 缓存写入（带体积守卫）：先序列化估算体积，超限跳过缓存（下次仍走
// 远端），不影响本次浏览
function writeCacheGuarded(key, value) {
  let text = ''
  try {
    text = JSON.stringify(value)
  } catch (err) {
    return Promise.resolve()
  }
  if (text.length > CACHE_LIMIT) return Promise.resolve()
  return writeIo(key, value)
}

// device_id：首次生成 UUID v4 持久化到私有存储，类型固定 UUID。
// QJSEngine 无 crypto.randomUUID，Math.random 生成（仅作设备标识）
function randomUuid() {
  let hex = ''
  for (let i = 0; i < 32; i++) hex += Math.floor(Math.random() * 16).toString(16)
  hex = hex.substring(0, 12) + '4' + hex.substring(13)
  hex = hex.substring(0, 16) + '8' + hex.substring(17)
  return hex.substring(0, 8) + '-' + hex.substring(8, 12) + '-' + hex.substring(12, 16) + '-' + hex.substring(16, 20) + '-' + hex.substring(20)
}

function ensureDeviceId() {
  return readIo('deviceId', '').then((stored) => {
    if (typeof stored === 'string' && stored) {
      deviceId = stored
      return null
    }
    deviceId = randomUuid()
    return writeIo('deviceId', deviceId)
  })
}

// ---------------- API 层 ----------------
function commonParams() {
  return {
    app_key: APP_KEY,
    client_os_type: '4',
    nonce: randomNonce(),
    timestamp: String(Date.now()),
    server_api_version: '1.0.0',
    device_id: deviceId,
    device_id_type: 'UUID',
  }
}

// 统一请求：数组返回（分类/省份/排期）直接透传；对象返回检查错误码。
// 先等 device_id 就绪再签名发包；timeoutMs 供 resolver 等限时路径收紧
// （默认 15s）
function xmRequest(path, params, timeoutMs) {
  return Promise.resolve(deviceReady).then(() => {
    const all = commonParams()
    if (params) {
      const keys = Object.keys(params)
      for (let i = 0; i < keys.length; i++) all[keys[i]] = String(params[keys[i]])
    }
    return Promise.resolve(signParams(all)).then((sig) => {
      let query = ''
      const keys = Object.keys(all)
      for (let i = 0; i < keys.length; i++) {
        query += (i > 0 ? '&' : '') + keys[i] + '=' + encodeURIComponent(all[keys[i]])
      }
      return awaitOperation(ctx.net.request({
        url: API_BASE + path + '?' + query + '&sig=' + sig,
        responseType: 'json',
        timeoutMs: typeof timeoutMs === 'number' ? timeoutMs : API_TIMEOUT_MS,
      })).then((res) => {
        if (!res || res.status !== 200) throw new Error('HTTP ' + (res ? res.status : 0))
        const data = res.data
        if (Array.isArray(data)) return data
        if (data && data.error_code) throw new Error(String(data.error_code) + ' ' + (data.error_desc || ''))
        return data
      })
    })
  })
}

// 电台模型归一化：目录列表只保留 id/名称/封面。列表响应里的流地址不
// 入缓存/索引——播放统一走 get_radios_by_ids 实时取流（列表时刻的地
// 址不保证仍有效），同时把缓存条目体积压在单值上限内
function normalizeRadio(raw) {
  if (!raw || raw.id == null) return null
  return {
    id: String(raw.id),
    title: String(raw.radio_name || '电台 ' + raw.id),
    cover: String(raw.cover_url_large || raw.cover_url_small || ''),
  }
}

function normalizeRadios(rows) {
  const seen = new Set()
  const out = []
  for (let i = 0; i < (rows || []).length; i++) {
    const radio = normalizeRadio(rows[i])
    if (radio && !seen.has(radio.id)) {
      seen.add(radio.id)
      out.push(radio)
    }
  }
  return out
}

// 候选流按 64k aac → 24k aac → 64k ts → 24k ts 排序，空地址剔除并按
// 出现顺序去重
function normalizeRadioStreams(raw) {
  const streams = []
  if (!raw) return streams
  const seen = new Set()
  const candidates = [raw.rate64_aac_url, raw.rate24_aac_url, raw.rate64_ts_url, raw.rate24_ts_url]
  for (let i = 0; i < candidates.length; i++) {
    const text = typeof candidates[i] === 'string' ? candidates[i].trim() : ''
    if (text && !seen.has(text)) {
      seen.add(text)
      streams.push(text)
    }
  }
  return streams
}

// 分页拉取电台列表（/live/radios、/live/get_radios_by_category、
// /live/get_radios_by_city 共用 total_page/radios 返回结构），页间串行
function fetchRadioPages(path, params) {
  const firstParams = copyParams(params)
  firstParams.page = '1'
  firstParams.count = '200'
  return xmRequest(path, firstParams).then((first) => {
    const rows = Array.isArray(first && first.radios) ? first.radios.slice() : []
    const totalPage = Math.min(Number(first && first.total_page) || 1, MAX_PAGES)
    let chain = Promise.resolve()
    for (let p = 2; p <= totalPage; p++) {
      const pageParams = copyParams(params)
      pageParams.page = String(p)
      pageParams.count = '200'
      chain = chain.then(() => xmRequest(path, pageParams).then((next) => {
        if (Array.isArray(next && next.radios)) {
          for (let i = 0; i < next.radios.length; i++) rows.push(next.radios[i])
        }
      }))
    }
    return chain.then(() => rows)
  })
}

// ---------------- 目录数据层 ----------------
function copyCategories(items) {
  categories.length = 0
  for (let i = 0; i < items.length; i++) categories.push(items[i])
}

function copyProvinces(items) {
  provinces.length = 0
  for (let i = 0; i < items.length; i++) provinces.push(items[i])
}

function cacheKeyTab(key) {
  return 'xmTab:' + key
}

function cacheKeyProv(code) {
  return 'xmProv:' + code
}

function pathForTab(tab) {
  return tab.kind === 'type' ? '/live/radios' : '/live/get_radios_by_category'
}

function paramsForTab(tab) {
  return tab.kind === 'type'
    ? { radio_type: tab.value }
    : { radio_category_id: tab.value }
}

// 首级页签序列：国家台 → 各分类 → 网络台（省市台容器由页面固定追加）
function buildTabs() {
  const tabs = [TYPE_TABS[0]]
  for (let i = 0; i < categories.length; i++) {
    tabs.push({ key: 'cat:' + categories[i].id, name: categories[i].name, kind: 'category', value: categories[i].id })
  }
  tabs.push(TYPE_TABS[1])
  return tabs
}

function findTab(key) {
  const tabs = buildTabs()
  for (let i = 0; i < tabs.length; i++) {
    if (tabs[i].key === key) return tabs[i]
  }
  return null
}

function findProvince(code) {
  for (let i = 0; i < provinces.length; i++) {
    if (provinces[i].code === code) return provinces[i]
  }
  return null
}

function rememberTab(key, stations) {
  tabStations.set(key, stations)
  rememberIndex(stations)
}

function rememberProvince(code, stations) {
  provStations.set(code, stations)
  rememberIndex(stations)
}

function rememberIndex(stations) {
  for (let i = 0; i < stations.length; i++) {
    const s = stations[i]
    if (!stationIndex.has(s.id)) {
      stationIndex.set(s.id, s)
      allStations.push(s)
    }
  }
}

// 分类与省份列表：当日缓存优先，过期/缺失时实时拉取并回写；
// 失败回退任意日期的缓存
function loadCatalogMeta(force) {
  return readIo('xmCategories', null).then((catCache) => {
    if (!force && catCache && catCache.date === todayStr() && Array.isArray(catCache.items)) {
      copyCategories(catCache.items)
      return null
    }
    return xmRequest('/live/radio_categories').then((rows) => {
      if (!Array.isArray(rows)) throw new Error('接口返回格式异常')
      const items = []
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i]
        if (r && r.id != null) {
          items.push({ id: Number(r.id), name: String(r.radio_category_name || '分类 ' + r.id) })
        }
      }
      copyCategories(items)
      return writeCacheGuarded('xmCategories', { date: todayStr(), items: items })
    }).catch((err) => {
      if (catCache && Array.isArray(catCache.items)) copyCategories(catCache.items)
      else console.warn('[XmFM] 加载电台分类失败:', message(err))
    })
  }).then(() => readIo('xmProvinces', null)).then((provCache) => {
    if (!force && provCache && provCache.date === todayStr() && Array.isArray(provCache.items)) {
      copyProvinces(provCache.items)
      provincesState = 'ready'
      return null
    }
    provincesState = 'loading'
    publishState()
    return xmRequest('/live/provinces').then((rows) => {
      if (!Array.isArray(rows)) throw new Error('接口返回格式异常')
      const items = []
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i]
        if (r && r.province_code != null) {
          items.push({ code: String(r.province_code), name: String(r.province_name || '') })
        }
      }
      copyProvinces(items)
      provincesState = 'ready'
      return writeCacheGuarded('xmProvinces', { date: todayStr(), items: items })
    }).catch((err) => {
      if (provCache && Array.isArray(provCache.items)) {
        copyProvinces(provCache.items)
        provincesState = 'ready'
      } else {
        provincesState = 'error'
        console.warn('[XmFM] 加载省份列表失败:', message(err))
      }
    })
  }).then(() => {
    publishState()
  })
}

// 确保 tab 电台就绪：内存缺失时先读缓存（任意日期）发布兜底，当日新
// 鲜则跳过联网，否则实时拉取回写；拉取失败保留已发布的缓存数据。
// 空列表同样缓存：合法的空分类不应每次激活都重拉，仅当缓存完全缺失
// （如上次拉取失败）时才走网络重试
function ensureTabData(tab, options) {
  const key = tab.key
  const force = !!(options && options.force)
  if (tabLoading[key]) return Promise.resolve()
  if (!force && tabStations.has(key)) return Promise.resolve()
  tabLoading[key] = true
  publishState()
  return readIo(cacheKeyTab(key), null).then((cached) => {
    const hasCache = !!(cached && Array.isArray(cached.stations))
    if (hasCache) {
      rememberTab(key, cached.stations)
      // 缓存先行：先发布兜底数据再决定是否联网，页面立即可浏览
      publishState()
    }
    if (!force && hasCache && cached.date === todayStr()) return null
    return fetchRadioPages(pathForTab(tab), paramsForTab(tab)).then((rows) => {
      const stations = normalizeRadios(rows)
      rememberTab(key, stations)
      return writeCacheGuarded(cacheKeyTab(key), { date: todayStr(), stations: stations })
    }).catch((err) => {
      console.warn('[XmFM] 加载' + tab.name + '电台失败:', message(err))
      if (!hasCache && !(options && options.silent)) {
        notify('danger', '加载' + tab.name + '电台失败: ' + message(err))
      }
    })
  }).then(() => {
    tabLoading[key] = false
    publishState()
  })
}

// 省份电台按需加载（radio_type=2 必须携带 province_code）；force 供手动
// 刷新时绕过内存/当日缓存强制联网
function ensureProvinceData(prov, options) {
  const code = String(prov.code)
  const force = !!(options && options.force)
  if (provLoading[code]) return Promise.resolve()
  if (!force && provStations.has(code)) return Promise.resolve()
  provLoading[code] = true
  publishState()
  return readIo(cacheKeyProv(code), null).then((cached) => {
    const hasCache = !!(cached && Array.isArray(cached.stations))
    if (hasCache) {
      rememberProvince(code, cached.stations)
      publishState()
    }
    if (!force && hasCache && cached.date === todayStr()) return null
    return fetchRadioPages('/live/radios', { radio_type: '2', province_code: code }).then((rows) => {
      const stations = normalizeRadios(rows)
      rememberProvince(code, stations)
      return writeCacheGuarded(cacheKeyProv(code), { date: todayStr(), stations: stations })
    }).catch((err) => {
      console.warn('[XmFM] 加载' + prov.name + '电台失败:', message(err))
      if (!hasCache) notify('danger', '加载' + prov.name + '电台失败: ' + message(err))
    })
  }).then(() => {
    provLoading[code] = false
    publishState()
  })
}

// 后台预取：国家台 → 各分类 → 网络台 逐个加载（省市台按需）。
// 预取失败静默（有缓存兜底），不打扰用户
function preloadTabs(force) {
  const tabs = buildTabs()
  let chain = Promise.resolve()
  for (let i = 0; i < tabs.length; i++) {
    const tab = tabs[i]
    chain = chain.then(() => ensureTabData(tab, { silent: true, force: !!force }))
  }
  return chain
}

// 手动刷新：分类/省份列表强制联网，内存电台列表清空后强制重拉并回写
function refreshCatalog() {
  if (refreshing) return Promise.resolve({ ok: false })
  refreshing = true
  publishState()
  return loadCatalogMeta(true).then(() => {
    tabStations.clear()
    provStations.clear()
    stationIndex.clear()
    allStations.length = 0
    return preloadTabs(true)
  }).then(() => {
    // 停留在省市台页签时重拉当前省份：上面的清空会移除其列表，
    // 不重建则刷新后该省份会一直显示为空
    if (activeTabKey === 'province' && activeProvinceCode) {
      const prov = findProvince(activeProvinceCode)
      if (prov) return ensureProvinceData(prov, { force: true })
    }
    return null
  }).then(() => {
    refreshing = false
    publishState()
    notify('success', '电台目录已刷新')
    return { ok: true }
  }).catch((err) => {
    refreshing = false
    publishState()
    notify('danger', '刷新目录失败: ' + message(err))
    return { ok: false }
  })
}

// ---------------- 收藏 ----------------
// 收藏提供者：宿主播放栏红心只查询/写入插件私有收藏存储。sourcePrefix
// 必须覆盖宿主限定后的曲目来源（ximalaya-fm/station/<id>），回调统一
// 返回 {favorite:Boolean}；失败抛错，由宿主提示并保留原持久化状态。
function registerFavoriteProvider() {
  try {
    favoriteProvider = ctx.player.favorites.registerProvider('radio', {
      sourcePrefix: SOURCE_PREFIX,
      getState: (args) => favoriteState(args),
      setState: (args) => setFavoriteState(args),
    })
    if (!favoriteProvider) console.warn('[XmFM] 收藏提供者注册被宿主拒绝')
    else leases.push(favoriteProvider)
  } catch (err) {
    // 旧宿主没有 player.favorites：收藏仍在插件页可用，仅缺少播放栏联动
    console.warn('[XmFM] 注册收藏提供者失败:', message(err))
  }
}

// 宿主限定身份 -> 本地电台 id；非本插件曲目返回空串
function stationIdOf(sourceId) {
  const text = String(sourceId || '')
  return text.indexOf(SOURCE_PREFIX) === 0 ? text.substring(SOURCE_PREFIX.length) : ''
}

function favoriteState(args) {
  const track = args && args.track ? args.track : {}
  const id = stationIdOf(track.sourceId)
  if (!id) return Promise.reject(new Error('无法识别该电台'))
  return ensureSavedLoaded().then(() => ({ favorite: savedIndex(id) >= 0 }))
}

function setFavoriteState(args) {
  const track = args && args.track ? args.track : {}
  const id = stationIdOf(track.sourceId)
  if (!id) return Promise.reject(new Error('无法识别该电台'))
  return ensureSavedLoaded()
    .then(() => applyFavorite(id, !!(args && args.favorite), track))
    .then(() => ({ favorite: savedIndex(id) >= 0 }))
    .catch((err) => {
      throw new Error('收藏保存失败: ' + message(err))
    })
}

// 收藏行快照：优先内存索引，其次宿主传入的曲目投影（重启恢复播放的兜底）
function favoriteRow(id, track) {
  const station = resolveStationMeta(id)
  return {
    id: id,
    addedAt: Date.now(),
    title: station && station.title ? station.title : (track && track.title ? String(track.title) : ''),
    cover: station && station.cover ? station.cover : (track && track.cover ? String(track.cover) : ''),
  }
}

// 把本地收藏写成目标值并持久化；失败回滚内存（保留原条目）后抛出
function applyFavorite(id, favorite, track) {
  const index = savedIndex(id)
  const wasSaved = index >= 0
  if (favorite === wasSaved) return Promise.resolve()
  const previous = wasSaved ? savedStations[index] : null
  if (favorite) savedStations.push(favoriteRow(id, track))
  else savedStations.splice(index, 1)
  return persistSavedStations().catch((err) => {
    if (favorite) savedStations = savedStations.filter((s) => s.id !== id)
    else savedStations.splice(index, 0, previous)
    publishState()
    throw err
  })
}

// 页面侧改动收藏后通知宿主重读该曲目状态（未注册提供者时静默跳过）
function invalidateFavorite(postId) {
  if (!favoriteProvider) return
  try {
    favoriteProvider.invalidate(SOURCE_PREFIX + String(postId || ''))
  } catch (err) {
    console.warn('[XmFM] 收藏状态同步失败:', message(err))
  }
}

// 收藏存储就绪：首次读取只执行一次，provider 与页面动作都等它完成
function ensureSavedLoaded() {
  if (!savedReady) savedReady = loadSavedStations()
  return savedReady
}

function loadSavedStations() {
  return awaitOperation(ctx.io.readValue('stations')).then((rows) => {
    // 收藏项保存 id + 快照元数据；渲染时优先回填内存索引中的最新数据
    savedStations = Array.isArray(rows)
      ? rows
          .filter((row) => row && row.id != null)
          .map((row) => ({
            id: String(row.id),
            addedAt: typeof row.addedAt === 'number' ? row.addedAt : Date.now(),
            title: typeof row.title === 'string' ? row.title : '',
            cover: typeof row.cover === 'string' ? row.cover : '',
          }))
      : []
  }).catch((err) => {
    console.warn('[XmFM] 收藏读取失败:', message(err))
    savedStations = []
  })
}

function persistSavedStations() {
  return writeIo('stations', savedStations).then(() => publishState())
}

function savedIndex(id) {
  for (let i = 0; i < savedStations.length; i++) {
    if (savedStations[i].id === id) return i
  }
  return -1
}

// 从收藏/索引解析电台元数据（播放与收藏切换共用）；两处都没有时返回
// null（页面只会对可见列表条目发起动作）
function resolveStationMeta(postId) {
  const id = String(postId || '')
  const inIndex = stationIndex.get(id)
  if (inIndex) return inIndex
  const at = savedIndex(id)
  if (at >= 0) {
    const saved = savedStations[at]
    return {
      id: saved.id,
      title: saved.title || '电台 ' + saved.id,
      cover: saved.cover || '',
    }
  }
  return null
}

function fillSaved(saved) {
  const current = stationIndex.get(saved.id)
  if (current) return current
  return { id: saved.id, title: saved.title || '电台 ' + saved.id, cover: saved.cover || '' }
}

function saveStation(postId) {
  const id = String(postId || '')
  const station = resolveStationMeta(id)
  if (!station) {
    notify('danger', '未找到该电台')
    return Promise.resolve({ saved: false })
  }
  return ensureSavedLoaded().then(() => {
    if (savedIndex(id) >= 0) {
      notify('info', '该电台已添加')
      return { saved: true }
    }
    return applyFavorite(id, true, station).then(() => {
      invalidateFavorite(id)
      notify('success', '已添加「' + station.title + '」')
      return { saved: true }
    }).catch((err) => {
      notify('danger', '收藏保存失败: ' + message(err))
      return { saved: false }
    })
  })
}

function toggleFavoriteStation(postId) {
  const id = String(postId || '')
  const station = resolveStationMeta(id)
  if (!station) {
    notify('danger', '未找到该电台')
    return Promise.resolve({ saved: false })
  }
  return ensureSavedLoaded().then(() => {
    const removing = savedIndex(id) >= 0
    return applyFavorite(id, !removing, station).then(() => {
      invalidateFavorite(id)
      notify(removing ? 'info' : 'success', (removing ? '已取消收藏' : '已收藏') + '「' + station.title + '」')
      return { saved: !removing }
    }).catch((err) => {
      notify('danger', '收藏保存失败: ' + message(err))
      return { saved: removing }
    })
  })
}

function removeSavedStation(postId) {
  const id = String(postId || '')
  return ensureSavedLoaded().then(() => {
    const before = savedStations.length
    savedStations = savedStations.filter((s) => s.id !== id)
    if (savedStations.length === before) return { ok: true }
    // 移除正在播放的电台时先停止：真实音源由本插件解析提供
    const stopIfPlaying = isPlayingStation(id) ? awaitOperation(ctx.player.stop()) : Promise.resolve()
    return stopIfPlaying
      .then(persistSavedStations)
      .then(() => {
        invalidateFavorite(id)
        return { ok: true }
      })
      .catch((err) => {
        notify('danger', '移除收藏失败: ' + message(err))
        return { ok: true }
      })
  })
}

// ---------------- 播放 ----------------
function stationTrack(station) {
  return {
    id: 'xmfm-' + station.id,
    title: station.title || '电台 ' + station.id,
    artist: '喜马拉雅电台',
    album: station.title || '',
    cover: station.cover || '',
    sourceId: 'station/' + station.id,
    durationMs: 0,
    data: { kind: 'ximalaya-fm' },
  }
}

function isPlayingStation(postId) {
  const snap = ctx && ctx.player ? ctx.player.snapshot : null
  const sourceId = snap && snap.track ? String(snap.track.sourceId || '') : ''
  return sourceId === SOURCE_PREFIX + String(postId)
}

// 点台即整队替换并立即播放；取候选流列表用于「暂无可用直播源」的前置
// 提示，resolver 把全部候选以 urls 交给宿主，首个流失败时宿主自动切换
// 下一个，全部失败才由宿主提示
function playStation(postId) {
  if (!ctx || !ctx.active) return Promise.resolve({ ok: false })
  const id = String(postId || '')
  if (!id) return Promise.resolve({ ok: false })
  const station = resolveStationMeta(id)
  if (!station) {
    notify('warning', '未找到该电台')
    return Promise.resolve({ ok: false })
  }
  return fetchRadioStreams(id, 5000)
    .then((streams) => {
      if (!streams.length) {
        notify('warning', '该电台暂无可用直播源')
        return { ok: false }
      }
      return awaitOperation(ctx.playlist.replace(QUEUE_KEY, QUEUE_TITLE, [stationTrack(station)], 0))
        .then(() => ({ ok: true }))
        .catch((err) => {
          notify('danger', '播放失败: ' + message(err))
          return { ok: false }
        })
    })
    .catch(() => {
      notify('danger', '获取直播源失败，请重试')
      return { ok: false }
    })
}

// 候选直播流（会话级缓存）：按电台 id 实时调 /live/get_radios_by_ids。
// m3u8 地址按电台 id 固定，会话内复用；空结果不缓存
function fetchRadioStreams(radioId, timeoutMs) {
  const cached = streamCache.get(radioId)
  if (cached && cached.length) return Promise.resolve(cached)
  return xmRequest('/live/get_radios_by_ids', { ids: radioId }, timeoutMs).then((data) => {
    const rows = data && Array.isArray(data.radios) ? data.radios : []
    const streams = normalizeRadioStreams(rows.length ? rows[0] : null)
    if (streams.length) streamCache.set(radioId, streams)
    return streams
  })
}

// ---------------- 搜索 ----------------
// 本地搜索：全量内存索引按台名子串过滤（无电台搜索接口），结果按发
// 布上限截断
function searchStations(keyword) {
  const kw = String(keyword || '').trim()
  if (!kw) return []
  const out = []
  for (let i = 0; i < allStations.length && out.length < SEARCH_LIMIT; i++) {
    if (allStations[i].title.indexOf(kw) >= 0) out.push(allStations[i])
  }
  return out
}

// ---------------- 界面状态发布 ----------------
// 页面 QML 只读绑定 plugin.ui.state 的 xmMeta/xmBrowse/xmSaved/xmSearch；
// browse 只发布当前激活页签（或选中省份）的数据，避免整目录突破 ui.state
// 的单值 1MiB 上限
function publishState() {
  if (!ctx || !ctx.active) return
  const saved = []
  for (let i = 0; i < savedStations.length; i++) saved.push(fillSaved(savedStations[i]))
  ctx.ui.setState({
    xmMeta: {
      refreshing: refreshing,
      categories: categories,
      provinces: provinces,
      provinceState: provincesState,
    },
    xmBrowse: browseState(),
    xmSaved: saved,
    xmSearch: {
      keyword: searchKeyword,
      done: searchDone,
      results: searchResults,
      truncated: searchResults.length >= SEARCH_LIMIT,
    },
  })
}

function browseState() {
  if (activeTabKey === 'province') {
    const prov = activeProvinceCode ? findProvince(activeProvinceCode) : null
    const loading = activeProvinceCode ? !!provLoading[activeProvinceCode] : provincesState === 'loading'
    const stations = (activeProvinceCode && provStations.has(activeProvinceCode))
      ? provStations.get(activeProvinceCode)
      : []
    return {
      kind: 'province',
      key: 'province',
      provinceCode: activeProvinceCode,
      name: prov ? '省市台 · ' + prov.name : '省市台',
      subtitle: prov ? prov.name + ' · 喜马拉雅电台' : '喜马拉雅电台',
      loading: loading,
      stations: stations,
    }
  }
  const tab = findTab(activeTabKey)
  return {
    kind: 'tab',
    key: activeTabKey,
    provinceCode: '',
    name: tab ? tab.name : '',
    subtitle: (tab ? tab.name + ' · ' : '') + '喜马拉雅电台',
    loading: tab ? !!tabLoading[tab.key] : false,
    stations: tab && tabStations.has(tab.key) ? tabStations.get(tab.key) : [],
  }
}

// ---------------- 命令 ----------------
// 内部命令 id 禁止冒号（宿主 registration() 校验 ^[a-zA-Z0-9_.-]{1,128}$）
function registerCommands() {
  ctx.registerCommand('catalog.refresh', () => refreshCatalog())
  ctx.registerCommand('catalog.selectTab', (args) => selectTab(args))
  ctx.registerCommand('catalog.selectProvince', (args) => selectProvince(args))
  ctx.registerCommand('station.play', (args) => playStation(args ? args.id : ''))
  ctx.registerCommand('station.stop', () => awaitOperation(ctx.player.stop()).then(() => ({ ok: true })))
  ctx.registerCommand('station.save', (args) => saveStation(args ? args.id : ''))
  ctx.registerCommand('station.toggleFavorite', (args) => toggleFavoriteStation(args ? args.id : ''))
  ctx.registerCommand('station.removeSaved', (args) => removeSavedStation(args ? args.id : ''))
  ctx.registerCommand('search.run', (args) => {
    searchKeyword = args && typeof args.keyword === 'string' ? args.keyword.trim() : ''
    searchDone = searchKeyword !== ''
    searchResults = searchStations(searchKeyword)
    publishState()
    return Promise.resolve({ ok: true })
  })
}

function selectTab(args) {
  const key = args && typeof args.key === 'string' ? args.key : ''
  // 省市台是页面固定追加的容器页签（buildTabs 不含此项）：进入后由省份
  // 标签行做二级选择，列表为空符合预期；省份列表缺失/加载失败时补拉
  if (key === 'province') {
    activeTabKey = 'province'
    publishState()
    if (provinces.length > 0 || provincesState === 'loading') return Promise.resolve({ ok: true })
    return loadCatalogMeta(false).then(() => ({ ok: true }))
  }
  const tab = findTab(key)
  if (!tab) return Promise.resolve({ ok: false })
  activeTabKey = key
  publishState()
  return ensureTabData(tab, null)
}

function selectProvince(args) {
  const code = args && typeof args.code === 'string' ? args.code : ''
  if (!findProvince(code)) return Promise.resolve({ ok: false })
  activeTabKey = 'province'
  activeProvinceCode = code
  publishState()
  return ensureProvinceData(findProvince(code))
}

// ---------------- 注册 ----------------
function registerServices() {
  // 音源解析：宿主对插件曲目调用 resolver，返回的 http(s) 地址（含
  // .m3u8 直播清单）由宿主直接播放；返回 null 表示本次解析不出地址，
  // 交回宿主失败链路（真实故障提示）
  try {
    leases.push(ctx.player.audioSource.registerResolver('ximalaya-fm-station-stream', {
      match: (context) => {
        const sourceId = context && context.track ? String(context.track.sourceId || '') : ''
        return sourceId.indexOf(SOURCE_PREFIX) === 0
      },
      // resolver 回调限时 2500ms：候选列表整体以 urls 交给宿主——首个流解码
      // 或加载失败时宿主自动切换下一个（loadNextUrl），全部失败才向用户提示；
      // 插件不做任何主动探测
      resolve: (context) => {
        const radioId = String(context.track.sourceId).substring(SOURCE_PREFIX.length)
        return fetchRadioStreams(radioId, 2000).then((streams) =>
          streams.length ? { urls: streams } : null)
      },
    }))
  } catch (err) {
    console.warn('[XmFM] 注册音源解析失败:', message(err))
  }
  registerFavoriteProvider()
  registerCommands()
}

function registerUi() {
  leases.push(ctx.ui.registerPage('ximalaya-fm', 'pages/XimalayaFmPage.qml'))
  // 入口挂在首页快捷卡片区：旧宿主的「发现音乐」侧栏分组项在 QML 宿主
  // 收敛为快捷卡片，注册即显示，用户可在布局设置中拖拽排序或移除
  leases.push(ctx.ui.registerShortcutCard('ximalaya-fm', {
    title: '喜马拉雅电台',
    icon: 'radio',
    pageId: 'ximalaya-fm',
    order: 31,
  }))
}

// ---------------- 激活 ----------------
// 缓存先行、快速激活：目录元数据就绪后后台预取各 tab，不阻塞宿主启动；
// 各列表由状态发布渐进呈现
export function activate(context) {
  ctx = context
  registerServices()
  registerUi()
  ctx.onDispose(() => cleanup())
  publishState()
  deviceReady = ensureDeviceId()
  bootstrap().catch((err) => console.warn('[XmFM] 初始化失败:', message(err)))
}

function bootstrap() {
  return deviceReady
    .then(() => ensureSavedLoaded())
    .then(() => loadCatalogMeta(false))
    .then(() => preloadTabs(false))
    .catch((err) => {
      console.warn('[XmFM] 电台目录预取失败:', message(err))
    })
    .then(() => publishState())
}

function cleanup() {
  while (leases.length) {
    const lease = leases.pop()
    try {
      lease.dispose()
    } catch (ignored) {
      // 租约可能已被宿主在 retire 序列中撤销
    }
  }
  streamCache.clear()
  tabStations.clear()
  provStations.clear()
  stationIndex.clear()
  allStations.length = 0
  categories.length = 0
  provinces.length = 0
  provincesState = 'idle'
  tabLoading = {}
  provLoading = {}
  refreshing = false
  activeTabKey = 'type:1'
  activeProvinceCode = ''
  savedStations = []
  savedReady = null
  favoriteProvider = null
  searchKeyword = ''
  searchResults = []
  searchDone = false
  deviceReady = null
  deviceId = ''
  ctx = null
}
