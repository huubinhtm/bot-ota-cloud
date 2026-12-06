import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import https from "node:https";

const keyHex = String(process.argv[2] || "").trim();
const commitRef = String(process.argv[3] || "main").trim();
if (keyHex.length !== 64) process.exit(1);

function httpsGetBuf(url) {
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { "User-Agent": "HoangAn-Merge" } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          return resolve(httpsGetBuf(res.headers.location));
        }
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve(Buffer.concat(chunks)));
      })
      .on("error", reject);
  });
}

function parseZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  const total = buf.readUInt16LE(eocd + 10);
  let ptr = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let i = 0; i < total; i++) {
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localOff = buf.readUInt32LE(ptr + 42);
    const name = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString("utf8");
    ptr += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/")) continue;
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const slice = buf.subarray(localOff + 30 + lNameLen + lExtraLen, localOff + 30 + lNameLen + lExtraLen + compSize);
    const data = method === 0 ? Buffer.from(slice) : zlib.inflateRawSync(slice);
    out.push({ name, data });
  }
  return out;
}

const base = `https://raw.githubusercontent.com/huubinhtm/bot-ota-cloud/${commitRef}/hoangan`;
const manifest = JSON.parse((await httpsGetBuf(`${base}/manifest.json?t=${Date.now()}`)).toString("utf8"));
const encBuf = await httpsGetBuf(`${base}/update.bin?t=${Date.now()}`);

const decipher = crypto.createDecipheriv("aes-256-gcm", Buffer.from(keyHex, "hex"), encBuf.subarray(4, 16));
decipher.setAuthTag(encBuf.subarray(16, 32));
const zipBuf = Buffer.concat([decipher.update(encBuf.subarray(32)), decipher.final()]);
if (crypto.createHash("sha256").update(zipBuf).digest("hex") !== manifest.zipSha256) throw new Error("SHA mismatch");

const root = process.cwd();
const entries = parseZip(zipBuf);
for (const e of entries) {
  if (!e.name.startsWith("src/") || e.name.includes("..")) continue;
  const dest = path.join(root, e.name);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, e.data);
}

const statePath = path.join(root, "assets", "data", "ota-cloud-state.json");
fs.mkdirSync(path.dirname(statePath), { recursive: true });
fs.writeFileSync(
  statePath,
  JSON.stringify(
    {
      lastInstalledCloudSha256: manifest.zipSha256,
      versionId: manifest.versionId || "",
      note: manifest.note || "",
      installedAt: new Date().toISOString(),
    },
    null,
    2
  ),
  "utf8"
);
console.log(`MERGE_HOANGAN_OK files=${entries.length} version=${manifest.versionId}`);
