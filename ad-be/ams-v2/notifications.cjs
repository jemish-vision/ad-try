"use strict";

/**
 * AMS V2: find the S3 files an SQS notification refers to.
 *
 * Amazon's exact V2 notification layout was not available when this was written, so parsing is
 * lenient and validation is strict:
 *   - lenient: S3 references are collected from the shapes S3 notifications commonly use:
 *       * S3 event records  { Records: [{ s3: { bucket: { name }, object: { key, size, eTag, versionId } } }] }
 *       * "s3://bucket/key" strings anywhere in the message
 *       * objects carrying a bucket and a key ({ bucket|bucketName|s3Bucket, key|objectKey|s3Key|path })
 *       * a message wrapped by SNS ({ Message: "<json>" })
 *   - strict: every file must be in the realm's configured data bucket.
 * The caller always stores the raw message first, so nothing is lost if the format differs:
 * a message with no usable reference is kept (REJECTED) and left in SQS, and the bucket scan
 * (scripts/ams-v2-scan.js) can still create the file tasks.
 */

const BUCKET_FIELDS = ["bucket", "bucketName", "s3Bucket", "s3BucketName"];
const KEY_FIELDS = ["key", "objectKey", "s3Key", "s3ObjectKey", "path", "filePath"];
const S3_URI = /^s3:\/\/([^/]+)\/(.+)$/;

function tryJson(text) {
    if (typeof text !== "string") return null;
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

function stringField(object, names) {
    for (const name of names) {
        const value = object[name];
        if (typeof value === "string" && value) return value;
        if (value && typeof value === "object" && typeof value.name === "string") return value.name;
    }
    return null;
}

/** S3 event keys are URL-encoded with '+' for spaces. */
function decodeS3EventKey(key) {
    try {
        return decodeURIComponent(key.replace(/\+/g, " "));
    } catch {
        return key;
    }
}

function collect(node, found, context) {
    if (node === null || node === undefined) return;
    if (typeof node === "string") {
        const uri = S3_URI.exec(node.trim());
        if (uri) found.push({ bucket: uri[1], key: uri[2], source: "s3-uri" });
        const nested = node.length > 1 && (node[0] === "{" || node[0] === "[") ? tryJson(node) : null;
        if (nested) collect(nested, found, context);
        return;
    }
    if (Array.isArray(node)) {
        node.forEach((item) => collect(item, found, context));
        return;
    }
    if (typeof node !== "object") return;

    if (node.s3 && node.s3.bucket && node.s3.object && typeof node.s3.object.key === "string") {
        found.push({
            bucket: node.s3.bucket.name,
            key: decodeS3EventKey(node.s3.object.key),
            size: Number.isFinite(Number(node.s3.object.size)) ? Number(node.s3.object.size) : null,
            etag: node.s3.object.eTag || node.s3.object.etag || null,
            versionId: node.s3.object.versionId || null,
            source: "s3-event",
        });
        return;
    }

    const bucket = stringField(node, BUCKET_FIELDS) || context.bucket;
    const key = stringField(node, KEY_FIELDS);
    if (bucket && key && !S3_URI.test(key)) {
        found.push({
            bucket,
            key,
            size: Number.isFinite(Number(node.size ?? node.objectSize)) ? Number(node.size ?? node.objectSize) : null,
            etag: node.eTag || node.etag || null,
            versionId: node.versionId || null,
            source: "bucket-key",
        });
    }
    const childContext = { bucket: stringField(node, BUCKET_FIELDS) || context.bucket };
    for (const [name, value] of Object.entries(node)) {
        if (KEY_FIELDS.includes(name) && typeof value === "string" && bucket) continue;
        collect(value, found, childContext);
    }
}

function datasetOf(body, objects) {
    const direct = body && (body.datasetId || body.dataset || body.streamDatasetId);
    if (typeof direct === "string") return direct;
    for (const object of objects) {
        const match = /streamDatasetId=([^/]+)/.exec(object.key);
        if (match) return match[1];
    }
    return null;
}

/**
 * @param {string} rawBody SQS message body as received
 * @param {{ bucketName: string }} realm the realm whose queue delivered it
 * @returns {{ objects: Array<{bucket,key,size,etag,versionId}>, datasetId: string|null, problems: string[] }}
 */
function parseNotification(rawBody, realm) {
    const problems = [];
    const body = tryJson(rawBody);
    if (body === null) return { objects: [], datasetId: null, problems: ["message body is not JSON"] };

    const found = [];
    collect(body, found, { bucket: null });

    const unique = new Map();
    for (const object of found) {
        if (object.bucket !== realm.bucketName) {
            problems.push(`refers to bucket ${object.bucket}, expected ${realm.bucketName}`);
            continue;
        }
        if (!object.key || object.key.endsWith("/")) continue;
        const id = `${object.bucket}/${object.key}`;
        const previous = unique.get(id);
        unique.set(id, { ...previous, ...Object.fromEntries(Object.entries(object).filter(([, v]) => v !== null && v !== undefined)) });
    }
    const objects = [...unique.values()].map(({ bucket, key, size = null, etag = null, versionId = null }) => ({
        bucket, key, size, etag: etag ? String(etag).replace(/"/g, "") : null, versionId,
    }));
    if (!objects.length && !problems.length) problems.push("no S3 file reference found in the message");
    return { objects, datasetId: datasetOf(body, objects), problems };
}

module.exports = { parseNotification };
