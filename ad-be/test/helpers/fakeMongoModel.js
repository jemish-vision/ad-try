'use strict';

/**
 * Small in-memory stand-in for a Mongoose model, for tests that need MongoDB's per-document
 * atomicity without a database. Every operation yields to the event loop first and then runs to
 * completion in one step, so concurrent callers interleave between operations exactly like
 * separate MongoDB commands would. Supports what the AI credit code uses:
 * create, findOne, findById, find (sort/skip/limit/select), countDocuments,
 * findOneAndUpdate / updateOne / updateMany ($set, $inc, $push incl. $each, $min, $max, $setOnInsert, upsert, new,
 * pipeline $set/$unset), deleteOne, deleteMany, exists, findOneAndDelete, unique indexes
 * (an index can be partial: { keys: [...], partial: { field: value } }).
 * Also: $or/$and/$exists/$nin filters, dotted update paths, $unset, $push $slice, find(filter,
 * projection, { sort }), bulkWrite (unordered, with writeErrors), $match/$group aggregation when
 * created with { aggregate: true }, and injected faults via model.injectFault(...).
 */
const mongoose = require('mongoose');

const tick = () => new Promise((r) => setImmediate(r));
const clone = (v) => {
  if (v instanceof Date) return new Date(v.getTime());
  if (v instanceof mongoose.Types.ObjectId) return v;
  if (v instanceof mongoose.Types.Decimal128) return v;
  if (Array.isArray(v)) return v.map(clone);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)]));
  return v;
};
const scalar = (v) => (v instanceof Date ? v.getTime() : v instanceof mongoose.Types.ObjectId ? String(v) : v);
const get = (doc, path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), doc);
const setPath = (doc, path, value) => {
  const keys = path.split('.');
  let target = doc;
  for (const k of keys.slice(0, -1)) {
    if (!target[k] || typeof target[k] !== 'object') target[k] = {};
    target = target[k];
  }
  target[keys[keys.length - 1]] = value;
};
const unsetPath = (doc, path) => {
  const keys = path.split('.');
  const parent = keys.length > 1 ? get(doc, keys.slice(0, -1).join('.')) : doc;
  if (parent && typeof parent === 'object') Reflect.deleteProperty(parent, keys[keys.length - 1]);
};
const eq = (a, b) => {
  if (Array.isArray(a)) return a.some((x) => eq(x, b));
  return scalar(a) === scalar(b) || (a == null && b == null);
};

function matches(doc, filter = {}) {
  return Object.entries(filter).every(([key, cond]) => {
    if (key === '$or') return cond.some((sub) => matches(doc, sub));
    if (key === '$and') return cond.every((sub) => matches(doc, sub));
    const value = get(doc, key);
    if (cond && typeof cond === 'object' && !(cond instanceof Date) && !(cond instanceof mongoose.Types.ObjectId) && !Array.isArray(cond)) {
      return Object.entries(cond).every(([op, arg]) => {
        const v = scalar(value);
        const a = scalar(arg);
        switch (op) {
          case '$gte': return v != null && v >= a;
          case '$gt': return v != null && v > a;
          case '$lte': return v != null && v <= a;
          case '$lt': return v != null && v < a;
          case '$in': return arg.some((x) => eq(value, x));
          case '$ne': return !eq(value, arg);
          case '$nin': return !arg.some((x) => eq(value, x));
          case '$exists': return (value !== undefined) === Boolean(arg);
          case '$type':
            if (arg === 'string') return typeof value === 'string';
            throw new Error(`fake: unsupported type ${arg}`);
          default: throw new Error(`fake: unsupported operator ${op}`);
        }
      });
    }
    return eq(value, cond);
  });
}

// Aggregation-pipeline updates: $set / $unset stages with the arithmetic operators the app uses.
function evalExpr(doc, e) {
  if (typeof e === 'string' && e.startsWith('$')) return doc[e.slice(1)];
  if (!e || typeof e !== 'object' || e instanceof Date) return e;
  const [[op, args]] = Object.entries(e);
  if (op === '$literal') return args;
  const v = Array.isArray(args) ? args.map((a) => evalExpr(doc, a)) : evalExpr(doc, args);
  switch (op) {
    case '$add': return v.reduce((a, b) => (a ?? 0) + (b ?? 0), 0);
    case '$subtract': return (v[0] ?? 0) - (v[1] ?? 0);
    case '$min': return Math.min(...v);
    case '$max': return Math.max(...v);
    case '$ifNull': return v[0] ?? v[1];
    case '$round': return Math.round(v[0] * 10 ** (v[1] || 0)) / 10 ** (v[1] || 0);
    default: throw new Error(`fake: unsupported expression ${op}`);
  }
}

