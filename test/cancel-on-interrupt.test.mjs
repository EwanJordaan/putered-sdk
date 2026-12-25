import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import { describe, test } from "node:test";
import { Putered, PuteredError } from "../dist/client/sdk.js";

const API_KEY = `pk_live_${"a".repeat(64)}`;

function createMockFetch({ signalDelayMs = 80 } = {}) {
  const signals = [];
  const jobs = new Map();

  const mockFetch = async (url, init = {}) => {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/^\/api\/compute\/v1/, "");
    const method = init.method ?? "GET";

    if (method === "POST" && path === "/environments") {
      return Response.json({
        id: "env_cancel_test",
        engine: "celld-ts",
        status: "active",
        settings: {},
      });
    }

    if (method === "POST" && (path === "/environments/env_cancel_test/exec" || path === "/environments/env_cancel_test/run")) {
      const jobId = randomUUID();
      jobs.set(jobId, { id: jobId, state: "running" });
      return Response.json(
        {
          jobId,
          state: "running",
          commandPath: `/v1/environments/env_cancel_test/commands/${jobId}`,
        },
        { status: 202 },
      );
    }

    const sigMatch = path.match(/^\/environments\/env_cancel_test\/commands\/([^/]+)\/signal$/);
    if (method === "POST" && sigMatch) {
      const jobId = sigMatch[1];
      const body = JSON.parse(init.body);
      await new Promise((r) => setTimeout(r, signalDelayMs));
      signals.push({ jobId, signal: body.signal, completedAt: Date.now() });
      const job = jobs.get(jobId);
      if (job) job.state = "failed";
      return Response.json({
        id: jobId,
        environmentId: "env_cancel_test",
        state: "failed",
        httpStatus: 499,
        result: { error: `Command cancelled (${body.signal}).`, code: "CANCELLED" },
        createdAt: Date.now(),
        cursor: 0,
        output: [],
      });
    }

    const getMatch = path.match(/^\/environments\/env_cancel_test\/commands\/([^/]+)$/);
    if (method === "GET" && getMatch) {
      const jobId = getMatch[1];
      const job = jobs.get(jobId);
      return Response.json({
        id: jobId,
        environmentId: "env_cancel_test",
        state: job?.state ?? "running",
        createdAt: Date.now(),
        cursor: 0,
        output: [],
      });
    }

    return Response.json({ error: `Unexpected ${method} ${path}`, code: "NOT_FOUND" }, { status: 404 });
  };

  return { mockFetch, signals, jobs };
}

describe("EWA-76: SDK awaited cancellation, foreground interrupt tracking, and detached preservation", () => {
  test("async: true exec awaits SIGTERM /signal completion before throwing CANCELLED", async () => {
    const { mockFetch, signals } = createMockFetch({ signalDelayMs: 80 });
    const client = new Putered({ apiKey: API_KEY, fetch: mockFetch, cancelOnInterrupt: false });
    const env = await client.create();

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 40);

    await assert.rejects(
      () => env.exec("sleep 10", { async: true, signal: controller.signal }),
      (err) => err instanceof PuteredError && err.code === "CANCELLED",
    );

    // Crucial: the /signal request MUST already have completed before CANCELLED was surfaced
    assert.equal(signals.length, 1);
    assert.equal(signals[0].signal, "SIGTERM");
  });

  test("streamed run({ stdout }) is cancelled and awaited via client.cancelActiveRuns() while detached runs survive", async () => {
    const { mockFetch, signals } = createMockFetch({ signalDelayMs: 80 });
    const client = new Putered({ apiKey: API_KEY, fetch: mockFetch, cancelOnInterrupt: false });
    const env = await client.create();

    // Start a detached run (must survive cancelActiveRuns)
    const detachedHandle = await env.run("sleep", ["30"], { detached: true });

    // Start a foreground streamed run
    const out = new PassThrough();
    const fgPromise = env.run("sleep", ["30"], { stdout: out });
    fgPromise.catch(() => {});

    // Give submission a moment to enter polling
    await new Promise((r) => setTimeout(r, 40));

    // Cancel all active foreground runs
    await client.cancelActiveRuns();

    await assert.rejects(
      () => fgPromise,
      (err) => err instanceof PuteredError && err.code === "CANCELLED",
    );

    // Only the foreground streamed run was signalled, NOT the detached run
    assert.equal(signals.length, 1);
    assert.equal(signals[0].signal, "SIGTERM");
    assert.notEqual(signals[0].jobId, detachedHandle.id);

    // Explicitly killing the detached handle still works
    await detachedHandle.kill("SIGTERM");
    assert.equal(signals.length, 2);
    assert.equal(signals[1].jobId, detachedHandle.id);
  });

  test("process SIGINT/SIGTERM hooks attach only while foreground runs are active and detach afterward", async () => {
    const { mockFetch } = createMockFetch({ signalDelayMs: 10 });
    const client = new Putered({ apiKey: API_KEY, fetch: mockFetch, cancelOnInterrupt: true });
    const env = await client.create();

    const beforeSigint = process.listenerCount("SIGINT");
    const controller = new AbortController();
    const p = env.exec("sleep 10", { async: true, signal: controller.signal });

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(process.listenerCount("SIGINT"), beforeSigint + 1);

    controller.abort();
    await assert.rejects(() => p, (err) => err instanceof PuteredError && err.code === "CANCELLED");

    assert.equal(process.listenerCount("SIGINT"), beforeSigint);
  });
});
