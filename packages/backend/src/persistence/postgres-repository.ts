import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type {
  BrandConfiguration,
  Conversation,
  HumanTakeover,
  OutreachJob,
  OutreachJobStatus,
  ShipmentTimelineEvent
} from "@dellivery/shared";
import {
  ConcurrentConversationUpdateError,
  type ActionOperation,
  type ActionOperationRepository,
  type ConversationRepository,
  type EnqueueOutreachJob,
  type OutreachJobRepository,
  type OutreachJobUpdate
} from "./repository.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS conversations (
  id uuid PRIMARY KEY,
  awb text NOT NULL,
  brand text NOT NULL DEFAULT '',
  customer_key text NOT NULL,
  state text NOT NULL,
  language text NOT NULL,
  failure_reason text NOT NULL,
  owner_operator_id text,
  reminder_count integer NOT NULL CHECK (reminder_count >= 0),
  outcome jsonb,
  version integer NOT NULL CHECK (version >= 0),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS owner_operator_id text;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS brand text NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS conversations_updated_at_idx ON conversations (updated_at DESC);
CREATE TABLE IF NOT EXISTS conversation_messages (
  id uuid PRIMARY KEY,
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  source_message_id text,
  role text NOT NULL,
  text text NOT NULL,
  created_at timestamptz NOT NULL
);
ALTER TABLE conversation_messages ADD COLUMN IF NOT EXISTS source_message_id text;
CREATE INDEX IF NOT EXISTS conversation_messages_conversation_idx
  ON conversation_messages (conversation_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS conversation_messages_source_idx
  ON conversation_messages (conversation_id, source_message_id)
  WHERE source_message_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS customer_opt_outs (
  customer_key text PRIMARY KEY,
  opted_out_at timestamptz NOT NULL,
  source_conversation_id uuid NOT NULL REFERENCES conversations(id)
);
CREATE TABLE IF NOT EXISTS action_operations (
  idempotency_key text PRIMARY KEY,
  awb text NOT NULL,
  action text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed', 'unknown')),
  detail text,
  mode text CHECK (mode IN ('simulator', 'tms')),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE action_operations ADD COLUMN IF NOT EXISTS mode text;
ALTER TABLE action_operations DROP CONSTRAINT IF EXISTS action_operations_status_check;
UPDATE action_operations
SET status = CASE status
  WHEN 'confirmed' THEN 'succeeded'
  WHEN 'rejected' THEN 'failed'
  ELSE status
END;
ALTER TABLE action_operations
  ADD CONSTRAINT action_operations_status_check
  CHECK (status IN ('pending', 'succeeded', 'failed', 'unknown'));
CREATE TABLE IF NOT EXISTS shipment_timeline_events (
  id uuid PRIMARY KEY,
  awb text NOT NULL,
  type text NOT NULL,
  occurred_at timestamptz NOT NULL,
  summary text NOT NULL
);
CREATE INDEX IF NOT EXISTS shipment_timeline_awb_idx
  ON shipment_timeline_events (awb, occurred_at);
CREATE TABLE IF NOT EXISTS human_takeovers (
  conversation_id uuid PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  operator_id text NOT NULL,
  taken_at timestamptz NOT NULL,
  active boolean NOT NULL
);
CREATE TABLE IF NOT EXISTS brand_configurations (
  brand text PRIMARY KEY,
  config jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS outreach_jobs (
  id uuid PRIMARY KEY,
  idempotency_key text NOT NULL UNIQUE,
  type text NOT NULL CHECK (type IN ('initial_outreach', 'reminder')),
  status text NOT NULL CHECK (status IN ('pending', 'processing', 'sent', 'failed', 'cancelled')),
  awb text NOT NULL,
  ndr_event_id text NOT NULL,
  conversation_id uuid REFERENCES conversations(id),
  scheduled_at timestamptz NOT NULL,
  target_by timestamptz,
  next_attempt_at timestamptz,
  sent_at timestamptz,
  attempt_count integer NOT NULL CHECK (attempt_count >= 0),
  last_attempt_at timestamptz,
  lease_until timestamptz,
  last_error text,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS outreach_jobs_due_idx
  ON outreach_jobs (status, scheduled_at, next_attempt_at);
CREATE TABLE IF NOT EXISTS outreach_worker_state (
  state_key text PRIMARY KEY,
  state_value text,
  updated_at timestamptz NOT NULL
);
`;

export class PostgresConversationRepository
  implements ConversationRepository, ActionOperationRepository, OutreachJobRepository
{
  constructor(private readonly pool: Pool) {}

  async initialize(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(SCHEMA);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async create(
    conversation: Conversation,
    timelineEvents: ShipmentTimelineEvent[] = []
  ): Promise<{ conversation: Conversation; created: boolean }> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const inserted = await client.query(
        `INSERT INTO conversations
         (id, awb, brand, customer_key, state, language, failure_reason, owner_operator_id,
          reminder_count, outcome, version, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) ON CONFLICT (id) DO NOTHING RETURNING id`,
        [
          conversation.id,
          conversation.awb,
          conversation.brand,
          conversation.customerKey,
          conversation.state,
          conversation.language,
          conversation.failureReason,
          conversation.ownerOperatorId ?? null,
          conversation.reminderCount,
          conversation.outcome ?? null,
          conversation.version,
          conversation.createdAt,
          conversation.updatedAt
        ]
      );
      if (inserted.rowCount === 0) {
        const existing = await client.query(this.conversationSelect + " WHERE c.id = $1 GROUP BY c.id", [conversation.id]);
        if (!existing.rows[0]) throw new Error("Conflicting conversation is unavailable");
        const persisted = mapConversation(existing.rows[0]);
        await client.query("COMMIT");
        return { conversation: persisted, created: false };
      }
      await this.insertMessages(client, conversation.id, conversation.messages);
      await this.insertTimeline(client, timelineEvents);
      await client.query("COMMIT");
      return { conversation, created: true };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async get(id: string): Promise<Conversation | undefined> {
    const result = await this.pool.query(
      `${this.conversationSelect}
       WHERE c.id = $1
       GROUP BY c.id`,
      [id]
    );
    return result.rows[0] ? mapConversation(result.rows[0]) : undefined;
  }

  async list(): Promise<Conversation[]> {
    const result = await this.pool.query(
      `${this.conversationSelect}
       GROUP BY c.id
       ORDER BY c.updated_at DESC`
    );
    return result.rows.map(mapConversation);
  }

  async save(
    conversation: Conversation,
    expectedVersion: number,
    timelineEvents: ShipmentTimelineEvent[] = []
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const updated = await client.query(
        `UPDATE conversations
         SET awb=$2, brand=$3, customer_key=$4, state=$5, language=$6, failure_reason=$7,
             owner_operator_id=$8, reminder_count=$9, outcome=$10, version=version+1, updated_at=$11
         WHERE id=$1 AND version=$12`,
        [
          conversation.id,
          conversation.awb,
          conversation.brand,
          conversation.customerKey,
          conversation.state,
          conversation.language,
          conversation.failureReason,
          conversation.ownerOperatorId ?? null,
          conversation.reminderCount,
          conversation.outcome ?? null,
          conversation.updatedAt,
          expectedVersion
        ]
      );
      if (updated.rowCount !== 1) throw new ConcurrentConversationUpdateError();
      await client.query("DELETE FROM conversation_messages WHERE conversation_id=$1", [
        conversation.id
      ]);
      await this.insertMessages(client, conversation.id, conversation.messages);
      await this.insertTimeline(client, timelineEvents);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async takeOver(
    conversation: Conversation,
    takeover: HumanTakeover,
    expectedVersion: number,
    timelineEvents: ShipmentTimelineEvent[] = []
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const updated = await client.query(
        `UPDATE conversations
         SET state=$2, owner_operator_id=$3, version=version+1, updated_at=$4
         WHERE id=$1 AND version=$5`,
        [
          conversation.id,
          conversation.state,
          conversation.ownerOperatorId,
          conversation.updatedAt,
          expectedVersion
        ]
      );
      if (updated.rowCount !== 1) throw new ConcurrentConversationUpdateError();
      await client.query(
        `INSERT INTO human_takeovers (conversation_id, operator_id, taken_at, active)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (conversation_id) DO UPDATE
         SET operator_id=EXCLUDED.operator_id, taken_at=EXCLUDED.taken_at, active=EXCLUDED.active`,
        [
          takeover.conversationId,
          takeover.operatorId,
          takeover.takenAt,
          takeover.active
        ]
      );
      await this.insertTimeline(client, timelineEvents);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async getTakeover(conversationId: string): Promise<HumanTakeover | undefined> {
    const result = await this.pool.query(
      `SELECT conversation_id, operator_id, taken_at, active
       FROM human_takeovers WHERE conversation_id=$1`,
      [conversationId]
    );
    const row = result.rows[0] as
      | {
          conversation_id: string;
          operator_id: string;
          taken_at: Date | string;
          active: boolean;
        }
      | undefined;
    return row
      ? {
          conversationId: row.conversation_id,
          operatorId: row.operator_id,
          takenAt: new Date(row.taken_at).toISOString(),
          active: row.active
        }
      : undefined;
  }

  async isOptedOut(customerKey: string): Promise<boolean> {
    const result = await this.pool.query(
      "SELECT 1 FROM customer_opt_outs WHERE customer_key=$1",
      [customerKey]
    );
    return (result.rowCount ?? 0) > 0;
  }

  async recordOptOut(
    customerKey: string,
    conversationId: string,
    at: string
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO customer_opt_outs (customer_key, opted_out_at, source_conversation_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (customer_key) DO NOTHING`,
      [customerKey, at, conversationId]
    );
  }

  async appendTimelineEvent(event: ShipmentTimelineEvent): Promise<void> {
    await this.pool.query(
      `INSERT INTO shipment_timeline_events (id, awb, type, occurred_at, summary)
       VALUES ($1, $2, $3, $4, $5)`,
      [event.id, event.awb, event.type, event.occurredAt, event.summary]
    );
  }

  async getTimeline(awb: string): Promise<ShipmentTimelineEvent[]> {
    const result = await this.pool.query(
      `SELECT id, awb, type, occurred_at, summary
       FROM shipment_timeline_events WHERE awb=$1
       ORDER BY occurred_at, id`,
      [awb]
    );
    return result.rows.map((row) => ({
      id: String(row.id),
      awb: String(row.awb),
      type: String(row.type),
      occurredAt: new Date(String(row.occurred_at)).toISOString(),
      summary: String(row.summary)
    }));
  }

  async getBrandConfiguration(
    brand: string
  ): Promise<BrandConfiguration | undefined> {
    const result = await this.pool.query(
      `SELECT config FROM brand_configurations
       WHERE lower(brand)=lower($1)
       ORDER BY updated_at DESC
       LIMIT 1`,
      [brand.trim()]
    );
    const configuration = result.rows[0]?.config as
      | BrandConfiguration
      | undefined;
    return configuration;
  }

  async listBrandConfigurations(): Promise<BrandConfiguration[]> {
    const result = await this.pool.query(
      `SELECT config FROM brand_configurations ORDER BY lower(brand)`
    );
    return result.rows.map((row) => row.config as BrandConfiguration);
  }

  async saveBrandConfiguration(
    configuration: BrandConfiguration
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO brand_configurations (brand, config, updated_at)
       VALUES ($1, $2, now())
       ON CONFLICT (brand) DO UPDATE
       SET config=EXCLUDED.config, updated_at=now()`,
      [configuration.brand.trim().toLocaleLowerCase(), configuration]
    );
  }

  async enqueueOutreachJob(
    input: EnqueueOutreachJob,
    at: string
  ): Promise<OutreachJob> {
    const id = randomUUID();
    const inserted = await this.pool.query(
      `INSERT INTO outreach_jobs
       (id, idempotency_key, type, status, awb, ndr_event_id, conversation_id,
        scheduled_at, target_by, attempt_count, last_error, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 0, $10, $11, $11)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING *`,
      [
        id,
        input.idempotencyKey,
        input.type,
        input.initialStatus ?? "pending",
        input.awb,
        input.ndrEventId,
        input.conversationId ?? null,
        input.scheduledAt,
        input.targetBy ?? null,
        input.lastError ?? null,
        at
      ]
    );
    if (inserted.rows[0]) return mapOutreachJob(inserted.rows[0]);
    const existing = await this.getOutreachJobByKey(input.idempotencyKey);
    if (!existing) throw new Error("Outreach job could not be loaded after enqueue");
    return existing;
  }

  async getOutreachJob(id: string): Promise<OutreachJob | undefined> {
    const result = await this.pool.query(
      "SELECT * FROM outreach_jobs WHERE id=$1",
      [id]
    );
    return result.rows[0] ? mapOutreachJob(result.rows[0]) : undefined;
  }

  async getOutreachJobByKey(
    idempotencyKey: string
  ): Promise<OutreachJob | undefined> {
    const result = await this.pool.query(
      "SELECT * FROM outreach_jobs WHERE idempotency_key=$1",
      [idempotencyKey]
    );
    return result.rows[0] ? mapOutreachJob(result.rows[0]) : undefined;
  }

  async listOutreachJobs(limit = 100): Promise<OutreachJob[]> {
    const result = await this.pool.query(
      `SELECT * FROM outreach_jobs
       ORDER BY created_at DESC, id DESC
       LIMIT $1`,
      [Math.max(1, Math.min(500, limit))]
    );
    return result.rows.map(mapOutreachJob);
  }

  async claimDueOutreachJobs(
    now: string,
    leaseMilliseconds: number,
    limit: number
  ): Promise<OutreachJob[]> {
    const result = await this.pool.query(
      `WITH due AS (
         SELECT id
         FROM outreach_jobs
         WHERE (status='pending' AND COALESCE(next_attempt_at, scheduled_at) <= $1)
            OR (status='processing' AND lease_until <= $1)
         ORDER BY COALESCE(next_attempt_at, scheduled_at), created_at
         FOR UPDATE SKIP LOCKED
         LIMIT $3
       )
       UPDATE outreach_jobs AS job
       SET status='processing',
           attempt_count=job.attempt_count + 1,
           last_attempt_at=$1,
           lease_until=$1::timestamptz + ($2 * interval '1 millisecond'),
           updated_at=$1
       FROM due
       WHERE job.id=due.id
       RETURNING job.*`,
      [now, leaseMilliseconds, Math.max(0, limit)]
    );
    return result.rows.map(mapOutreachJob);
  }

  async updateOutreachJob(
    id: string,
    update: OutreachJobUpdate
  ): Promise<OutreachJob> {
    const result = await this.pool.query(
      `UPDATE outreach_jobs
       SET status=$2,
           conversation_id=COALESCE($3, conversation_id),
           sent_at=$4,
           next_attempt_at=$5,
           last_error=$6,
           lease_until=NULL,
           updated_at=$7
       WHERE id=$1 AND status='processing'
       RETURNING *`,
      [
        id,
        update.status,
        update.conversationId ?? null,
        update.sentAt ?? null,
        update.nextAttemptAt ?? null,
        update.lastError ?? null,
        update.at
      ]
    );
    if (!result.rows[0]) throw new Error("Outreach job is not being processed");
    return mapOutreachJob(result.rows[0]);
  }

  async cancelPendingOutreachJob(id: string, at: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE outreach_jobs
       SET status='cancelled', last_error='operator_cancelled', updated_at=$2
       WHERE id=$1 AND status='pending'`,
      [id, at]
    );
    return result.rowCount === 1;
  }

  async retryExhaustedOutreachJob(id: string, at: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE outreach_jobs
       SET status='pending',
           next_attempt_at=$2,
           last_error=NULL,
           lease_until=NULL,
           updated_at=$2
       WHERE id=$1 AND status='failed' AND last_error='retry_exhausted'`,
      [id, at]
    );
    return result.rowCount === 1;
  }

  async getOutreachFeedCursor(): Promise<string | undefined> {
    const result = await this.pool.query(
      "SELECT state_value FROM outreach_worker_state WHERE state_key='ndr_feed_cursor'"
    );
    const value = result.rows[0]?.state_value;
    return typeof value === "string" ? value : undefined;
  }

  async setOutreachFeedCursor(
    cursor: string | undefined,
    at: string
  ): Promise<void> {
    if (cursor === undefined) {
      await this.pool.query(
        "DELETE FROM outreach_worker_state WHERE state_key='ndr_feed_cursor'"
      );
      return;
    }
    await this.pool.query(
      `INSERT INTO outreach_worker_state (state_key, state_value, updated_at)
       VALUES ('ndr_feed_cursor', $1, $2)
       ON CONFLICT (state_key) DO UPDATE
       SET state_value=EXCLUDED.state_value, updated_at=EXCLUDED.updated_at`,
      [cursor, at]
    );
  }

  async claimOperation(
    operation: Omit<ActionOperation, "status" | "detail">
  ): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO action_operations (idempotency_key, awb, action, status)
       VALUES ($1, $2, $3, 'pending')
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [operation.idempotencyKey, operation.awb, operation.action]
    );
    return result.rowCount === 1;
  }

  async getOperation(idempotencyKey: string): Promise<ActionOperation | undefined> {
    const result = await this.pool.query(
      `SELECT idempotency_key, awb, action, status, detail, mode
       FROM action_operations WHERE idempotency_key=$1`,
      [idempotencyKey]
    );
    const row = result.rows[0] as
      | {
          idempotency_key: string;
          awb: string;
          action: string;
          status: ActionOperation["status"];
          detail: string | null;
          mode: ActionOperation["mode"] | null;
        }
      | undefined;
    return row
      ? {
          idempotencyKey: row.idempotency_key,
          awb: row.awb,
          action: row.action,
          status: row.status,
          ...(row.detail ? { detail: row.detail } : {}),
          ...(row.mode ? { mode: row.mode } : {})
        }
      : undefined;
  }

  async listOperations(): Promise<ActionOperation[]> {
    const result = await this.pool.query(
      `SELECT idempotency_key, awb, action, status, detail, mode
       FROM action_operations ORDER BY updated_at DESC`
    );
    return result.rows.map((row) => {
      const mode = row.mode === "simulator" || row.mode === "tms" ? row.mode : undefined;
      return {
        idempotencyKey: String(row.idempotency_key),
        awb: String(row.awb),
        action: String(row.action),
        status: row.status as ActionOperation["status"],
        ...(row.detail ? { detail: String(row.detail) } : {}),
        ...(mode ? { mode } : {})
      };
    });
  }

  async finishOperation(
    idempotencyKey: string,
    result: Pick<ActionOperation, "status"> & {
      detail?: string;
      mode?: ActionOperation["mode"];
    },
    timelineEvent?: ShipmentTimelineEvent
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const update = await client.query(
        `UPDATE action_operations
         SET status=$2, detail=$3, mode=$4, updated_at=now()
         WHERE idempotency_key=$1`,
        [idempotencyKey, result.status, result.detail ?? null, result.mode ?? null]
      );
      if (update.rowCount !== 1) throw new Error("Action operation was not claimed");
      if (timelineEvent) await this.insertTimeline(client, [timelineEvent]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  private get conversationSelect(): string {
    return `SELECT c.*, COALESCE(
        json_agg(json_build_object(
          'id', m.id, 'sourceMessageId', m.source_message_id, 'role', m.role,
          'text', m.text, 'createdAt', m.created_at
        ) ORDER BY m.created_at) FILTER (WHERE m.id IS NOT NULL),
        '[]'::json
      ) AS messages
       FROM conversations c
       LEFT JOIN conversation_messages m ON m.conversation_id = c.id`;
  }

  private async insertMessages(
    client: PoolClient,
    conversationId: string,
    messages: Conversation["messages"]
  ): Promise<void> {
    for (const message of messages) {
      await client.query(
        `INSERT INTO conversation_messages
         (id, conversation_id, source_message_id, role, text, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          message.id,
          conversationId,
          message.sourceMessageId ?? null,
          message.role,
          message.text,
          message.createdAt
        ]
      );
    }
  }

  private async insertTimeline(
    client: PoolClient,
    events: readonly ShipmentTimelineEvent[]
  ): Promise<void> {
    for (const event of events) {
      await client.query(
        `INSERT INTO shipment_timeline_events (id, awb, type, occurred_at, summary)
         VALUES ($1, $2, $3, $4, $5)`,
        [event.id, event.awb, event.type, event.occurredAt, event.summary]
      );
    }
  }
}

