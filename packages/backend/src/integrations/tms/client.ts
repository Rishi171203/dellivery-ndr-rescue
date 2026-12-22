import type { NdrEvent, Shipment } from "@dellivery/shared";

export interface NdrContext {
  shipment: Shipment;
  ndrEvent: NdrEvent;
  customerKey: string;
  tenantScopeId?: string;
}

export interface TmsPage<T> {
  items: T[];
  nextCursor?: string;
}

export interface NdrFeedClient {
  listNdrEvents(
    cursor?: string,
    signal?: AbortSignal
  ): Promise<TmsPage<NdrEvent>>;
}

export interface TmsClient {
  getNdrContext(awb: string, apiKey: string): Promise<NdrContext>;
}

export class TmsCredentialMismatchError extends Error {
  constructor() {
    super("Evaluator credential does not match the configured TMS tenant");
    this.name = "TmsCredentialMismatchError";
  }
}

export class TmsIntegrationNotConfiguredError extends Error {
  constructor() {
    super("TMS integration is not configured; no TMS request was made");
    this.name = "TmsIntegrationNotConfiguredError";
  }
}

export class UnconfiguredTmsClient implements TmsClient {
  async getNdrContext(): Promise<NdrContext> {
    throw new TmsIntegrationNotConfiguredError();
  }
}
