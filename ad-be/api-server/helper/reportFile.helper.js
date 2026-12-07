const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const { createGunzip } = require("node:zlib");

async function withReportWorkspace(work) {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "advertiseiq-report-"));
  try {
    return await work(directory);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}

async function extractReportFile(download, filePath) {
  const header = Buffer.alloc(2);
  const handle = await fs.promises.open(download, "r");
  try {
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (bytesRead === 0) throw new Error("Downloaded report file is empty");
  } finally {
    await handle.close();
  }

  if (header[0] === 0x1f && header[1] === 0x8b) {
    await pipeline(fs.createReadStream(download), createGunzip(), fs.createWriteStream(filePath));
    if ((await fs.promises.stat(filePath)).size === 0) throw new Error("Extracted report file is empty");
  } else {
    await fs.promises.copyFile(download, filePath);
  }
}

// A report download that is not a single v3 file URL carries its own writer under this key: the Ads reporting
// v1 route (services/adsReportRouter.service.js) hands the writers such a source in place of the v3 `url`.
// A string URL (every v3 report) is downloaded with the caller's downloadFile, exactly as before.
const REPORT_DOWNLOAD_SOURCE = Symbol.for("adsReporting.downloadSource");
const downloadSourceOf = url => (url && typeof url === "object" && typeof url[REPORT_DOWNLOAD_SOURCE] === "function" ? url[REPORT_DOWNLOAD_SOURCE] : null);

async function withDownloadedReportFile(url, downloadFile, consume) {
  return withReportWorkspace(async directory => {
    const download = path.join(directory, "download");
    const extracted = path.join(directory, "report.json");
    const source = downloadSourceOf(url);
    if (source) await source(download);
    else await downloadFile(url, download);
    await extractReportFile(download, extracted);
    return consume(extracted);
  });
}

module.exports = { withReportWorkspace, withDownloadedReportFile, REPORT_DOWNLOAD_SOURCE, downloadSourceOf };
