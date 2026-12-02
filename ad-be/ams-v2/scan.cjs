"use strict";

/**
 * AMS V2 bucket scan: create file tasks by listing the realm's data bucket.
 * Independent of the notification format and of the queue: it never receives or deletes SQS
 * messages. Use it to (re)build the inbox, e.g. after a period without a reader, or when moving
 * from a local shadow run to the live server.
 */

const { ListObjectsV2Command } = require("@aws-sdk/client-s3");
const inbox = require("./inbox.cjs");

/**
 * @param {object} options { s3, models, realm, prefix?, onlyParquet?, dryRun?, limit?, now? }
 * @returns {{ listed, matched, created, reset }}
 */
async function scanBucket({ s3, models, realm, prefix = "", onlyParquet = true, dryRun = true, limit = Infinity, now = new Date() }) {
    const counts = { listed: 0, matched: 0, created: 0, reset: 0 };
    let token;
    do {
        const page = await s3.send(new ListObjectsV2Command({
            Bucket: realm.bucketName,
            Prefix: prefix || undefined,
            ContinuationToken: token,
            MaxKeys: 1000,
        }));
        const objects = [];
        for (const item of page.Contents || []) {
            counts.listed += 1;
            if (onlyParquet && !item.Key.toLowerCase().endsWith(".parquet")) continue;
            if (counts.matched >= limit) break;
            counts.matched += 1;
            objects.push({
                bucket: realm.bucketName,
                key: item.Key,
                etag: item.ETag ? String(item.ETag).replace(/"/g, "") : null,
                size: item.Size ?? null,
                versionId: null,
            });
        }
        if (!dryRun && objects.length) {
            const datasetOf = (key) => /streamDatasetId=([^/]+)/.exec(key)?.[1] || null;
            for (const object of objects) {
                const result = await inbox.upsertTasks(models, realm, [object], { datasetId: datasetOf(object.key), now });
                counts.created += result.created;
                counts.reset += result.reset;
            }
        }
        token = page.IsTruncated && counts.matched < limit ? page.NextContinuationToken : undefined;
    } while (token);
    return counts;
}

module.exports = { scanBucket };
