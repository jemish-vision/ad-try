const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const mongoose = require("mongoose");

const controller = require("../../api-server/controllers/amsV2Status.controller");
const permission = require("../../api-server/models/profileBasedPermission.model");

const originalExists = permission.exists;
after(() => { permission.exists = originalExists; });

function response() {
    return { code: null, body: null, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
}
const CONFIG = new mongoose.Types.ObjectId().toString();

test("the status endpoint refuses bad input and users without access to the profile", async () => {
    let res = response();
    await controller.getAmsV2Status({ body: { configId: "x", profileId: 7 } }, res);
    assert.equal(res.code, 203);

    permission.exists = async () => null;
    res = response();
    await controller.getAmsV2Status({ body: { configId: CONFIG, profileId: 7 }, user: { _id: "u1" }, role: { roleName: "USER" } }, res);
    assert.equal(res.code, 203);
    assert.match(res.body.message, /permission/);
});

test("demo users get sample data without touching real records", async () => {
    const res = response();
    await controller.getAmsV2Status({ body: { configId: CONFIG, profileId: 99999901 }, isMockTestingUser: true }, res);
    assert.equal(res.code, 200);
    assert.equal(res.body.data.mode, "shadow");
    assert.deepEqual(res.body.data.sources.map((s) => s.adProduct), ["SP", "SB", "SD"]);
});

test("the route is read-only, behind login and the Settings view permission", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "../../api-server/routes/config.route.js"), "utf8");
    assert.match(source, /router\.post\("\/amsV2Status", verifyToken, validateRoutePermission\(SYSTEM_PAGES\.SETTINGS, PAGE_ACTIONS\.VIEW_ONLY\)/);
});
