/**
 * AMS V2: put quarantined (or failed) file tasks back in the queue, after fixing the cause
 * (for example after confirming the dataset mapping). Dry run by default.
 *
 * Usage:
 *   node scripts/ams-v2-reprocess.js [--realm EU] [--state QUARANTINED|FAILED] [--apply]
 */

require("dotenv").config();
const db = require("../ams-v2/db.cjs");
const { requeueTasks } = require("../ams-v2/inbox.cjs");
const { arg, flag, run } = require("../ams-v2/cli.cjs");

run(async () => {
    await db.connect();
    try {
        const { amsV2FileTask: FileTask } = require("../ams-v2/models.cjs");
        const filter = {};
        if (arg("realm")) filter.realm = arg("realm").toUpperCase();
        const states = arg("state") ? [arg("state").toUpperCase()] : ["QUARANTINED", "FAILED"];
        const matching = await FileTask.find({ ...filter, state: { $in: states } }).select("taskKey state lastError").lean();
        console.log(`${matching.length} task(s) in ${states.join("/")}`);
        matching.slice(0, 20).forEach((t) => console.log(`  ${t.state.padEnd(12)} ${t.taskKey}\n               ${String(t.lastError || "").slice(0, 300)}`));
        if (!flag("apply")) {
            console.log("\nDry run: add --apply to put them back in the queue.");
            return;
        }
        const count = await requeueTasks({ FileTask }, { ...filter, state: { $in: states } });
        console.log(`Requeued ${count} task(s). The running V2 worker picks them up.`);
    } finally {
        await db.disconnect();
    }
});
