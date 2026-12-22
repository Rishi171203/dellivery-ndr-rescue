import { createHash } from "node:crypto";

export interface LogicalOperation {
  awb: string;
  action: string;
  target?: Record<string, string | number | boolean | null>;
}

export function createIdempotencyKey(operation: LogicalOperation): string {
  const target = Object.fromEntries(
    Object.entries(operation.target ?? {}).sort(([left], [right]) =>
      left.localeCompare(right)
    )
  );
  const value = JSON.stringify([operation.awb, operation.action, target]);
  return createHash("sha256").update(value).digest("hex");
}
