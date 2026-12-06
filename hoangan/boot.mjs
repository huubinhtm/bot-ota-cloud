import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import https from "node:https";

const keyHex = String(process.argv[2] || "").trim();
const commitRef = String(process.argv[3] || "main").trim();
if (keyHex.length !== 64) {
  console.error("Missing 64-hex key");
  process.exit(1);
}

function httpsGetBuf(url) {
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { "User-Agent": "HoangAn-Bootstrap" } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          return resolve(httpsGetBuf(res.headers.location));
        }
        if (res.statusCode !== 200) {
          return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
        }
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
  if (eocd < 0) throw new Error("Invalid zip EOCD");
  const total = buf.readUInt16LE(eocd + 10);
  let ptr = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let i = 0; i < total; i++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) throw new Error("Bad central header");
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
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const slice = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 0 ? Buffer.from(slice) : zlib.inflateRawSync(slice);
    out.push({ name, data });
  }
  return out;
}

const base = `https://raw.githubusercontent.com/huubinhtm/bot-ota-cloud/${commitRef}/hoangan`;
const manifest = JSON.parse((await httpsGetBuf(`${base}/manifest.json?t=${Date.now()}`)).toString("utf8"));
const encBuf = await httpsGetBuf(`${base}/update.bin?t=${Date.now()}`);

if (encBuf.subarray(0, 4).toString("ascii") !== "BOT1") throw new Error("Bad BOT1 header");
const decipher = crypto.createDecipheriv(
  "aes-256-gcm",
  Buffer.from(keyHex, "hex"),
  encBuf.subarray(4, 16)
);
decipher.setAuthTag(encBuf.subarray(16, 32));
const zipBuf = Buffer.concat([decipher.update(encBuf.subarray(32)), decipher.final()]);
const actualSha = crypto.createHash("sha256").update(zipBuf).digest("hex");
if (actualSha !== manifest.zipSha256) throw new Error("SHA mismatch");

const entries = parseZip(zipBuf);
const root = process.cwd();
const srcDir = path.join(root, "src");
const srcTmp = path.join(root, "src_new_stage");
const srcOld = path.join(root, "src_old_tmp");

fs.rmSync(srcTmp, { recursive: true, force: true });
for (const e of entries) {
  if (!e.name.startsWith("src/") || e.name.includes("..")) continue;
  const outPath = path.join(srcTmp, e.name.slice(4));
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, e.data);
}

fs.rmSync(srcOld, { recursive: true, force: true });
if (fs.existsSync(srcDir)) {
  fs.renameSync(srcDir, srcOld);
}
fs.renameSync(srcTmp, srcDir);
fs.rmSync(srcOld, { recursive: true, force: true });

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

console.log(`BOOTSTRAP_HOANGAN_OK files=${entries.length} version=${manifest.versionId}`);
