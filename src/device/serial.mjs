import { readFileSync } from 'node:fs'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { randomBytes } from 'node:crypto'

import { crc32, decodeRgb565Raw, decodeRgb565Rle } from './image.mjs'
import { CliError } from '../errors.mjs'

// The USB transport: the firmware's GEADEV line protocol over the board's
// serial console. Requests are `GEADEV <VERB> ...` lines; replies are lines
// starting with `GEADEV:` (an ordinary log line may carry one after a
// timestamp prefix, so replies are located by substring, not by column).
//
// The port is opened without ever changing DTR/RTS: native USB-Serial-JTAG
// boards resample GPIO0 on a modem-line pulse and drop into ROM download
// mode, which is exactly what idf_monitor/pyserial's default open does to a
// freshly flashed board. serialport with hupcl off leaves the lines alone.

let serialportModule = null
export async function loadSerialport() {
  if (serialportModule) return serialportModule
  settleSerialCallbacks()
  try {
    serialportModule = await import('serialport')
  } catch (error) {
    throw new Error(`The 'serialport' package is required for USB device access (npm i serialport): ${error.message}`)
  }
  return serialportModule
}

// @serialport/bindings-cpp completes Windows reads and writes on its own
// thread and calls back into JavaScript from a uv_async handle with a plain
// napi Call. Since Node.js 26.4 nothing drains the microtask queue after such a
// call (nodejs/node#66158), so the promise the binding resolves only continues
// when some other macrotask runs: every write and read waited for the next
// timer or console line, GEADEV commands timed out, and a chatty app stalled
// on a console the host stopped draining. Until the binding scopes its
// callbacks (serialport/bindings-cpp#243), each native read/write callback
// queues a setImmediate, after which Node drains microtasks. This must run
// before load-bindings.js promisifies the native functions, i.e. before
// anything imports serialport.
//
// macOS and Linux have the same fault one layer down: reads and writes wait in
// the binding's fd Poller, whose readiness callback is the same unscoped napi
// Call. A GEADEV reply then sat unread until the next timer fired (5 s later,
// on the write deadline), and a screenshot stream never finished.
let serialCallbacksSettled = false
function settleSerialCallbacks() {
  if (serialCallbacksSettled) return
  serialCallbacksSettled = true
  let binding
  try {
    const fromSerialport = createRequire(createRequire(import.meta.url).resolve('serialport/package.json'))
    binding = fromSerialport('@serialport/bindings-cpp/dist/serialport-bindings').binding
  } catch {
    return
  }
  const settle = () => {}
  if (typeof binding?.Poller === 'function') {
    const NativePoller = binding.Poller
    binding.Poller = function (fd, callback) {
      return new NativePoller(fd, (...result) => {
        callback(...result)
        setImmediate(settle)
      })
    }
  }
  if (process.platform !== 'win32') return
  for (const name of ['read', 'write']) {
    const native = binding?.[name]
    if (typeof native !== 'function') continue
    binding[name] = (...args) => {
      const callback = args.pop()
      return native(...args, (...result) => {
        callback(...result)
        setImmediate(settle)
      })
    }
  }
}

export function geadevFragment(line) {
  const index = line.indexOf('GEADEV:')
  return index >= 0 ? line.slice(index) : line
}

export function parseKeyValues(line) {
  const values = {}
  for (const token of line.split(/\s+/).slice(1)) {
    const eq = token.indexOf('=')
    if (eq < 0) continue
    values[token.slice(0, eq)] = token.slice(eq + 1)
  }
  return values
}

export class SerialDevice {
  constructor(port, { path: devicePath, trace = false, stderr = () => {} }) {
    this.port = port
    this.path = devicePath
    this.trace = trace
    this.stderr = stderr
    this.buffer = Buffer.alloc(0)
    this.waiters = []
    this.closed = false
    port.on('data', (chunk) => {
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : Buffer.from(chunk)
      this.notify()
    })
    port.on('close', () => {
      this.closed = true
      this.notify()
    })
    port.on('error', (error) => {
      this.error = error
      this.notify()
    })
  }

  static async open({ path: devicePath, baudRate = 115200, trace = false, stderr }) {
    // Older clients and serial monitors may not take an advisory lock. On macOS,
    // check both names of the device before opening; flock handles racing clients.
    if (process.platform === 'darwin' && /^\/dev\/(cu|tty)\./.test(devicePath)) {
      let owners = ''
      try {
        owners = execFileSync('/usr/sbin/lsof', [
          '-t',
          '-nP',
          devicePath.replace('/dev/tty.', '/dev/cu.'),
          devicePath.replace('/dev/cu.', '/dev/tty.')
        ], {
          encoding: 'utf8',
          timeout: 15000,
          stdio: ['ignore', 'pipe', 'ignore']
        }).trim()
      } catch (error) {
        // A loaded host can take seconds to list open files; a timed-out
        // check is not a busy port, and the flock below still catches one.
        if (error.status !== 1 && error.code !== 'ENOENT' && error.code !== 'ETIMEDOUT' && error.signal !== 'SIGTERM') {
          throw new Error(`Could not check serial ownership for ${devicePath}`, { cause: error })
        }
        owners = error.stdout?.toString().trim() || ''
      }
      if (owners) {
        const pids = [...new Set(owners.split(/\s+/))].join(', ')
        throw new Error(`Serial port ${devicePath} is already in use (PID ${pids}). Close its debugger or serial monitor before attaching.`)
      }
    }
    const { SerialPort } = await loadSerialport()
    const port = new SerialPort({ path: devicePath, baudRate, autoOpen: false, hupcl: false, lock: true })
    try {
      await new Promise((resolve, reject) => port.open((error) => (error ? reject(error) : resolve())))
    } catch (error) {
      if (/cannot lock port|resource (?:temporarily unavailable|busy)|sharing violation/i.test(error.message)) {
        throw new Error(`Serial port ${devicePath} is already in use. Close its debugger or serial monitor before attaching.`, { cause: error })
      }
      throw error
    }
    return new SerialDevice(port, { path: devicePath, trace, stderr })
  }

