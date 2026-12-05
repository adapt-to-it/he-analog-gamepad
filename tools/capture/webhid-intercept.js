// HE Analog Gamepad - WebHID interceptor for vendor web configurators (e.g. ROG Gear Link).
// Paste into the DevTools console of the configurator page, then unplug and replug the keyboard.
// It logs every report the page sends and every report the keyboard sends back.
// Run heSave() to download the log as JSON. Nothing is sent anywhere.
(function () {
  'use strict';
  if (window.__heIntercept) { console.log('HE interceptor already running. heSave() downloads the log.'); return; }
  var MAX = 50000;
  var log = [];
  var dropped = 0;
  var t0 = performance.now();
  var listening = new WeakSet();
  var P = HIDDevice.prototype;

  function hex(data) {
    var b = data instanceof ArrayBuffer ? new Uint8Array(data)
      : new Uint8Array(data.buffer, data.byteOffset || 0, data.byteLength);
    return Array.prototype.map.call(b, function (x) { return (x < 16 ? '0' : '') + x.toString(16); }).join(' ');
  }
  function pid(d) { return '0x' + d.vendorId.toString(16).padStart(4, '0') + ':0x' + d.productId.toString(16).padStart(4, '0'); }
  function add(dir, device, reportId, data) {
    if (log.length >= MAX) { dropped++; return; }
    log.push({ t: Math.round(performance.now() - t0), dir: dir, device: pid(device),
      pages: device.collections.map(function (c) { return c.usagePage; }), reportId: reportId, hex: hex(data) });
    if (dir !== 'in') console.log('%c' + dir + ' ' + pid(device) + ' id=' + reportId + ' ' + hex(data), 'color:#f84');
  }
  function listen(device) {
    if (listening.has(device)) return;
    listening.add(device);
    device.addEventListener('inputreport', function (e) { add('in', device, e.reportId, e.data); });
  }
  function wrap(name, dir) {
    var orig = P[name];
    P[name] = function (reportId, data) { listen(this); add(dir, this, reportId, data); return orig.apply(this, arguments); };
  }
  wrap('sendReport', 'out');
  wrap('sendFeatureReport', 'feature-out');
  var origRecv = P.receiveFeatureReport;
  P.receiveFeatureReport = function (reportId) {
    var device = this;
    listen(device);
    return origRecv.apply(this, arguments).then(function (view) { add('feature-in', device, reportId, view); return view; });
  };
  var origOpen = P.open;
  P.open = function () { listen(this); return origOpen.apply(this, arguments); };
  navigator.hid.getDevices().then(function (ds) { ds.forEach(listen); });

  window.heSave = function () {
    var out = { tool: 'webhid-intercept', version: 1, created_at: new Date().toISOString(),
      page: location.origin, user_agent: navigator.userAgent, dropped: dropped, log: log };
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(out)], { type: 'application/json' }));
    a.download = 'he-webhid-log-' + new Date().toISOString().slice(0, 10) + '.json';
    a.click();
    console.log('Saved ' + log.length + ' reports (' + dropped + ' dropped).');
  };
  window.__heIntercept = true;
  console.log('%cHE interceptor running. Unplug and replug the keyboard, use the configurator, then run heSave().', 'color:#0c8;font-weight:bold');
})();
