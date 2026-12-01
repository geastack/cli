import assert from 'node:assert/strict'
import test from 'node:test'

import { attachedSelectionSerial, listMacUsbCalloutPorts, resolveAttachedUsbSerial, resolveUsbSerialPort, selectionUsbSerial, waitForSerialPort } from '../src/boards/usb.mjs'
import { serialFromLinuxById, windowsSerialPortDevice } from '../src/serial-devices.mjs'

const amoled18 = '30:ED:A0:AC:90:DC'
const kitt = '80:B5:4E:DA:73:88'

test('Linux identity excludes the product label and USB interface suffix', () => {
  assert.equal(serialFromLinuxById('usb-Espressif_USB_JTAG_serial_debug_unit_30EDA0AC90DC-if00'), '30EDA0AC90DC')
  assert.equal(serialFromLinuxById('usb-30EDA0AC90DC_board_80B54EDA7388-if00'), '80B54EDA7388')
  assert.equal(serialFromLinuxById('usb-Espressif_board_30EDA0AC90DCFF-if00'), '30EDA0AC90DCFF')
})

function registry(devices) {
  return () => [
    '+-o Root <class IORegistryEntry>',
    ...devices.flatMap(({ serial, port }) => [
      '  +-o USB device@01000000 <class IOUSBHostDevice>',
      `  |   "USB Serial Number" = "${serial}"`,
      '  | +-o IOSerialBSDClient <class IOSerialBSDClient>',
      `  |     "IOCalloutDevice" = "${port}"`
    ])
  ].join('\n')
}

test('macOS selects the exact serial even when port numbers share location digits', () => {
  const ioreg = registry([
    { serial: kitt, port: '/dev/cu.usbmodem21301' },
    { serial: amoled18, port: '/dev/cu.usbmodem101' }
  ])
  assert.equal(resolveUsbSerialPort({ serial: amoled18 }, { platform: 'darwin', ioreg }), '/dev/cu.usbmodem101')
  assert.equal(resolveUsbSerialPort({ serial: kitt }, { platform: 'darwin', ioreg }), '/dev/cu.usbmodem21301')
})

test('a board with two USB ports resolves through whichever serial is attached', () => {
  // The chip's own USB-JTAG (its MAC) is unplugged; only the UART bridge is.
  const ioreg = registry([{ serial: '5AE6036666', port: '/dev/cu.wchusbserial5AE60366661' }])
  assert.equal(resolveUsbSerialPort({ serial: ['80:F1:B2:D0:6C:BF', '5AE6036666'] }, { platform: 'darwin', ioreg }), '/dev/cu.wchusbserial5AE60366661')
  assert.throws(() => resolveUsbSerialPort({ serial: ['80:F1:B2:D0:6C:BF', amoled18] }, { platform: 'darwin', ioreg }), /Could not map USB serial 80:F1:B2:D0:6C:BF or 30:ED:A0:AC:90:DC/)
  assert.deepEqual(resolveAttachedUsbSerial({ serial: ['80:F1:B2:D0:6C:BF', '5AE6036666'] }, { platform: 'darwin', ioreg }), {
    serial: '5AE6036666',
    port: '/dev/cu.wchusbserial5AE60366661'
  })
  // The USB-JTAG cable alone resolves through the first serial just the same.
  const jtag = registry([{ serial: '80:F1:B2:D0:6C:BF', port: '/dev/cu.usbmodem1101' }])
  assert.equal(resolveUsbSerialPort({ serial: ['80:F1:B2:D0:6C:BF', '5AE6036666'] }, { platform: 'darwin', ioreg: jtag }), '/dev/cu.usbmodem1101')
})

test('a board with two USB ports refuses to guess when both cables are attached', () => {
  const ioreg = registry([
    { serial: '80:F1:B2:D0:6C:BF', port: '/dev/cu.usbmodem1101' },
    { serial: '5AE6036666', port: '/dev/cu.wchusbserial5AE60366661' }
  ])
  assert.throws(
    () => resolveUsbSerialPort({ serial: ['80:F1:B2:D0:6C:BF', '5AE6036666'] }, { platform: 'darwin', ioreg }),
    (error) => /Several of this board's USB serials are attached at once/.test(error.message) &&
      error.message.includes('80:F1:B2:D0:6C:BF -> /dev/cu.usbmodem1101') &&
      error.message.includes('5AE6036666 -> /dev/cu.wchusbserial5AE60366661')
  )
})

