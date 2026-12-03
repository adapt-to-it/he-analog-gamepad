// Tests for pcap.js. The captures are built in memory: pcapng (little endian)
// and classic pcap (big endian), with USBPcap packets inside.
const test = require('node:test');
const assert = require('node:assert/strict');
const HEPcap = require('./pcap.js');

const KB_VID = 0x0b05;
const KB_PID = 0x1c2f;

function toArrayBuffer(buf) {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

function u16(v, little) {
  const b = Buffer.alloc(2);
  if (little) b.writeUInt16LE(v); else b.writeUInt16BE(v);
  return b;
}

function u32(v, little) {
  const b = Buffer.alloc(4);
  if (little) b.writeUInt32LE(v); else b.writeUInt32BE(v);
  return b;
}

function pad4(buf) {
  const extra = (4 - (buf.length % 4)) % 4;
  return Buffer.concat([buf, Buffer.alloc(extra)]);
}

// pcapng block, little endian: type, total length, body (padded), total length.
function block(type, body) {
  const padded = pad4(body);
  const total = 12 + padded.length;
  return Buffer.concat([u32(type, true), u32(total, true), padded, u32(total, true)]);
}

function shb() {
  const body = Buffer.concat([u32(0x1a2b3c4d, true), u16(1, true), u16(0, true), u32(0xffffffff, true), u32(0xffffffff, true)]);
  return block(0x0a0d0d0a, body);
}

function idb(linkType) {
  return block(1, Buffer.concat([u16(linkType, true), u16(0, true), u32(0xffff, true)]));
}

// Enhanced packet block on interface 0, timestamp in microseconds (default resolution).
function epb(us, data) {
  const body = Buffer.concat([
    u32(0, true), u32(0, true), u32(us, true),
    u32(data.length, true), u32(data.length, true), data
  ]);
  return block(6, body);
}

function pcapngCapture(records, linkType = 249) {
  return Buffer.concat([shb(), idb(linkType), ...records]);
}

// USBPcap packet, little endian. Control packets carry the stage byte at 27.
function usb({ bus = 1, device = 2, endpoint = 0, transfer, stage, payload = Buffer.alloc(0) }) {
  const control = transfer === 2;
  const hdrLen = control ? 28 : 27;
  const head = Buffer.alloc(hdrLen);
  head.writeUInt16LE(hdrLen, 0);
  head.writeUInt16LE(bus, 17);
  head.writeUInt16LE(device, 19);
  head[21] = endpoint;
  head[22] = transfer;
  head.writeUInt32LE(payload.length, 23);
  if (control) head[27] = stage;
  return Buffer.concat([head, payload]);
}

function setupBytes(bmRequestType, bRequest, wValue, wIndex, wLength) {
  const b = Buffer.alloc(8);
  b[0] = bmRequestType;
  b[1] = bRequest;
  b.writeUInt16LE(wValue, 2);
  b.writeUInt16LE(wIndex, 4);
  b.writeUInt16LE(wLength, 6);
  return b;
}

function deviceDescriptor(vid, pid) {
  const d = Buffer.alloc(18);
  d[0] = 0x12;
  d[1] = 0x01;
  d[2] = 0x00;
  d[3] = 0x02;
  d.writeUInt16LE(vid, 8);
  d.writeUInt16LE(pid, 10);
  return d;
}

const GET_DESCRIPTOR = setupBytes(0x80, 6, 0x0100, 0, 18);
const SET_REPORT = setupBytes(0x21, 0x09, 0x0200, 0, 8);
const REPORT = Buffer.from([0x1b, 0x01, 0, 0, 0, 0, 0, 0]);
const INT_OUT = Buffer.from([0x1b, 0x05, 0x01, 0, 0, 0, 0, 0]);
const INT_IN = Buffer.from([0x05, 0x1b, 0x10, 0, 0x03, 0, 0, 0]);

// Keyboard on bus 1 address 2, a second device on address 3. Times in microseconds.
function keyboardRecords() {
  return [
    epb(0, usb({ transfer: 2, stage: 0, endpoint: 0x00, payload: GET_DESCRIPTOR })),
    epb(1000, usb({ transfer: 2, stage: 1, endpoint: 0x80, payload: deviceDescriptor(KB_VID, KB_PID) })),
    epb(1500, usb({ transfer: 2, stage: 2, endpoint: 0x80 })),
    epb(2000, usb({ transfer: 1, endpoint: 0x81, payload: INT_IN })),
    epb(2500, usb({ transfer: 2, stage: 0, endpoint: 0x00, payload: SET_REPORT })),
    epb(2600, usb({ transfer: 2, stage: 1, endpoint: 0x00, payload: REPORT })),
    epb(2700, usb({ transfer: 2, stage: 3, endpoint: 0x00 })),
    epb(3000, usb({ transfer: 1, endpoint: 0x01, payload: INT_OUT })),
    epb(4000, usb({ transfer: 1, endpoint: 0x01, payload: INT_OUT })),
    epb(4500, usb({ device: 3, transfer: 2, stage: 0, endpoint: 0x00, payload: GET_DESCRIPTOR })),
    epb(4600, usb({ device: 3, transfer: 2, stage: 1, endpoint: 0x80, payload: deviceDescriptor(0x1234, 0x5678) })),
    epb(5000, usb({ device: 3, transfer: 1, endpoint: 0x01, payload: INT_OUT }))
  ];
}

function parseKeyboard() {
  return HEPcap.parseCapture(toArrayBuffer(pcapngCapture(keyboardRecords())));
}

test('pcapng: reads the descriptors and keeps only the setup-less and data stages', () => {
  const result = parseKeyboard();
  assert.equal(result.format, 'pcapng');
  assert.deepEqual(result.linkTypes, [249]);
  assert.equal(result.packetsTotal, 12);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.devices, [
    { bus: 1, address: 2, vid: '0x0B05', pid: '0x1C2F' },
    { bus: 1, address: 3, vid: '0x1234', pid: '0x5678' }
  ]);
  // Stage 0 (setup), stage 2 (status) and empty stage 3 never become packets.
  assert.equal(result.packets.length, 7);
  const descriptor = result.packets[0];
  assert.equal(descriptor.transfer, 'control');
  assert.equal(descriptor.dir, 'in');
  assert.equal(descriptor.t, 1);
  assert.deepEqual(descriptor.setup, { bmRequestType: 0x80, bRequest: 6, wValue: 0x0100, wIndex: 0, wLength: 18 });
});

