/**
 * Sponsored Brands create as one recorded workflow: campaign -> ad group -> ad -> targeting -> negative keywords
 * -> negative targets.
 *
 * The server-side operation record (helpers/sbCreateOperation.store.js) is the only source of progress:
 *  - One record per request identity (account, profile, campaign name). Retries, duplicates and concurrent
 *    requests all land on it. Only the holder of its execution claim talks to Amazon; anyone else gets the
 *    current result (completed) or "in_progress".
 *  - Before every Amazon write the record gets `pendingWrite`. It is cleared only on a definite answer, so a
 *    timeout, a failed lookup or a crash leaves it in place. A pending write is reconciled by lookup (adopted
 *    only if exactly one resource matches the attempt and its confirmed parent); an empty or failed lookup holds
 *    it. It is sent again only when the caller confirms that exact pending write (resume.confirmPendingWrite).
 *  - Completed steps and confirmed targeting items are bound to the inputs that produced them. A retry that
 *    changes them is refused; rejected items may be corrected.
 *  - Every request is validated before the first Amazon write (helpers/sbCreateRequest.helper.js).
 *
 * `amazon` is injected: { createCampaign, createAdGroup, createAd, find, sendItems } (campaign.controller.js).
 */
const recovery = require("./sbCreationRecovery.helper");
const { validateSBCreateRequest } = require("./sbCreateRequest.helper");
const { operationKey } = require("./sbCreateOperation.store");
const bodies = require("./sbCreateBodies.helper");

const ENTITY_STEPS = Object.freeze(["campaign", "adGroup", "ad"]);
const STATUS = Object.freeze({ rejected: 203, pending: 202, in_progress: 202, conflict: 409, inputs_changed: 409, not_found: 409, lookup_failed: 502, store_unavailable: 503 });
const NEXT_ACTION = Object.freeze({
    rejected: "Fix the cause and send the same request again. Confirmed work is not repeated; only the failed step or the failed items are sent.",
    pending: "Send the same request again later; Amazon is checked before anything is sent. If Amazon still does not show it, check in Amazon and, only if it is missing, send the same request with resume.confirmPendingWrite set to pending.pendingWriteId.",
    in_progress: "Another attempt of this request is running. Send the same request again shortly to get its result.",
    conflict: "Resolve it in Amazon (or choose another campaign name). Nothing was created.",
    inputs_changed: "Completed work cannot be changed by sending the request again. Send the original values for completed steps and confirmed items, or use a new campaign name.",
    not_found: "A resource this request created no longer exists in Amazon. Use a new campaign name.",
    lookup_failed: "Nothing was sent. Send the same request again.",
    store_unavailable: "Progress could not be recorded, so nothing more was sent to Amazon. Send the same request again.",
});
const LOOKUP = Object.freeze({ campaign: "campaigns", adGroup: "adGroups", ad: "ads" });
const ID_KEY = Object.freeze({ campaign: "campaignId", adGroup: "adGroupId", ad: "adId" });
/** v4 `Creative.type` (CreativeType) expected for each format this endpoint creates. */
const AD_TYPE = Object.freeze({ manualCollection: "MANUAL_COLLECTION", storeSpotlight: "STORE_SPOTLIGHT", video: "VIDEO" });

/** `resume` accepts only { confirmPendingWrite: "<pending.pendingWriteId>" }. */
function parseResume(resume) {
    if (resume === undefined || resume === null) return { errors: [] };
    if (typeof resume !== "object" || Array.isArray(resume)) return { errors: [{ field: "resume", message: "resume must be an object." }] };
    const errors = Object.keys(resume).filter((k) => k !== "confirmPendingWrite")
        .map((k) => ({ field: `resume.${k}`, message: `resume.${k} is not accepted: progress is kept on the server. Send the same request again; use only resume.confirmPendingWrite.` }));
    if (resume.confirmPendingWrite !== undefined && (typeof resume.confirmPendingWrite !== "string" || !resume.confirmPendingWrite)) {
        errors.push({ field: "resume.confirmPendingWrite", message: "resume.confirmPendingWrite must be the pendingWriteId from the previous response." });
    }
    return { errors, confirm: errors.length ? undefined : resume.confirmPendingWrite };
}