function mapConversation(row: Record<string, unknown>): Conversation {
  const rawMessages = row.messages as Array<Record<string, unknown>>;
  return {
    id: String(row.id),
    awb: String(row.awb),
    brand: String(row.brand ?? ""),
    customerKey: String(row.customer_key),
    state: row.state as Conversation["state"],
    language: row.language as Conversation["language"],
    failureReason: row.failure_reason as Conversation["failureReason"],
    messages: rawMessages.map((message) => ({
      id: String(message.id),
      role: message.role as Conversation["messages"][number]["role"],
      text: String(message.text),
      createdAt: new Date(String(message.createdAt)).toISOString(),
      ...(typeof message.sourceMessageId === "string"
        ? { sourceMessageId: message.sourceMessageId }
        : {})
    })),
    reminderCount: Number(row.reminder_count),
    version: Number(row.version),
    createdAt: new Date(String(row.created_at)).toISOString(),
    updatedAt: new Date(String(row.updated_at)).toISOString(),
    ...(row.owner_operator_id
      ? { ownerOperatorId: String(row.owner_operator_id) }
      : {}),
    ...(row.outcome
      ? { outcome: row.outcome as NonNullable<Conversation["outcome"]> }
      : {})
  };
}

function mapOutreachJob(row: Record<string, unknown>): OutreachJob {
  const optionalDate = (key: string) => {
    const value = row[key];
    return value === null || value === undefined
      ? undefined
      : new Date(String(value)).toISOString();
  };
  const date = (key: string) => new Date(String(row[key])).toISOString();
  const lastError = row.last_error ? String(row.last_error) : undefined;
  const conversationId = row.conversation_id
    ? String(row.conversation_id)
    : undefined;
  const targetBy = optionalDate("target_by");
  const nextAttemptAt = optionalDate("next_attempt_at");
  const sentAt = optionalDate("sent_at");
  const lastAttemptAt = optionalDate("last_attempt_at");
  const leaseUntil = optionalDate("lease_until");
  return {
    id: String(row.id),
    idempotencyKey: String(row.idempotency_key),
    type: row.type as OutreachJob["type"],
    status: row.status as OutreachJobStatus,
    awb: String(row.awb),
    ndrEventId: String(row.ndr_event_id),
    ...(conversationId ? { conversationId } : {}),
    scheduledAt: date("scheduled_at"),
    ...(targetBy ? { targetBy } : {}),
    ...(nextAttemptAt ? { nextAttemptAt } : {}),
    ...(sentAt ? { sentAt } : {}),
    attemptCount: Number(row.attempt_count),
    ...(lastAttemptAt ? { lastAttemptAt } : {}),
    ...(leaseUntil ? { leaseUntil } : {}),
    ...(lastError ? { lastError } : {}),
    createdAt: date("created_at"),
    updatedAt: date("updated_at")
  };
}
