import { batchTotal, satoshis } from "./BatchAmount";
import logger from "./Log2File";
import BatcherConfig from "../config/BatcherConfig";
import { Batcher } from "./Batcher";
import { Utils } from "./Utils";

class Scheduler {
  private _batcherConfig: BatcherConfig;
  private _startedAt = new Date().getTime();

  private running = false;
  private timeoutDue = false;

  constructor(batcherConfig: BatcherConfig) {
    this._batcherConfig = batcherConfig;
  }

  async configureScheduler(batcherConfig: BatcherConfig): Promise<void> {
    this._batcherConfig = batcherConfig;
    this._startedAt = new Date().getTime();
  }

  timeout(scheduler: Scheduler, batcher: Batcher): Promise<void> {
    logger.info("Scheduler.timeout");

    scheduler._startedAt = new Date().getTime();
    logger.debug(
      "Scheduler.timeout this._startedAt =",
      scheduler._startedAt
    );

    scheduler.timeoutDue = true;
    return scheduler.processBatches(batcher);
  }

  checkThreshold(scheduler: Scheduler, batcher: Batcher): Promise<void> {
    logger.info("Scheduler.checkThreshold");

    return scheduler.processBatches(batcher);
  }

  private async processBatches(batcher: Batcher): Promise<void> {
    if (this.running) return;
    this.running = true;
    const isTimeout = this.timeoutDue;
    this.timeoutDue = false;
    try {
      const config = this._batcherConfig;
      const batches = await batcher.getManagedBatches();
      const threshold = satoshis(config.BATCH_THRESHOLD_AMOUNT);
      for (const batch of batches) {
        if (!isTimeout) {
          logger.debug("Scheduler.checkThreshold, ongoing batch!");
          const total = batchTotal(batch);
          logger.debug("Scheduler.checkThreshold, total =", total / satoshis(1));
          if (total < threshold) continue;
          logger.debug("Scheduler.checkThreshold, total >= threshold!");
        }

        this._startedAt = Date.now();
        if (!isTimeout) {
          logger.debug("Scheduler.checkThreshold this._startedAt =", this._startedAt);
        }
        // Use the API so execution shares the lock with queue and dequeue.
        const response = await Utils.post(
          `${config.URL_SERVER}:${config.URL_PORT}/api`,
          {
            id: 0,
            method: "executeBatch",
            params: {
              batchId: batch.batchId,
              confTarget: config.BATCH_CONF_TARGET,
            },
          }
        );
        logger.debug(
          isTimeout ? "Scheduler.timeout, res=" : "Scheduler.checkThreshold, res=",
          JSON.stringify(response)
        );
        const { result, error } = response.data ?? {};
        if (error?.message === "Insufficient funds") continue;
        if (error || !result?.batch?.txid) break;
      }
    } catch (error) {
      logger.error("Scheduler.processBatches", error);
    } finally {
      this.running = false;
    }
    // A timeout during a threshold check must revisit skipped batches.
    if (this.timeoutDue) await this.processBatches(batcher);
  }

  getTimeLeft(): number {
    logger.info("Scheduler.getTimeLeft");

    const now = new Date().getTime();
    logger.debug("Scheduler.getTimeLeft now =", now);
    logger.debug("Scheduler.getTimeLeft this._startedAt =", this._startedAt);

    const delta = now - this._startedAt;
    logger.debug("Scheduler.getTimeLeft delta =", delta);
    logger.debug(
      "Scheduler.getTimeLeft this._batcherConfig.BATCH_TIMEOUT_MINUTES * 60000 =",
      this._batcherConfig.BATCH_TIMEOUT_MINUTES * 60000
    );

    return Math.round(
      (this._batcherConfig.BATCH_TIMEOUT_MINUTES * 60000 - delta) / 1000
    );
  }
}

export { Scheduler };
