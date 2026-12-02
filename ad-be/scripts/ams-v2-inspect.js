/**
 * AMS V2: look inside a delivered Parquet file and propose (or check) the dataset mapping.
 * Read-only on S3 and SQS. --write saves the proposal as ams-v2/datasets/<dataset>.mapping.json
 * with "confirmed": false; a person reviews it and sets "confirmed": true.
 *
 * Usage:
 *   node scripts/ams-v2-inspect.js --realm EU --latest [--prefix streamDatasetId=ads-performance-v1/]
 *   node scripts/ams-v2-inspect.js --realm EU --key "<object key>"
 *   node scripts/ams-v2-inspect.js --file ./sample.parquet --dataset ads-performance-v1
 *   ...add --rows 5 to print sample rows, --write to save the proposed mapping (--force to replace a confirmed one)
 */

require("dotenv").config();
const { S3Client, ListObjectsV2Command } = require("@aws-sdk/client-s3");
const { loadAmsV2Config, awsClientOptions } = require("../ams-v2/config.cjs");
const { s3File, localFile, openParquet, readRowGroup } = require("../ams-v2/parquetSource.cjs");
const { proposeMapping, checkSchema, loadMapping, writeMapping } = require("../ams-v2/mapping.cjs");
const { datasetFromKey } = require("../ams-v2/processor.cjs");
const { arg, flag, run } = require("../ams-v2/cli.cjs");

const show = (value) => (typeof value === "bigint" ? `${value}n` : value instanceof Date ? value.toISOString() : value);

async function latestKey(s3, bucket, prefix) {
    let latest = null;
    let token;
    do {
        const page = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix || undefined, ContinuationToken: token }));
        for (const item of page.Contents || []) {
            if (!item.Key.toLowerCase().endsWith(".parquet")) continue;
            if (!latest || item.LastModified > latest.LastModified) latest = item;
        }
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    if (!latest) throw new Error(`No .parquet file in ${bucket}${prefix ? ` under ${prefix}` : ""} yet`);
    return latest.Key;
}

run(async () => {
    let file;
    let key = arg("key");
    let s3;
    if (arg("file")) {
        file = await localFile(arg("file"));
    } else {
        const config = loadAmsV2Config({ requireComplete: true });
        const realm = config.realms.find((r) => r.realm === String(arg("realm", "")).toUpperCase());
        if (!realm) throw new Error("Give --file <path>, or --realm NA|EU|FE with --key <key> or --latest");
        s3 = new S3Client(awsClientOptions(config, realm));
        if (!key && flag("latest")) key = await latestKey(s3, realm.bucketName, arg("prefix"));
        if (!key) throw new Error("Give --key <object key> or --latest");
        console.log(`File: s3://${realm.bucketName}/${key}`);
        file = await s3File({ s3, bucket: realm.bucketName, key });
    }
    try {
        const datasetId = arg("dataset") || datasetFromKey(key) || "ads-performance-v1";
        const opened = await openParquet(file);
        console.log(`Dataset: ${datasetId}   Rows: ${opened.numRows}   Row groups: ${opened.rowGroups.length}   Size: ${file.byteLength} bytes\n`);
        console.log("Columns:");
        for (const column of opened.columns) {
            console.log(`  ${column.name.padEnd(48)} ${(column.physicalType || "").padEnd(22)} ${(column.logicalType || "").padEnd(18)} ${column.nullable ? "nullable" : "required"}`);
        }

        const rowsWanted = Number(arg("rows", "0"));
        if (rowsWanted > 0 && opened.rowGroups.length) {
            const rows = (await readRowGroup(file, opened, 0)).slice(0, rowsWanted);
            console.log(`\nFirst ${rows.length} row(s):`);
            rows.forEach((row, i) => console.log(`  #${i + 1}`, JSON.stringify(Object.fromEntries(Object.entries(row).map(([k, v]) => [k, show(v)])))));
        }

        const existing = loadMapping(datasetId);
        if (existing) {
            const problems = checkSchema(existing, opened.columns);
            console.log(`\nExisting mapping (${existing.confirmed ? "confirmed" : "NOT confirmed"}): ${problems.length ? "does NOT fit this file:" : "fits this file."}`);
            problems.forEach((p) => console.log(`  - ${p}`));
        }

        const proposal = proposeMapping(datasetId, opened.columns);
        console.log("\nProposed mapping (review before confirming):");
        console.log(`  fields:     ${JSON.stringify(proposal.fields)}`);
        console.log(`  report:     ${JSON.stringify(proposal.report)}`);
        console.log(`  dimensions: ${proposal.dimensions.length} column(s): ${proposal.dimensions.join(", ")}`);
        console.log(`  metrics:    ${proposal.metrics.length} column(s): ${proposal.metrics.join(", ")}`);
        const missing = Object.entries(proposal.fields).filter(([field, col]) => !col && ["version", "advertiserAccountId"].includes(field));
        if (missing.length) console.log(`  !! required field(s) not found: ${missing.map(([f]) => f).join(", ")}: set them by hand in the file`);

        if (flag("write")) {
            const path = writeMapping(proposal, { force: flag("force") });
            console.log(`\nWritten: ${path}\nReview it, then set "confirmed": true. Files are processed only after that.`);
        } else {
            console.log("\nAdd --write to save this proposal.");
        }
    } finally {
        await file.close?.();
        s3?.destroy();
    }
});