  notify() {
    const waiters = this.waiters
    this.waiters = []
    for (const waiter of waiters) waiter()
  }

  waitForData(timeoutMs, signal) {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted()
      const abort = () => { clearTimeout(timer); this.waiters = this.waiters.filter(waiter => waiter !== done); reject(signal.reason) }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', abort)
        this.waiters = this.waiters.filter((waiter) => waiter !== done)
        resolve(false)
      }, Math.max(0, timeoutMs))
      const done = () => {
        signal?.removeEventListener('abort', abort)
        clearTimeout(timer)
        resolve(true)
      }
      this.waiters.push(done)
      signal?.addEventListener('abort', abort, { once: true })
    })
  }

  async writeLine(line) {
    const data = `${line.replace(/[\r\n]+$/, '')}\n`
    await this.writeRaw(data)
  }

  async writeRaw(data) {
    if (this.error) throw this.error
    if (this.closed) throw new Error(`serial device ${this.path} is closed`)
    // A USB removal can leave write/drain callbacks permanently pending.
    // Keep a referenced deadline and reject on lifecycle events so callers can
    // still release remote resources when the physical transport disappears.
    await new Promise((resolve, reject) => {
      let settled = false
      const finish = (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.port.removeListener('close', closed)
        this.port.removeListener('error', failed)
        if (error) reject(error)
        else resolve()
      }
      const closed = () => finish(new Error(`serial device ${this.path} closed during write`))
      const failed = (error) => finish(error)
      const timer = setTimeout(() => finish(new Error(`serial write timed out for ${this.path}`)), 5000)
      this.port.once('close', closed)
      this.port.once('error', failed)
      try {
        this.port.write(data, (error) => {
          if (settled) return
          if (error) finish(error)
          else {
            try {
              this.port.drain((error) => finish(error))
            } catch (error) {
              finish(error)
            }
          }
        })
      } catch (error) {
        finish(error)
      }
    })
  }

  async readLine(timeoutMs, signal) {
    const deadline = Date.now() + timeoutMs
    while (true) {
      signal?.throwIfAborted()
      const newline = this.buffer.indexOf(0x0a)
      if (newline >= 0) {
        const raw = this.buffer.subarray(0, newline)
        this.buffer = this.buffer.subarray(newline + 1)
        return raw.toString('utf8').replace(/\r$/, '')
      }
      if (this.error) throw this.error
      if (this.closed) return null
      const remaining = deadline - Date.now()
      if (remaining <= 0) return null
      await this.waitForData(remaining, signal)
    }
  }

  async readExact(size, timeoutMs) {
    const deadline = Date.now() + timeoutMs
    while (this.buffer.length < size) {
      if (this.error) throw this.error
      const remaining = deadline - Date.now()
      if (remaining <= 0 || this.closed) throw new Error(`timed out reading ${size} bytes`)
      await this.waitForData(remaining)
    }
    const out = Buffer.from(this.buffer.subarray(0, size))
    this.buffer = this.buffer.subarray(size)
    return out
  }

  async drainInput(quietMs = 80, maxMs = 600) {
    this.buffer = Buffer.alloc(0)
    const deadline = Date.now() + maxMs
    let quietDeadline = Date.now() + quietMs
    while (Date.now() < deadline && Date.now() < quietDeadline) {
      const got = await this.waitForData(Math.min(deadline, quietDeadline) - Date.now())
      if (got) {
        this.buffer = Buffer.alloc(0)
        quietDeadline = Date.now() + quietMs
      }
    }
  }

  // The old application can log for a short time after acknowledging OTA.
  // Only a port lifecycle event marks its USB connection as gone.
  async waitForDisconnect(timeoutMs) {
    const deadline = Date.now() + timeoutMs
    while (!this.closed && !this.error) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) return false
      await this.waitForData(remaining)
    }
    return true
  }

  async command(line, prefixes, timeoutMs = 5000, signal) {
    await this.writeLine(line)
    const deadline = Date.now() + timeoutMs
    while (true) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error(`timed out waiting for response to ${JSON.stringify(line)}`)
      const received = await this.readLine(remaining, signal)
      if (received === null) throw new Error(`timed out waiting for response to ${JSON.stringify(line)}`)
      if (this.trace) this.stderr(received)
      const frame = geadevFragment(received)
      if (frame.startsWith('GEADEV:ERR')) throw new Error(frame)
      if (prefixes.some((prefix) => frame.startsWith(prefix))) return frame
    }
  }

  async collect(line, { begin = null, data = 'GEADEV:DATA ', end, error = ['GEADEV:ERR'], timeoutMs = 8000, signal }) {
    await this.writeLine(line)
    const deadline = Date.now() + timeoutMs
    const chunks = []
    const lines = []
    let beginFrame = null
    while (true) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error(`timed out waiting for ${line}`)
      const received = await this.readLine(remaining, signal)
      if (received === null) throw new Error(`timed out waiting for ${line}`)
      const frame = geadevFragment(received)
      if (this.trace && !frame.startsWith(data)) this.stderr(received)
      if (error.some((prefix) => frame.startsWith(prefix))) throw new Error(frame)
      if (begin && beginFrame === null) {
        if (typeof begin === 'function' ? begin(frame) : frame.startsWith(begin)) beginFrame = frame
        continue
      }
      if (frame.startsWith(data)) {
        chunks.push(frame.slice(data.length).trim())
        continue
      }
      lines.push(frame)
      if (frame.startsWith(end)) return { begin: beginFrame, end: frame, chunks, lines }
    }
  }

  async close() {
    if (this.closed) return
    await new Promise((resolve) => this.port.close(() => resolve()))
    this.closed = true
  }
}