/** Changes to work that is already confirmed, or to a write that may already have happened. */
function bindingProblems(op, hashes) {
    const problems = [];
    const completed = new Set(op.completedSteps || []);
    for (const step of ENTITY_STEPS) {
        if (completed.has(step) && op.inputs?.[step] && op.inputs[step] !== hashes[step]) problems.push({ step, message: `The ${step} was already created with different inputs.` });
    }
    const pw = op.pendingWrite;
    if (pw && ENTITY_STEPS.includes(pw.step) && pw.input && pw.input !== hashes[pw.step]) {
        problems.push({ step: pw.step, message: `The unconfirmed ${pw.step} write used different inputs; it may exist in Amazon.` });
    }
    for (const step of recovery.ITEM_STEPS) {
        const current = hashes.items[step] || {};
        const done = (op.items || []).filter((i) => i.step === step && i.status === "done");
        for (const d of done) {
            if (current[d.identity] !== d.input) problems.push({ step, item: d.label, message: `${step} item already created in Amazon was changed or removed.` });
        }
        if (completed.has(step)) {
            for (const identity of Object.keys(current)) {
                if (!done.some((d) => d.identity === identity)) problems.push({ step, message: `The ${step} step is complete; new items cannot be added by resending.` });
            }
        }
        if (pw && pw.step === step) {
            for (const p of pw.items || []) if (current[p.identity] !== p.input) problems.push({ step, item: p.label, message: `An unconfirmed ${step} item was changed or removed; it may exist in Amazon.` });
        }
    }
    return problems;
}

function replay(op, hashes, opKey) {
    const problems = bindingProblems(op, hashes);
    if (problems.length) {
        return { status: STATUS.inputs_changed, body: { isSuccess: false, operationId: opKey, outcome: "inputs_changed", failedStep: problems[0].step,
            message: "This request was already completed with different inputs.", details: { changes: problems },
            confirmed: { ...(op.ids || {}) }, completedSteps: op.completedSteps || [], nextAction: NEXT_ACTION.inputs_changed } };
    }
    return { status: 200, body: { ...op.lastResult, replayed: true } };
}

function inProgress(op, opKey) {
    return { status: STATUS.in_progress, body: { isSuccess: false, operationId: opKey, outcome: "in_progress",
        message: "Another attempt of this request is running. Nothing was sent by this one.",
        confirmed: { ...(op?.ids || {}) }, completedSteps: op?.completedSteps || [], nextAction: NEXT_ACTION.in_progress } };
}

async function runSBCreate({ body, configId, store, amazon, log = () => {} }) {
    const checked = validateSBCreateRequest(body);
    const resume = parseResume(body?.resume);
    const errors = [...(checked.errors || []), ...resume.errors];
    if (errors.length) return { status: 400, body: { isSuccess: false, message: errors.map((e) => e.message).join(" "), errors } };
    const { request, hashes } = checked;
    const opKey = operationKey({ configId, profileId: body.profileId, campaignName: request.campaign.name });

    let got;
    try {
        const existing = await store.get(opKey);
        if (existing?.status === "completed") return replay(existing, hashes, opKey);
        got = await store.acquire(opKey, { configId: String(configId ?? ""), profileId: String(body.profileId), campaignName: request.campaign.name });
    } catch (error) {
        log(`[createSBCampaigns] operation store unavailable before any write: ${error?.message || error}`);
        return { status: STATUS.store_unavailable, body: { isSuccess: false, operationId: opKey, outcome: "store_unavailable",
            message: "The operation record could not be read; nothing was sent to Amazon.", nextAction: NEXT_ACTION.store_unavailable } };
    }
    if (!got.claimed) return got.op?.status === "completed" ? replay(got.op, hashes, opKey) : inProgress(got.op, opKey);

    const run = createRun({ opKey, owner: got.owner, op: got.op, store, amazon, request, hashes, confirm: resume.confirm, log });
    try {
        return await run.execute();
    } catch (error) {
        if (error?.lostClaim) return inProgress(await store.get(opKey).catch(() => null), opKey);
        log(`[createSBCampaigns] ${opKey} stopped: ${error?.message || error}`);
        // Whatever was recorded stays recorded (including a pending write); the claim lapses on its own.
        return { status: STATUS.store_unavailable, body: { isSuccess: false, operationId: opKey, outcome: "store_unavailable",
            message: `Progress could not be recorded (${error?.message || error}). Nothing more was sent to Amazon; any write in flight is held as pending.`,
            nextAction: NEXT_ACTION.store_unavailable } };
    }
}

