/* ==================================================================
   zipwrite.js —— 极简 ZIP 打包器（store 模式，不压缩）
   只为了生成 DeepSeek 官方 v3 格式的导出包，不依赖任何库。
   ================================================================== */
(function (global) {
  "use strict";

  var CRC_TABLE = null;

  function makeCrcTable() {
    var table = new Uint32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) {
        c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      }
      table[n] = c >>> 0;
    }
    return table;
  }

  function crc32(bytes) {
    if (!CRC_TABLE) CRC_TABLE = makeCrcTable();
    var c = 0xFFFFFFFF;
    for (var i = 0; i < bytes.length; i++) {
      c = (c >>> 8) ^ CRC_TABLE[(c ^ bytes[i]) & 0xFF];
    }
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  function utf8(str) {
    if (typeof TextEncoder !== "undefined") {
      return new TextEncoder().encode(str);
    }
    // 极老的 WebView 兜底
    var out = [];
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) {
        out.push(0xC0 | (c >> 6), 0x80 | (c & 63));
      } else {
        out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      }
    }
    return new Uint8Array(out);
  }

  /* files: [{ name: "a/b.json", data: string 或 Uint8Array }] */
  function build(files) {
    var chunks = [];
    var central = [];
    var offset = 0;

    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      var data = (typeof f.data === "string") ? utf8(f.data) : f.data;
      var nameBytes = utf8(f.name);
      var crc = crc32(data);
      var size = data.length;

      // ---- 本地文件头 ----
      var lh = new Uint8Array(30 + nameBytes.length);
      var dv = new DataView(lh.buffer);
      dv.setUint32(0, 0x04034b50, true);
      dv.setUint16(4, 20, true);      // 需要版本 2.0
      dv.setUint16(6, 0x0800, true);  // bit 11 = UTF-8 文件名
      dv.setUint16(8, 0, true);       // 方法 0 = 不压缩
      dv.setUint16(10, 0, true);      // 时间
      dv.setUint16(12, 0x21, true);   // 日期（1980-01-01）
      dv.setUint32(14, crc, true);
      dv.setUint32(18, size, true);
      dv.setUint32(22, size, true);
      dv.setUint16(26, nameBytes.length, true);
      dv.setUint16(28, 0, true);
      lh.set(nameBytes, 30);

      chunks.push(lh, data);

      // ---- 中央目录项 ----
      var cd = new Uint8Array(46 + nameBytes.length);
      var dv2 = new DataView(cd.buffer);
      dv2.setUint32(0, 0x02014b50, true);
      dv2.setUint16(4, 20, true);
      dv2.setUint16(6, 20, true);
      dv2.setUint16(8, 0x0800, true);
      dv2.setUint16(10, 0, true);
      dv2.setUint16(12, 0, true);
      dv2.setUint16(14, 0x21, true);
      dv2.setUint32(16, crc, true);
      dv2.setUint32(20, size, true);
      dv2.setUint32(24, size, true);
      dv2.setUint16(28, nameBytes.length, true);
      dv2.setUint16(30, 0, true);
      dv2.setUint16(32, 0, true);
      dv2.setUint16(34, 0, true);
      dv2.setUint16(36, 0, true);
      dv2.setUint32(38, 0, true);
      dv2.setUint32(42, offset, true);
      cd.set(nameBytes, 46);

      central.push(cd);
      offset += lh.length + size;
    }

    var cdStart = offset;
    var cdSize = 0;
    for (var j = 0; j < central.length; j++) cdSize += central[j].length;

    var eocd = new Uint8Array(22);
    var dv3 = new DataView(eocd.buffer);
    dv3.setUint32(0, 0x06054b50, true);
    dv3.setUint16(4, 0, true);
    dv3.setUint16(6, 0, true);
    dv3.setUint16(8, files.length, true);
    dv3.setUint16(10, files.length, true);
    dv3.setUint32(12, cdSize, true);
    dv3.setUint32(16, cdStart, true);
    dv3.setUint16(20, 0, true);

    // 拼起来
    var total = 0;
    var parts = chunks.concat(central, [eocd]);
    for (var k = 0; k < parts.length; k++) total += parts[k].length;

    var out = new Uint8Array(total);
    var pos = 0;
    for (var m = 0; m < parts.length; m++) {
      out.set(parts[m], pos);
      pos += parts[m].length;
    }
    return out;
  }

  global.DSZip = { build: build, crc32: crc32 };
})(typeof window !== "undefined" ? window : this);
