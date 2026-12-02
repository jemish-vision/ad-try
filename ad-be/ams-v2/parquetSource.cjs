"use strict";

/**
 * AMS V2 Parquet reading with bounded memory and exact numbers.
 *
 * - Files are read in ranges (S3 Range requests or local file reads), one row group at a time,
 *   so a large file is never loaded whole.
 * - DECIMAL columns are read as their raw stored integers and converted to exact decimal text
 *   here (the library would otherwise turn them into rounded JavaScript numbers).
 * - INT64 values stay BigInt. Nested columns (e.g. streamBatch.version) are flattened to dotted names.
 */

const fs = require("node:fs");
const { HeadObjectCommand, GetObjectCommand } = require("@aws-sdk/client-s3");
const { fromUnscaled, bytesToBigInt } = require("./decimal.cjs");

let hyparquetPromise;
const hyparquet = () => {
    hyparquetPromise ||= import("hyparquet");
    return hyparquetPromise;
};

/** Range reader over one S3 object version. */
async function s3File({ s3, bucket, key, versionId = null }) {
    const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key, VersionId: versionId || undefined }));
    const byteLength = Number(head.ContentLength);
    const pinnedVersion = versionId || head.VersionId || undefined; // read one consistent version
    return {
        byteLength,
        etag: head.ETag ? String(head.ETag).replace(/"/g, "") : null,
        versionId: pinnedVersion || null,
        async slice(start, end = byteLength) {
            if (end <= start) return new ArrayBuffer(0);
            const object = await s3.send(new GetObjectCommand({
                Bucket: bucket,
                Key: key,
                VersionId: pinnedVersion,
                Range: `bytes=${start}-${end - 1}`,
            }));
            const bytes = await object.Body.transformToByteArray();
            return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        },
    };
}

/** Range reader over a local file (inspection and tests). */
async function localFile(path) {
    const handle = await fs.promises.open(path, "r");
    const { size } = await handle.stat();
    return {
        byteLength: size,
        etag: null,
        versionId: null,
        async slice(start, end = size) {
            const length = Math.max(0, end - start);
            const buffer = Buffer.alloc(length);
            await handle.read(buffer, 0, length, start);
            return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + length);
        },
        close: () => handle.close(),
    };
}

/** Reader over an in-memory ArrayBuffer (tests). */
function memoryFile(arrayBuffer) {
    return {
        byteLength: arrayBuffer.byteLength,
        etag: null,
        versionId: null,
        slice: async (start, end = arrayBuffer.byteLength) => arrayBuffer.slice(start, end),
    };
}

function isDecimal(element) {
    return element.converted_type === "DECIMAL" || element.logical_type?.type === "DECIMAL";
}

function logicalName(element) {
    if (element.logical_type?.type) return element.logical_type.type;
    return element.converted_type || null;
}

/**
 * Open a Parquet file: metadata, leaf columns and the raw-decimal metadata used for reading.
 * @returns {{ metadata, rawMetadata, columns, decimals, rowGroups, numRows }}
 */
async function openParquet(file) {
    const { parquetMetadataAsync, parquetSchema } = await hyparquet();
    const metadata = await parquetMetadataAsync(file);
    const tree = parquetSchema(metadata);

    const columns = [];
    const decimals = new Map(); // dotted path -> { scale, physicalType }
    const strip = new Set();
    const walk = (node, path) => {
        for (const child of node.children || []) {
            const childPath = [...path, child.element.name];
            if (child.children && child.children.length) {
                walk(child, childPath);
                continue;
            }
            const element = child.element;
            const name = childPath.join(".");
            const decimal = isDecimal(element);
            const scale = element.scale ?? element.logical_type?.scale ?? 0;
            if (decimal) {
                if (element.type === "BYTE_ARRAY") {
                    throw Object.assign(new Error(`Column ${name}: variable-length DECIMAL is not supported`), { permanent: true });
                }
                decimals.set(name, { scale, physicalType: element.type });
                strip.add(element);
            }
            columns.push({
                name,
                physicalType: element.type,
                logicalType: decimal ? `DECIMAL(${element.precision ?? element.logical_type?.precision ?? "?"},${scale})` : logicalName(element),
                nullable: element.repetition_type !== "REQUIRED",
            });
        }
    };
    walk(tree, []);

    const rawMetadata = {
        ...metadata,
        schema: metadata.schema.map((element) => (strip.has(element)
            ? { ...element, converted_type: undefined, logical_type: undefined }
            : element)),
    };
    let rowStart = 0;
    const rowGroups = metadata.row_groups.map((group) => {
        const rows = Number(group.num_rows);
        const range = { rowStart, rowEnd: rowStart + rows };
        rowStart += rows;
        return range;
    });
    return { metadata, rawMetadata, columns, decimals, rowGroups, numRows: rowStart };
}

function flatten(row, prefix = "", out = {}) {
    for (const [name, value] of Object.entries(row)) {
        const key = prefix ? `${prefix}.${name}` : name;
        if (value && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date) && !(value instanceof Uint8Array)) {
            flatten(value, key, out);
        } else {
            out[key] = value;
        }
    }
    return out;
}

function exactDecimal(value, { scale }) {
    if (value === null || value === undefined) return null;
    if (typeof value === "bigint") return fromUnscaled(value, scale);
    if (typeof value === "number") return fromUnscaled(BigInt(value), scale);
    if (value instanceof Uint8Array) return fromUnscaled(bytesToBigInt(value), scale);
    throw new Error(`Unexpected raw DECIMAL value ${typeof value}`);
}

/** Read one row group as flat rows with exact decimals. */
async function readRowGroup(file, opened, index) {
    const { parquetReadObjects } = await hyparquet();
    const { rowStart, rowEnd } = opened.rowGroups[index];
    const rows = await parquetReadObjects({ file, metadata: opened.rawMetadata, rowStart, rowEnd });
    return rows.map((row) => {
        const flat = flatten(row);
        for (const [name, info] of opened.decimals) {
            if (name in flat) flat[name] = exactDecimal(flat[name], info);
        }
        return flat;
    });
}

module.exports = { s3File, localFile, memoryFile, openParquet, readRowGroup, flatten };