function createRun({ opKey, owner, op, store, amazon, request, hashes, confirm, log }) {
    const state = {
        ids: { ...(op.ids || {}) },
        completedSteps: new Set(op.completedSteps || []),
        inputs: { ...(op.inputs || {}) },
        items: [...(op.items || [])],
        pendingWrite: op.pendingWrite || null,
        reconciled: [],
    };
    const snapshot = () => ({ ids: state.ids, completedSteps: [...state.completedSteps], inputs: state.inputs, items: state.items, pendingWrite: state.pendingWrite });
    const persist = () => store.save(opKey, owner, snapshot());
    const complete = (step) => {
        state.completedSteps.add(step);
        if (ENTITY_STEPS.includes(step)) state.inputs[step] = hashes[step];
        return persist();
    };
    const pendingFor = (step) => (state.pendingWrite?.step === step ? state.pendingWrite : null);
    const confirmed = () => Object.fromEntries(Object.entries(state.ids).filter(([, v]) => v));

    async function fail(step, outcome, message, extra = {}) {
        const pw = state.pendingWrite;
        const body = {
            isSuccess: false, operationId: opKey, failedStep: step, outcome, message,
            ...(extra.errors?.length ? { errors: extra.errors } : {}),
            ...(extra.details ? { details: extra.details } : {}),
            confirmed: confirmed(), completedSteps: [...state.completedSteps],
            ...(pw ? { pending: { step: pw.step, pendingWriteId: pw.id, ...(pw.items?.length ? { items: pw.items.map((i) => i.label) } : {}) } } : {}),
            ...(state.reconciled.length ? { reconciled: [...state.reconciled] } : {}),
            nextAction: extra.nextAction || NEXT_ACTION[outcome],
        };
        log(`[createSBCampaigns] ${opKey} step ${step} ${outcome}: ${message} confirmed=${JSON.stringify(body.confirmed)}`);
        await store.release(opKey, owner, { ...snapshot(), status: pw ? "pending" : "failed", lastResult: body });
        return { status: STATUS[outcome], body };
    }

    async function lookup(step, query) {
        try {
            return { ok: true, list: await amazon.find(LOOKUP[step], query) };
        } catch (error) {
            return { ok: false, message: recovery.classifyError(error).message };
        }
    }
    const byName = (step) => (step === "campaign" ? { name: request.campaign.name }
        : step === "adGroup" ? { name: request.adGroupName, campaignId: state.ids.campaignId }
            : { name: request.ad.name, adGroupId: state.ids.adGroupId });
    const byId = (step) => (step === "campaign" ? { id: state.ids.campaignId }
        : step === "adGroup" ? { id: state.ids.adGroupId, campaignId: state.ids.campaignId }
            : { id: state.ids.adId, adGroupId: state.ids.adGroupId });

    /** The body this request sends for an entity step (the same builder the controller sends), without `state`. */
    function sentBody(step) {
        if (step === "campaign") {
            const { state: _s, ...body } = bodies.buildCampaignBody(request.campaign);
            return body;
        }
        if (step === "adGroup") {
            const { state: _s, ...body } = bodies.buildAdGroupBody({ campaignId: state.ids.campaignId, name: request.adGroupName });
            return body;
        }
        const { creative: c, landingPage, adGroupId, name } = bodies.buildAdBody({ format: request.format, adGroupId: state.ids.adGroupId,
            creative: request.body.creative, landingPageType: request.ad.landingPageType, storePageUrl: request.ad.storePageUrl }).ad;
        // Manual Collection sends its landing page inside the creative; the v4 `Ad` returns it at the ad level.
        const { landingPage: creativeLanding, ...creative } = c;
        return { adGroupId, campaignId: state.ids.campaignId, name, creative: { ...creative, type: AD_TYPE[request.format] },
            landingPage: landingPage || creativeLanding };
    }

    /**
     * Is a resource Amazon returned the one this request's create makes, under its confirmed parent? Positive evidence
     * only: a valid Amazon ID, and every field of the sent body present and equal (logo and crop included when sent).
     * "match", "mismatch" (a field differs) or "unknown" (the lookup left out something needed to tell).
     */
    function evidence(step, x) {
        if (!x || typeof x !== "object") return { result: "unknown", missing: ["resource"] };
        const missing = [];
        if (!recovery.isId(x[ID_KEY[step]])) missing.push(ID_KEY[step]); // 0, "0", unsafe numbers and non-digits are not IDs
        const actual = step === "ad" ? { ...x, landingPage: x.landingPage || bodies.field(x.creative, "landingPage") } : x;
        const cmp = bodies.compareSent(sentBody(step), actual);
        if (cmp.differs.length) return { result: "mismatch", differs: cmp.differs };
        missing.push(...cmp.missing);
        return missing.length ? { result: "unknown", missing } : { result: "match" };
    }

    /** One decision for every adoption, fresh or after an unconfirmed write. */
    function adoption(step, list) {
        if (!list.length) return { action: "none" };
        const candidates = list.map((x) => String(x?.[ID_KEY[step]]));
        if (list.length > 1) return { action: "conflict", candidates, reason: `Amazon has ${list.length} ${step}s with this name` };
        const e = evidence(step, list[0]);
        if (e.result === "match") return { action: "adopt", id: recovery.idString(list[0][ID_KEY[step]]) };
        if (e.result === "unknown") return { action: "hold", candidates, missing: e.missing };
        return { action: "conflict", candidates, differs: e.differs, reason: `Amazon's ${step} with this name differs in ${e.differs.join(", ")}` };
    }

    /** A step completed earlier: it must still exist, under its confirmed parent. */
    async function verify(step) {
        const found = await lookup(step, byId(step));
        if (!found.ok) return fail(step, "lookup_failed", `Could not check the ${step} created earlier: ${found.message}`);
        const id = state.ids[ID_KEY[step]];
        const parentOk = (x) => (step === "campaign" ? true : step === "adGroup" ? recovery.sameId(x.campaignId, state.ids.campaignId) : recovery.sameId(x.adGroupId, state.ids.adGroupId));
        if (!found.list.some((x) => recovery.sameId(x[ID_KEY[step]], id) && parentOk(x))) {
            return fail(step, "not_found", `The ${step} ${id} created by this request was not found in Amazon (or is archived).`);
        }
        return null;
    }

    /** A write that may have happened: adopt the match, hold, or (only after confirmation) allow it again. */
    async function reconcile(step) {
        const pw = state.pendingWrite;
        const found = await lookup(step, byName(step));
        if (!found.ok) return { response: await fail(step, "pending", `The last ${step} write is unconfirmed and the lookup failed (${found.message}). Nothing was sent again.`) };
        const d = adoption(step, found.list);
        if (d.action === "adopt") {
            // One save: the adopted ID, the completed step with its input hash, and the cleared pending write.
            // A restart can never see the pending write gone without the step completed.
            state.ids[ID_KEY[step]] = d.id;
            state.pendingWrite = null;
            state.reconciled.push(step);
            await complete(step);
            return { adopted: true };
        }
        if (d.action === "hold") {
            return { response: await fail(step, "pending", `The last ${step} write is unconfirmed. Amazon has one ${step} with this name, but the lookup did not return ${d.missing.join(", ")}, so it cannot be confirmed as this request's. Nothing was sent again.`,
                { details: { candidates: d.candidates, missingEvidence: d.missing } }) };
        }
        if (d.action === "conflict") {
            return { response: await fail(step, "conflict", `The last ${step} write is unconfirmed. ${d.reason}; it is not adopted. Nothing was sent again.`,
                { details: { candidates: d.candidates, ...(d.differs ? { differs: d.differs } : {}) } }) };
        }
        if (confirm && confirm === pw.id) {
            // Not saved here: the next save is write()'s, which replaces this pending write with the new attempt.
            // A restart before it still finds this pending write, and the confirmation is not used up.
            return { proceed: true };
        }
        return { response: await fail(step, "pending", `The last ${step} write is unconfirmed and Amazon does not show it yet. Nothing was sent again.`) };
    }

    /** Record the pending write, send it, and record the answer. */
    async function write(step, call) {
        state.pendingWrite = { id: store.newId(), step, input: hashes[step], at: new Date().toISOString() };
        await persist(); // nothing is sent unless this is recorded
        let result;
        try {
            result = await call();
        } catch (error) {
            const c = recovery.classifyError(error);
            if (c.outcome === "rejected") {
                state.pendingWrite = null;
                return { response: await fail(step, "rejected", c.message) };
            }
            return { response: await fail(step, "pending", `${c.message} It will be looked up in Amazon before anything is sent again.`) };
        }
        if (!result?.ok) {
            if (result?.outcome === "rejected") {
                state.pendingWrite = null;
                return { response: await fail(step, "rejected", result.message, { errors: result.errors }) };
            }
            return { response: await fail(step, "pending", result?.message || `Amazon did not confirm the ${step}.`) };
        }
        if (!recovery.isId(result.id)) {
            return { response: await fail(step, "pending", `Amazon reported the ${step} as created but its ID (${JSON.stringify(result.id)}) is not a valid Amazon ID. It will be looked up before anything is sent again.`) };
        }
        state.ids[ID_KEY[step]] = recovery.idString(result.id);
        state.pendingWrite = null;
        return { id: result.id };
    }

    const create = {
        campaign: () => amazon.createCampaign(request.campaign),
        adGroup: () => amazon.createAdGroup({ campaignId: state.ids.campaignId, name: request.adGroupName }),
        ad: () => amazon.createAd({ format: request.format, campaignId: state.ids.campaignId, adGroupId: state.ids.adGroupId, body: request.body }),
    };

    async function entityStep(step) {
        if (state.completedSteps.has(step)) return verify(step);
        if (state.ids[ID_KEY[step]] && !pendingFor(step)) {
            // A confirmed ID whose step was not marked complete (a record written before transitions were atomic):
            // the resource exists, so it is checked and completed, never created again.
            const missing = await verify(step);
            if (missing) return missing;
            await complete(step);
            return null;
        }
        if (pendingFor(step)) {
            const r = await reconcile(step);
            if (r.response) return r.response;
            if (r.adopted) return null;
        } else {
            const found = await lookup(step, byName(step));
            if (!found.ok) return fail(step, "lookup_failed", `Could not check Amazon before creating the ${step}: ${found.message}`);
            if (found.list.length) {
                // A campaign of this name that this record did not create is someone else's: never adopt it.
                if (step === "campaign") {
                    return fail(step, "conflict", `A Sponsored Brands campaign named "${request.campaign.name}" already exists (campaignId ${found.list.map((x) => x.campaignId).join(", ")}). Nothing was created.`,
                        { details: { candidates: found.list.map((x) => String(x.campaignId)) } });
                }
                const d = adoption(step, found.list); // the same check as recovery
                if (d.action === "hold") {
                    return fail(step, "pending", `Amazon has a ${step} named "${byName(step).name}" here, but the lookup did not return ${d.missing.join(", ")}, so it cannot be confirmed as this request's. Nothing was created.`,
                        { details: { candidates: d.candidates, missingEvidence: d.missing },
                            nextAction: `Check the ${step} in Amazon. Send the same request again once the lookup shows it in full, or remove the name clash.` });
                }
                if (d.action === "conflict") {
                    return fail(step, "conflict", `${d.reason}. Nothing was created.`, { details: { candidates: d.candidates, ...(d.differs ? { differs: d.differs } : {}) } });
                }
                state.ids[ID_KEY[step]] = d.id;
                state.reconciled.push(step);
                await complete(step);
                return null;
            }
        }
        const w = await write(step, create[step]);
        if (w.response) return w.response;
        await complete(step);
        return null;
    }

    async function itemStep(plan) {
        const { step, kind, items } = plan;
        if (state.completedSteps.has(step)) return null;
        const describe = (item, extra) => ({ index: item.index, ...item.label, ...extra });
        const pw = pendingFor(step);
        if (pw && !(confirm && confirm === pw.id)) {
            return fail(step, "pending", `${pw.items.length} ${step} item(s) from the last attempt are unconfirmed. Nothing was sent again.`,
                { details: { items: { unconfirmed: pw.items.map((i) => i.label) } } });
        }
        // A confirmed pending write is not cleared on its own: the first batch's save replaces it. Its items go
        // first, so they are all in that batch (a pending write never holds more than one batch).
        const record = (item, status, extra) => {
            state.items = state.items.filter((x) => !(x.step === step && x.identity === item.identity))
                .concat({ step, identity: item.identity, input: hashes.items[step][item.identity], label: describe(item), status, ...extra });
        };
        const done = () => new Set(state.items.filter((i) => i.step === step && i.status === "done").map((i) => i.identity));
        const report = { succeeded: [], failed: [], unconfirmed: [], notSent: [], alreadyCreated: items.filter((i) => done().has(i.identity)).map((i) => describe(i)) };
        const wasPending = new Set((pw?.items || []).map((i) => i.identity));
        const toSend = items.filter((i) => !done().has(i.identity))
            .sort((a, b) => Number(wasPending.has(b.identity)) - Number(wasPending.has(a.identity)) || a.index - b.index);
        if (pw && !toSend.some((i) => wasPending.has(i.identity))) { state.pendingWrite = null; await persist(); }
        const ids = { campaignId: state.ids.campaignId, adGroupId: state.ids.adGroupId };
        for (let start = 0; start < toSend.length; start += recovery.ITEM_BATCH) {
            const batch = toSend.slice(start, start + recovery.ITEM_BATCH);
            const rest = toSend.slice(start + batch.length);
            state.pendingWrite = { id: store.newId(), step, at: new Date().toISOString(),
                items: batch.map((i) => ({ identity: i.identity, input: hashes.items[step][i.identity], label: describe(i) })) };
            await persist();
            let results;
            try {
                results = await amazon.sendItems(kind, batch.map((i) => i.build(ids)));
            } catch (error) {
                const c = recovery.classifyError(error);
                if (c.outcome === "rejected") {
                    state.pendingWrite = null;
                    for (const item of batch) { record(item, "failed", { message: c.message }); report.failed.push(describe(item, { message: c.message })); }
                } else {
                    for (const item of batch) report.unconfirmed.push(describe(item, { message: c.message }));
                }
                report.notSent.push(...rest.map((i) => describe(i)));
                await persist();
                break;
            }
            const unconfirmed = new Set();
            results.forEach((r, n) => {
                const item = batch[n];
                if (r.status === "succeeded") { record(item, "done", { id: r.id }); report.succeeded.push(describe(item, { id: r.id })); }
                else if (r.status === "failed") { record(item, "failed", { code: r.code, message: r.message }); report.failed.push(describe(item, { code: r.code, message: r.message })); }
                else { unconfirmed.add(item.identity); report.unconfirmed.push(describe(item, { message: r.message })); }
            });
            state.pendingWrite = unconfirmed.size ? { ...state.pendingWrite, items: state.pendingWrite.items.filter((i) => unconfirmed.has(i.identity)) } : null;
            await persist();
            if (unconfirmed.size) { report.notSent.push(...rest.map((i) => describe(i))); break; }
        }
        if (items.every((i) => done().has(i.identity))) { await complete(step); return null; }
        const outcome = report.unconfirmed.length ? "pending" : "rejected";
        const summary = [
            `${report.succeeded.length + report.alreadyCreated.length} of ${items.length} ${step} item(s) created`,
            report.failed.length ? `${report.failed.length} rejected (${[...new Set(report.failed.map((f) => f.message))].join("; ")})` : "",
            report.unconfirmed.length ? `${report.unconfirmed.length} unconfirmed` : "",
            report.notSent.length ? `${report.notSent.length} not sent` : "",
        ].filter(Boolean).join(", ");
        return fail(step, outcome, `${summary}.`, { details: { items: report } });
    }

    async function execute() {
        const problems = bindingProblems({ ...op, completedSteps: [...state.completedSteps] }, hashes);
        if (problems.length) {
            return fail(problems[0].step, "inputs_changed", "The request differs from work this operation already did in Amazon. Nothing was sent.", { details: { changes: problems } });
        }
        for (const step of ENTITY_STEPS) {
            const response = await entityStep(step);
            if (response) return response;
        }
        for (const plan of request.plans) {
            const response = await itemStep(plan);
            if (response) return response;
        }
        const body = {
            isSuccess: true, message: "SB Campaign created successfully.", operationId: opKey,
            campaignId: state.ids.campaignId, adGroupId: state.ids.adGroupId, adId: state.ids.adId,
            completedSteps: [...state.completedSteps], ...(state.reconciled.length ? { reconciled: [...state.reconciled] } : {}),
        };
        await store.release(opKey, owner, { ...snapshot(), status: "completed", lastResult: body });
        return { status: 200, body };
    }

    return { execute };
}

module.exports = { runSBCreate, parseResume, bindingProblems, STATUS, NEXT_ACTION };