test('a selection hands resolvers its serial list, and the attached serial is picked from it', () => {
  assert.equal(selectionUsbSerial({ usbSerial: 'A', usbSerials: ['A'] }), 'A')
  assert.equal(selectionUsbSerial({ usbSerial: 'A' }), 'A')
  assert.deepEqual(selectionUsbSerial({ usbSerial: 'A', usbSerials: ['A', 'B'] }), ['A', 'B'])
  assert.equal(selectionUsbSerial({}), '')
  const ioreg = registry([{ serial: '5AE6036666', port: '/dev/cu.wchusbserial5AE60366661' }])
  const selection = { usbSerial: '80:F1:B2:D0:6C:BF', usbSerials: ['80:F1:B2:D0:6C:BF', '5AE6036666'] }
  assert.equal(attachedSelectionSerial(selection, { platform: 'darwin', ioreg }), '5AE6036666')
})

test('waiting on a two-port board returns the attached port and fails fast when both are attached', async () => {
  const serial = ['80:F1:B2:D0:6C:BF', '5AE6036666']
  const one = registry([{ serial: '5AE6036666', port: '/dev/cu.wchusbserial5AE60366661' }])
  const port = await waitForSerialPort({
    serial,
    timeoutSeconds: 1,
    resolver: (query, options) => resolveUsbSerialPort(query, { ...options, platform: 'darwin', ioreg: one }),
    portPresent: () => true,
    log: () => {}
  })
  assert.equal(port, '/dev/cu.wchusbserial5AE60366661')
  const both = registry([
    { serial: '80:F1:B2:D0:6C:BF', port: '/dev/cu.usbmodem1101' },
    { serial: '5AE6036666', port: '/dev/cu.wchusbserial5AE60366661' }
  ])
  const started = Date.now()
  await assert.rejects(waitForSerialPort({
    serial,
    timeoutSeconds: 30,
    resolver: (query, options) => resolveUsbSerialPort(query, { ...options, platform: 'darwin', ioreg: both }),
    portPresent: () => true,
    log: () => {}
  }), /Several of this board's USB serials/)
  assert.ok(Date.now() - started < 5000, 'an ambiguous board is reported at once, not after the timeout')
  await assert.rejects(waitForSerialPort({
    serial,
    timeoutSeconds: 0.01,
    pollSeconds: 0.01,
    resolver: (query, options) => resolveUsbSerialPort(query, { ...options, platform: 'darwin', ioreg: registry([]) }),
    portPresent: () => true,
    log: () => {}
  }), /Timed out waiting for USB serial port with USB serial 80:F1:B2:D0:6C:BF or 5AE6036666\./)
})

test('a disconnected registered board never resolves to the remaining board', () => {
  const ioreg = registry([{ serial: kitt, port: '/dev/cu.usbmodem21301' }])
  assert.throws(() => resolveUsbSerialPort({ serial: amoled18 }, { platform: 'darwin', ioreg }), /Could not map USB serial/)
})

test('macOS inherits USB identity through nested interfaces drawn with spaces', () => {
  const ioreg = () => [
    '+-o Root <class IORegistryEntry>',
    '  +-o USB hub <class IOUSBHostDevice>',
    '  | +-o Board A <class IOUSBHostDevice>',
    `  | |   "USB Serial Number" = "${amoled18}"`,
    '  | |   "USB Product Name" = "AMOLED"',
    '  | | +-o IOUSBHostInterface <class IOUSBHostInterface>',
    '  | |   +-o AppleUSBACMData <class AppleUSBACMData>',
    '  |       +-o IOSerialBSDClient <class IOSerialBSDClient>',
    '  |           "IOCalloutDevice" = "/dev/cu.usbmodem101"',
    '  | +-o Board B <class IOUSBHostDevice>',
    `  |     "USB Serial Number" = "${kitt}"`,
    '  |     "USB Product Name" = "KITT"',
    '  |   +-o IOSerialBSDClient <class IOSerialBSDClient>',
    '  |       "IOCalloutDevice" = "/dev/cu.usbmodem201"'
  ].join('\n')
  assert.equal(resolveUsbSerialPort({ serial: amoled18 }, { platform: 'darwin', ioreg }), '/dev/cu.usbmodem101')
  assert.equal(resolveUsbSerialPort({ serial: kitt }, { platform: 'darwin', ioreg }), '/dev/cu.usbmodem201')
  assert.deepEqual(listMacUsbCalloutPorts(ioreg), [
    { path: '/dev/cu.usbmodem101', serial: amoled18, label: 'AMOLED' },
    { path: '/dev/cu.usbmodem201', serial: kitt, label: 'KITT' }
  ])
})

test('partial serial matches and serial-looking paths cannot identify a board', () => {
  const ioreg = registry([{ serial: `${amoled18}:FF`, port: '/dev/cu.usbmodem30EDA0AC90DC' }])
  assert.throws(() => resolveUsbSerialPort({ serial: amoled18 }, { platform: 'darwin', ioreg }), /Could not map USB serial/)
})

test('duplicate exact serials fail closed', () => {
  const ioreg = registry([
    { serial: amoled18, port: '/dev/cu.usbmodem101' },
    { serial: amoled18, port: '/dev/cu.usbmodem102' }
  ])
  assert.throws(() => resolveUsbSerialPort({ serial: amoled18 }, { platform: 'darwin', ioreg }), /multiple/)
})

test('USB retries wait for the selected serial to re-enumerate', async () => {
  let attempts = 0
  const port = await waitForSerialPort({
    serial: amoled18,
    pollSeconds: 0,
    timeoutSeconds: 1,
    log: () => {},
    portPresent: (value) => value === '/dev/cu.usbmodem301',
    resolver: ({ serial }) => {
      assert.equal(serial, amoled18)
      if (++attempts < 3) throw new Error('selected board is disconnected')
      return '/dev/cu.usbmodem301'
    }
  })
  assert.equal(port, '/dev/cu.usbmodem301')
  assert.equal(attempts, 3)
})

test('an explicit port cannot override a different registered USB identity', async () => {
  await assert.rejects(waitForSerialPort({
    port: '/dev/cu.usbmodem21301',
    serial: amoled18,
    pollSeconds: 0,
    timeoutSeconds: 0.01,
    log: () => {},
    portPresent: () => true,
    resolver: () => '/dev/cu.usbmodem101'
  }), /Timed out/)
})

test('an explicit port is accepted only when its registered serial matches', async () => {
  assert.equal(await waitForSerialPort({
    port: '/dev/cu.usbmodem101',
    serial: amoled18,
    log: () => {},
    portPresent: () => true,
    resolver: () => '/dev/cu.usbmodem101'
  }), '/dev/cu.usbmodem101')
})

test('a Windows composite-device port takes its serial from the parent device', () => {
  // ESP32 native USB CDC: COM port on interface MI_00, serial on the parent device.
  assert.deepEqual(windowsSerialPortDevice({
    DeviceID: 'COM7',
    Name: 'USB Serial Device (COM7)',
    PNPDeviceID: 'USB\\VID_303A&PID_0020&MI_00\\9&148DD47E&0&0000',
    Parent: 'USB\\VID_303A&PID_0020\\1C:29:04:D0:B5:80'
  }), { path: 'COM7', label: 'USB Serial Device (COM7)', serial: '1C:29:04:D0:B5:80' })
  // A non-composite port with a synthesised instance ID stays without a
  // serial: its parent is a hub, not the device.
  assert.equal(windowsSerialPortDevice({
    DeviceID: 'COM3',
    PNPDeviceID: 'USB\\VID_303A&PID_1001\\9&1099E41D&0&0000',
    Parent: 'USB\\ROOT_HUB30\\5&239A9E6D&0&0'
  }).serial, '')
})
