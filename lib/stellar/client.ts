import { createHash } from "node:crypto";
import {
  Asset,
  Horizon,
  Keypair,
  Memo,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { STELLAR_TESTNET } from "./config";

export type SettlementRequest = {
  taskId: string;
  destination: string;
  amountXlm: string;
  participants: string[];
  riskScore?: number;
  riskDecision: "approved" | "rejected";
  outcome: string;
};

export type SettlementResult = {
  operationId: string;
  txHash: string;
  ledger: number;
  feeCharged: string;
  auditKey: string;
  sourceAccount: string;
  destinationAccount: string;
  amountXlm: string;
};

/**
 * Returns the versioned audit namespace for a task identifier.
 *
 * Format: `audit.v1.<hex8>` where `hex8` is the first 8 hex characters of the
 * SHA-256 digest of the raw task ID.  This is collision-resistant regardless of
 * how the human-readable portion is formatted: "TASK-001" and "task--001" map
 * to different digests and therefore different namespaces.
 *
 * Key length: "audit.v1." (9) + 8 = 17 bytes as a base key, plus the longest
 * suffix ".sha256" (7) = 24 bytes total — well within Stellar's 64-byte limit.
 *
 * Memo text: "agentmesh:" (10) + 8 = 18 bytes — well within the 28-byte limit.
 */
export function taskAuditNamespace(taskId: string): string {
  const hex8 = createHash("sha256").update(taskId).digest("hex").slice(0, 8);
  return `audit.v1.${hex8}`;
}

/**
 * Retained for reading legacy receipts written before the v1 namespace scheme.
 *
 * Legacy keys used the first 12 alphanumeric characters of the lowercased task
 * ID: `audit.<sanitized>`.  New writes never use this function; it is only
 * consulted when looking up existing account data that may pre-date the fix.
 *
 * @deprecated Use `taskAuditNamespace` for all new writes.
 */
export function sanitizeTaskId(taskId: string): string {
  return taskId.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 12) || "task";
}

export class StellarTestnetClient {
  private readonly server: Horizon.Server;
  private readonly signer: Keypair;

  constructor(secret: string, horizonUrl = STELLAR_TESTNET.horizonUrl) {
    if (!secret) {
      throw new Error("STELLAR_EXECUTOR_SECRET is required for testnet execution");
    }
    this.signer = Keypair.fromSecret(secret);
    this.server = new Horizon.Server(horizonUrl);
  }

  get publicKey(): string {
    return this.signer.publicKey();
  }

  async settleAndRecordAudit(request: SettlementRequest): Promise<SettlementResult> {
    if (!StrKey.isValidEd25519PublicKey(request.destination)) {
      throw new Error("STELLAR_EXECUTION_DESTINATION must be a valid G... account");
    }

    const source = await this.server.loadAccount(this.publicKey);
    const baseFee = await this.server.fetchBaseFee();
    const auditKey = taskAuditNamespace(request.taskId);
    const auditPayload = JSON.stringify({
      taskId: request.taskId,
      participants: request.participants,
      riskScore: request.riskScore,
      riskDecision: request.riskDecision,
      outcome: request.outcome,
      completedAt: new Date().toISOString(),
    });
    const auditDigest = createHash("sha256").update(auditPayload).digest();
    const participantDigest = createHash("sha256")
      .update(request.participants.join(","))
      .digest("hex");

    // Memo: "agentmesh:" (10) + 8 hex chars = 18 bytes, within the 28-byte limit.
    const memoText = `agentmesh:${auditKey.slice("audit.v1.".length)}`;

    const transaction = new TransactionBuilder(source, {
      fee: String(baseFee),
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        Operation.payment({
          destination: request.destination,
          asset: Asset.native(),
          amount: request.amountXlm,
        })
      )
      .addOperation(Operation.manageData({ name: `${auditKey}.sha256`, value: auditDigest }))
      .addOperation(
        Operation.manageData({
          name: `${auditKey}.risk`,
          value: `${request.riskDecision}:${request.riskScore ?? "n/a"}`,
        })
      )
      .addOperation(
        Operation.manageData({
          name: `${auditKey}.agents`,
          value: participantDigest,
        })
      )
      .addMemo(Memo.text(memoText))
      .setTimeout(60)
      .build();

    transaction.sign(this.signer);
    const result = await this.server.submitTransaction(transaction);
    if (!result.successful) {
      throw new Error(`Stellar transaction ${result.hash} was not successful`);
    }

    return {
      operationId: auditKey,
      txHash: result.hash,
      ledger: result.ledger,
      feeCharged: transaction.fee,
      auditKey,
      sourceAccount: this.publicKey,
      destinationAccount: request.destination,
      amountXlm: request.amountXlm,
    };
  }

  /**
   * Looks up audit data for a task from Stellar account data.
   *
   * Checks the v1 namespace first.  If no v1 entry is found, falls back to the
   * legacy sanitized key so that receipts written before the fix remain readable.
   * Unrelated account data entries are left untouched in both cases.
   */
  async lookupAuditReceipt(
    accountId: string,
    taskId: string,
  ): Promise<{ namespace: string; legacy: boolean; data: Record<string, string> } | null> {
    const account = await this.server.loadAccount(accountId);
    const raw = account.data_attr as Record<string, string>;
    const decode = (v: string) => Buffer.from(v, "base64").toString("utf8");

    // Try v1 namespace first.
    const v1Prefix = taskAuditNamespace(taskId);
    const v1Entries = Object.entries(raw).filter(([k]) => k.startsWith(`${v1Prefix}.`));
    if (v1Entries.length > 0) {
      return {
        namespace: v1Prefix,
        legacy: false,
        data: Object.fromEntries(v1Entries.map(([k, v]) => [k, decode(v)])),
      };
    }

    // Fall back to the legacy sanitized namespace.
    const legacyPrefix = `audit.${sanitizeTaskId(taskId)}`;
    const legacyEntries = Object.entries(raw).filter(([k]) => k.startsWith(`${legacyPrefix}.`));
    if (legacyEntries.length > 0) {
      return {
        namespace: legacyPrefix,
        legacy: true,
        data: Object.fromEntries(legacyEntries.map(([k, v]) => [k, decode(v)])),
      };
    }

    return null;
  }
}
