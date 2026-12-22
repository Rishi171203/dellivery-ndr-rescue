export type SupportedLanguage = "en" | "hi" | "hinglish" | "ta" | "unknown";

export type DeliveryFailureReason =
  | "CUSTOMER_NOT_REACHABLE"
  | "ADDRESS_ISSUE"
  | "FUTURE_DELIVERY_REQUESTED"
  | "CUSTOMER_REFUSED"
  | "COD_NOT_READY"
  | "UNKNOWN";

export type PaymentMode = "COD" | "PREPAID";
export type DeliverySlot = "morning" | "afternoon" | "evening";

export interface Customer {
  name?: string;
  phone?: string;
  preferredLanguage?: SupportedLanguage;
}

export interface ShipmentAddress {
  line1?: string;
  houseNumber?: string;
  landmark?: string;
  city?: string;
  pincode?: string;
}

export interface ShipmentItem {
  sku: string;
  name: string;
  quantity: number;
}

export interface Shipment {
  awb: string;
  brand: string;
  paymentMode: PaymentMode;
  codAmount: number;
  customer: Customer;
  address: ShipmentAddress;
  items: ShipmentItem[];
}

export interface NdrEvent {
  id: string;
  awb: string;
  reason: DeliveryFailureReason;
  courierRemark?: string;
  attemptNumber: number;
  attemptedAt: string;
}

export type ConversationState =
  | "new"
  | "active"
  | "awaiting_customer"
  | "human_takeover"
  | "resolved"
  | "opted_out"
  | "closed";

export type MessageRole = "assistant" | "customer" | "operator" | "system";

export interface ConversationMessage {
  id: string;
  sourceMessageId?: string;
  role: MessageRole;
  text: string;
  createdAt: string;
}

export type StructuredOutcomeType =
  | "reattempt_scheduled"
  | "address_corrected"
  | "landmark_collected"
  | "switch_to_prepaid"
  | "rto_confirmed"
  | "customer_refused"
  | "customer_abusive"
  | "customer_unreachable"
  | "human_intervention_required"
  | "customer_opted_out";

export interface StructuredOutcome {
  type: StructuredOutcomeType;
  confirmed: boolean;
  slot?: DeliverySlot;
  scheduledDate?: string;
  address?: ShipmentAddress;
  reason?: string;
}

export interface Conversation {
  id: string;
  awb: string;
  brand: string;
  customerKey: string;
  ownerOperatorId?: string;
  state: ConversationState;
  language: SupportedLanguage;
  failureReason: DeliveryFailureReason;
  messages: ConversationMessage[];
  outcome?: StructuredOutcome;
  reminderCount: number;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface ShipmentTimelineEvent {
  id: string;
  awb: string;
  type: string;
  occurredAt: string;
  summary: string;
}

export type SimulatorShipmentStatus =
  | "ndr_open"
  | "reattempt_scheduled"
  | "address_updated"
  | "prepaid"
  | "rto"
  | "opted_out";

export interface OpsShipment {
  awb: string;
  brand: string;
  reason: DeliveryFailureReason;
  attemptedAt: string;
  attemptNumber: number;
  paymentMode: PaymentMode;
  codAmount: number;
  status: SimulatorShipmentStatus | ConversationState;
  shipmentStatus: SimulatorShipmentStatus;
  language: SupportedLanguage;
  conversationId?: string;
  conversationState?: ConversationState;
  outcome?: StructuredOutcome;
  actionStatus?: "pending" | "succeeded" | "failed" | "unknown";
  actionMode?: "simulator" | "tms";
}

export interface OpsConversation {
  id: string;
  awb: string;
  brand: string;
  state: ConversationState;
  language: SupportedLanguage;
  failureReason: DeliveryFailureReason;
  messages: ConversationMessage[];
  outcome?: StructuredOutcome;
  reminderCount: number;
  ownerOperatorId?: string;
  createdAt: string;
  updatedAt: string;
  takeover?: HumanTakeover;
}

export interface OpsMetrics {
  totalShipments: number;
  openNdr: number;
  activeConversations: number;
  humanTakeovers: number;
  confirmedActions: number;
  pendingActions: number;
  failedOrUnknownActions: number;
  simulator: boolean;
}

export type OutreachJobType = "initial_outreach" | "reminder";
export type OutreachJobStatus =
  | "pending"
  | "processing"
  | "sent"
  | "failed"
  | "cancelled";

export interface OutreachJob {
  id: string;
  idempotencyKey: string;
  type: OutreachJobType;
  status: OutreachJobStatus;
  awb: string;
  ndrEventId: string;
  conversationId?: string;
  scheduledAt: string;
  targetBy?: string;
  nextAttemptAt?: string;
  sentAt?: string;
  attemptCount: number;
  lastAttemptAt?: string;
  leaseUntil?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

export interface HumanTakeover {
  conversationId: string;
  operatorId: string;
  takenAt: string;
  active: boolean;
}

export interface CustomerOptOut {
  customerKey: string;
  optedOutAt: string;
  sourceConversationId: string;
}

export interface BrandConfiguration {
  brand: string;
  displayName: string;
  supportedLanguages: Exclude<SupportedLanguage, "unknown">[];
  communicationTone: "warm" | "professional";
  allowedRecoveryActions: ("reattempt" | "address_update" | "prepaid" | "rto")[];
  reminderPolicy: {
    enabled: boolean;
    maxReminders: number;
    delayMinutes: number;
  };
  outreachLimits: {
    maxAutomatedMessagesPerConversation: number;
  };
  escalationRules: {
    ndrReasons: DeliveryFailureReason[];
  };
  optOutPolicy: {
    additionalPhrases: string[];
    permanentSuppression: true;
  };
  addressPolicy: {
    requirePincode: true;
    requireServiceabilityCheck: true;
  };
}
