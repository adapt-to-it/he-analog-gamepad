// Contract of pcap.js: reads a USBPcap capture (Wireshark on Windows) in the browser.
// Classic script like protocol.js: browser sets `window.HEPcap`, Node sets `module.exports`.
// Only link type 249 (LINKTYPE_USBPCAP) is decoded. Nothing leaves the browser.

export interface UsbSetup {
  bmRequestType: number; bRequest: number; wValue: number; wIndex: number; wLength: number;
}

export interface UsbPacket {
  t: number;              // ms since the first packet of the file
  bus: number;            // USBPcap bus (root hub) id
  address: number;        // USB device address on that bus
  endpoint: number;       // endpoint number, direction bit removed
  dir: 'in' | 'out';      // device->host or host->device
  transfer: 'iso' | 'interrupt' | 'control' | 'bulk';
  setup?: UsbSetup;       // control transfers only: the SETUP stage this payload belongs to
  hex: string;            // payload, same format as HECapture.toHex ("1b 05 01")
}

export interface UsbDeviceId { bus: number; address: number; vid: string; pid: string; } // vid/pid "0x0B05"

export interface PcapParseResult {
  format: 'pcap' | 'pcapng';
  linkTypes: number[];      // distinct link types seen
  packetsTotal: number;     // records read, any device, any link type
  truncated: boolean;       // file ended inside a record/block; earlier records are kept
  devices: UsbDeviceId[];   // from device descriptors found in the capture
  packets: UsbPacket[];     // every USBPcap packet with a payload, all devices
}

export interface UsbCommand {
  transfer: UsbPacket['transfer']; endpoint: number; setup?: UsbSetup;
  hex: string; count: number; firstT: number;
}

export interface UsbCaptureSummary {
  fileName: string;
  packetsTotal: number;
  matched: UsbDeviceId[];   // devices with the keyboard's VID/PID
  commands: UsbCommand[];   // unique host->device payloads of matched devices, first-seen order
  packets: UsbPacket[];     // matched devices only, capped at MAX_PACKETS, oldest kept
  packetsDropped: number;
  truncated: boolean;
}

export interface HEPcapAPI {
  MAX_PACKETS: number;      // 3000
  /** Throws Error with a user-readable message on unknown format or no USBPcap data. */
  parseCapture(buf: ArrayBuffer): PcapParseResult;
  /** Keeps only the devices with this VID/PID. Throws Error (user-readable) if none matches. */
  summarizeCapture(result: PcapParseResult, vendorId: number, productId: number, fileName: string): UsbCaptureSummary;
}
