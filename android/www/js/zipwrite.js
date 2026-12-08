/* ==================================================================
   zipwrite.js —— 极简 ZIP 打包器
   目标：生成与 DeepSeek 官方导出包**二进制层面同构**的 ZIP。

   官方包头部特征（实测）：
     method        = 8      (deflate)
     flags         = 0x0008 (data descriptor)
     create_system = 3      (Unix)
     ext_attr      = 0x81A40000

   这里的 deflate 用 RFC 1951 的 stored block 实现：
   不依赖 CompressionStream / 任何外部库，任何解压器都能读，
   同时保证 method=8，从而和官方的 ZIP 头完全一致。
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
    var out = [];
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) {
        out.push(0xC0 | (c >> 6), 0x80 | (c & 63));
      } else if (c < 0x10000) {
        out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      } else {
        var cp = c - 0xD800;
        if (cp >= 0 && cp < 0x400) {
          // 代理对
          var lo = str.charCodeAt(++i);
          var code = 0x10000 + ((cp << 10) + (lo - 0xDC00));
          out.push(
            0xF0 | (code >> 18),
            0x80 | ((code >> 12) & 63),
            0x80 | ((code >> 6) & 63),
            0x80 | (code & 63)
          );
        } else {
          out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
        }
      }
    }
    return new Uint8Array(out);
  }

  /* RFC1951 stored block：合法 deflate 流，只是不压缩 */
  function deflateStored(bytes) {
    var MAX = 65535;
    var parts = [];
    var total = 0;
    var i = 0;

    if (bytes.length === 0) {
      // 空数据：一个空的 final stored block
      parts.push(new Uint8Array([0x01, 0x00, 0x00, 0xFF, 0xFF]));
      total = 5;
    } else {
      while (i < bytes.length) {
        var len = Math.min(MAX, bytes.length - i);
        var isLast = (i + len >= bytes.length) ? 1 : 0;

        var hdr = new Uint8Array(5);
        hdr[0] = isLast;                            // BFINAL + BTYPE=00
        hdr[1] = len & 0xFF;
        hdr[2] = (len >>> 8) & 0xFF;
        hdr[3] = (~len) & 0xFF;
        hdr[4] = ((~len) >>> 8) & 0xFF;

        parts.push(hdr);
        parts.push(bytes.subarray(i, i + len));
        total += 5 + len;
        i += len;
      }
    }

    var out = new Uint8Array(total);
    var pos = 0;
    for (var p = 0; p < parts.length; p++) {
      out.set(parts[p], pos);
      pos += parts[p].length;
    }
    return out;
  }

  /* files: [{ name: string, data: string|Uint8Array }] → Uint8Array */
  function build(files) {
    var chunks = [];
    var central = [];
    var offset = 0;

    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      var data = (typeof f.data === "string") ? utf8(f.data) : f.data;
      var nameBytes = utf8(f.name);
      var crc = crc32(data);
      var payload = deflateStored(data);
      var method = 8;                       // deflate

      // ---- 本地文件头：大小写 0，真实值放 data descriptor ----
      var lh = new Uint8Array(30 + nameBytes.length);
      var dv = new DataView(lh.buffer);
      dv.setUint32(0, 0x04034b50, true);
      dv.setUint16(4, 20, true);
      dv.setUint16(6, 0x0008, true);        // bit3 = data descriptor
      dv.setUint16(8, method, true);
      dv.setUint16(10, 0, true);
      dv.setUint16(12, 0x21, true);
      dv.setUint32(14, 0, true);
      dv.setUint32(18, 0, true);
      dv.setUint32(22, 0, true);
      dv.setUint16(26, nameBytes.length, true);
      dv.setUint16(28, 0, true);
      lh.set(nameBytes, 30);

      // ---- data descriptor ----
      var dd = new Uint8Array(16);
      var dv2 = new DataView(dd.buffer);
      dv2.setUint32(0, 0x08074b50, true);
      dv2.setUint32(4, crc, true);
      dv2.setUint32(8, payload.length, true);
      dv2.setUint32(12, data.length, true);

      // ---- 中央目录项 ----
      var cd = new Uint8Array(46 + nameBytes.length);
      var dv3 = new DataView(cd.buffer);
      dv3.setUint32(0, 0x02014b50, true);
      dv3.setUint16(4, (3 << 8) | 20, true); // Unix + 2.0
      dv3.setUint16(6, 20, true);
      dv3.setUint16(8, 0x0008, true);
      dv3.setUint16(10, method, true);
      dv3.setUint16(12, 0, true);
      dv3.setUint16(14, 0x21, true);
      dv3.setUint32(16, crc, true);
      dv3.setUint32(20, payload.length, true);
      dv3.setUint32(24, data.length, true);
      dv3.setUint16(28, nameBytes.length, true);
      dv3.setUint16(30, 0, true);
      dv3.setUint16(32, 0, true);
      dv3.setUint16(34, 0, true);
      dv3.setUint16(36, 0, true);
      dv3.setUint32(38, 0x81A40000, true);
      dv3.setUint32(42, offset, true);
      cd.set(nameBytes, 46);

      chunks.push(lh, payload, dd);
      central.push(cd);
      offset += lh.length + payload.length + dd.length;
    }

    var cdStart = offset;
    var cdSize = 0;
    for (var j = 0; j < central.length; j++) cdSize += central[j].length;

    var eocd = new Uint8Array(22);
    var dv4 = new DataView(eocd.buffer);
    dv4.setUint32(0, 0x06054b50, true);
    dv4.setUint16(4, 0, true);
    dv4.setUint16(6, 0, true);
    dv4.setUint16(8, files.length, true);
    dv4.setUint16(10, files.length, true);
    dv4.setUint32(12, cdSize, true);
    dv4.setUint32(16, cdStart, true);
    dv4.setUint16(20, 0, true);

    var parts = chunks.concat(central, [eocd]);
    var total = 0;
    for (var k = 0; k < parts.length; k++) total += parts[k].length;

    var out = new Uint8Array(total);
    var pos = 0;
    for (var m = 0; m < parts.length; m++) {
      out.set(parts[m], pos);
      pos += parts[m].length;
    }
    return out;
  }

  global.DSZipWriter = { build: build, crc32: crc32 };
})(typeof window !== "undefined" ? window : this);
