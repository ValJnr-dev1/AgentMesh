import { config } from "dotenv";
import express from "express";
import { pathToFileURL } from "node:url";
import { installShutdownSignals, ShutdownCoordinator } from "./shutdown";
import { nanoid } from "nanoid";
import { SseHub } from "@/lib/events/sse-hub";
import { sseData } from "@/lib/events/sse";
import { discoverAgents } from "@/lib/stellar/registry";
import { selectAgentForSkill, type SkillSelectionRejection } from "@/lib/skills/dispatch";
import { StellarTestnetClient } from "@/lib/stellar/client";
import { analyzeToken } from "@/agents/research-alpha/skills";
import { scoreRisk } from "@/agents/risk-sentinel/skills";
import { createTaskHandler, type TaskRecord } from "@/server/create-task";
import type { CoordinationEvent, Task } from "@/lib/types";
import { createReadinessHandler } from "./readiness-route";
import { describeRiskOutcome, settleIfApproved } from "@/lib/risk/policy";

config({ path: ".env.local" });
config();

const ORCHESTRATOR = "orchestrator";
const EXECUTOR = "execution-node";
const app = express();
app.use(express.json());
app.use((_req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Headers", "Content-Type, Idempotency-Key");
  next();
});

type ManagedRecord = TaskRecord & {
  submissionState?: "not_started" | "submission_started" | "confirmed";
  submissionTxHash?: string;
};
const store = new Map<string, ManagedRecord>();
const activePipelines = new Set<Promise<void>>();
const openStreams = new Set<express.Response>();
let shuttingDown = false;
function closeStreams(): void {
  for (const response of openStreams) response.end();
  openStreams.clear();
}
const streams = new SseHub();

function emit(event: Omit<CoordinationEvent, "id" | "timestamp">): void {
  const full: CoordinationEvent = {
    ...event,
    id: nanoid(),
    timestamp: new Date().toISOString(),
  };
  const record = store.get(full.taskId);
  if (record) {
    record.events.push(full);
    record.task.updatedAt = full.timestamp;
    record.task.revision = record.events.length;
    updateStatus(record.task, full);
    if (full.type === "execution.confirmed" && full.data) {
      const data = full.data as Record<string, unknown>;
      record.execution = {
        taskId: full.taskId,
        operationId: String(data.operationId ?? ""),
        txHash: data.txHash as string | undefined,
        ledger: data.ledger as number | undefined,
        feeCharged: data.feeCharged as string | undefined,
        auditKey: data.auditKey as string | undefined,
        sourceAccount: data.sourceAccount as string | undefined,
        destinationAccount: data.destinationAccount as string | undefined,
        amountXlm: data.amountXlm as string | undefined,
        participants: data.participants as string[] | undefined,
        status: "succeeded",
        logs: (data.logs as string[]) ?? [],
        chain: "stellar-testnet",
        startedAt: full.timestamp,
        completedAt: full.timestamp,
      };
    }
  }
  streams.publish(full.taskId, sseData(full));
}

function updateStatus(task: Task, event: CoordinationEvent): void {
  switch (event.type) {
    case "task.submitted":
      task.status = "submitted";
      break;
    case "discovery.completed":
      if (task.status === "submitted") task.status = "discovering";
      break;
    case "skill.invoked":
      if (task.status === "submitted" || task.status === "discovering") {
        task.status = "coordinating";
      }
      break;
    case "skill.responded":
      if (event.skill === "score_risk" && event.data) {
        const data = event.data as Record<string, unknown>;
        task.riskScore = data.risk_score as number | undefined;
        task.riskDecision =
          data.decision === "approved" || data.decision === "rejected"
            ? data.decision
            : undefined;
        if (data.rationale) task.finalSummary = String(data.rationale);
      }
      break;
    case "execution.requested":
      task.status = "execution-pending";
      break;
    case "execution.confirmed": {
      task.status = "execution-complete";
      const data = event.data as Record<string, unknown> | undefined;
      task.executionTxHash = data?.txHash as string | undefined;
      task.executionLedger = data?.ledger as number | undefined;
      break;
    }
    case "audit.recorded":
      task.auditKey = (event.data?.auditKey as string | undefined) ??
        event.payloadPreview?.split(" ")[0];
      break;
    case "execution.failed":
      task.status = "failed";
      break;
    case "task.completed":
      task.status = "execution-complete";
      break;
  }

  if (event.fromAgent && !task.participants.includes(event.fromAgent)) {
    task.participants.push(event.fromAgent);
  }
}

// Liveness only: never add dependency checks here. Dependencies belong in /ready.
app.get("/health", (_req, res) =>
  res.json({
    ok: true,
    network: "stellar-testnet",
    event: "Stellar Meridian 2026",
    streams: streams.stats(),
  })
);