function applyPipeline(doc, stages) {
  for (const stage of stages) {
    if (stage.$set) {
      const input = clone(doc); // expressions in one stage all see the stage's input
      for (const [k, e] of Object.entries(stage.$set)) doc[k] = evalExpr(input, e);
    } else if (stage.$unset) {
      for (const k of [].concat(stage.$unset)) Reflect.deleteProperty(doc, k);
    } else throw new Error(`fake: unsupported pipeline stage ${Object.keys(stage)[0]}`);
  }
  return doc;
}

function applyUpdate(doc, update = {}, isInsert = false) {
  if (Array.isArray(update)) return applyPipeline(doc, update);
  const plain = Object.keys(update).every((k) => !k.startsWith('$'));
  if (plain) return Object.assign(doc, clone(update));
  for (const [k, v] of Object.entries(update.$set || {})) setPath(doc, k, clone(v));
  for (const [k, v] of Object.entries(update.$inc || {})) setPath(doc, k, (Number(get(doc, k)) || 0) + v);
  for (const k of Object.keys(update.$unset || {})) unsetPath(doc, k);
  for (const [k, v] of Object.entries(update.$push || {})) {
    const items = v && typeof v === 'object' && Array.isArray(v.$each) ? v.$each : [v];
    let next = [...(Array.isArray(get(doc, k)) ? get(doc, k) : []), ...items.map(clone)];
    if (v && typeof v === 'object' && Number.isInteger(v.$slice)) {
      next = v.$slice < 0 ? next.slice(v.$slice) : next.slice(0, v.$slice);
    }
    setPath(doc, k, next);
  }
  for (const [k, v] of Object.entries(update.$addToSet || {})) {
    const items = v && typeof v === 'object' && Array.isArray(v.$each) ? v.$each : [v];
    const current = Array.isArray(get(doc, k)) ? get(doc, k) : [];
    setPath(doc, k, [...current, ...items.filter((item) => !current.some((x) => eq(x, item))).map(clone)]);
  }
  for (const [k, v] of Object.entries(update.$min || {})) if (doc[k] == null || scalar(v) < scalar(doc[k])) doc[k] = clone(v);
  for (const [k, v] of Object.entries(update.$max || {})) if (doc[k] == null || scalar(v) > scalar(doc[k])) doc[k] = clone(v);
  if (isInsert) for (const [k, v] of Object.entries(update.$setOnInsert || {})) setPath(doc, k, clone(v));
  return doc;
}

function query(run, initialSort = null) {
  const state = { sort: initialSort, skip: 0, limit: null };
  const q = {
    select: () => q,
    populate: () => q,
    sort: (s) => ((state.sort = s), q),
    skip: (n) => ((state.skip = n), q),
    limit: (n) => ((state.limit = n), q),
    lean: () => run(state),
    then: (res, rej) => run(state).then(res, rej),
  };
  return q;
}

function groupRows(rows, spec) {
  const fieldOf = (e) => (typeof e === 'string' && e.startsWith('$') ? e.slice(1) : null);
  const keyOf = (doc) => {
    if (spec._id && typeof spec._id === 'object') {
      return Object.fromEntries(Object.entries(spec._id).map(([k, e]) => [k, get(doc, fieldOf(e))]));
    }
    return fieldOf(spec._id) ? get(doc, fieldOf(spec._id)) : spec._id ?? null;
  };
  const groups = new Map();
  for (const doc of rows) {
    const id = keyOf(doc);
    const mapKey = JSON.stringify(id, (_, v) => (v instanceof mongoose.Types.ObjectId ? String(v) : v));
    if (!groups.has(mapKey)) groups.set(mapKey, { _id: id, rows: [] });
    groups.get(mapKey).rows.push(doc);
  }
  return [...groups.values()].map(({ _id, rows: members }) => {
    const out = { _id };
    for (const [field, acc] of Object.entries(spec)) {
      if (field === '_id') continue;
      if (!acc.$sum) throw new Error(`fake: unsupported accumulator in ${field}`);
      out[field] = members.reduce((total, doc) => total + (Number(evalExpr(doc, acc.$sum)) || 0), 0);
    }
    return out;
  });
}

