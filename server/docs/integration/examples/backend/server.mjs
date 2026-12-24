import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { cloudClient } from './cloud.mjs'

const { CLOUD_URL = 'http://127.0.0.1:18082', CLIENT_ID, CLIENT_SECRET } = process.env
if (!CLIENT_ID || !CLIENT_SECRET) throw new Error('请设置 CLIENT_ID 和 CLIENT_SECRET')
const cloud = cloudClient(CLOUD_URL, CLIENT_ID, CLIENT_SECRET)
const host = '127.0.0.1:18084'
const files = new Map([
  ['/iframe/', '../iframe/index.html'],
  ['/hls/', '../hls/index.html'],
  ['/session.js', '../session.js'],
  ['/player.js', '../hls/player.js'],
  ['/style.css', '../style.css'],
  ['/hls.js', import.meta.resolve('hls.js/dist/hls.min.js')],
])
const types = { css: 'text/css', html: 'text/html', js: 'text/javascript' }

// 仅供单人本机联调。正式后端要按登录用户过滤源、校验观看权限和会话归属。
async function handle(pathname, searchParams) {
  if (pathname === '/sources') return cloud.sources()
  if (pathname === '/iframe' || pathname === '/hls') {
    const { id, url, hlsUrl, playbackToken } = await cloud.create(searchParams.get('sourceId'))
    return pathname === '/iframe' ? { id, url } : { id, hlsUrl, playbackToken }
  }
  const id = searchParams.get('id')
  if (pathname === '/renew') return cloud.renew(id)
  if (pathname === '/close') return cloud.close(id)
  throw Object.assign(new Error('NOT_FOUND'), { status: 404 })
}

createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Referrer-Policy', 'same-origin')
  res.setHeader('X-Frame-Options', 'DENY')
  const origin = 'http://' + host
  if (req.headers.host !== host) return res.writeHead(403).end()
  const { pathname, searchParams } = new URL(req.url, origin)
  try {
    const file = files.get(pathname)
    if (file && req.method === 'GET') {
      const data = await readFile(new URL(file, import.meta.url))
      const type = types[file.split('.').at(-1)]
      return res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' }).end(data)
    }
    // 只接受本站脚本发起的请求。不要为该后端开启 CORS。
    if (req.method !== 'POST' || req.headers['x-webrtsp-example'] !== '1' ||
        req.headers['sec-fetch-site'] !== 'same-origin') return res.writeHead(403).end()
    const data = await handle(pathname, searchParams)
    if (!data) return res.writeHead(204).end()
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
  } catch (error) {
    const code = error.status ? error.message : 'GATEWAY_ERROR'
    console.warn(req.method, pathname, code)
    res.writeHead(error.status ?? 502, { 'Content-Type': 'application/json' }).end(JSON.stringify({ code }))
  }
}).listen(18084, '127.0.0.1', () => console.log('http://' + host + '/iframe/  http://' + host + '/hls/'))