app.get("/ready", createReadinessHandler());

app.get("/tasks", (_req, res) => {
  const tasks = [...store.values()]
    .map((record) => record.task)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  res.json({ tasks });
});

app.get("/tasks/:id", (req, res) => {
  const record = store.get(req.params.id);
  if (!record) return res.status(404).json({ error: "not_found" });
  return res.json(record);
});

app.post(
  "/tasks",
  (_req, res, next) => {
    if (shuttingDown) {
      res.status(503).json({ error: "shutting_down" });
      return;
    }
    next();
  },
  createTaskHandler({
    store,
    isConfigured: () =>
      Boolean(process.env.GROQ_API_KEY?.trim() || process.env.ANTHROPIC_API_KEY?.trim()),
    launch: (task) => {
      const record = store.get(task.id);
      if (record) record.submissionState = "not_started";
      startPipeline(task.id, task);
    },
  })
);

app.get("/stream/:taskId", (req, res) => {
  if (shuttingDown) {
    res.status(503).end();
    return;
  }
  const { taskId } = req.params;
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  const replay = (store.get(taskId)?.events ?? []).map(sseData);
  openStreams.add(res);
  res.once("close", () => openStreams.delete(res));
  streams.subscribe(taskId, res, replay);
});

function startPipeline(taskId: string, task: Task): void {
  const pipeline = runPipeline(taskId, task).catch((error) => {
    console.error("[pipeline]", error);
    emit({
      taskId,
      type: "execution.failed",
      fromAgent: ORCHESTRATOR,
      layer: "system",
      payloadPreview: "Agent discovery or evaluation failed. Check the backend logs.",
    });
  });
  activePipelines.add(pipeline);
  void pipeline.then(
    () => activePipelines.delete(pipeline),
    () => activePipelines.delete(pipeline)
  );
}

async function runPipeline(taskId: string, task: Task): Promise<void> {
  emit({
    taskId,
    type: "discovery.completed",
    fromAgent: ORCHESTRATOR,
    layer: "stellar",
    payloadPreview: "Reading agent identities from Stellar Testnet account data",
  });

  const agents = await discoverAgents();
  const researcherSelection = selectAgentForSkill(agents, "analyze_token");
  const evaluatorSelection = selectAgentForSkill(agents, "score_risk");
  const executorSelection = selectAgentForSkill(agents, "execute_intent");
  if (
    !researcherSelection.ok ||
    !evaluatorSelection.ok ||
    !executorSelection.ok
  ) {
    const failures: SkillSelectionRejection[] = [
      researcherSelection,
      evaluatorSelection,
      executorSelection,
    ].filter((selection): selection is SkillSelectionRejection => !selection.ok);
    const missingCapabilities = [
      ...new Set(failures.flatMap((failure) => failure.missingCapabilities)),
    ];
    emit({
      taskId,
      type: "execution.failed",
      fromAgent: ORCHESTRATOR,
      layer: "stellar",
      payloadPreview: `Missing required capabilities: ${missingCapabilities.join(", ") || "none"}`,
      data: {
        reason: failures[0].reason,
        missingCapabilities,
        failures: failures.map((failure) => ({
          skill: failure.skill,
          reason: failure.reason,
          missingCapabilities: failure.missingCapabilities,
          diagnostics: failure.diagnostics,
        })),
      },
    });
    return;
  }
  const researcher = researcherSelection.agent;
  const evaluator = evaluatorSelection.agent;
  const executor = executorSelection.agent;

  emit({
    taskId,
    type: "skill.invoked",
    fromAgent: ORCHESTRATOR,
    toAgent: researcher.name,
    skill: "analyze_token",
    layer: "gensyn",
    payloadPreview: `Invoking analyze_token on ${researcher.name}`,
  });
  const research = (await analyzeToken({
    task_id: taskId,
    prompt: task.prompt,
    category: task.category,
  })) as Record<string, unknown>;
  emit({
    taskId,
    type: "skill.responded",
    fromAgent: researcher.name,
    skill: "analyze_token",
    layer: "gensyn",
    payloadPreview: `Research complete: sentiment=${research.sentiment ?? "?"}`,
    data: research,
  });

  emit({
    taskId,
    type: "skill.invoked",
    fromAgent: ORCHESTRATOR,
    toAgent: evaluator.name,
    skill: "score_risk",
    layer: "gensyn",
    payloadPreview: "Forwarding findings for risk scoring",
  });
  const risk = await scoreRisk({ task_id: taskId, findings: research });
  emit({
    taskId,
    type: "skill.responded",
    fromAgent: evaluator.name,
    skill: "score_risk",
    layer: "gensyn",
    payloadPreview: describeRiskOutcome(risk),
    data: risk,
  });

  await settleIfApproved(risk, {
    blocked: (blocked) =>
      emit({
        taskId,
        // A failed evaluation leaves the task failed; a valid "no" completes it.
        type: blocked.status === "failed" ? "execution.failed" : "task.completed",
        fromAgent: evaluator.name,
        layer: "system",
        payloadPreview:
          blocked.status === "failed"
            ? describeRiskOutcome(blocked)
            : `Task completed without settlement. ${describeRiskOutcome(blocked)}`,
      }),
    settle: (approved) =>
      settle(taskId, approved.risk_score, [researcher.name, evaluator.name, executor.name], evaluator.name),
  });
}

