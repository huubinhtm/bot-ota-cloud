import fs from "node:fs";
import path from "node:path";
import https from "node:https";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { execSync } from "node:child_process";

const AES_KEY_HEX = String(process.env.K || "").trim();
if (AES_KEY_HEX.length !== 64) {
  throw new Error("Missing 64-char hex key in env K");
}

const BASE_URL = "https://raw.githubusercontent.com/huubinhtm/bot-ota-cloud/main/anhcuong";
const DESKTOP = "C:\\Users\\Administrator\\Desktop";
const DOWNLOADS = "C:\\Users\\Administrator\\Downloads";
const MAIKA_ROOT = path.join(DESKTOP, "Maika Version 1.9.2");

function fetchBuffer(url) {
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { "User-Agent": "Sunny-Bootstrap/1.0", "Cache-Control": "no-cache" } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          return resolve(fetchBuffer(res.headers.location));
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

function unzipBuffer(buf) {
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error("Invalid ZIP EOCD");
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  let ptr = buf.readUInt32LE(eocdOffset + 16);
  const files = [];
  for (let idx = 0; idx < totalEntries; idx++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) throw new Error("Bad CD header");
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localOffset = buf.readUInt32LE(ptr + 42);
    const rawName = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString("utf8").replace(/\\/g, "/");
    ptr += 46 + nameLen + extraLen + commentLen;
    if (!rawName || rawName.endsWith("/")) continue;
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compSlice = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 0 ? Buffer.from(compSlice) : zlib.inflateRawSync(compSlice);
    files.push({ relPath: rawName, data });
  }
  return files;
}