function createFakeModel(name, { unique = [], defaults = {}, aggregate: realAggregate = false } = {}) {
  const docs = [];
  // Injected faults: { method, error, after?, opIndex?, when?(args) }. Each fires once.
  const faults = [];
  const takeFault = (method, args, extra = {}) => {
    const index = faults.findIndex((f) => f.method === method
      && (f.opIndex === undefined || f.opIndex === extra.opIndex)
      && (!f.when || f.when(...args)));
    return index >= 0 ? faults.splice(index, 1)[0] : null;
  };
  const checkUnique = (doc, except = null) => {
    for (const idx of unique) {
      const keys = Array.isArray(idx) ? idx : idx.keys;
      const partial = Array.isArray(idx) ? null : idx.partial;
      if (keys.every((k) => get(doc, k) == null)) continue;
      if (partial && !matches(doc, partial)) continue;
      const clash = docs.find((d) => d !== except && (!partial || matches(d, partial)) && keys.every((k) => eq(get(d, k), get(doc, k))));
      if (clash) {
        const err = new Error(`E11000 duplicate key error collection: ${name} index: ${keys.join('_')}`);
        err.code = 11000;
        throw err;
      }
    }
  };
  const insert = (data) => {
    const now = new Date();
    const doc = { _id: new mongoose.Types.ObjectId(), ...clone(defaults), ...clone(data), createdAt: data.createdAt || now, updatedAt: now };
    checkUnique(doc);
    docs.push(doc);
    return doc;
  };

  const model = {
    modelName: name,
    docs,
    reset: () => docs.splice(0, docs.length),
    async create(data) {
      await tick();
      return clone(insert(data));
    },
    findOne: (filter) => query(async (state) => {
      await tick();
      let rows = docs.filter((x) => matches(x, filter));
      if (state.sort) {
        const [[k, dir]] = Object.entries(state.sort);
        rows = rows.slice().sort((a, b) => (scalar(get(a, k)) > scalar(get(b, k)) ? dir : scalar(get(a, k)) < scalar(get(b, k)) ? -dir : 0));
      }
      return rows[0] ? clone(rows[0]) : null;
    }),
    findById: (id) => model.findOne({ _id: id }),
    find: (filter = {}, _projection = null, options = {}) => query(async (state) => {
      await tick();
      let rows = docs.filter((x) => matches(x, filter));
      if (state.sort) {
        const [[k, dir]] = Object.entries(state.sort);
        rows = rows.slice().sort((a, b) => (scalar(get(a, k)) > scalar(get(b, k)) ? dir : scalar(get(a, k)) < scalar(get(b, k)) ? -dir : 0));
      }
      rows = rows.slice(state.skip, state.limit == null ? undefined : state.skip + state.limit);
      return rows.map(clone);
    }, options?.sort || null),
    async countDocuments(filter = {}) {
      await tick();
      return docs.filter((x) => matches(x, filter)).length;
    },
    findOneAndUpdate: (filter, update, opts = {}) => query(async () => {
      await tick();
      let d = docs.find((x) => matches(x, filter));
      if (!d) {
        if (!opts.upsert) return null;
        const base = Object.fromEntries(Object.entries(filter).filter(([, v]) => v === null || typeof v !== 'object' || v instanceof Date || v instanceof mongoose.Types.ObjectId));
        d = insert(applyUpdate({ ...base }, update, true));
        return clone(d);
      }
      const before = clone(d);
      const after = applyUpdate(clone(d), update);
      checkUnique(after, d);
      Object.assign(d, after, { updatedAt: new Date() });
      return clone(opts.new ? d : before);
    }),
    async updateOne(filter, update, opts = {}) {
      await tick();
      const fault = takeFault('updateOne', [filter, update]);
      if (fault && !fault.after) throw fault.error;
      const result = model._updateOneNow(filter, update, opts);
      if (fault) throw fault.error;
      return result;
    },
    _updateOneNow(filter, update, opts = {}) {
      const d = docs.find((x) => matches(x, filter));
      if (!d) {
        if (!opts.upsert) return { matchedCount: 0, modifiedCount: 0 };
        const base = Object.fromEntries(Object.entries(filter).filter(([, v]) => v === null || typeof v !== 'object' || v instanceof Date || v instanceof mongoose.Types.ObjectId));
        insert(applyUpdate({ ...base }, update, true));
        return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
      }
      const after = applyUpdate(clone(d), update);
      checkUnique(after, d);
      for (const key of Object.keys(d)) if (!Object.hasOwn(after, key)) Reflect.deleteProperty(d, key);
      Object.assign(d, after, { updatedAt: new Date() });
      return { matchedCount: 1, modifiedCount: 1 };
    },
    async exists(filter) {
      await tick();
      const d = docs.find((x) => matches(x, filter));
      return d ? { _id: d._id } : null;
    },
    findOneAndDelete: (filter) => query(async () => {
      await tick();
      const i = docs.findIndex((x) => matches(x, filter));
      if (i < 0) return null;
      const [d] = docs.splice(i, 1);
      return clone(d);
    }),
    async updateMany(filter, update) {
      await tick();
      const fault = takeFault('updateMany', [filter, update]);
      if (fault && !fault.after) throw fault.error;
      if (fault) {
        for (const d of docs.filter((x) => matches(x, filter))) Object.assign(d, applyUpdate(clone(d), update));
        throw fault.error;
      }
      const hits = docs.filter((x) => matches(x, filter));
      for (const d of hits) Object.assign(d, applyUpdate(clone(d), update), { updatedAt: new Date() });
      return { matchedCount: hits.length, modifiedCount: hits.length };
    },
    async deleteOne(filter) {
      await tick();
      const i = docs.findIndex((x) => matches(x, filter));
      if (i >= 0) docs.splice(i, 1);
      return { deletedCount: i >= 0 ? 1 : 0 };
    },
    async deleteMany(filter) {
      await tick();
      let n = 0;
      for (let i = docs.length - 1; i >= 0; i -= 1) {
        if (matches(docs[i], filter)) {
          docs.splice(i, 1);
          n += 1;
        }
      }
      return { deletedCount: n };
    },
    async insertMany(rows) {
      await tick();
      const fault = takeFault('insertMany', [rows]);
      if (fault && !fault.after) throw fault.error;
      const out = rows.map((row) => clone(insert(row)));
      if (fault) throw fault.error;
      return out;
    },
    async createIndexes() {},
    injectFault(fault) {
      faults.push(fault);
    },
    // Unordered bulk: every op is tried; failures are reported together like MongoBulkWriteError.
    async bulkWrite(ops) {
      await tick();
      const batchFault = takeFault('bulkWrite', [ops]);
      if (batchFault && !batchFault.after) throw batchFault.error;
      const writeErrors = [];
      ops.forEach((op, index) => {
        const opFault = takeFault('bulkOp', [op], { opIndex: index });
        if (opFault) {
          writeErrors.push({ index, code: opFault.error.code || 1, errmsg: opFault.error.message });
          return;
        }
        try {
          if (op.updateOne) model._updateOneNow(op.updateOne.filter, op.updateOne.update, { upsert: op.updateOne.upsert });
          else if (op.insertOne) insert(op.insertOne.document);
          else throw new Error(`fake: unsupported bulk op ${Object.keys(op)[0]}`);
        } catch (error) {
          writeErrors.push({ index, code: error.code || 1, errmsg: error.message });
        }
      });
      if (batchFault) throw batchFault.error;
      if (writeErrors.length) {
        const error = new Error(`fake bulk write error: ${writeErrors[0].errmsg}`);
        error.writeErrors = writeErrors;
        throw error;
      }
      return { ok: 1 };
    },
    async aggregate(pipeline = []) {
      await tick();
      if (!realAggregate) return [];
      const fault = takeFault('aggregate', [pipeline]);
      if (fault) throw fault.error;
      let rows = docs.slice();
      for (const stage of pipeline) {
        if (stage.$match) rows = rows.filter((x) => matches(x, stage.$match));
        else if (stage.$group) rows = groupRows(rows, stage.$group);
        else throw new Error(`fake: unsupported aggregate stage ${Object.keys(stage)[0]}`);
      }
      return rows.map(clone);
    },
  };
  return model;
}

module.exports = { createFakeModel, matches };