async function settle(
  taskId: string,
  riskScore: number,
  participants: string[],
  evaluatorName: string,
): Promise<void> {
  emit({
    taskId,
    type: "stellar.authorized",
    fromAgent: EXECUTOR,
    layer: "stellar",
    payloadPreview: `Stellar registry confirms ${evaluatorName} is an evaluator`,
  });
  emit({
    taskId,
    type: "execution.requested",
    fromAgent: EXECUTOR,
    layer: "stellar",
    payloadPreview: "Signing XLM payment and audit digest for Stellar Testnet",
  });

  try {
    if (shuttingDown) {
      emit({
        taskId,
        type: "execution.failed",
        fromAgent: EXECUTOR,
        layer: "stellar",
        payloadPreview: "Shutdown requested before Stellar Testnet submission started",
      });
      return;
    }
    const client = new StellarTestnetClient(
      process.env.STELLAR_EXECUTOR_SECRET ?? "",
      process.env.STELLAR_HORIZON_URL
    );
    const result = await client.settleAndRecordAudit({
      taskId,
      destination: process.env.STELLAR_EXECUTION_DESTINATION ?? "",
      amountXlm: process.env.STELLAR_EXECUTION_AMOUNT_XLM ?? "0.0000001",
      participants,
      riskScore,
      riskDecision: "approved",
      outcome: "Agent risk policy approved Stellar Testnet settlement",
      shouldSubmit: () => !shuttingDown,
      onSubmissionStarted: (txHash) => {
        const record = store.get(taskId);
        if (!record) return;
        record.submissionState = "submission_started";
        record.submissionTxHash = txHash;
        record.task.executionTxHash = txHash;
      },
    });
    const record = store.get(taskId);
    if (record) record.submissionState = "confirmed";
    if (record) record.submissionTxHash = result.txHash;
    emit({
      taskId,
      type: "execution.confirmed",
      fromAgent: EXECUTOR,
      layer: "stellar",
      payloadPreview: `tx ${result.txHash.slice(0, 14)}… confirmed in ledger ${result.ledger}`,
      data: {
        operationId: result.operationId,
        txHash: result.txHash,
        ledger: result.ledger,
        feeCharged: result.feeCharged,
        auditKey: result.auditKey,
        sourceAccount: result.sourceAccount,
        destinationAccount: result.destinationAccount,
        amountXlm: result.amountXlm,
        participants,
        logs: [
          `payment ${result.amountXlm} XLM`,
          `audit key ${result.auditKey}`,
          `ledger ${result.ledger}`,
        ],
      },
    });
    emit({
      taskId,
      type: "audit.recorded",
      fromAgent: EXECUTOR,
      layer: "stellar",
      payloadPreview: `${result.auditKey} recorded with SHA-256 digest`,
      data: { auditKey: result.auditKey, txHash: result.txHash },
    });
    emit({
      taskId,
      type: "task.completed",
      layer: "system",
      payloadPreview: "Stellar Testnet execution pipeline complete",
      data: {
        auditKey: result.auditKey,
        txHash: result.txHash,
        ledger: result.ledger,
      },
    });
  } catch (error) {
    emit({
      taskId,
      type: "execution.failed",
      fromAgent: EXECUTOR,
      layer: "stellar",
      payloadPreview: error instanceof Error ? error.message : "Stellar execution failed",
    });
  }
}

export { app };

export function startServer(): void {
  const port = process.env.PORT ?? 4000;
  const server = app.listen(port, () =>
    console.log(`[server] AgentMesh Stellar Testnet backend on :${port}`)
  );
  const graceMs = Number(process.env.SHUTDOWN_GRACE_MS ?? 10_000);
  const coordinator = new ShutdownCoordinator({
    graceMs,
    closeServer: (callback) => server.close(callback),
    closeStreams,
    activeWork: () => activePipelines,
  });

  let exitStarted = false;
  installShutdownSignals(
    () => {
      shuttingDown = true;
      return coordinator.shutdown();
    },
    (code) => {
      if (exitStarted) return;
      exitStarted = true;
      process.exit(code);
    }
  );
}

const isEntrypoint =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) startServer();
