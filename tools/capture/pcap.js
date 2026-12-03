// Pure logic for the USBPcap capture reader (Wireshark on Windows).
// Classic script, no ES modules, like protocol.js.
// Browser: sets window.HEPcap. Node (tests): module.exports.
// Types live in pcap.d.ts.

(function () {
  'use strict';

  var MAX_PACKETS = 3000;
  var LINKTYPE_USBPCAP = 249;
  var NOT_PCAP = 'Not a pcap or pcapng file';
  var PCAP_MAGIC_US = 0xa1b2c3d4;
  var PCAP_MAGIC_NS = 0xa1b23c4d;
  var PCAP_HEADER_LEN = 24;
  var PCAP_RECORD_LEN = 16;
  var PCAPNG_SHB = 0x0a0d0d0a;
  var PCAPNG_BOM = 0x1a2b3c4d;
  var PCAPNG_IDB = 1;
  var PCAPNG_SPB = 3;
  var PCAPNG_EPB = 6;
  var DEFAULT_TPS = 1000000;
  var TWO_32 = 4294967296;
  var USB_BASE_LEN = 27;
  var USB_CONTROL_LEN = 28;
  var USB_TRANSFERS = ['iso', 'interrupt', 'control', 'bulk'];
  var STAGE_SETUP = 0;
  var STAGE_DATA = 1;
  var STAGE_COMPLETE = 3;
  var DESCRIPTOR_LEN = 0x12;
  var DESCRIPTOR_DEVICE = 0x01;

  function hexId(n) {
    return '0x' + n.toString(16).toUpperCase().padStart(4, '0');
  }

  function toHex(data) {
    var bytes = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
    return Array.from(bytes, function (b) {
      return b.toString(16).padStart(2, '0');
    }).join(' ');
  }

  function newState(format) {
    return {
      format: format,
      linkTypes: [],
      packetsTotal: 0,
      truncated: false,
      devices: [],
      packets: [],
      sawUsbPcap: false,
      firstAbs: null,
      setups: {}
    };
  }

  function addLinkType(state, linkType) {
    if (state.linkTypes.indexOf(linkType) === -1) state.linkTypes.push(linkType);
  }

  function readSetup(p) {
    return {
      bmRequestType: p[0],
      bRequest: p[1],
      wValue: p[2] | (p[3] << 8),
      wIndex: p[4] | (p[5] << 8),
      wLength: p[6] | (p[7] << 8)
    };
  }

  // One entry per bus+address: the latest descriptor replaces the older one.
  function addDevice(state, bus, address, vid, pid) {
    var dev = { bus: bus, address: address, vid: hexId(vid), pid: hexId(pid) };
    for (var i = 0; i < state.devices.length; i++) {
      if (state.devices[i].bus === bus && state.devices[i].address === address) {
        state.devices[i] = dev;
        return;
      }
    }
    state.devices.push(dev);
  }

  // Turns one USBPcap packet into a UsbPacket, or null when there is nothing to keep.
  function decodeUsb(state, data, t) {
    if (data.length < USB_BASE_LEN) return null;
    var view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    var headerLen = view.getUint16(0, true);
    var transfer = USB_TRANSFERS[data[22]];
    if (!transfer) return null;
    var isControl = transfer === 'control';
    var minHeader = isControl ? USB_CONTROL_LEN : USB_BASE_LEN;
    if (headerLen < minHeader || headerLen > data.length) return null;

    var bus = view.getUint16(17, true);
    var address = view.getUint16(19, true);
    var dataLength = view.getUint32(23, true);
    var payload = data.subarray(headerLen, Math.min(data.length, headerLen + dataLength));
    var key = bus + ':' + address;
    var setup;

    if (isControl) {
      var stage = data[27];
      if (stage === STAGE_SETUP) {
        if (payload.length >= 8) state.setups[key] = readSetup(payload);
        return null;
      }
      if (stage !== STAGE_DATA && stage !== STAGE_COMPLETE) return null;
      setup = state.setups[key];
    }

    if (payload.length === 0) return null;

    var endpointByte = data[21];
    var inBit = setup ? setup.bmRequestType & 0x80 : endpointByte & 0x80;
    var dir = inBit ? 'in' : 'out';

    if (isControl && dir === 'in' && payload.length >= 12 &&
        payload[0] === DESCRIPTOR_LEN && payload[1] === DESCRIPTOR_DEVICE) {
      addDevice(state, bus, address, payload[8] | (payload[9] << 8), payload[10] | (payload[11] << 8));
    }

    var pkt = {
      t: t,
      bus: bus,
      address: address,
      endpoint: endpointByte & 0x7f,
      dir: dir,
      transfer: transfer,
      hex: toHex(payload)
    };
    if (setup) pkt.setup = setup;
    return pkt;
  }

  // Counts one captured record and keeps its USBPcap packet, if any.
  function addRecord(state, data, linkType, absMs) {
    state.packetsTotal += 1;
    if (state.firstAbs === null) state.firstAbs = absMs;
    if (linkType !== LINKTYPE_USBPCAP) return;
    state.sawUsbPcap = true;
    var pkt = decodeUsb(state, data, absMs - state.firstAbs);
    if (pkt) state.packets.push(pkt);
  }

  function readPcap(state, view, bytes, little, nanos) {
    if (view.byteLength < PCAP_HEADER_LEN) {
      state.truncated = true;
      return;
    }
    var linkType = view.getUint32(20, little);
    addLinkType(state, linkType);
    var len = view.byteLength;
    var pos = PCAP_HEADER_LEN;
    while (pos < len) {
      if (pos + PCAP_RECORD_LEN > len) {
        state.truncated = true;
        break;
      }
      var inclLen = view.getUint32(pos + 8, little);
      var start = pos + PCAP_RECORD_LEN;
      if (start + inclLen > len) {
        state.truncated = true;
        break;
      }
      var sec = view.getUint32(pos, little);
      var frac = view.getUint32(pos + 4, little);
      var absMs = sec * 1000 + frac / (nanos ? 1000000 : 1000);
      addRecord(state, bytes.subarray(start, start + inclLen), linkType, absMs);
      pos = start + inclLen;
    }
  }

  function readInterface(view, pos, blockLen, little) {
    var iface = { linkType: view.getUint16(pos + 8, little), tps: DEFAULT_TPS };
    var end = pos + blockLen - 4;
    var o = pos + 16;
    while (o + 4 <= end) {
      var code = view.getUint16(o, little);
      var optLen = view.getUint16(o + 2, little);
      if (code === 0 || o + 4 + optLen > end) break;
      if (code === 9 && optLen >= 1) {
        var res = view.getUint8(o + 4);
        iface.tps = Math.pow((res & 0x80) ? 2 : 10, res & 0x7f);
      }
      o += 4 + ((optLen + 3) & ~3);
    }
    return iface;
  }

  function minBlockLen(type) {
    if (type === PCAPNG_EPB) return 32;
    if (type === PCAPNG_IDB) return 20;
    if (type === PCAPNG_SPB) return 16;
    return 12;
  }

  function readPcapng(state, view, bytes) {
    var len = view.byteLength;
    var little = true;
    var ifaces = [];
    var lastAbs = 0;
    var pos = 0;
    while (pos < len) {
      if (pos + 12 > len) {
        state.truncated = true;
        break;
      }
      if (view.getUint32(pos, false) === PCAPNG_SHB) {
        if (view.getUint32(pos + 8, true) === PCAPNG_BOM) little = true;
        else if (view.getUint32(pos + 8, false) === PCAPNG_BOM) little = false;
        else throw new Error(NOT_PCAP);
        ifaces = [];
      }
      var type = view.getUint32(pos, little);
      var blockLen = view.getUint32(pos + 4, little);
      if (blockLen < 12 || blockLen % 4 !== 0 || blockLen < minBlockLen(type)) {
        throw new Error('Corrupt pcapng block at byte ' + pos);
      }
      if (pos + blockLen > len) {
        state.truncated = true;
        break;
      }
      if (type === PCAPNG_IDB) {
        var iface = readInterface(view, pos, blockLen, little);
        ifaces.push(iface);
        addLinkType(state, iface.linkType);
      } else if (type === PCAPNG_EPB) {
        var epbIface = ifaces[view.getUint32(pos + 8, little)] || { linkType: -1, tps: DEFAULT_TPS };
        var capLen = view.getUint32(pos + 20, little);
        if (28 + capLen > blockLen) throw new Error('Corrupt pcapng block at byte ' + pos);
        var ticks = view.getUint32(pos + 12, little) * TWO_32 + view.getUint32(pos + 16, little);
        lastAbs = ticks * 1000 / epbIface.tps;
        addRecord(state, bytes.subarray(pos + 28, pos + 28 + capLen), epbIface.linkType, lastAbs);
      } else if (type === PCAPNG_SPB) {
        var spbIface = ifaces[0] || { linkType: -1 };
        addRecord(state, bytes.subarray(pos + 12, pos + blockLen - 4), spbIface.linkType, lastAbs);
      }
      pos += blockLen;
    }
  }

  function parseCapture(buf) {
    var view = new DataView(buf);
    if (view.byteLength < 4) throw new Error(NOT_PCAP);
    var bytes = new Uint8Array(buf);
    var state;

    if (view.getUint32(0, false) === PCAPNG_SHB) {
      state = newState('pcapng');
      readPcapng(state, view, bytes);
    } else {
      var little = null;
      if (view.getUint32(0, false) === PCAP_MAGIC_US || view.getUint32(0, false) === PCAP_MAGIC_NS) {
        little = false;
      } else if (view.getUint32(0, true) === PCAP_MAGIC_US || view.getUint32(0, true) === PCAP_MAGIC_NS) {
        little = true;
      }
      if (little === null) throw new Error(NOT_PCAP);
      var nanos = view.getUint32(0, little) === PCAP_MAGIC_NS;
      state = newState('pcap');
      readPcap(state, view, bytes, little, nanos);
    }

    if (!state.sawUsbPcap) {
      if (state.linkTypes.length === 0) throw new Error('Not a USBPcap capture (no packets)');
      throw new Error('Not a USBPcap capture (link type ' + state.linkTypes.join(', ') + ')');
    }

    return {
      format: state.format,
      linkTypes: state.linkTypes,
      packetsTotal: state.packetsTotal,
      truncated: state.truncated,
      devices: state.devices,
      packets: state.packets
    };
  }

  function summarizeCapture(result, vendorId, productId, fileName) {
    var matched = result.devices.filter(function (d) {
      return parseInt(d.vid, 16) === vendorId && parseInt(d.pid, 16) === productId;
    });
    if (matched.length === 0) {
      throw new Error('The keyboard (VID ' + hexId(vendorId) + ', PID ' + hexId(productId) +
        ') is not in this capture. Keep \'Inject already connected devices descriptors\' on, ' +
        'or start the capture before plugging the keyboard in.');
    }

    var keys = {};
    matched.forEach(function (d) { keys[d.bus + ':' + d.address] = true; });
    var mine = result.packets.filter(function (p) {
      return keys[p.bus + ':' + p.address] === true;
    });

    // Host->device payloads, standard requests (GET_DESCRIPTOR...) left out.
    var commands = [];
    var seen = {};
    mine.forEach(function (p) {
      if (p.dir !== 'out') return;
      if (p.setup && (p.setup.bmRequestType & 0x60) === 0) return;
      var req = p.setup ? p.setup.bRequest + ':' + p.setup.wValue : '';
      var k = [p.transfer, p.endpoint, req, p.hex].join('|');
      if (seen[k]) {
        seen[k].count += 1;
        return;
      }
      var cmd = { transfer: p.transfer, endpoint: p.endpoint, hex: p.hex, count: 1, firstT: p.t };
      if (p.setup) cmd.setup = p.setup;
      seen[k] = cmd;
      commands.push(cmd);
    });

    var kept = mine.slice(0, MAX_PACKETS);
    return {
      fileName: fileName,
      packetsTotal: result.packetsTotal,
      matched: matched,
      commands: commands,
      packets: kept,
      packetsDropped: mine.length - kept.length,
      truncated: result.truncated
    };
  }

  var API = {
    MAX_PACKETS: MAX_PACKETS,
    parseCapture: parseCapture,
    summarizeCapture: summarizeCapture
  };

  if (typeof module !== 'undefined') module.exports = API;
  else window.HEPcap = API;
})();