// ---- GEADEV verbs -----------------------------------------------------------

// PUSH buffers the entire file in PSRAM before writing it to flash. On the
// S3 LCD a 5.4 MiB package took over 120 s to commit. Budget 32 KiB/s for
// the final write without extending the READY or per-window ACK timeouts.
export function pushCommitTimeoutMs(bytes) {
  return Math.max(120, Math.ceil(bytes / 32768)) * 1000
}

export const geadev = {
  ping: (d) => d.command('GEADEV PING', ['GEADEV:PONG']),
  app: async (d) => parseKeyValues(await d.command('GEADEV APP', ['GEADEV:APP'])).id || '',
  state: (d) => d.command('GEADEV STATE', ['GEADEV:STATE']),
  mem: (d) => d.command('GEADEV MEM', ['GEADEV:MEM']),
  node: (d, className) => d.command(`GEADEV NODE ${className}`, ['GEADEV:NODE']),
  hit: (d, x, y) => d.command(`GEADEV HITTEST ${x} ${y}`, ['GEADEV:HITTEST', 'GEADEV:ERR HITTEST']),
  tap: (d, x, y, holdMs = 80) => d.command(`GEADEV TAP ${x} ${y} ${holdMs}`, ['GEADEV:OK TAP'], 8000),
  drag: (d, x1, y1, x2, y2, steps = 6, delayMs = 24) =>
    d.command(`GEADEV DRAG ${x1} ${y1} ${x2} ${y2} ${steps} ${delayMs}`, ['GEADEV:OK DRAG'], 8000),
  swipe: (d, x, y1, y2) => d.command(`GEADEV SWIPE ${x} ${y1} ${y2}`, ['GEADEV:OK SWIPE', 'GEADEV:ERR SWIPE'], 8000),
  back: (d, delayMs) => d.command(delayMs ? `GEADEV BACK ${delayMs}` : 'GEADEV BACK', ['GEADEV:OK BACK'], 8000),
  key: (d, keyCode) => d.command(`GEADEV KEY ${keyCode}`, ['GEADEV:OK KEY', 'GEADEV:ERR KEY']),
  storageSet: (d, key, value) => d.command(`GEADEV STORAGE SET ${key} ${value}`, ['GEADEV:OK STORAGE', 'GEADEV:ERR STORAGE']),
  setDefault: (d, appId) => d.command(`GEADEV SETDEFAULT ${appId}`, ['GEADEV:OK SETDEFAULT', 'GEADEV:ERR SETDEFAULT']),
  setTime: (d, epoch) => d.command(`GEADEV SETTIME ${epoch}`, ['GEADEV:OK SETTIME', 'GEADEV:ERR SETTIME']),
  reboot: (d) => d.command('GEADEV REBOOT', ['GEADEV:OK REBOOT']),
  notify: (d, text) => d.command(`GEADEV NOTIFY ${text}`, ['GEADEV:OK NOTIFY']),
  rm: (d, devicePath) => d.command(`GEADEV RM ${devicePath}`, ['GEADEV:RM OK', 'GEADEV:RM ERR']),
  // Erases and re-formats a board's file volume (everything on it is lost); a chip erase takes a while.
  format: (d, mount) => d.command(`GEADEV FORMAT ${mount}`, ['GEADEV:FORMAT OK', 'GEADEV:FORMAT ERR'], 180000),
  playFile: (d, devicePath) => d.command(`GEADEV PLAYFILE ${devicePath}`, ['GEADEV:PLAYFILE OK', 'GEADEV:PLAYFILE ERR'], 30000),

  async brightness(d, value) {
    const raw = await d.command(`GEADEV BRIGHTNESS${value === undefined ? '' : ` ${value}`}`, ['GEADEV:OK BRIGHTNESS', 'GEADEV:ERR BRIGHTNESS'])
    return value === undefined ? parseKeyValues(raw).value ?? '' : raw
  },

  async hbm(d, enabled) {
    const raw = await d.command(`GEADEV HBM${enabled === undefined ? '' : ` ${enabled ? 'on' : 'off'}`}`, ['GEADEV:OK HBM', 'GEADEV:ERR HBM'])
    const values = parseKeyValues(raw)
    return { hbm: values.value === '1', supported: values.supported === undefined ? true : values.supported === '1' }
  },

  async vsync(d, enabled) {
    const raw = await d.command(`GEADEV VSYNC${enabled === undefined ? '' : ` ${enabled ? 'on' : 'off'}`}`, ['GEADEV:OK VSYNC', 'GEADEV:ERR VSYNC'])
    return { vsync: parseKeyValues(raw).value === '1' }
  },

  // Standalone heap tracing (firmware built with CONFIG_HEAP_TRACING_STANDALONE):
  // `start` begins recording in leak mode, `stop` lists every allocation still
  // live since the start, with its caller addresses.
  heapTraceStart: (d) => d.command('GEADEV HEAPTRACE START', ['GEADEV:HEAPTRACE START', 'GEADEV:ERR HEAPTRACE']),
  async heapTraceStop(d) {
    const { lines } = await d.collect('GEADEV HEAPTRACE STOP', { data: '\u0000', end: 'GEADEV:HEAPTRACE END', timeoutMs: 60000 })
    return lines.join('\n')
  },

  async i2cScan(d) {
    const { lines } = await d.collect('GEADEV I2CSCAN', { data: ' ', end: 'GEADEV:I2CSCAN END', timeoutMs: 8000 })
    return lines.filter((line) => line.startsWith('GEADEV:I2CSCAN')).join('\n')
  },

  async storageGet(d, key) {
    const { chunks, lines } = await d.collect(`GEADEV STORAGE GET ${key}`, {
      end: 'GEADEV:STORAGE GET END',
      error: ['GEADEV:STORAGE GET ERR', 'GEADEV:ERR STORAGE'],
      timeoutMs: 5000
    })
    return { value: Buffer.from(chunks.join(''), 'base64').toString('utf8'), lines }
  },

  // The installed-app registry (GEADEV APPS, device_control.cpp).
  async appsVolumes(d) {
    const { lines } = await d.collect('GEADEV APPS VOLUMES', { data: '\u0000', end: 'GEADEV:APPS VOLUMES OK', error: ['GEADEV:APPS ERR', 'GEADEV:ERR'], timeoutMs: 8000 })
    return lines
      .map((line) => geadevFragment(line))
      .filter((frame) => frame.startsWith('GEADEV:APPS VOLUME ') || frame.startsWith('GEADEV:APPS FLASH '))
      .map((frame) => {
        if (frame.startsWith('GEADEV:APPS FLASH ')) return { flashStatus: frame.slice(frame.indexOf('status=') + 7) }
        const v = parseKeyValues(frame)
        return { id: v.id, root: v.root, removable: v.removable === '1', readOnly: v.readonly === '1', install: v.install === '1' }
      })
  },
  async appsList(d) {
    const { lines } = await d.collect('GEADEV APPS LIST', { data: '\u0000', end: 'GEADEV:APPS LIST OK', error: ['GEADEV:APPS ERR', 'GEADEV:ERR'], timeoutMs: 15000 })
    return lines.map((line) => geadevFragment(line)).filter((frame) => frame.startsWith('GEADEV:APPS APP ') || frame.startsWith('GEADEV:APPS BROKEN ')).join('\n')
  },
  appsRescan: (d) => d.command('GEADEV APPS RESCAN', ['GEADEV:APPS RESCAN OK', 'GEADEV:APPS ERR'], 15000),
  async appsInstall(d, stagedPath) {
    const frame = await d.command(`GEADEV APPS INSTALL ${stagedPath}`, ['GEADEV:APPS INSTALL OK', 'GEADEV:APPS INSTALL ERR', 'GEADEV:APPS ERR'], 60000)
    if (!frame.startsWith('GEADEV:APPS INSTALL OK')) throw new CliError(frame.replace(/^GEADEV:APPS (INSTALL )?ERR ?/, '') || frame)
    return frame
  },
  appsReleased: (d) => d.command('GEADEV APPS RELEASED', ['GEADEV:APPS RELEASED OK', 'GEADEV:APPS ERR'], 8000),
  appsError: (d) => d.command('GEADEV APPS ERROR', ['GEADEV:APPS ERROR OK', 'GEADEV:APPS ERR'], 8000),
  async appsLaunch(d, id) {
    const frame = await d.command(`GEADEV APPS LAUNCH ${id}`, ['GEADEV:APPS LAUNCH OK', 'GEADEV:APPS LAUNCH ERR', 'GEADEV:APPS ERR'], 8000)
    if (!frame.startsWith('GEADEV:APPS LAUNCH OK')) throw new CliError(frame.replace(/^GEADEV:APPS (LAUNCH )?ERR ?/, '') || frame)
    return frame
  },
  async appsMove(d, id, volume) {
    const frame = await d.command(`GEADEV APPS MOVE ${id} ${volume}`, ['GEADEV:APPS MOVE OK', 'GEADEV:APPS MOVE ERR', 'GEADEV:APPS ERR'], 120000)
    if (!frame.startsWith('GEADEV:APPS MOVE OK')) throw new CliError(frame.replace(/^GEADEV:APPS (MOVE )?ERR ?/, '') || frame)
    return frame
  },
  async settings(d, verb, key, value) {
    const upper = String(verb || 'KEYS').toUpperCase()
    const line = ['GEADEV SETTINGS', upper, key, value].filter((part) => part !== undefined && part !== '').join(' ')
    const frame = await d.command(line, [`GEADEV:SETTINGS ${upper} OK`, `GEADEV:SETTINGS ${upper} ERR`, 'GEADEV:SETTINGS ERR'], 15000)
    if (!frame.includes(' OK')) throw new CliError(frame)
    return frame
  },
  async appsUninstall(d, id) {
    const frame = await d.command(`GEADEV APPS UNINSTALL ${id}`, ['GEADEV:APPS UNINSTALL OK', 'GEADEV:APPS UNINSTALL ERR', 'GEADEV:APPS ERR'], 30000)
    if (!frame.startsWith('GEADEV:APPS UNINSTALL OK')) throw new CliError(frame.replace(/^GEADEV:APPS (UNINSTALL )?ERR ?/, '') || frame)
    return frame
  },

  async ls(d, devicePath = '/sdcard') {
    const { lines } = await d.collect(`GEADEV LS ${devicePath}`, { data: ' ', end: 'GEADEV:LS END', error: ['GEADEV:LS ERR'], timeoutMs: 5000 })
    return lines.join('\n')
  },

  async summary(d) {
    const app = await geadev.app(d)
    const state = parseKeyValues(await geadev.state(d))
    const mem = parseKeyValues(await geadev.mem(d))
    const kb = (v) => (Number.isFinite(Number(v)) && v !== undefined ? `${Math.floor(Number(v) / 1024)} KB` : '?')
    const mb = (v) => (Number.isFinite(Number(v)) && v !== undefined ? `${(Number(v) / 1048576).toFixed(1)} MB` : '?')
    return [
      `app ${app || '?'}`,
      `${state.nodes ?? '?'} nodes`,
      `${state.width ?? '?'}x${state.height ?? '?'}`,
      `int ${kb(mem.internal_free)} free`,
      `psram ${mb(mem.psram_free)} free`,
      `batt ${state.battery ?? '?'}%`
    ].join(' · ')
  },

  async waitForApp(d, appId, timeoutMs) {
    const deadline = Date.now() + timeoutMs
    let last = ''
    while (Date.now() < deadline) {
      last = await geadev.app(d)
      if (last === appId) return true
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    throw new Error(`timed out waiting for app ${JSON.stringify(appId)}; last app was ${JSON.stringify(last)}`)
  },

  async screenshotBinary(d, timeoutMs = 12000) {
    await d.writeLine('GEADEV SCREENSHOTBIN')
    const deadline = Date.now() + timeoutMs
    let begin = null
    while (true) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error('timed out waiting for binary screenshot')
      const line = await d.readLine(remaining)
      if (line === null) throw new Error('timed out waiting for binary screenshot')
      if (d.trace) d.stderr(line)
      const frame = geadevFragment(line)
      if (frame.startsWith('GEADEV:ERR') || frame.startsWith('GEADEV:SCREENSHOTBIN ERR')) throw new Error(frame)
      if (frame.startsWith('GEADEV:SCREENSHOTBIN BEGIN')) {
        begin = frame
        break
      }
    }
    const meta = parseKeyValues(begin)
    const width = Number(meta.width)
    const height = Number(meta.height)
    const size = Number(meta.bytes)
    if (meta.encoding !== 'rgb565-raw-v1') throw new Error(`unsupported binary screenshot encoding: ${meta.encoding}`)
    const payload = await d.readExact(size, Math.max(100, deadline - Date.now()))
    let end = null
    while (true) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error('timed out waiting for binary screenshot footer')
      const line = await d.readLine(remaining)
      if (line === null) throw new Error('timed out waiting for binary screenshot footer')
      const frame = geadevFragment(line)
      if (frame.startsWith('GEADEV:ERR') || frame.startsWith('GEADEV:SCREENSHOTBIN ERR')) throw new Error(frame)
      if (frame.startsWith('GEADEV:SCREENSHOTBIN END')) {
        end = frame
        break
      }
    }
    const expectedCrc = parseKeyValues(end).crc
    const actualCrc = crc32(payload)
    if (expectedCrc !== undefined && actualCrc !== Number.parseInt(expectedCrc, 16)) {
      throw new Error(`binary screenshot crc mismatch: got 0x${actualCrc.toString(16).padStart(8, '0')} want ${expectedCrc}`)
    }
    return { width, height, rgb: decodeRgb565Raw(payload, width * height) }
  },

  async screenshotRle(d, timeoutMs = 120000) {
    const { begin, chunks } = await d.collect('GEADEV SCREENSHOT', {
      begin: 'GEADEV:SCREENSHOT BEGIN',
      end: 'GEADEV:SCREENSHOT END',
      timeoutMs
    })
    const meta = parseKeyValues(begin)
    const width = Number(meta.width)
    const height = Number(meta.height)
    if (meta.encoding !== 'rgb565-rle-v1') throw new Error(`unsupported screenshot encoding: ${meta.encoding}`)
    return { width, height, rgb: decodeRgb565Rle(Buffer.from(chunks.join(''), 'base64'), width * height) }
  },

  async screenshot(d, { timeoutMs = 12000, fallbackTimeoutMs = 120000, attempts = 3, legacy = false } = {}) {
    // A 115200-baud UART console moves ~11 KB/s and has no binary stream: a
    // busy 800x480 frame is up to 1 MB of RLE text, 90 s on the wire.
    const rleTimeoutMs = Math.max(timeoutMs, fallbackTimeoutMs)
    if (legacy) return geadev.screenshotRle(d, rleTimeoutMs)
    let lastError = null
    for (let attempt = 0; attempt < Math.max(1, attempts); attempt += 1) {
      try {
        return await geadev.screenshotBinary(d, timeoutMs)
      } catch (error) {
        lastError = error
        await d.drainInput()
        // The device said it has no binary stream: asking again changes nothing.
        if (/usb-serial-jtag-only|unknown-command/.test(error.message)) break
        if (d.trace) d.stderr(`binary screenshot attempt ${attempt + 1} failed: ${error.message}`)
      }
    }
    if (d.trace) d.stderr(`binary screenshot unavailable, falling back to RLE: ${lastError?.message}`)
    return geadev.screenshotRle(d, rleTimeoutMs)
  },

  // Streams a file onto the device's storage over USB. The device's receive
  // ring has no flow control and drops what arrives while it is full, so
  // firmware that advertises a window in its READY acknowledges what it has
  // taken and the host never gets further ahead of it than that window. Older
  // firmware gets the throttled bursts alone. A transfer that fails on the wire
  // is retried once after resyncing the console.
  async pushFile(d, source, destination, { timeoutMs, base64 = false, stderr = () => {}, attempts = 2 } = {}) {
    const data = readFileSync(source)
    const crc = crc32(data)
    timeoutMs ??= pushCommitTimeoutMs(data.length)
    for (let attempt = 1; ; attempt++) {
      try {
        return await pushAttempt(d, data, crc, destination, { timeoutMs, base64, stderr })
      } catch (error) {
        if (!error.transfer || attempt >= attempts) throw error
        stderr(`  push attempt ${attempt} failed (${error.message}); resyncing the console and retrying`)
        await resyncConsole(d, { stderr })
      }
    }
  },

  // Installs an app image through the running app (GEADEV OTA): it lands in
  // the next OTA slot and the board restarts into it. Same throttled raw
  // stream as pushFile.
  //
  // An interrupted install (host killed mid-upload, BOOT pressed) must not
  // poison the next one. Two leftovers can greet the next host: the dead
  // transfer's receive loop may still be running and swallow whatever is sent
  // as payload, and its `OTA ERR transfer-failed` line -- printed after the
  // host vanished -- waits in the TinyUSB TX FIFO (kept while DTR is low) and
  // is delivered the moment the port opens. So every attempt resyncs the
  // console first, streams only after a READY for this size, and takes as its
  // result only a reply that can belong to this transfer. A failed attempt is
  // retried once after another resync.
  async otaUpdate(d, source, { timeoutMs = 120000, stderr = () => {}, attempts = 2, reconnect } = {}) {
    const data = Buffer.isBuffer(source) ? source : readFileSync(source)
    const crc = crc32(data)
    for (let attempt = 1; ; attempt++) {
      try {
        await resyncConsole(d, { stderr })
      } catch (error) {
        // A CDC reset invalidates the descriptor. Only reopen during the
        // initial handshake, before we have issued an OTA command. After a
        // transfer, losing the port can mean a reboot into the new slot.
        if (attempt === 1 && reconnect && (d.closed || d.error)) {
          stderr('  USB disconnected before the update. Waiting for the same board to reconnect...')
          d = await reconnect()
          await resyncConsole(d, { stderr })
        } else {
          // Once an app has answered, an unsuccessful retry must never
          // send a partly updated board to the ROM downloader.
          if (attempt > 1 && error.noApp) throw new Error('USB app stopped answering after a failed transfer', { cause: error })
          throw error
        }
      }
      try {
        return await otaAttempt(d, data, crc, { timeoutMs, stderr })
      } catch (error) {
        if (error.uploaded || d.closed || d.error || attempt >= attempts) throw error
        stderr(`  in-app install attempt ${attempt} failed (${error.message}); resyncing the console and retrying`)
      }
    }
  },

  async pullFile(d, source, destination, { timeoutMs = 300000 } = {}) {
    const { chunks, end, lines } = await d.collect(`GEADEV PULL ${source}`, {
      begin: null,
      end: 'GEADEV:PULL END',
      error: ['GEADEV:PULL ERR'],
      timeoutMs
    })
    const values = parseKeyValues(end)
    const data = chunks.length ? Buffer.from(chunks.join(''), 'base64') : Buffer.alloc(0)
    const expectedSize = values.bytes !== undefined ? Number(values.bytes) : parseKeyValues(lines.find((l) => l.startsWith('GEADEV:PULL BEGIN')) || '').bytes
    if (expectedSize !== undefined && Number(expectedSize) !== data.length) {
      throw new Error(`pull size mismatch for ${source}: got ${data.length} want ${expectedSize}`)
    }
    const actualCrc = crc32(data)
    if (values.crc !== undefined && actualCrc !== Number.parseInt(values.crc, 16)) {
      throw new Error(`pull crc mismatch for ${source}: got 0x${actualCrc.toString(16)} want 0x${values.crc}`)
    }
    mkdirSync(path.dirname(path.resolve(destination)), { recursive: true })
    writeFileSync(destination, data)
    return `pulled ${source} -> ${destination} bytes=${data.length} crc=0x${actualCrc.toString(16).padStart(8, '0')}`
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Brings the console to a state where the next line it reads is a command:
// ends any partial line (a failed ROM-downloader attempt leaves esptool's sync
// bytes without a newline, and the command appended to them is refused as
// line-too-long), drops whatever output was queued before the port opened, and
// waits for a PONG to a fresh ping. Firmware that echoes `nonce=` is matched
// exactly; older firmware's PONG carries none and any PONG after the drain is
// taken. If an earlier OTA/PUSH loop swallowed the ping as payload, it
// needs silence to time out (~3 s on current firmware, ~10 s on older).
// A busy app can also answer late. Keep listening for the same nonce.
export async function resyncConsole(d, { timeoutMs = 35000, pingTimeoutMs = 2500, quietMs = 12000, stderr = () => {} } = {}) {
  const deadline = Date.now() + timeoutMs
  let waited = false
  while (Date.now() < deadline) {
    await d.writeRaw(Buffer.from('\n'))
    await d.drainInput(150, 1500)
    const nonce = randomBytes(4).toString('hex')
    await d.writeLine(`GEADEV PING ${nonce}`)
    const reply = (frame) => {
      if (transferEndPattern.test(frame)) return true
      if (!/^GEADEV:PONG(?:\s|$)/.test(frame)) return false
      const echoed = parseKeyValues(frame).nonce
      return echoed === undefined || echoed === nonce
    }
    const listen = (ms) => readFrame(d, Math.min(ms, deadline - Date.now()), reply)
    let frame = await listen(pingTimeoutMs)
    if (!frame && Date.now() < deadline) {
      if (!waited) stderr('  waiting for a USB ping reply or the end of an earlier transfer...')
      waited = true
      // Sending another byte here would restart a receive loop's timeout.
      frame = await listen(quietMs)
    }
    if (frame && !transferEndPattern.test(frame)) {
      // A PONG to a ping swallowed earlier can trail this one; drop it.
      await d.drainInput(100, 500)
      return frame
    }
    // A closing ERR means the command loop is back. Ping again immediately.
  }
  const error = new Error('no running gea app answered GEADEV PING on USB')
  error.noApp = true
  throw error
}

// The closing line of a receive loop that gave up (OTA, PUSH, PUSH64).
const transferEndPattern = /^GEADEV:(?:OTA|PUSH|PUSH64) ERR\b/

// Reads lines until one whose GEADEV frame satisfies `match`; null on timeout.
async function readFrame(d, timeoutMs, match) {
  const deadline = Date.now() + timeoutMs
  while (true) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return null
    const line = await d.readLine(remaining)
    if (line === null) return null
    if (d.trace) d.stderr(line)
    const frame = geadevFragment(line)
    if (match(frame)) return frame
  }
}