async function main() {
  if (!fs.existsSync(path.join(MAIKA_ROOT, "bot.js"))) {
    throw new Error("Maika root not found at " + MAIKA_ROOT);
  }
  console.log("[1/6] MAIKA_ROOT=" + MAIKA_ROOT);

  // 1) Copy FFmpeg binaries into C:\ffmpeg\bin
  const ffBinSrc = path.join(
    DOWNLOADS,
    "ffmpeg-2025-01-27-git-959b799c8d-full_build",
    "ffmpeg-2025-01-27-git-959b799c8d-full_build",
    "bin"
  );
  if (fs.existsSync(ffBinSrc)) {
    fs.mkdirSync("C:\\ffmpeg\\bin", { recursive: true });
    for (const f of ["ffmpeg.exe", "ffprobe.exe"]) {
      const s = path.join(ffBinSrc, f);
      const d = path.join("C:\\ffmpeg\\bin", f);
      if (fs.existsSync(s) && !fs.existsSync(d)) {
        fs.copyFileSync(s, d);
        console.log("  Copied " + f + " -> C:\\ffmpeg\\bin");
      }
    }
  }

  // 2) Write assets/config.json from extracted_zalo_creds.json
  const credsPath = path.join(DESKTOP, "extracted_zalo_creds.json");
  const creds = JSON.parse(fs.readFileSync(credsPath, "utf8").replace(/^\uFEFF/, ""));
  if (!creds.imei || !creds.cookie || !creds.userAgent) {
    throw new Error("Incomplete creds in extracted_zalo_creds.json");
  }
  fs.mkdirSync(path.join(MAIKA_ROOT, "assets", "data"), { recursive: true });
  fs.writeFileSync(
    path.join(MAIKA_ROOT, "assets", "config.json"),
    JSON.stringify(
      {
        cookie: creds.cookie,
        imei: creds.imei,
        userAgent: creds.userAgent,
      },
      null,
      2
    ),
    "utf8"
  );
  console.log("[2/6] WROTE assets/config.json");

  // 3) Wipe default PR spam config & write list_admin.json
  const webCfgPath = path.join(MAIKA_ROOT, "assets", "web-config", "web-config.json");
  if (fs.existsSync(path.dirname(webCfgPath))) {
    fs.writeFileSync(
      webCfgPath,
      JSON.stringify({ prObjects: [], selectedGroups: {}, selectedFriends: {} }, null, 2),
      "utf8"
    );
  }
  fs.writeFileSync(
    path.join(MAIKA_ROOT, "assets", "data", "list_admin.json"),
    JSON.stringify(["2008876271861986018", "7501841854423925042", "6458442821723631743"], null, 2),
    "utf8"
  );
  console.log("[3/6] WROTE list_admin.json & cleaned web-config.json");

  // 4) Download, verify & decrypt anhcuong Sunny OTA package
  const t = Date.now();
  const manifest = JSON.parse((await fetchBuffer(`${BASE_URL}/manifest.json?t=${t}`)).toString("utf8"));
  const encBuf = await fetchBuffer(`${BASE_URL}/update.bin?t=${t}`);
  const actualEncSha = crypto.createHash("sha256").update(encBuf).digest("hex");
  if (manifest.encSha256 && actualEncSha !== manifest.encSha256) {
    throw new Error("encSha256 mismatch");
  }
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    Buffer.from(AES_KEY_HEX, "hex"),
    encBuf.subarray(4, 16)
  );
  decipher.setAuthTag(encBuf.subarray(16, 32));
  const zipBuf = Buffer.concat([decipher.update(encBuf.subarray(32)), decipher.final()]);
  const actualZipSha = crypto.createHash("sha256").update(zipBuf).digest("hex");
  if (actualZipSha !== manifest.zipSha256) {
    throw new Error("zipSha256 mismatch");
  }
  const entries = unzipBuffer(zipBuf);
  for (const e of entries) {
    if (!e.relPath.startsWith("src/")) continue;
    const dest = path.join(MAIKA_ROOT, e.relPath);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, e.data);
  }
  fs.writeFileSync(
    path.join(MAIKA_ROOT, "assets", "data", "ota-cloud-state.json"),
    JSON.stringify(
      {
        lastInstalledCloudSha256: manifest.zipSha256,
        versionId: manifest.versionId,
        updatedAt: new Date().toISOString(),
      },
      null,
      2
    ),
    "utf8"
  );
  console.log(`[4/6] DEPLOYED Sunny OTA ${manifest.versionId} (${entries.length} files)`);

  // 5) Strip native C++ 'diskusage' + override 'lzma-native' to prebuilt N-API 8.0.6 & install node_modules if missing
  const pkgPath = path.join(MAIKA_ROOT, "package.json");
  if (fs.existsSync(pkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8").replace(/^\uFEFF/, ""));
    let dirty = false;
    if (pkg.dependencies?.diskusage) {
      delete pkg.dependencies.diskusage;
      dirty = true;
    }
    if (pkg.overrides?.["lzma-native"] !== "8.0.6") {
      pkg.overrides = { ...(pkg.overrides || {}), "lzma-native": "8.0.6" };
      dirty = true;
    }
    if (dirty) {
      fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2), "utf8");
      const lockPath = path.join(MAIKA_ROOT, "package-lock.json");
      if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
    }
  }
  if (!fs.existsSync(path.join(MAIKA_ROOT, "node_modules", "axios"))) {
    console.log("[5/6] Running npm install (PUPPETEER_SKIP_DOWNLOAD=true)...");
    execSync("npm.cmd install --no-audit --no-fund", {
      cwd: MAIKA_ROOT,
      stdio: "inherit",
      env: {
        ...process.env,
        YOUTUBE_DL_SKIP_PYTHON_CHECK: "1",
        PUPPETEER_SKIP_DOWNLOAD: "true",
      },
    });
  } else {
    console.log("[5/6] node_modules already present");
  }

  console.log("[6/6] ALL_BOOTSTRAP_STEPS_DONE=OK");
}

main().catch((err) => {
  console.error("BOOTSTRAP_FAILED:", err);
  process.exit(1);
});
