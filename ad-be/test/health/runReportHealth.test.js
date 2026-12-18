const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { createFakeRedis } = require("../helpers/fakeRedis");
const { runReportHealthMonitor } = require("../../monitoring/runReportHealth");

describe("Scheduled Report Health Monitor", () => {
  const now = new Date("2026-12-08T10:00:00.000Z");

  function createDb({ stuckReports = [], completedReports = [], failedReports = [], failedJobs = [] } = {}) {
    return {
      collection(name) {
        return {
          find(filter) {
            let rows = [];
            if (name === "reports") {
              const statuses = filter.status?.$in || [];
              if (statuses.includes("PENDING")) rows = stuckReports;
              else if (statuses.includes("COMPLETED")) rows = completedReports;
              else if (statuses.includes("VALIDATION_FAILED")) rows = failedReports;
            } else if (name === "cronjobhistories") {
              rows = failedJobs;
            }
            return { toArray: async () => rows };
          },
        };
      },
    };
  }

  test("healthy report status completes without sending an alert", async () => {
    let emailCalls = 0;
    const outcome = await runReportHealthMonitor({
      db: createDb({
        completedReports: [
          { reportTypeId: "VENDOR_SALES_DAY", status: "COMPLETED", updatedAt: now },
        ],
      }),
      emailSender: async () => { emailCalls++; },
      now,
    });

    assert.equal(outcome.status, "OK");
    assert.equal(outcome.exitCode, 0);
    assert.equal(outcome.alert.reason, "STATUS_OK");
    assert.equal(emailCalls, 0);
  });

  test("recent Vendor validation failures send a warning email", async () => {
    let email;
    const outcome = await runReportHealthMonitor({
      db: createDb({
        failedReports: [
          {
            reportTypeId: "VENDOR_SALES_DAY",
            profileId: 123,
            status: "VALIDATION_FAILED",
            failedAt: new Date(now.getTime() - 5 * 60 * 1000),
            errorMessage: "Invalid Vendor sales row",
          },
        ],
      }),
      emailSender: async (to, subject, html) => {
        email = { to, subject, html };
        return { delivered: true };
      },
      now,
    });

    assert.equal(outcome.status, "WARN");
    assert.equal(outcome.exitCode, 0);
    assert.equal(outcome.alert.sent, true);
    assert.match(email.subject, /\[AdvertiseIQ WARN\] REPORT_CHECKER/);
    assert.match(email.html, /VENDOR_SALES_DAY/);
    assert.match(email.html, /Invalid Vendor sales row/);
  });

  test("critical stuck reports alert once across scheduled executions", async () => {
    const redisClient = createFakeRedis();
    let emailCalls = 0;
    const params = {
      db: createDb({
        stuckReports: [
          {
            reportTypeId: "VENDOR_SALES_DAY_MFG",
            profileId: 123,
            status: "IN_PROGRESS",
            createdAt: new Date(now.getTime() - 3 * 60 * 60 * 1000),
          },
        ],
      }),
      redisClient,
      emailSender: async () => {
        emailCalls++;
        return { delivered: true };
      },
      now,
    };

    const first = await runReportHealthMonitor(params);
    const second = await runReportHealthMonitor(params);

    assert.equal(first.status, "CRITICAL");
    assert.equal(first.exitCode, 1);
    assert.equal(first.alert.sent, true);
    assert.equal(second.exitCode, 1);
    assert.equal(second.alert.reason, "DEDUPLICATED_BY_REDIS");
    assert.equal(emailCalls, 1);
  });

  test("email delivery failure returns a non-zero monitor result and allows retry", async () => {
    const redisClient = createFakeRedis();
    const params = {
      db: createDb({
        failedReports: [
          {
            reportTypeId: "VENDOR_SALES_DAY",
            status: "VALIDATION_FAILED",
            failedAt: new Date(now.getTime() - 5 * 60 * 1000),
          },
        ],
      }),
      redisClient,
      now,
    };

    const failed = await runReportHealthMonitor({
      ...params,
      emailSender: async () => ({ delivered: false, status: "Fail" }),
    });
    const retried = await runReportHealthMonitor({
      ...params,
      emailSender: async () => ({ delivered: true }),
    });

    assert.equal(failed.exitCode, 1);
    assert.equal(failed.alert.reason, "SEND_FAILED");
    assert.equal(retried.alert.sent, true);
  });
});