// Whether an `OTA ERR` line can be this transfer's reply. transfer-failed and
// crc-mismatch only follow a payload, so before READY they are leftovers of an
// earlier transfer; after it, their want= must match this image when present.
function otaErrorIsOurs(frame, { size, crc, streamed }) {
  const values = parseKeyValues(frame)
  const kind = frame.slice('GEADEV:OTA ERR'.length).trim().split(/\s+/)[0] || ''
  if (kind.startsWith('transfer-failed')) return streamed && (values.want === undefined || Number(values.want) === size)
  if (kind.startsWith('crc-mismatch')) return streamed && (values.want === undefined || Number.parseInt(values.want, 16) === crc)
  return true
}

async function otaAttempt(d, data, crc, { timeoutMs, stderr }) {
  const size = data.length
  await d.writeLine(`GEADEV OTA ${size} ${crc}`)
  const readyDeadline = Date.now() + 15000
  let ready = null
  while (!ready) {
    const frame = await readFrame(d, readyDeadline - Date.now(), (f) => f.startsWith('GEADEV:OTA ') || f.startsWith('GEADEV:ERR'))
    if (frame === null) throw new Error('timed out waiting for OTA READY')
    if (frame.startsWith('GEADEV:ERR')) throw new Error(frame)
    if (frame.startsWith('GEADEV:OTA READY')) {
      const bytes = parseKeyValues(frame).bytes
      if (bytes === undefined || Number(bytes) === size) ready = frame
      continue
    }
    if (frame.startsWith('GEADEV:OTA ERR')) {
      if (otaErrorIsOurs(frame, { size, crc, streamed: false })) throw new Error(frame)
      stderr(`  ignoring a stale reply from an earlier transfer: ${frame}`)
    }
  }
  const startedAt = Date.now()
  await sleep(300)
  const burst = Number(process.env.GEA_OTA_BURST) || 2048
  const gapMs = Number(process.env.GEA_OTA_GAP_MS) || 4
  for (let offset = 0; offset < size; offset += burst) {
    await d.writeRaw(data.subarray(offset, Math.min(offset + burst, size)))
    await sleep(gapMs)
    if (((offset / burst) | 0) % Math.max(1, Math.round((128 * 2048) / burst)) === 0) stderr(`  upload ${Math.floor((offset * 100) / size)}%`)
  }
  const doneDeadline = Date.now() + timeoutMs
  while (true) {
    let frame
    try {
      frame = await readFrame(d, doneDeadline - Date.now(), (f) => f.startsWith('GEADEV:OTA OK') || f.startsWith('GEADEV:OTA ERR'))
    } catch (error) {
      error.uploaded = true
      error.slot = parseKeyValues(ready).slot
      throw error
    }
    if (frame === null) {
      // The board restarts right after the reply, and firmware whose console
      // drops output on a full TX FIFO can lose it; the caller decides from
      // what boots, and `slot` (from READY) is what a successful write boots.
      const error = new Error('timed out waiting for OTA OK')
      error.uploaded = true
      error.slot = parseKeyValues(ready).slot
      throw error
    }
    if (frame.startsWith('GEADEV:OTA OK')) {
      const values = parseKeyValues(frame)
      const okCrc = values.crc === undefined ? crc : Number.parseInt(values.crc, 16)
      if ((values.bytes === undefined || Number(values.bytes) === size) && okCrc === crc) {
        return { ready, line: frame, bytes: size, seconds: (Date.now() - startedAt) / 1000 }
      }
    } else if (otaErrorIsOurs(frame, { size, crc, streamed: true })) {
      throw new Error(frame)
    }
    stderr(`  ignoring a stale reply from an earlier transfer: ${frame}`)
  }
}

