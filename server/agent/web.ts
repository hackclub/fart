import { lookup as dnsLookup, type LookupAddress } from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import { AgentError } from './browser.ts'

// Fetches pages the internet offers (datasheets), never anything inside the cluster: only the default ports, and
// every address a host name resolves to, on every redirect, must be public. The check runs in the connection's own
// lookup, so a name can't resolve to a public address for the check and a private one for the connection.

const USER_AGENT = 'Mozilla/5.0 (compatible; FART-datasheets/1.0; +https://fart.hackclub.com)'
const MAX_REDIRECTS = 5

// Separate lists: one BlockList matches IPv4 addresses against IPv4-mapped IPv6 ranges too.
const blocked4 = new BlockList()
const blocked6 = new BlockList()
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
] as const)
  blocked4.addSubnet(net, prefix, 'ipv4')
for (const [net, prefix] of [
  ['::', 127],
  ['::ffff:0:0', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const)
  blocked6.addSubnet(net, prefix, 'ipv6')

export function publicAddress(address: string) {
  const family = isIP(address)
  if (!family) return false
  const mapped = family === 6 && /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)
  if (mapped) return !blocked4.check(mapped[1], 'ipv4')
  return family === 4 ? !blocked4.check(address, 'ipv4') : !blocked6.check(address, 'ipv6')
}

const guardedLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, '', 0)
    const list = addresses as LookupAddress[]
    if (!list.length || list.some((a) => !publicAddress(a.address)))
      return callback(new AgentError(`${hostname} is not a public address.`) as NodeJS.ErrnoException, '', 0)
    if ((options as { all?: boolean }).all)
      return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, list)
    callback(null, list[0].address, list[0].family)
  })
}

export function checkUrl(text: string) {
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new AgentError(`${text.slice(0, 200)} is not a web address.`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw new AgentError('Only http and https links can be read.')
  if (url.username || url.password) throw new AgentError('Links with a user name or password are not read.')
  if (url.port && url.port !== (url.protocol === 'https:' ? '443' : '80'))
    throw new AgentError('Only links on the standard web ports are read.')
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (isIP(host) && !publicAddress(host)) throw new AgentError(`${host} is not a public address.`)
  if (/^localhost$|\.(localhost|local|internal|cluster\.local|svc)$/i.test(host) || !host.includes('.'))
    throw new AgentError(`${host} is not a public host.`)
  url.hash = ''
  return url
}

export interface Fetched {
  url: string
  status: number
  type: string
  bytes: Buffer
  truncated: boolean
}

// GET with redirects followed by hand (each hop is checked again), stopping at `limit` bytes or `deadline`.
export async function fetchPublic(start: string, limit: number, deadline: number): Promise<Fetched> {
  let url = checkUrl(start)
  for (let hop = 0; ; hop++) {
    const response = await once(url, limit, deadline)
    if (response.location && hop < MAX_REDIRECTS) {
      url = checkUrl(new URL(response.location, url).toString())
      continue
    }
    if (response.location) throw new AgentError(`${start} redirects too many times.`)
    return { ...response, url: url.toString() }
  }
}

function once(url: URL, limit: number, deadline: number) {
  return new Promise<Omit<Fetched, 'url'> & { location?: string }>((resolve, reject) => {
    const left = deadline - Date.now()
    if (left <= 0) return reject(new AgentError('Ran out of time fetching the datasheet.'))
    const request = (url.protocol === 'https:' ? https : http).get(
      url,
      {
        lookup: guardedLookup,
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/pdf,text/html;q=0.9,*/*;q=0.5' },
      },
      (response) => {
        const status = response.statusCode ?? 0
        if (status >= 300 && status < 400 && response.headers.location) {
          response.resume()
          return resolve({
            status,
            type: '',
            bytes: Buffer.alloc(0),
            truncated: false,
            location: response.headers.location,
          })
        }
        const chunks: Buffer[] = []
        let size = 0
        let truncated = false
        response.on('data', (chunk: Buffer) => {
          if (truncated) return
          size += chunk.length
          if (size > limit) {
            truncated = true
            chunks.push(chunk.subarray(0, chunk.length - (size - limit)))
            response.destroy()
            finish()
            return
          }
          chunks.push(chunk)
        })
        const finish = () =>
          resolve({
            status,
            type: String(response.headers['content-type'] ?? ''),
            bytes: Buffer.concat(chunks),
            truncated,
          })
        response.on('end', finish)
        response.on('error', (error) => (truncated ? undefined : reject(error)))
      },
    )
    const timer = setTimeout(() => request.destroy(new AgentError('Ran out of time fetching the datasheet.')), left)
    request.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    request.on('close', () => clearTimeout(timer))
  })
}
