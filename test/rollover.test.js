const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Batcher } = require("../src/lib/Batcher");
const { Utils } = require("../src/lib/Utils");

async function setup(t, max = 0.3) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "batcher-test-"));
  const cwd = process.cwd();
  process.chdir(dir);
  fs.mkdirSync("logs");
  const config = {
    BASE_DIR: dir,
    DATA_DIR: ".",
    DB_NAME: "test.db",
    DEFAULT_BATCHER_ID: 1,
    BATCH_MAX_AMOUNT: max,
    BATCH_THRESHOLD_AMOUNT: 0.29,
    BATCH_CONF_TARGET: 6,
    BATCH_TIMEOUT_MINUTES: 60,
    CHECK_THRESHOLD_MINUTES: 5,
  };
  const queues = new Map([["default", 1], ["custom", 2]]);
  const outputs = new Map();
  const attempts = [];
  let outputId = 0;
  const client = {
    async getBatchDetails({ batcherId }) {
      const pending = [...outputs.values()].filter(o => o.batcherId === batcherId);
      return { result: { nbOutputs: pending.length } };
    },
    async createBatcher(label) {
      if (!queues.has(label)) queues.set(label, queues.size + 1);
      return queues.get(label);
    },
    async addToBatch(request) {
      const batcherId = request.batcherId || queues.get(request.batcherLabel || "default");
      outputs.set(++outputId, { ...request, batcherId });
      return { result: { batcherId, outputId } };
    },
    async removeFromBatch(id) {
      const { batcherId } = outputs.get(id);
      outputs.delete(id);
      return { result: { batcherId } };
    },
    async batchSpend({ batcherId }) {
      attempts.push(batcherId);
      const message = this.failures?.[batcherId];
      if (message) return { error: { message } };
      for (const [id, output] of outputs) {
        if (output.batcherId === batcherId) outputs.delete(id);
      }
      return { result: { txid: "tx-" + attempts.length } };
    },
  };
  let app;
  async function restart() {
    if (app) await app._batcherDB._db.destroy();
    app = new Batcher(config);
    clearInterval(app._intervalThreshold);
    clearInterval(app._intervalTimeout);
    app._cyphernodeClient = client;
    await app._batcherDB.ready;
  }
  t.after(async () => {
    await app._batcherDB._db.destroy();
    process.chdir(cwd);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await restart();
  t.mock.method(Utils, "post", async (_, { params }) => ({
    data: await app.executeBatch(params),
  }));
  return {
    attempts,
    outputs,
    queues,
    config,
    client,
    restart,
    queue: async (amount, address = "a", options = {}) => {
      const response = await app.queueForNextBatch({
        address,
        amount,
        ...options,
      });
      assert.equal(response.error, undefined);
      return response.result;
    },
    dequeue: (id) => app.dequeueFromNextBatch(id),
    check: () => app._scheduler.checkThreshold(app._scheduler, app),
    timeout: () => app._scheduler.timeout(app._scheduler, app),
    get app() {
      return app;
    },
  };
}

test("merge only within the cap, then find the first batch with room after restart", async (t) => {
  const b = await setup(t);
  const first = await b.queue(0.2);
  const next = await b.queue(0.2, "a", { batcherLabel: "default" });
  assert.notEqual(next.batchId, first.batchId);
  await b.restart();
  assert.equal((await b.queue(0.1)).batchId, first.batchId);
  assert.equal((await b.queue(0.00000001)).batchId, next.batchId);
  assert.deepEqual([...b.outputs.values()].map(o => o.amount), [0.3, 0.20000001]);
});

test("reuse default and existing overflow labels without listing queues", async (t) => {
  const b = await setup(t);
  for (let i = 0; i < 2; i++) {
    assert.equal((await b.queue(0.3)).cnResult.batcherId, 1);
    assert.equal((await b.queue(0.3)).cnResult.batcherId, 3);
    await b.timeout();
  }
  assert.equal(b.queues.size, 3);
  assert.deepEqual(b.attempts, [1, 3, 1, 3]);
});

test("insufficient funds skips a large batch while smaller payments clear", async (t) => {
  const b = await setup(t);
  await b.queue(5);
  await b.queue(0.3);
  await b.queue(0.3);
  b.client.failures = { 1: "Insufficient funds" };
  await b.check();
  assert.deepEqual(b.attempts, [1, 3, 4]);
  assert.deepEqual([...b.outputs.values()].map(o => o.amount), [5]);
  b.client.failures = {};
  await b.timeout();
  assert.deepEqual(b.attempts, [1, 3, 4, 1]);
});

test("other errors stop the pass and leftover outputs prevent reuse until cleared", async (t) => {
  const b = await setup(t);
  await b.queue(0.3);
  await b.queue(0.3);
  b.client.failures = { 1: "Fee rejected" };
  await b.timeout();
  assert.deepEqual(b.attempts, [1]);
  await b.restart();
  assert.equal((await b.queue(0.3)).cnResult.batcherId, 4);
  b.outputs.delete(1); // manual reconciliation
  assert.equal((await b.queue(0.3)).cnResult.batcherId, 1);
  b.client.failures = {};
  await b.timeout();
  b.client.getBatchDetails = () => assert.fail("historical error checked again");
  assert.equal((await b.queue(0.1)).cnResult.batcherId, 1);
});

test("check each threshold independently and leave custom queues alone", async (t) => {
  const b = await setup(t);
  await b.queue(0.2);
  await b.queue(0.3);
  await b.queue(0.4, "a", { batcherId: 2 });
  await b.check();
  assert.deepEqual(b.attempts, [3]);
  b.config.BATCH_THRESHOLD_AMOUNT = 0.5;
  await b.queue(0.1);
  await b.check();
  assert.deepEqual(b.attempts, [3]);
  await b.timeout();
  assert.deepEqual(b.attempts, [3, 1]);
  assert.equal(b.outputs.size, 1);
});

test("disabled cap and failed allocation leave an existing oversized batch intact", async (t) => {
  const b = await setup(t, 0);
  const first = await b.queue(0.5);
  assert.equal((await b.queue(0.5)).batchId, first.batchId);
  b.config.BATCH_MAX_AMOUNT = 0.3;
  b.client.createBatcher = async () => undefined;
  assert.ok((await b.app.queueForNextBatch({ address: "a", amount: 0.2 })).error);
  assert.deepEqual([...b.outputs.values()].map(o => o.amount), [1]);
});

test("ignore empty batches and drain pending overflow after disabling the cap", async (t) => {
  const b = await setup(t);
  const first = await b.queue(0.2);
  await b.queue(0.2);
  await b.dequeue(first.batchRequestId);
  delete b.config.BATCH_MAX_AMOUNT;
  await Promise.all([b.check(), b.timeout()]);
  assert.deepEqual(b.attempts, [3]);
});

test("skip an unresolved overflow queue and reject direct writes to a managed ID", async (t) => {
  const b = await setup(t);
  await b.queue(0.3);
  await b.queue(0.3);
  b.client.failures = { 1: "Insufficient funds", 3: "Unknown spend outcome" };
  await b.timeout();
  const next = await b.queue(0.3);
  assert.equal(next.cnResult.batcherId, 4);
  const direct = await b.app.queueForNextBatch({
    address: "b", amount: 0.1, batcherId: 4,
  });
  assert.ok(direct.error);
  assert.equal(b.outputs.size, 3);
});

test("threshold attempts and rollover preserve the ETA until timeout", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const b = await setup(t);
  const first = await b.queue(0.3);
  b.client.failures = { 1: "Insufficient funds" };
  t.mock.timers.tick(30 * 60 * 1000);
  await b.check();
  const second = await b.queue(0.3);
  assert.notEqual(second.batchId, first.batchId);
  assert.equal(second.etaSeconds, 1800);

  t.mock.timers.tick(5 * 60 * 1000);
  await b.check();
  assert.deepEqual(b.attempts, [1, 1, 3]);
  assert.equal((await b.queue(0.1)).etaSeconds, 1500);

  t.mock.timers.tick(25 * 60 * 1000);
  await b.timeout();
  assert.equal((await b.queue(0.1)).etaSeconds, 3600);
});

test("a timeout during a spend revisits batches skipped earlier in the pass", async (t) => {
  const b = await setup(t);
  await b.queue(0.2);
  await b.queue(0.3);
  const spend = b.client.batchSpend.bind(b.client);
  b.client.batchSpend = async (request) => {
    if (request.batcherId === 3) await b.timeout();
    return spend(request);
  };
  await b.check();
  assert.deepEqual(b.attempts, [3, 1]);
});

test("dequeue restores exactly one satoshi of room in a merged batch", async (t) => {
  const b = await setup(t);
  const first = await b.queue(0.1);
  const oneSat = await b.queue(0.00000001);
  await b.queue(0.19999999);
  await b.dequeue(oneSat.batchRequestId);
  assert.deepEqual([...b.outputs.values()].map(o => o.amount), [0.29999999]);
  assert.equal((await b.queue(0.00000001)).batchId, first.batchId);
  assert.deepEqual([...b.outputs.values()].map(o => o.amount), [0.3]);
});