// One PUSH/PUSH64 transfer. Errors the wire caused (a lost byte, a CRC
// mismatch, a receiver that went quiet) carry `transfer` so pushFile retries.
async function pushAttempt(d, data, crc, destination, { timeoutMs, base64, stderr }) {
  const verb = base64 ? 'PUSH64' : 'PUSH'
  const transferError = (message) => Object.assign(new Error(message), { transfer: true })
  const isError = (frame) => frame.startsWith(`GEADEV:${verb} ERR`)
  const failed = (frame) => (/ERR (transfer-failed|crc-mismatch)/.test(frame) ? transferError(frame) : new Error(frame))
  await d.writeLine(`GEADEV ${verb} ${destination} ${data.length} ${crc}`)
  const ready = await readFrame(d, 15000, (f) => f.startsWith(`GEADEV:${verb} READY`) || isError(f))
  if (ready === null) throw transferError(`timed out waiting for ${verb} READY`)
  if (isError(ready)) throw failed(ready)
  const startedAt = Date.now()
  if (base64) {
    const encoded = data.toString('base64')
    for (let offset = 0; offset < encoded.length; offset += 512) {
      await d.writeLine(encoded.slice(offset, offset + 512))
      await sleep(2)
    }
  } else {
    const window = Number(parseKeyValues(ready).window) || 0
    let acked = 0
    await sleep(300)
    const burst = 2048
    for (let offset = 0; offset < data.length; offset += burst) {
      const end = Math.min(offset + burst, data.length)
      while (window > 0 && end - acked > window) {
        const frame = await readFrame(d, 5000, (f) => f.startsWith(`GEADEV:${verb} ACK`) || isError(f))
        if (frame === null) throw transferError(`the device stopped acknowledging at ${acked} of ${data.length} bytes`)
        if (isError(frame)) throw failed(frame)
        acked = Math.max(acked, Number(parseKeyValues(frame).got) || 0)
      }
      await d.writeRaw(data.subarray(offset, end))
      if (window === 0) await sleep(4)
      if (((offset / burst) | 0) % 256 === 0) stderr(`  push ${Math.floor((offset * 100) / data.length)}% (${offset}/${data.length})`)
    }
  }
  const done = await readFrame(d, timeoutMs, (f) => f.startsWith(`GEADEV:${verb} OK`) || isError(f))
  if (done === null) throw transferError(`timed out waiting for ${verb} OK`)
  if (isError(done)) throw failed(done)
  const seconds = (Date.now() - startedAt) / 1000
  return `${done}  (${data.length} bytes in ${seconds.toFixed(1)}s, ${Math.round(data.length / Math.max(seconds, 0.001) / 1024)} KiB/s)`
}

// Prints every serial line until interrupted. Nothing is written to the
// port and the modem lines are never touched, so the app keeps running.
export async function streamSerialMonitor(d, { write, timestamps = false, logFile = '', signal }) {
  let log = null
  if (logFile) {
    mkdirSync(path.dirname(path.resolve(logFile)), { recursive: true })
    const { openSync, writeSync, closeSync } = await import('node:fs')
    const fd = openSync(logFile, 'w')
    log = { write: (text) => writeSync(fd, text), close: () => closeSync(fd) }
  }
  try {
    while (!signal?.aborted && !d.closed) {
      const line = await d.readLine(1000)
      if (line === null) continue
      const output = timestamps ? `${new Date().toTimeString().slice(0, 8)} ${line}` : line
      write(output)
      if (log) log.write(`${output}\n`)
    }
  } finally {
    if (log) log.close()
  }
}
