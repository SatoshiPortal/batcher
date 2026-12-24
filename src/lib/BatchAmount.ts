import { Batch } from "../entity/Batch";

const SATS_PER_BTC = 1e8;

export function satoshis(amount: number): number {
  return Math.round(amount * SATS_PER_BTC);
}

export function addAmounts(a: number, b: number): number {
  return (satoshis(a) + satoshis(b)) / SATS_PER_BTC;
}

export function batchTotal(batch: Batch): number {
  return batch.batchRequests.reduce(
    (sum, request) => sum + satoshis(request.amount),
    0
  );
}
