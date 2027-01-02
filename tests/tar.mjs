// tests/tar.mjs — writes the .tar.gz archives of the suites (like GitHub's: pax headers included).

import { gzipSync } from "node:zlib";

function header(name, size, type, link = "") {
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 100), 0);
  h.write("0000644\0", 100);
  h.write(size.toString(8).padStart(11, "0") + "\0", 124);
  h.write(type, 156);
  h.write(link, 157);
  h.write("ustar\0", 257);
  return h;
}
const padded = (b) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);
function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let n = Buffer.byteLength(body);
  while (String(n).length + Buffer.byteLength(body) !== n) n = String(n).length + Buffer.byteLength(body);
  return Buffer.from(n + body);
}
/** entries: [{name, text, type, link}] -> Buffer */
export function tar(entries) {
  const parts = [header("pax_global_header", 0, "g")];
  for (const { name, text = "", type = "0", link } of entries) {
    const data = Buffer.from(text);
    if (Buffer.byteLength(name) > 100) {
      const record = paxRecord("path", name);
      parts.push(header("x", record.length, "x"), padded(record));
    }
    parts.push(header(name, data.length, type, link), padded(data));
  }
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
}
