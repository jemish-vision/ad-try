const fs = require("fs");
const path = require("path");

const filePath = path.resolve(__dirname, "../worker-service/worker-fast.js");
const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
const updated = [];

for (const line of lines) {
  updated.push(line);
  if (line.includes("cronReminderForReimbursement")) {
    updated.push('const { cronDailySystemHealthAudit } = require("../api-server/controllers/systemHealthAudit.controller");');
  }
  if (line.includes("StuckSyncReset:")) {
    updated.push('    DailySystemHealthAudit: async () => { await runJobSafely("Daily System Health Audit", cronDailySystemHealthAudit); },');
  }
}

fs.writeFileSync(filePath, updated.join("\r\n"), "utf8");
console.log("Successfully updated worker-fast.js with DailySystemHealthAudit");
