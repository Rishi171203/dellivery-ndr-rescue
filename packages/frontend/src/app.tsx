import { useEffect, useMemo, useState } from "react";
import type {
  BrandConfiguration,
  OpsConversation,
  OpsMetrics,
  OutreachJob,
  OpsShipment,
  ShipmentTimelineEvent
} from "@dellivery/shared";
import { BrandConfigurationSchema } from "@dellivery/shared";
import { ApiError, apiRequest, queryString } from "./api.js";
import {
  canManuallyRetry,
  collectionViewState,
  maskReference,
  safeJobErrorSummary
} from "./control-center.js";

type View = "operations" | "conversations" | "brands" | "automation" | "customer";

interface ApiStatus {
  service: "available";
  storage: "ephemeral" | "postgres";
  tms: "simulator" | "real" | "unconfigured" | "configured";
  simulatorShipments: number;
  opsAuthRequired: boolean;
  operatorId: string;
  outreachWorkerEnabled: boolean;
}

interface ShipmentListResponse {
  shipments: OpsShipment[];
  total: number;
}

interface ConversationResponse {
  conversation: OpsConversation;
}

interface TimelineResponse {
  events: ShipmentTimelineEvent[];
}

interface ConversationSummary {
  id: string;
  awb: string;
  brand: string;
  state: OpsConversation["state"];
  language: OpsConversation["language"];
  failureReason: OpsConversation["failureReason"];
  messageCount: number;
  updatedAt: string;
}

const REASONS = [
  "CUSTOMER_NOT_REACHABLE",
  "ADDRESS_ISSUE",
  "FUTURE_DELIVERY_REQUESTED",
  "CUSTOMER_REFUSED",
  "COD_NOT_READY",
  "UNKNOWN"
] as const;

const STATUSES = [
  "ndr_open",
  "active",
  "awaiting_customer",
  "human_takeover",
  "resolved",
  "opted_out",
  "closed",
  "reattempt_scheduled",
  "address_updated",
  "prepaid",
  "rto"
] as const;

const LANGUAGE_OPTIONS = ["en", "hi", "hinglish", "ta", "unknown"] as const;

function reasonLabel(value: string): string {
  return value
    .toLowerCase()
    .replaceAll("_", " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function statusLabel(value: string): string {
  return value.replaceAll("_", " ");
}

function timeLabel(value: string): string {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime())
    ? value
    : new Intl.DateTimeFormat("en-IN", {
        dateStyle: "medium",
        timeStyle: "short"
      }).format(parsed);
}

function outreachTargetLabel(job: OutreachJob): string {
  if (!job.targetBy) return "Not measurable";
  if (job.sentAt) {
    return Date.parse(job.sentAt) <= Date.parse(job.targetBy)
      ? "Met"
      : "Missed";
  }
  return Date.parse(job.targetBy) < Date.now()
    ? "Elapsed before send"
    : `Due ${timeLabel(job.targetBy)}`;
}

function messageText(error: unknown): string {
  return error instanceof ApiError ? error.message : "The request could not be completed.";
}

