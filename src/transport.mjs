// 本机 TCP JSON 行传输：独立模拟设备可通过 127.0.0.1 推送事件；
// 读取端按换行符重组，任意分片到达都不会丢消息。仅监听本机回环地址。

import { createServer, createConnection } from 'node:net'

export const frameJsonLine = (obj) => `${JSON.stringify(obj)}\n`

/**
 * 增量 JSONL 解析器。
 * const feed = createJsonLineParser((msg) => ...)
 * socket.on('data', (chunk) => feed(chunk))
 * 返回 { feed, buffer }；解析失败的行通过 onError 回调（不中断连接）。
 */
export function createJsonLineParser(onMessage, onError = null) {
  let buffer = ''
  const feed = (chunk) => {
    buffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
    let nl
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      if (!line) continue
      try {
        onMessage(JSON.parse(line))
      } catch (err) {
        onError?.(err, line)
      }
    }
  }
  return { feed, getBuffer: () => buffer }
}

/**
 * 启动 JSONL 接入服务器。每条消息作为一个设备事件交给 onEvent(msg, socketInfo)。
 * 返回 net.Server（已监听；若 port=0 由系统分配端口，用 server.address().port 读取）。
 */
export function createTcpIngestServer({ onEvent, onError = null, host = '127.0.0.1', port = 0 } = {}) {
  const server = createServer((socket) => {
    const parser = createJsonLineParser(
      (msg) => {
        try { onEvent?.(msg, { remote: socket.remoteAddress, port: socket.remotePort }) }
        catch (err) { onError?.(err, msg) }
      },
      (err, line) => onError?.(err, { line })
    )
    socket.on('data', parser.feed)
    socket.on('error', () => { /* 本机连接的瞬时错误由 server 统一处理 */ })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve(server))
  })
}

/**
 * 作为客户端把若干 JSON 行发送到本机端口；可按 fragmentSize 分片写入以验证重组。
 * 默认每字节一片（极端分片），写完 end。
 */
export function sendJsonLines(port, messages, { host = '127.0.0.1', fragmentSize = 1, waitMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(port, host)
    socket.once('error', reject)
    socket.once('connect', () => {
      try {
        const payload = Buffer.concat(messages.map((m) => Buffer.from(frameJsonLine(m), 'utf8')))
        if (fragmentSize <= 0 || fragmentSize >= payload.length) {
          socket.end(payload)
        } else {
          let offset = 0
          const writeChunk = () => {
            while (offset < payload.length) {
              const chunk = payload.subarray(offset, offset + fragmentSize)
              offset += chunk.length
              if (!socket.write(chunk)) {
                socket.once('drain', writeChunk)
                return
              }
            }
            socket.end()
          }
          if (waitMs > 0) setTimeout(writeChunk, waitMs)
          else writeChunk()
        }
      } catch (err) {
        reject(err)
      }
    })
    socket.once('close', () => resolve({ bytes: 0 }))
  })
}