test('summarize: the same interrupt OUT sent twice is one command with count 2', () => {
  const summary = HEPcap.summarizeCapture(parseKeyboard(), KB_VID, KB_PID, 'keyboard.pcapng');
  const interruptOut = summary.commands.filter(c => c.transfer === 'interrupt');
  assert.equal(interruptOut.length, 1);
  assert.equal(interruptOut[0].endpoint, 1);
  assert.equal(interruptOut[0].count, 2);
  assert.equal(interruptOut[0].firstT, 3);
  assert.equal(interruptOut[0].hex, '1b 05 01 00 00 00 00 00');
  assert.equal(interruptOut[0].setup, undefined);
});

test('interrupt IN stays in packets and not in commands', () => {
  const summary = HEPcap.summarizeCapture(parseKeyboard(), KB_VID, KB_PID, 'keyboard.pcapng');
  const inPacket = summary.packets.find(p => p.transfer === 'interrupt' && p.dir === 'in');
  assert.ok(inPacket);
  assert.equal(inPacket.endpoint, 1);
  assert.equal(inPacket.hex, '05 1b 10 00 03 00 00 00');
  assert.ok(!summary.commands.some(c => c.hex === inPacket.hex));
});

test('summarize: SET_REPORT data stage carries its setup and is an OUT command', () => {
  const summary = HEPcap.summarizeCapture(parseKeyboard(), KB_VID, KB_PID, 'keyboard.pcapng');
  const controlCommands = summary.commands.filter(c => c.transfer === 'control');
  assert.equal(controlCommands.length, 1);
  assert.deepEqual(controlCommands[0].setup, { bmRequestType: 0x21, bRequest: 0x09, wValue: 0x0200, wIndex: 0, wLength: 8 });
  assert.equal(controlCommands[0].endpoint, 0);
  assert.equal(controlCommands[0].hex, '1b 01 00 00 00 00 00 00');
  assert.equal(controlCommands[0].count, 1);
  assert.equal(controlCommands[0].firstT, 2.6);
});