export function App() {
  const [view, setView] = useState<View>("operations");
  const [status, setStatus] = useState<ApiStatus | null>(null);
  const [metrics, setMetrics] = useState<OpsMetrics | null>(null);
  const [shipments, setShipments] = useState<OpsShipment[]>([]);
  const [outreachJobs, setOutreachJobs] = useState<OutreachJob[]>([]);
  const [conversationSummaries, setConversationSummaries] =
    useState<ConversationSummary[]>([]);
  const [brandConfigurations, setBrandConfigurations] = useState<BrandConfiguration[]>([]);
  const [selectedBrand, setSelectedBrand] = useState("");
  const [brandDraft, setBrandDraft] = useState<BrandConfiguration | null>(null);
  const [newBrandName, setNewBrandName] = useState("");
  const [brandLoading, setBrandLoading] = useState(false);
  const [brandSaving, setBrandSaving] = useState(false);
  const [brandError, setBrandError] = useState("");
  const [brandSuccess, setBrandSuccess] = useState("");
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const [filterStatus, setFilterStatus] = useState("");
  const [filterReason, setFilterReason] = useState("");
  const [filterLanguage, setFilterLanguage] = useState("");
  const [selectedAwb, setSelectedAwb] = useState("");
  const [selectedConversation, setSelectedConversation] =
    useState<OpsConversation | null>(null);
  const [timeline, setTimeline] = useState<ShipmentTimelineEvent[]>([]);
  const [operatorMessage, setOperatorMessage] = useState("");
  const [customerAwb, setCustomerAwb] = useState("");
  const [demoState, setDemoState] = useState<"loading" | "ready" | "error">("loading");
  const [demoRetry, setDemoRetry] = useState(0);
  const [demoShipments, setDemoShipments] = useState<Array<{ awb: string; reason: string }>>([]);
  const [customerMessage, setCustomerMessage] = useState("");
  const [customerConversation, setCustomerConversation] =
    useState<OpsConversation | null>(null);
  const [tokenDraft, setTokenDraft] = useState("");
  const [operatorToken, setOperatorToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState("");
  const [dashboardErrors, setDashboardErrors] = useState<Record<string, string>>({});
  const [authNeeded, setAuthNeeded] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);

  const selectedShipment = useMemo(
    () => shipments.find((shipment) => shipment.awb === selectedAwb),
    [shipments, selectedAwb]
  );
  const pageCount = Math.max(1, Math.ceil(total / 50));
  const automationState = collectionViewState(loading, failure, outreachJobs);
  const conversationsState = collectionViewState(
    loading,
    failure,
    conversationSummaries
  );
  const brandListState = collectionViewState(
    brandLoading && !brandConfigurations.length,
    brandConfigurations.length ? "" : brandError,
    brandConfigurations
  );

  useEffect(() => {
    let active = true;
    apiRequest<ApiStatus>("/api/ops/status")
      .then((value) => {
        if (!active) return;
        setStatus(value);
        setAuthNeeded(value.opsAuthRequired && !operatorToken);
      })
      .catch((error: unknown) => {
        if (active) setFailure(messageText(error));
      });
    return () => {
      active = false;
    };
  }, [operatorToken]);

  useEffect(() => {
    if (
      (view !== "operations" && view !== "automation" && view !== "conversations") ||
      authNeeded
    ) return;
    let active = true;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setLoading(true);
      setFailure("");
      if (view === "conversations") {
        apiRequest<{ conversations: ConversationSummary[] }>(
          "/api/ops/conversations?limit=100",
          {},
          operatorToken
        )
          .then(({ conversations }) => {
            if (active) setConversationSummaries(conversations);
          })
          .catch((error: unknown) => {
            if (!active) return;
            setFailure(messageText(error));
            if (error instanceof ApiError && error.status === 401) setAuthNeeded(true);
          })
          .finally(() => {
            if (active) setLoading(false);
          });
        return;
      }
      if (view === "automation") {
        apiRequest<{ jobs: OutreachJob[] }>(
          "/api/ops/outreach/jobs?limit=100",
          {},
          operatorToken
        )
          .then(({ jobs }) => {
            if (active) setOutreachJobs(jobs);
          })
          .catch((error: unknown) => {
            if (!active) return;
            setFailure(messageText(error));
            if (error instanceof ApiError && error.status === 401) setAuthNeeded(true);
          })
          .finally(() => {
            if (active) setLoading(false);
          });
        return;
      }
      const filters = queryString({
        search,
        status: filterStatus,
        reason: filterReason,
        language: filterLanguage,
        page,
        page_size: 50
      });
      setDashboardErrors({});
      async function loadSection<T>(name: string, path: string, accept: (data: T) => void) {
        for (let attempt = 0; attempt < 5 && active; attempt += 1) {
          try {
            const data = await apiRequest<T>(path, { signal: controller.signal }, operatorToken);
            if (active) accept(data);
            return;
          } catch (error) {
            if (!active) return;
            if (error instanceof ApiError && error.status === 503 && attempt < 4) {
              const delay = Math.min(30_000, Math.max(1000, error.retryAfterMs ?? 2000 * 2 ** attempt));
              await new Promise<void>(resolve => {
                const timer = window.setTimeout(done, delay);
                function done() { window.clearTimeout(timer); controller.signal.removeEventListener("abort", done); resolve(); }
                controller.signal.addEventListener("abort", done, { once: true });
              });
              continue;
            }
            if (error instanceof ApiError && error.status === 401) setAuthNeeded(true);
            setDashboardErrors(current => ({ ...current, [name]: messageText(error) }));
            return;
          }
        }
      }
      void Promise.all([
        loadSection<{ metrics: OpsMetrics }>("Metrics", "/api/ops/metrics", data => setMetrics(data.metrics)),
        loadSection<ShipmentListResponse>("Shipments", `/api/ops/shipments${filters}`, data => {
          setShipments(data.shipments);
          setTotal(data.total);
          if (!data.shipments.some(item => item.awb === selectedAwb)) setSelectedAwb(data.shipments[0]?.awb ?? "");
        }),
        loadSection<{ jobs: OutreachJob[] }>("Jobs", "/api/ops/outreach/jobs?limit=100", data => setOutreachJobs(data.jobs))
      ]).finally(() => { if (active) setLoading(false); });
    }, 140);
    return () => {
      active = false;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [
    view,
    authNeeded,
    operatorToken,
    search,
    filterStatus,
    filterReason,
    filterLanguage,
    page,
    refreshKey
  ]);

  useEffect(() => {
    if (view !== "brands" || authNeeded) return;
    let active = true;
    setBrandLoading(true);
    setBrandError("");
    apiRequest<{ configurations: BrandConfiguration[] }>(
      "/api/ops/brands",
      {},
      operatorToken
    )
      .then(({ configurations }) => {
        if (!active) return;
        setBrandConfigurations(configurations);
        setSelectedBrand((current) =>
          configurations.some((item) => item.brand === current)
            ? current
            : configurations[0]?.brand ?? ""
        );
      })
      .catch((error: unknown) => {
        if (!active) return;
        setBrandError(messageText(error));
        if (error instanceof ApiError && error.status === 401) setAuthNeeded(true);
      })
      .finally(() => {
        if (active) setBrandLoading(false);
      });
    return () => {
      active = false;
    };
  }, [view, authNeeded, operatorToken, refreshKey]);

  useEffect(() => {
    if (view !== "brands" || authNeeded || !selectedBrand) {
      setBrandDraft(null);
      return;
    }
    let active = true;
    setBrandDraft(null);
    setBrandLoading(true);
    setBrandError("");
    apiRequest<{ configuration: BrandConfiguration }>(
      `/api/ops/brands/${encodeURIComponent(selectedBrand)}/config`,
      {},
      operatorToken
    )
      .then(({ configuration }) => {
        if (active) setBrandDraft(configuration);
      })
      .catch((error: unknown) => {
        if (!active) return;
        setBrandError(messageText(error));
        if (error instanceof ApiError && error.status === 401) setAuthNeeded(true);
      })
      .finally(() => {
        if (active) setBrandLoading(false);
      });
    return () => {
      active = false;
    };
  }, [view, authNeeded, operatorToken, selectedBrand, refreshKey]);

  useEffect(() => {
    if (!selectedShipment?.conversationId || view !== "operations" || authNeeded) {
      setSelectedConversation(null);
      setTimeline([]);
      return;
    }
    let active = true;
    Promise.all([
      apiRequest<ConversationResponse>(
        `/api/ops/conversations/${selectedShipment.conversationId}`,
        {},
        operatorToken
      ),
      apiRequest<TimelineResponse>(
        `/api/ops/shipments/${encodeURIComponent(selectedShipment.awb)}/timeline`,
        {},
        operatorToken
      )
    ])
      .then(([conversationResult, timelineResult]) => {
        if (!active) return;
        setSelectedConversation(conversationResult.conversation);
        setTimeline(timelineResult.events);
      })
      .catch((error: unknown) => {
        if (active) setFailure(messageText(error));
      });
    return () => {
      active = false;
    };
  }, [selectedShipment, operatorToken, view, authNeeded, refreshKey]);

  useEffect(() => {
    if (view !== "customer" || !customerConversation) return;
    const timer = window.setInterval(() => {
      void loadCustomerConversation(customerConversation.id).catch((error: unknown) =>
        setFailure(messageText(error))
      );
    }, 3_000);
    return () => window.clearInterval(timer);
  }, [view, customerConversation?.id, customerConversation?.updatedAt]);

  async function startRescueConversation(awb: string): Promise<void> {
    if (busy) return;
    setBusy(true);
    setFailure("");
    try {
      const result = await apiRequest<{ conversation_id: string }>(
        `/api/ops/shipments/${encodeURIComponent(awb)}/conversation`,
        { method: "POST", body: "{}" },
        operatorToken
      );
      const detail = await apiRequest<ConversationResponse>(
        `/api/ops/conversations/${result.conversation_id}`, {}, operatorToken
      );
      setSelectedConversation(detail.conversation);
      setRefreshKey(value => value + 1);
    } catch (error) {
      setFailure(messageText(error));
      if (error instanceof ApiError && error.status === 401) setAuthNeeded(true);
    } finally {
      setBusy(false);
    }
  }

  async function runOperatorAction(path: string, body: unknown): Promise<void> {
    setBusy(true);
    setFailure("");
    try {
      await apiRequest(path, { method: "POST", body: JSON.stringify(body) }, operatorToken);
      setRefreshKey((value) => value + 1);
    } catch (error) {
      setFailure(messageText(error));
      if (error instanceof ApiError && error.status === 401) setAuthNeeded(true);
    } finally {
      setBusy(false);
    }
  }

  async function updateOutreachJob(job: OutreachJob, action: "cancel" | "retry") {
    const verb = action === "cancel" ? "cancel" : "retry";
    const reference = maskReference(job.awb);
    if (!window.confirm(`Confirm ${verb} for shipment ${reference}?`)) return;
    await runOperatorAction(`/api/ops/outreach/jobs/${job.id}/${action}`, {});
  }

  function openConversationFromList(conversation: ConversationSummary): void {
    setSearch(conversation.awb);
    setFilterStatus("");
    setFilterReason("");
    setFilterLanguage("");
    setPage(1);
    setSelectedAwb(conversation.awb);
    setView("operations");
  }

  async function createBrand(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const name = newBrandName.trim();
    if (!name) return;
    setBrandLoading(true);
    setBrandError("");
    setBrandSuccess("");
    try {
      const { configuration } = await apiRequest<{ configuration: BrandConfiguration }>(
        `/api/ops/brands/${encodeURIComponent(name)}/config`,
        {},
        operatorToken
      );
      setBrandConfigurations((current) =>
        current.some((item) => item.brand === configuration.brand)
          ? current
          : [...current, configuration].sort((a, b) => a.brand.localeCompare(b.brand))
      );
      setSelectedBrand(configuration.brand);
      setBrandDraft(configuration);
      setNewBrandName("");
      setBrandSuccess("Safe defaults created. Review and save the policy when ready.");
    } catch (error) {
      setBrandError(messageText(error));
      if (error instanceof ApiError && error.status === 401) setAuthNeeded(true);
    } finally {
      setBrandLoading(false);
    }
  }

  async function saveBrand(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!brandDraft) return;
    const parsed = BrandConfigurationSchema.safeParse(brandDraft);
    if (!parsed.success) {
      setBrandError(parsed.error.issues[0]?.message ?? "Review the invalid policy fields.");
      setBrandSuccess("");
      return;
    }
    setBrandSaving(true);
    setBrandError("");
    setBrandSuccess("");
    try {
      const { configuration } = await apiRequest<{ configuration: BrandConfiguration }>(
        `/api/ops/brands/${encodeURIComponent(selectedBrand)}/config`,
        { method: "PUT", body: JSON.stringify(parsed.data) },
        operatorToken
      );
      setBrandDraft(configuration);
      setBrandConfigurations((current) =>
        current.map((item) =>
          item.brand === configuration.brand ? configuration : item
        )
      );
      setBrandSuccess("Brand policy saved and active.");
    } catch (error) {
      setBrandError(messageText(error));
      if (error instanceof ApiError && error.status === 401) setAuthNeeded(true);
    } finally {
      setBrandSaving(false);
    }
  }

  function updateBrandDraft(configuration: BrandConfiguration): void {
    setBrandDraft(configuration);
    setBrandError("");
    setBrandSuccess("");
  }

  useEffect(() => {
    if (view !== "customer" || status?.tms !== "real") return;
    let active = true;
    setDemoState("loading");
    setDemoShipments([]);
    setCustomerAwb("");
    void apiRequest<{ shipments: Array<{ awb: string; reason: string }> }>("/api/customer/demo-shipments")
      .then((response) => { if (active) { setDemoShipments(response.shipments); setDemoState("ready"); } })
      .catch(() => { if (active) setDemoState("error"); });
    return () => { active = false; };
  }, [view, status?.tms, demoRetry]);

  async function loadCustomerConversation(id: string): Promise<void> {
    const response = await apiRequest<ConversationResponse>(
      `/api/customer/conversations/${id}`
    );
    setCustomerConversation(response.conversation);
  }

  async function startCustomerChat(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setFailure("");
    try {
      const started = await apiRequest<{ conversation_id: string; messages: { text: string }[] }>(
        "/api/customer/conversations",
        { method: "POST", body: JSON.stringify({ awb: customerAwb.trim() }) }
      );
      await loadCustomerConversation(started.conversation_id);
    } catch (error) {
      setFailure(messageText(error));
    } finally {
      setBusy(false);
    }
  }

  async function runDemoOperatorAction(action: string, body: unknown = {}): Promise<void> {
    if (!customerConversation || busy) return;
    setBusy(true);
    setFailure("");
    try {
      await apiRequest(`/api/ops/conversations/${customerConversation.id}/${action}`,
        { method: "POST", body: JSON.stringify(body) }, operatorToken);
      await loadCustomerConversation(customerConversation.id);
      setRefreshKey((value) => value + 1);
      if (action === "messages") setOperatorMessage("");
    } catch (error) {
      setFailure(messageText(error));
      if (error instanceof ApiError && error.status === 401) setAuthNeeded(true);
    } finally { setBusy(false); }
  }

  async function sendCustomerMessage(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!customerConversation || !customerMessage.trim()) return;
    setBusy(true);
    setFailure("");
    try {
      await apiRequest(
        `/api/customer/conversations/${customerConversation.id}/messages`,
        {
          method: "POST",
          body: JSON.stringify({
            text: customerMessage.trim(),
            message_id: crypto.randomUUID()
          })
        }
      );
      setCustomerMessage("");
      await loadCustomerConversation(customerConversation.id);
      setRefreshKey((value) => value + 1);
    } catch (error) {
      setFailure(messageText(error));
    } finally {
      setBusy(false);
    }
  }

  const statusText = status?.tms === "simulator"
    ? "LOCAL TMS SIMULATOR"
    : status?.tms === "real"
      ? "TMS READ-ONLY"
      : status?.tms === "configured"
      ? "TMS ADAPTER"
      : "TMS NOT CONFIGURED";

  return (
    <main className="app-shell">
      <header className="app-header">
        <a className="brand" href="#" aria-label="Dellivery NDR Rescue home">
          <span className="brand-symbol" aria-hidden="true">D</span>
          <span>
            <strong>Dellivery</strong>
            <small>NDR RESCUE</small>
          </span>
        </a>
        <nav className="main-nav" aria-label="Main navigation">
          <button
            aria-current={view === "operations" ? "page" : undefined}
            className={view === "operations" ? "nav-link selected" : "nav-link"}
            onClick={() => setView("operations")}
            type="button"
          >
            Shipments
          </button>
          <button
            aria-current={view === "conversations" ? "page" : undefined}
            className={view === "conversations" ? "nav-link selected" : "nav-link"}
            onClick={() => setView("conversations")}
            type="button"
          >
            Conversations
          </button>
          <button
            aria-current={view === "brands" ? "page" : undefined}
            className={view === "brands" ? "nav-link selected" : "nav-link"}
            onClick={() => setView("brands")}
            type="button"
          >
            Brands
          </button>
          <button
            aria-current={view === "automation" ? "page" : undefined}
            className={view === "automation" ? "nav-link selected" : "nav-link"}
            onClick={() => setView("automation")}
            type="button"
          >
            Automation
          </button>
          <button
            aria-current={view === "customer" ? "page" : undefined}
            className={view === "customer" ? "nav-link selected" : "nav-link"}
            onClick={() => setView("customer")}
            type="button"
          >
            Customer chat demo
          </button>
        </nav>
        <div className="header-status">
          <span className={status?.tms === "simulator" ? "status-pip simulator" : "status-pip"} />
          <span>{statusText}</span>
        </div>
      </header>

      {failure && (
        <div className="alert" role="alert">
          <span>{failure}</span>
          <button type="button" onClick={() => setRefreshKey((value) => value + 1)}>
            Retry
          </button>
        </div>
      )}

      {authNeeded ? (
        <section className="auth-card" aria-labelledby="auth-title">
          <p className="eyebrow">OPERATOR ACCESS</p>
          <h1 id="auth-title">Sign in to operations</h1>
          <p>Enter the operator API token configured by the deployment owner.</p>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              setOperatorToken(tokenDraft);
              setAuthNeeded(false);
            }}
          >
            <label htmlFor="ops-token">Operator token</label>
            <input
              id="ops-token"
              type="password"
              autoComplete="off"
              value={tokenDraft}
              onChange={(event) => setTokenDraft(event.target.value)}
              required
            />
            <button className="button primary" disabled={!tokenDraft.trim()} type="submit">
              Continue
            </button>
          </form>
        </section>
      ) : view === "operations" ? (
        <section className="workspace">
          <div className="page-heading">
            <div>
              <p className="eyebrow">DELIVERY EXCEPTIONS</p>
              <h1>Rescue operations</h1>
              <p>Review NDR shipments, follow verified outcomes, and take over when needed.</p>
            </div>
            <div className="environment-badge">
              <span className="status-pip simulator" />
              {status?.storage === "postgres" ? "Persistent storage" : "Development storage"}
              <button className="text-button" type="button" onClick={() => setRefreshKey((value) => value + 1)}>Refresh</button>
            </div>
          </div>

          {status?.tms === "simulator" && (
            <div className="simulator-banner" role="status">
              <strong>Simulator mode</strong>
              <span>
                Shipment updates are local fixtures only. No live TMS, WhatsApp, or payment
                provider is connected.
              </span>
              <span className="fixture-count">
                {status.simulatorShipments.toLocaleString("en-IN")} fixture shipments
              </span>
            </div>
          )}

          {Object.entries(dashboardErrors).map(([section, error]) => (
            <div className="alert" role="alert" key={section}>
              {section} could not be loaded. {error}
              <button type="button" onClick={() => setRefreshKey(value => value + 1)}>Retry</button>
            </div>
          ))}
          <section className="metrics-grid" aria-label="Live operations metrics">
            <MetricCard label={status?.tms === "simulator" ? "Fixture shipments" : "NDR shipments"} value={metrics?.totalShipments} detail={status?.tms === "simulator" ? "Loaded from the pilot NDR dataset" : "Loaded from the open NDR feed"} />
            <MetricCard label="Open NDR" value={metrics?.openNdr} detail="Shipments with open NDR status" />
            <MetricCard label="Active conversations" value={metrics?.activeConversations} detail="Awaiting customer or action" />
            <MetricCard label="Human takeovers" value={metrics?.humanTakeovers} detail="Automation paused" />
            <MetricCard label="Confirmed actions" value={metrics?.confirmedActions} detail="Application action records" />
            <MetricCard label="Pending / uncertain" value={(metrics?.pendingActions ?? 0) + (metrics?.failedOrUnknownActions ?? 0)} detail="Review before retrying" />
          </section>

          <section className="console-grid">
            <div className="panel shipment-panel">
              <div className="panel-heading">
                <div>
                  <p className="eyebrow">SHIPMENT QUEUE</p>
                  <h2>Delivery exceptions</h2>
                </div>
                <span className="count-pill">{total.toLocaleString("en-IN")} results</span>
              </div>
              <div className="filters" role="search">
                <label className="search-field">
                  <span className="sr-only">Search AWB</span>
                  <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8" /><path d="m16 16 5 5" /></svg>
                  <input
                    value={search}
                    onChange={(event) => { setSearch(event.target.value); setPage(1); }}
                    placeholder="Search AWB"
                  />
                </label>
                <label>
                  <span className="sr-only">Filter by status</span>
                  <select value={filterStatus} onChange={(event) => { setFilterStatus(event.target.value); setPage(1); }}>
                    <option value="">All statuses</option>
                    {STATUSES.map((item) => <option key={item} value={item}>{reasonLabel(item)}</option>)}
                  </select>
                </label>
                <label>
                  <span className="sr-only">Filter by NDR reason</span>
                  <select value={filterReason} onChange={(event) => { setFilterReason(event.target.value); setPage(1); }}>
                    <option value="">All reasons</option>
                    {REASONS.map((item) => <option key={item} value={item}>{reasonLabel(item)}</option>)}
                  </select>
                </label>
                <label>
                  <span className="sr-only">Filter by language</span>
                  <select value={filterLanguage} onChange={(event) => { setFilterLanguage(event.target.value); setPage(1); }}>
                    <option value="">All languages</option>
                    {LANGUAGE_OPTIONS.map((item) => <option key={item} value={item}>{item.toUpperCase()}</option>)}
                  </select>
                </label>
              </div>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">AWB</th>
                      <th scope="col">NDR reason</th>
                      <th scope="col">Status</th>
                      <th scope="col">Language</th>
                      <th scope="col">Attempted</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shipments.map((shipment) => (
                      <tr
                        key={shipment.awb}
                        className={shipment.awb === selectedAwb ? "active-row" : ""}
                      >
                        <td>
                          <button
                            type="button"
                            className="awb-button"
                            onClick={() => setSelectedAwb(shipment.awb)}
                          >
                            {shipment.awb}
                          </button>
                          <small>{shipment.brand} · attempt {shipment.attemptNumber}</small>
                        </td>
                        <td>{reasonLabel(shipment.reason)}</td>
                        <td><StatusBadge value={shipment.status} /></td>
                        <td><span className="language-tag">{shipment.language.toUpperCase()}</span></td>
                        <td>{timeLabel(shipment.attemptedAt)}</td>
                      </tr>
                    ))}
                    {!loading && shipments.length === 0 && (
                      <tr><td className="empty-row" colSpan={5}>No shipments match these filters.</td></tr>
                    )}
                    {loading && shipments.length === 0 && (
                      <tr><td className="empty-row" colSpan={5}>Loading shipment data…</td></tr>
                    )}
                  </tbody>
                </table>
              </div>
              <div className="table-footer">
                <span>Page {page} of {pageCount}</span>
                <div>
                  <button className="button subtle" disabled={page <= 1 || loading} onClick={() => setPage((value) => value - 1)} type="button">Previous</button>
                  <button className="button subtle" disabled={page >= pageCount || loading} onClick={() => setPage((value) => value + 1)} type="button">Next</button>
                </div>
              </div>
            </div>

            <div className="panel detail-panel">
              {selectedShipment ? (
                <>
                  <div className="panel-heading detail-heading">
                    <div>
                      <p className="eyebrow">SHIPMENT DETAIL</p>
                      <h2>{selectedShipment.awb}</h2>
                      <p>{selectedShipment.brand} · {reasonLabel(selectedShipment.reason)}</p>
                    </div>
                    <StatusBadge value={selectedShipment.status} />
                  </div>
                  <div className="detail-meta">
                    <span><small>Payment</small><strong>{selectedShipment.paymentMode}</strong></span>
                    <span><small>COD amount</small><strong>₹{selectedShipment.codAmount.toLocaleString("en-IN")}</strong></span>
                    <span><small>Language</small><strong>{selectedShipment.language.toUpperCase()}</strong></span>
                    <span><small>Shipment state</small><strong>{statusLabel(selectedShipment.shipmentStatus)}</strong></span>
                  </div>
                  {selectedShipment.actionStatus && (
                    <div className={`action-status ${selectedShipment.actionStatus}`}>
                      <strong>Action record · {selectedShipment.actionStatus}</strong>
                      <span>
                        {selectedShipment.actionMode === "simulator"
                          ? selectedShipment.actionStatus === "succeeded"
                            ? "Simulator confirmed this local action; no live TMS write occurred."
                            : "This action is recorded in the local simulator only."
                          : selectedShipment.actionStatus === "unknown"
                          ? "Write outcome is uncertain; reconcile before retrying."
                          : selectedShipment.actionStatus === "pending"
                            ? "Action is awaiting a confirmed result."
                            : selectedShipment.actionStatus === "succeeded"
                              ? "The configured adapter confirmed this action."
                              : "The configured adapter rejected this action."}
                      </span>
                    </div>
                  )}

                  <section className="conversation-section">
                    <div className="section-title">
                      <h3>Conversation</h3>
                      {selectedConversation && <span>{statusLabel(selectedConversation.state)}</span>}
                    </div>
                    {selectedConversation ? (
                      <>
                        <MessageList messages={selectedConversation.messages} />
                        {selectedConversation.state === "human_takeover" && (
                          <p className="handoff-note">Automation is paused while an operator owns this conversation.</p>
                        )}
                        {selectedConversation.state === "human_takeover" &&
                          selectedConversation.ownerOperatorId === status?.operatorId && (
                            <form
                              className="operator-reply"
                              onSubmit={(event) => {
                                event.preventDefault();
                                if (!selectedConversation || !operatorMessage.trim()) return;
                                void runOperatorAction(
                                  `/api/ops/conversations/${selectedConversation.id}/messages`,
                                  { text: operatorMessage.trim() }
                                ).then(() => setOperatorMessage(""));
                              }}
                            >
                              <label htmlFor="operator-reply">Reply as operations</label>
                              <div className="inline-form">
                                <input id="operator-reply" value={operatorMessage} onChange={(event) => setOperatorMessage(event.target.value)} />
                                <button className="button primary" disabled={busy || !operatorMessage.trim()} type="submit">Send</button>
                              </div>
                            </form>
                          )}
                      </>
                    ) : (
                      <div className="empty-detail">
                        <strong>No conversation yet</strong>
                        {status?.tms === "real" && selectedShipment.shipmentStatus === "ndr_open" && !selectedShipment.conversationId ? (
                          <button className="button primary" type="button" disabled={busy || !status}
                            onClick={() => void startRescueConversation(selectedShipment.awb)}>
                            {busy ? "Starting conversation…" : "Start rescue conversation"}
                          </button>
                        ) : <span>No conversation is available for this shipment.</span>}
                      </div>
                    )}
                  </section>

                  {selectedConversation && (
                    <section className="operator-controls" aria-label="Conversation actions">
                      <div className="section-title">
                        <h3>Operator controls</h3>
                        {selectedConversation.ownerOperatorId && <span>Owner: {selectedConversation.ownerOperatorId}</span>}
                      </div>
                      {["new", "active", "awaiting_customer"].includes(selectedConversation.state) ? (
                        <button
                          className="button primary"
                          disabled={busy}
                          onClick={() => void runOperatorAction(
                            `/api/ops/conversations/${selectedConversation.id}/takeover`,
                            {}
                          )}
                          type="button"
                        >Take over conversation</button>
                      ) : selectedConversation.state === "human_takeover" &&
                        selectedConversation.ownerOperatorId === status?.operatorId ? (
                        <div className="action-row">
                          <button className="button primary" disabled={busy} onClick={() => void runOperatorAction(`/api/ops/conversations/${selectedConversation.id}/resume`, {})} type="button">Resume automation</button>
                          <button className="button danger" disabled={busy} onClick={() => void runOperatorAction(`/api/ops/conversations/${selectedConversation.id}/close`, {})} type="button">Close</button>
                        </div>
                      ) : selectedConversation.state === "human_takeover" ? (
                        <p className="handoff-note">Assigned to {selectedConversation.ownerOperatorId ?? "the operations queue"}.</p>
                      ) : (
                        <p className="muted-copy">This conversation is closed or opted out.</p>
                      )}
                      {["new", "active", "awaiting_customer"].includes(selectedConversation.state) &&
                        selectedConversation.reminderCount < 1 && (
                          <button
                            className="button subtle"
                            disabled={busy}
                            onClick={() => void runOperatorAction(
                              `/api/ops/conversations/${selectedConversation.id}/reminder`,
                              {}
                            )}
                            type="button"
                          >Send one no-reply reminder</button>
                        )}
                      {selectedConversation.outcome && !selectedConversation.outcome.confirmed &&
                        selectedConversation.ownerOperatorId === status?.operatorId && (
                          <div className="review-box">
                            <div>
                              <strong>Outcome review</strong>
                              <span>{reasonLabel(selectedConversation.outcome.type)}</span>
                            </div>
                            <div className="action-row">
                              <button className="button primary" disabled={busy} onClick={() => void runOperatorAction(`/api/ops/conversations/${selectedConversation.id}/review`, { decision: "approve" })} type="button">Approve and execute</button>
                              <button className="button danger" disabled={busy} onClick={() => void runOperatorAction(`/api/ops/conversations/${selectedConversation.id}/review`, { decision: "reject" })} type="button">Reject</button>
                            </div>
                          </div>
                        )}
                    </section>
                  )}

                  <section className="timeline-section">
                    <div className="section-title"><h3>Shipment timeline</h3><span>{timeline.length} events</span></div>
                    {timeline.length ? (
                      <ol className="timeline">
                        {timeline.map((item) => (
                          <li key={item.id}>
                            <span className="timeline-mark" />
                            <div><strong>{reasonLabel(item.type)}</strong><small>{item.summary}</small><time>{timeLabel(item.occurredAt)}</time></div>
                          </li>
                        ))}
                      </ol>
                    ) : <p className="empty-detail">No timeline events recorded yet.</p>}
                  </section>
                </>
              ) : (
                <div className="empty-detail large"><strong>Select a shipment</strong><span>Choose an AWB from the queue to review its conversation and timeline.</span></div>
              )}
            </div>
          </section>
        </section>
      ) : view === "conversations" ? (
        <section className="workspace" aria-labelledby="conversation-list-title">
          <div className="page-heading">
            <div>
              <p className="eyebrow">CUSTOMER CONTACTS</p>
              <h1 id="conversation-list-title">Conversations</h1>
              <p>Review saved conversation status and open a shipment for operator actions.</p>
            </div>
            <div className="environment-badge">
              <span className={`status-pip${status?.tms === "simulator" ? " simulator" : ""}`} />
              {status?.storage === "postgres" ? "Persistent storage" : "Development storage"}
              <button
                className="text-button"
                disabled={loading}
                onClick={() => setRefreshKey((value) => value + 1)}
                type="button"
              >
                Refresh
              </button>
            </div>
          </div>
          <section className="panel automation-panel">
            <div className="panel-heading">
              <div>
                <p className="eyebrow">SAVED RECORDS</p>
                <h2>Conversation queue</h2>
                <p className="muted-copy">This list contains no message text or customer contact details.</p>
              </div>
              <span className="count-pill">{conversationSummaries.length} recent conversations</span>
            </div>
            {conversationsState === "loading" ? (
              <p className="control-empty" role="status">Loading conversations from backend storage…</p>
            ) : conversationsState === "error" ? (
              <p className="control-empty" role="alert">Unable to load conversations. Refresh to try again.</p>
            ) : conversationsState === "empty" ? (
              <p className="control-empty">No saved conversations yet. A conversation appears after an operator or simulator starts one.</p>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Shipment / brand</th>
                      <th scope="col">State</th>
                      <th scope="col">Language / reason</th>
                      <th scope="col">Messages</th>
                      <th scope="col">Last updated</th>
                      <th scope="col"><span className="sr-only">Conversation action</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    {conversationSummaries.map((conversation) => (
                      <tr key={conversation.id}>
                        <td>
                          <strong>Shipment {maskReference(conversation.awb)}</strong>
                          <small>{conversation.brand}</small>
                        </td>
                        <td><StatusBadge value={conversation.state} /></td>
                        <td>
                          <strong>{conversation.language.toUpperCase()}</strong>
                          <small>{reasonLabel(conversation.failureReason)}</small>
                        </td>
                        <td>{conversation.messageCount}</td>
                        <td>{timeLabel(conversation.updatedAt)}</td>
                        <td>
                          <button
                            className="button subtle"
                            onClick={() => openConversationFromList(conversation)}
                            type="button"
                          >
                            Open shipment
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </section>
      ) : view === "automation" ? (
        <section className="workspace" aria-labelledby="automation-title">
          <div className="page-heading">
            <div>
              <p className="eyebrow">AUTOMATION CONTROL</p>
              <h1 id="automation-title">Outreach jobs</h1>
              <p>Monitor scheduled initial messages and brand-policy reminders from backend job storage.</p>
            </div>
            <div className="environment-badge">
              <span className={`status-pip${status?.tms === "simulator" ? " simulator" : ""}`} />
              {status?.outreachWorkerEnabled ? "Worker enabled" : "Worker disabled"}
              <button
                className="text-button"
                disabled={loading}
                onClick={() => setRefreshKey((value) => value + 1)}
                type="button"
              >
                Refresh jobs
              </button>
            </div>
          </div>
          <div className="simulator-banner" role="status">
            <strong>{status?.tms === "simulator" ? "Simulator activity" : status?.tms === "real" ? "Read-only TMS" : "TMS not configured"}</strong>
            <span>
              {status?.tms === "simulator"
                ? "Jobs and customer-demo messages are local simulator activity only. No WhatsApp/SMS delivery is connected."
                : status?.tms === "real" ? "This view shows persisted application jobs. Outreach depends on the worker setting." : "No live TMS or outbound messaging provider is configured; this view only shows persisted application jobs."}
            </span>
            <span className="fixture-count">
              {status?.storage === "postgres" ? "PostgreSQL storage" : "Ephemeral storage"}
            </span>
          </div>
          <section className="metrics-grid job-metrics" aria-label="Outreach job counts">
            {(["pending", "processing", "sent", "failed", "cancelled"] as const).map((state) => (
              <MetricCard
                key={state}
                label={reasonLabel(state)}
                value={outreachJobs.filter((job) => job.status === state).length}
                detail="Recent jobs from backend storage"
              />
            ))}
          </section>
          <section className="panel automation-panel" aria-labelledby="jobs-title">
            <div className="panel-heading">
              <div>
                <p className="eyebrow">OUTBOX</p>
                <h2 id="jobs-title">Scheduled outreach and reminders</h2>
                <p className="muted-copy">Only retry-exhausted jobs are manually retryable; each manual retry authorizes one additional attempt. Pending jobs can be cancelled.</p>
              </div>
              <span className="count-pill">{outreachJobs.length} recent jobs</span>
            </div>
            {automationState === "loading" ? (
              <p className="control-empty" role="status">Loading jobs from the backend…</p>
            ) : automationState === "error" ? (
              <p className="control-empty" role="alert">Unable to load current job data. Refresh to try again.</p>
            ) : automationState === "content" ? (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Job / reference</th>
                      <th scope="col">Status</th>
                      <th scope="col">Scheduled / target</th>
                      <th scope="col">Last attempt</th>
                      <th scope="col">Attempts / issue</th>
                      <th scope="col"><span className="sr-only">Job controls</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    {outreachJobs.map((job) => (
                      <tr key={job.id}>
                        <td>
                          <strong>{reasonLabel(job.type)}</strong>
                          <small>Shipment {maskReference(job.awb)}</small>
                          <small>
                            {job.conversationId
                              ? `Conversation ${maskReference(job.conversationId)}`
                              : "Conversation not assigned"}
                          </small>
                        </td>
                        <td><StatusBadge value={job.status} /></td>
                        <td>
                          <strong>{timeLabel(job.scheduledAt)}</strong>
                          <small>
                            {job.type === "initial_outreach"
                              ? `30-minute target: ${outreachTargetLabel(job)}`
                              : "Reminder schedule"}
                          </small>
                        </td>
                        <td>{job.lastAttemptAt ? timeLabel(job.lastAttemptAt) : "—"}</td>
                        <td>
                          <strong>{job.attemptCount}</strong>
                          <small>{safeJobErrorSummary(job.lastError)}</small>
                        </td>
                        <td>
                          <div className="job-actions">
                            {canManuallyRetry(job) && (
                              <button
                                className="button subtle"
                                disabled={busy}
                                onClick={() => void updateOutreachJob(job, "retry")}
                                type="button"
                              >
                                Retry
                              </button>
                            )}
                            {job.status === "pending" && (
                              <button
                                className="button danger"
                                disabled={busy}
                                onClick={() => void updateOutreachJob(job, "cancel")}
                                type="button"
                              >
                                Cancel
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="control-empty">
                No outreach jobs are currently recorded. Jobs appear here only after the configured worker discovers an NDR event.
              </p>
            )}
          </section>
        </section>
      ) : view === "brands" ? (
        <section className="workspace" aria-labelledby="brands-title">
          <div className="page-heading">
            <div>
              <p className="eyebrow">POLICY CONTROL</p>
              <h1 id="brands-title">Brand configuration</h1>
              <p>Manage validated policies enforced by the existing conversation service.</p>
            </div>
            <div className="environment-badge">
              <span className="status-pip" />
              {status?.storage === "postgres" ? "Persistent storage" : "Development storage"}
              <button
                className="text-button"
                disabled={brandLoading}
                onClick={() => setRefreshKey((value) => value + 1)}
                type="button"
              >
                Refresh brands
              </button>
            </div>
          </div>
          <div className="brand-control-layout">
            <aside className="panel brand-list-panel" aria-label="Brand list">
              <div className="panel-heading">
                <div>
                  <p className="eyebrow">SAVED BRANDS</p>
                  <h2>Brands</h2>
                </div>
                <span className="count-pill">{brandConfigurations.length}</span>
              </div>
              {brandListState === "loading" ? (
                <p className="control-empty" role="status">Loading saved brand policies…</p>
              ) : brandListState === "content" ? (
                <div className="brand-list">
                  {brandConfigurations.map((configuration) => (
                    <button
                      aria-pressed={selectedBrand === configuration.brand}
                      className={selectedBrand === configuration.brand ? "brand-list-item selected" : "brand-list-item"}
                      key={configuration.brand}
                      onClick={() => {
                        setBrandDraft(null);
                        setBrandSuccess("");
                        setSelectedBrand(configuration.brand);
                      }}
                      type="button"
                    >
                      <strong>{configuration.displayName}</strong>
                      <small>{configuration.brand}</small>
                    </button>
                  ))}
                </div>
              ) : brandListState === "error" ? (
                <p className="control-empty" role="alert">Unable to load the saved brand list. Use Refresh brands to try again.</p>
              ) : (
                <p className="control-empty">No saved brands yet. Create one to start from the server-validated safe defaults.</p>
              )}
              <form className="create-brand-form" onSubmit={(event) => void createBrand(event)}>
                <label htmlFor="new-brand-name">Create a brand</label>
                <input
                  id="new-brand-name"
                  maxLength={100}
                  onChange={(event) => setNewBrandName(event.target.value)}
                  placeholder="Brand name"
                  value={newBrandName}
                />
                <button
                  className="button primary"
                  disabled={brandLoading || !newBrandName.trim()}
                  type="submit"
                >
                  {brandLoading ? "Loading…" : "Create safe defaults"}
                </button>
              </form>
            </aside>
            <div className="panel brand-editor-panel">
              {brandError && <p className="inline-alert" role="alert">{brandError}</p>}
              {brandSuccess && <p className="inline-success" role="status">{brandSuccess}</p>}
              {brandLoading && !brandDraft ? (
                <p className="control-empty" role="status">Loading saved policy…</p>
              ) : brandDraft ? (
                <BrandPolicyEditor
                  configuration={brandDraft}
                  saving={brandSaving}
                  onChange={updateBrandDraft}
                  onSave={saveBrand}
                />
              ) : !brandError ? (
                <div className="control-empty">
                  <strong>Select or create a brand</strong>
                  <span>Policies are loaded from authenticated backend storage, not browser defaults.</span>
                </div>
              ) : null}
            </div>
          </div>
        </section>
      ) : (
        <section className="chat-page">
          <div className="page-heading">
            <div>
              <p className="eyebrow">CUSTOMER CHANNEL · DEMO</p>
              <h1>Delivery help</h1>
              <p>A local customer chat simulation backed by the selected shipment fixture.</p>
            </div>
            <span className="demo-pill">NOT WHATSAPP</span>
          </div>
          <div className="simulator-banner" role="status"><strong>SIMULATED DEMO — NO LIVE TMS UPDATE</strong></div>
          <div className="customer-chat panel">
            {!customerConversation ? (
              <div className="chat-start">
                <span className="chat-brand-symbol">D</span>
                <h2>Start a delivery conversation</h2>
                <p>Select a demo shipment or enter an AWB from the simulator fixture.</p>
                <form onSubmit={(event) => void startCustomerChat(event)}>
                  <label htmlFor="customer-awb">Shipment AWB</label>
                  <div className="inline-form">
                    {status?.tms === "real" ? (
                      <select id="customer-awb" disabled={demoState !== "ready" || !demoShipments.length} value={customerAwb} onChange={(event) => setCustomerAwb(event.target.value)} required>
                        <option value="">{demoState === "loading" ? "Loading demo shipments…" : demoState === "error" ? "Demo shipments unavailable" : demoShipments.length ? "Select a demo shipment" : "No demo shipments available"}</option>
                        {demoShipments.map((shipment) => <option key={shipment.awb} value={shipment.awb}>{shipment.awb} · {shipment.reason}</option>)}
                      </select>
                    ) : (
                      <input id="customer-awb" value={customerAwb} onChange={(event) => setCustomerAwb(event.target.value)} required />
                    )}
                    <button className="button primary" disabled={busy || !customerAwb.trim() || (status?.tms === "real" && (demoState !== "ready" || !demoShipments.some(item => item.awb === customerAwb)))} type="submit">Start chat</button>
                  </div>
                  {status?.tms === "real" && demoState === "error" && <button className="text-button" type="button" onClick={() => setDemoRetry(value => value + 1)}>Retry loading demo shipments</button>}
                </form>
              </div>
            ) : (
              <>
                <div className="chat-header">
                  <span className="chat-brand-symbol">D</span>
                  <div><strong>Dellivery support</strong><small>{customerConversation.awb} · {customerConversation.language.toUpperCase()}</small></div>
                  <StatusBadge value={customerConversation.state} />
                </div>
                <MessageList messages={customerConversation.messages} />
                {customerConversation.state === "human_takeover" && (
                  <p className="chat-handoff" role="status">A Dellivery operations teammate is reviewing this conversation. Automated replies are paused.</p>
                )}
                {customerConversation.state === "opted_out" && (
                  <p className="chat-handoff">You have opted out. No further automated messages will be sent.</p>
                )}
                <section className="operator-controls" aria-label="Demo operator controls">
                  <h3>Operator controls</h3>
                  {["new", "active", "awaiting_customer"].includes(customerConversation.state) && (
                    <button className="button subtle" disabled={busy} type="button" onClick={() => void runDemoOperatorAction("takeover")}>Take over</button>
                  )}
                  {customerConversation.state === "human_takeover" && customerConversation.ownerOperatorId === status?.operatorId && (
                    <div className="action-row">
                      <button className="button subtle" disabled={busy} type="button" onClick={() => void runDemoOperatorAction("resume")}>Resume</button>
                      <button className="button subtle" disabled={busy} type="button" onClick={() => void runDemoOperatorAction("close")}>Close</button>
                      <input aria-label="Demo operator reply" value={operatorMessage} onChange={(event) => setOperatorMessage(event.target.value)} />
                      <button className="button primary" disabled={busy || !operatorMessage.trim()} type="button" onClick={() => void runDemoOperatorAction("messages", { text: operatorMessage.trim() })}>Reply as operator</button>
                    </div>
                  )}
                </section>
                <form className="customer-reply" onSubmit={(event) => void sendCustomerMessage(event)}>
                  <label htmlFor="customer-message">Your message</label>
                  <div className="inline-form">
                    <input
                      id="customer-message"
                      value={customerMessage}
                      onChange={(event) => setCustomerMessage(event.target.value)}
                      placeholder="Type in English, हिन्दी, Hinglish, or தமிழ்"
                      disabled={busy || customerConversation.state === "opted_out" || customerConversation.state === "closed"}
                    />
                    <button className="button primary" disabled={busy || !customerMessage.trim() || customerConversation.state === "opted_out" || customerConversation.state === "closed"} type="submit">Send</button>
                  </div>
                  <small>Messages are stored for this local demo. Type STOP to opt out.</small>
                </form>
              </>
            )}
          </div>
          <button className="text-button" type="button" onClick={() => { setCustomerConversation(null); setCustomerAwb(""); }}>Start another conversation</button>
        </section>
      )}
      <footer className="app-footer">
        <span>Dellivery NDR Rescue</span>
        <span>{status?.storage === "postgres" ? "PostgreSQL persistence" : "Local in-memory persistence"} · {statusText.toLowerCase()}</span>
      </footer>
    </main>
  );
}

function MetricCard({
  label,
  value,
  detail
}: {
  label: string;
  value: number | undefined;
  detail: string;
}) {
  return (
    <article className="metric-card">
      <span className="metric-label">{label}</span>
      <strong>{value === undefined ? "—" : value.toLocaleString("en-IN")}</strong>
      <small>{detail}</small>
    </article>
  );
}

function BrandPolicyEditor({
  configuration,
  saving,
  onChange,
  onSave
}: {
  configuration: BrandConfiguration;
  saving: boolean;
  onChange: (configuration: BrandConfiguration) => void;
  onSave: (event: React.FormEvent<HTMLFormElement>) => void;
}) {
  const languages = [
    ["en", "English"],
    ["hi", "Hindi"],
    ["hinglish", "Hinglish"],
    ["ta", "Tamil"]
  ] as const;
  const actions = [
    ["reattempt", "Schedule reattempt"],
    ["address_update", "Address update"],
    ["prepaid", "Switch to prepaid"],
    ["rto", "Confirm RTO"]
  ] as const;
  const reasons = [
    "CUSTOMER_NOT_REACHABLE",
    "ADDRESS_ISSUE",
    "FUTURE_DELIVERY_REQUESTED",
    "CUSTOMER_REFUSED",
    "COD_NOT_READY",
    "UNKNOWN"
  ] as const;

  function toggle<T extends string>(current: T[], value: T): T[] {
    return current.includes(value)
      ? current.filter((item) => item !== value)
      : [...current, value];
  }

  return (
    <form className="brand-policy-form" onSubmit={onSave}>
      <div className="brand-form-heading">
        <div>
          <p className="eyebrow">EDITING POLICY</p>
          <h2>{configuration.displayName}</h2>
          <p>{configuration.brand}</p>
        </div>
        <button className="button primary" disabled={saving} type="submit">
          {saving ? "Saving…" : "Save policy"}
        </button>
      </div>

      <fieldset className="policy-fieldset">
        <legend>Brand identity</legend>
        <div className="policy-form-grid">
          <label>
            Display name
            <input
              maxLength={120}
              onChange={(event) => onChange({
                ...configuration,
                displayName: event.target.value
              })}
              required
              value={configuration.displayName}
            />
          </label>
          <label>
            Communication tone
            <select
              onChange={(event) => onChange({
                ...configuration,
                communicationTone: event.target.value as BrandConfiguration["communicationTone"]
              })}
              value={configuration.communicationTone}
            >
              <option value="warm">Warm</option>
              <option value="professional">Professional</option>
            </select>
          </label>
        </div>
      </fieldset>

      <fieldset className="policy-fieldset">
        <legend>Supported languages</legend>
        <div className="policy-check-grid">
          {languages.map(([value, label]) => (
            <label className="policy-check" key={value}>
              <input
                checked={configuration.supportedLanguages.includes(value)}
                onChange={() => onChange({
                  ...configuration,
                  supportedLanguages: toggle(configuration.supportedLanguages, value)
                })}
                type="checkbox"
              />
              <span>{label}</span>
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset className="policy-fieldset">
        <legend>Allowed recovery actions</legend>
        <div className="policy-check-grid">
          {actions.map(([value, label]) => (
            <label className="policy-check" key={value}>
              <input
                checked={configuration.allowedRecoveryActions.includes(value)}
                onChange={() => onChange({
                  ...configuration,
                  allowedRecoveryActions: toggle(configuration.allowedRecoveryActions, value)
                })}
                type="checkbox"
              />
              <span>{label}</span>
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset className="policy-fieldset">
        <legend>Reminder and outreach limits</legend>
        <div className="policy-check">
          <input
            checked={configuration.reminderPolicy.enabled}
            onChange={(event) => onChange({
              ...configuration,
              reminderPolicy: {
                ...configuration.reminderPolicy,
                enabled: event.target.checked
              }
            })}
            type="checkbox"
          />
          <span>Allow automated reminders</span>
        </div>
        <div className="policy-form-grid">
          <label>
            Maximum reminders (0–3)
            <input
              max={3}
              min={0}
              onChange={(event) => onChange({
                ...configuration,
                reminderPolicy: {
                  ...configuration.reminderPolicy,
                  maxReminders: Number(event.target.value)
                }
              })}
              type="number"
              value={configuration.reminderPolicy.maxReminders}
            />
          </label>
          <label>
            Reminder delay in minutes
            <input
              max={10_080}
              min={1}
              onChange={(event) => onChange({
                ...configuration,
                reminderPolicy: {
                  ...configuration.reminderPolicy,
                  delayMinutes: Number(event.target.value)
                }
              })}
              type="number"
              value={configuration.reminderPolicy.delayMinutes}
            />
          </label>
          <label>
            Max automated messages per conversation
            <input
              max={30}
              min={1}
              onChange={(event) => onChange({
                ...configuration,
                outreachLimits: {
                  maxAutomatedMessagesPerConversation: Number(event.target.value)
                }
              })}
              type="number"
              value={configuration.outreachLimits.maxAutomatedMessagesPerConversation}
            />
          </label>
        </div>
      </fieldset>

      <fieldset className="policy-fieldset">
        <legend>Human escalation</legend>
        <p className="muted-copy">Matching NDR reasons are routed for human review instead of automated recovery.</p>
        <div className="policy-check-grid">
          {reasons.map((reason) => (
            <label className="policy-check" key={reason}>
              <input
                checked={configuration.escalationRules.ndrReasons.includes(reason)}
                onChange={() => onChange({
                  ...configuration,
                  escalationRules: {
                    ndrReasons: toggle(configuration.escalationRules.ndrReasons, reason)
                  }
                })}
                type="checkbox"
              />
              <span>{reasonLabel(reason)}</span>
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset className="policy-fieldset">
        <legend>Opt-out phrases</legend>
        <label className="policy-full-label" htmlFor="brand-opt-out-phrases">
          Additional phrases, one per line
        </label>
        <textarea
          id="brand-opt-out-phrases"
          maxLength={1_220}
          onChange={(event) => onChange({
            ...configuration,
            optOutPolicy: {
              ...configuration.optOutPolicy,
              additionalPhrases: event.target.value
                .split(/\r?\n/u)
                .map((phrase) => phrase.trim())
                .filter(Boolean)
            }
          })}
          rows={4}
          value={configuration.optOutPolicy.additionalPhrases.join("\n")}
        />
        <small>Maximum 20 unique phrases; STOP suppression remains permanent.</small>
      </fieldset>

      <fieldset className="policy-fieldset required-address-policy">
        <legend>Address verification</legend>
        <p className="muted-copy">These safeguards are mandatory in the current policy schema and cannot be disabled.</p>
        <label className="policy-check">
          <input checked disabled type="checkbox" />
          <span>Require pincode</span>
        </label>
        <label className="policy-check">
          <input checked disabled type="checkbox" />
          <span>Require serviceability check before address confirmation</span>
        </label>
      </fieldset>

      <div className="brand-form-footer">
        <p>Changes are validated by the shared policy schema and persisted by the authenticated backend.</p>
        <button className="button primary" disabled={saving} type="submit">
          {saving ? "Saving…" : "Save policy"}
        </button>
      </div>
    </form>
  );
}

function StatusBadge({ value }: { value: string }) {
  const tone = value === "resolved" || value === "reattempt_scheduled" ||
    value === "prepaid" || value === "sent"
    ? "positive"
    : value === "human_takeover" || value === "awaiting_customer" ||
      value === "unknown" || value === "pending" || value === "processing" ||
      value === "failed"
      ? "warning"
      : value === "opted_out" || value === "closed" || value === "rto" ||
        value === "cancelled"
        ? "muted"
        : "neutral";
  return <span className={`status-badge ${tone}`}>{statusLabel(value)}</span>;
}

function MessageList({
  messages
}: {
  messages: OpsConversation["messages"];
}) {
  return (
    <div className="message-list" aria-live="polite">
      {messages.map((message) => (
        <article className={`chat-message ${message.role}`} key={message.id}>
          <span className="message-role">
            {message.role === "assistant" ? "Dellivery" : message.role}
          </span>
          <p>{message.text}</p>
          <time>{timeLabel(message.createdAt)}</time>
        </article>
      ))}
      {!messages.length && <p className="empty-detail">No messages in this conversation.</p>}
    </div>
  );
}