test('summarize: a device with another VID/PID is excluded', () => {
  const summary = HEPcap.summarizeCapture(parseKeyboard(), KB_VID, KB_PID, 'keyboard.pcapng');
  assert.equal(summary.fileName, 'keyboard.pcapng');
  assert.equal(summary.packetsTotal, 12);
  assert.deepEqual(summary.matched, [{ bus: 1, address: 2, vid: '0x0B05', pid: '0x1C2F' }]);
  assert.equal(summary.packets.length, 5);
  assert.ok(summary.packets.every(p => p.address === 2));
  assert.equal(summary.packetsDropped, 0);
  assert.equal(summary.truncated, false);
});

test('classic pcap, big endian: reads devices and packets', () => {
  const header = Buffer.concat([
    u32(0xa1b2c3d4, false), u16(2, false), u16(4, false),
    u32(0, false), u32(0, false), u32(65535, false), u32(249, false)
  ]);
  const record = (sec, usec, data) => Buffer.concat([
    u32(sec, false), u32(usec, false), u32(data.length, false), u32(data.length, false), data
  ]);
  const file = Buffer.concat([
    header,
    record(10, 0, usb({ transfer: 2, stage: 0, endpoint: 0x00, payload: GET_DESCRIPTOR })),
    record(10, 500000, usb({ transfer: 2, stage: 1, endpoint: 0x80, payload: deviceDescriptor(KB_VID, KB_PID) })),
    record(11, 0, usb({ transfer: 1, endpoint: 0x01, payload: INT_OUT }))
  ]);
  const result = HEPcap.parseCapture(toArrayBuffer(file));
  assert.equal(result.format, 'pcap');
  assert.deepEqual(result.linkTypes, [249]);
  assert.equal(result.packetsTotal, 3);
  assert.deepEqual(result.devices, [{ bus: 1, address: 2, vid: '0x0B05', pid: '0x1C2F' }]);
  assert.equal(result.packets.length, 2);
  assert.equal(result.packets[0].t, 500);
  assert.equal(result.packets[1].t, 1000);
  assert.equal(result.packets[1].hex, '1b 05 01 00 00 00 00 00');
});

test('truncated file: stops at the cut and keeps the complete records', () => {
  const full = pcapngCapture(keyboardRecords());
  const result = HEPcap.parseCapture(toArrayBuffer(full.subarray(0, full.length - 10)));
  assert.equal(result.truncated, true);
  assert.equal(result.packetsTotal, 11);
  assert.equal(result.devices.length, 2);
  assert.equal(result.packets.length, 6);
});

test('wrong link type: throws with the link type found', () => {
  const file = pcapngCapture([epb(0, Buffer.from([1, 2, 3, 4]))], 1);
  assert.throws(() => HEPcap.parseCapture(toArrayBuffer(file)), {
    message: 'Not a USBPcap capture (link type 1)'
  });
});

test('no match: throws with the keyboard ids', () => {
  const result = parseKeyboard();
  assert.throws(() => HEPcap.summarizeCapture(result, KB_VID, 0x9999, 'keyboard.pcapng'), {
    message: "The keyboard (VID 0x0B05, PID 0x9999) is not in this capture. Keep 'Inject already connected devices descriptors' on, or start the capture before plugging the keyboard in."
  });
});

test('rejects a file that is neither pcap nor pcapng', () => {
  assert.throws(() => HEPcap.parseCapture(toArrayBuffer(Buffer.from('not a capture file'))), {
    message: 'Not a pcap or pcapng file'
  });
});
