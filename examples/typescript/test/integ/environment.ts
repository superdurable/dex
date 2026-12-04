/*
 * Copyright (c) 2022-2026 Super Durable, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client, Registry, openBlobCache, type Flow } from "@superdurable/dex";

import { getClient, setClient } from "../../src/client-holder.js";
import { HOUR_MS } from "../../src/config/env.js";
import {
  startExampleWorker,
} from "../../src/config/worker.js";
import { creditCheckFlow } from "../../src/patterns/cancel-case/credit-check-flow.js";
import { LoanApplicationFlow } from "../../src/patterns/cancel-case/loan-application-flow.js";
import { OrderFulfillmentFlow } from "../../src/patterns/child-flows-business-identity/order-fulfillment-flow.js";
import { ShipmentFlow } from "../../src/patterns/child-flows-business-identity/shipment-flow.js";
import { recordBackfillFlow } from "../../src/patterns/control-long-running-work/record-backfill-flow.js";
import { contractEditFlow } from "../../src/patterns/critical-section/contract-edit-flow.js";
import { claimDecisionFlow } from "../../src/patterns/locked-decision-rounds/claim-decision-flow.js";
import { customerAccountFlow } from "../../src/patterns/entity-flow/customer-account-flow.js";
import { offerResponseFlow } from "../../src/patterns/deferred-choice/offer-response-flow.js";
import { ExpenseReimbursementFlow } from "../../src/patterns/fail-fast/expense-reimbursement-flow.js";
import { FakePaymentProvider } from "../../src/patterns/fail-fast/fake-payment-provider.js";
import { supportTicketFlow } from "../../src/patterns/inbound-event-loop/support-ticket-flow.js";
import { FakeJobService } from "../../src/patterns/polling/fake-job-service.js";
import { PollingWithTimerFlow } from "../../src/patterns/polling-with-timer/polling-with-timer-flow.js";
import { failureRecoveryFlow } from "../../src/patterns/recovery/failure-recovery-flow.js";
import { workflowPatternFlows } from "../../src/patterns/workflow-patterns/workflow-pattern-flows.js";
import { channelFlow } from "../../src/primitives/channel/channel-flow.js";
import { reportGenerationFlow } from "../../src/primitives/rpc-canceling-steps/report-generation-flow.js";
import { streamFlow } from "../../src/primitives/stream/stream-flow.js";
import { engagementFlow } from "../../src/products/engagement/engagement-flow.js";
import { dealDSLFlow } from "../../src/products/deal-dsl/deal-dsl-flow.js";
import { jobPostingFlow } from "../../src/products/job-post/job-post-flow.js";
import { orchestrationFlow } from "../../src/products/microservices/orchestration-flow.js";
import { moneyTransferFlow } from "../../src/products/money-transfer/money-transfer-flow.js";
import { OrderProcessingFlow } from "../../src/products/order-processing/order-processing-flow.js";
import { MyDependencyService } from "../../src/shared/my-dependency-service.js";
import { subscriptionFlow } from "../../src/products/subscription/subscription-flow.js";
import { userOnboardingFlow } from "../../src/products/signup/user-signup-flow.js";
import { claimDecisionProbeFlow } from "./claim-decision-probe-flow.js";
import {
  cancelCaseOrderProbeFlow,
  deferredChoiceOrderProbeFlow,
} from "./condition-order-probe-flows.js";
import {
  offerDecisionGateProbeFlow,
  offerResponseWindowProbeFlow,
} from "./offer-response-window-probe-flow.js";

const orderProcessingFlow = new OrderProcessingFlow(new MyDependencyService());
const loanApplicationFlow = new LoanApplicationFlow(getClient, creditCheckFlow);
const paymentProvider = new FakePaymentProvider();
const expenseReimbursementFlow = new ExpenseReimbursementFlow(paymentProvider);
const pollingJobs = new FakeJobService();
const pollingWithTimerFlow = new PollingWithTimerFlow(pollingJobs);
const shipmentFlow: ShipmentFlow = new ShipmentFlow(getClient, (): OrderFulfillmentFlow => orderFulfillmentFlow);
const orderFulfillmentFlow: OrderFulfillmentFlow = new OrderFulfillmentFlow(getClient, shipmentFlow);

export interface IntegEnvironment {
  readonly client: Client;
  readonly failureRecoveryFlow: typeof failureRecoveryFlow;
  readonly channelFlow: typeof channelFlow;
  readonly reportGenerationFlow: typeof reportGenerationFlow;
  readonly streamFlow: typeof streamFlow;
  readonly moneyTransferFlow: typeof moneyTransferFlow;
  readonly orderProcessingFlow: typeof orderProcessingFlow;
  readonly engagementFlow: typeof engagementFlow;
  readonly dealDSLFlow: typeof dealDSLFlow;
  readonly jobPostingFlow: typeof jobPostingFlow;
  readonly orchestrationFlow: typeof orchestrationFlow;
  readonly subscriptionFlow: typeof subscriptionFlow;
  readonly userOnboardingFlow: typeof userOnboardingFlow;
  readonly loanApplicationFlow: typeof loanApplicationFlow;
  readonly expenseReimbursementFlow: ExpenseReimbursementFlow;
  readonly paymentProvider: FakePaymentProvider;
  readonly pollingJobs: FakeJobService;
  readonly pollingWithTimerFlow: PollingWithTimerFlow;
  readonly shipmentFlow: typeof shipmentFlow;
  readonly orderFulfillmentFlow: typeof orderFulfillmentFlow;
  readonly customerAccountFlow: typeof customerAccountFlow;
  newFlowId(prefix: string): string;
  startOptions(): { timeoutMs: number };
  close(): Promise<void>;
}

let shared: Promise<IntegEnvironment> | undefined;
let users = 0;

export async function acquireIntegEnvironment(): Promise<IntegEnvironment> {
  // Test files acquire concurrently; sharing the pending start keeps one Worker per Flow type.
  shared ??= startIntegEnvironment();
  users += 1;
  return shared;
}

export async function releaseIntegEnvironment(): Promise<void> {
  users -= 1;
  if (users === 0 && shared !== undefined) {
    const environment = shared;
    shared = undefined;
    await (await environment).close();
  }
}

async function startIntegEnvironment(): Promise<IntegEnvironment> {
  const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
  const flows: readonly Flow<any>[] = [
    failureRecoveryFlow,
    channelFlow,
    reportGenerationFlow,
    streamFlow,
    moneyTransferFlow,
    orderProcessingFlow,
    engagementFlow,
    dealDSLFlow,
    jobPostingFlow,
    orchestrationFlow,
    subscriptionFlow,
    userOnboardingFlow,
    ...workflowPatternFlows,
    offerResponseFlow,
    supportTicketFlow,
    recordBackfillFlow,
    contractEditFlow,
    claimDecisionFlow,
    creditCheckFlow,
    loanApplicationFlow,
    expenseReimbursementFlow,
    pollingWithTimerFlow,
    shipmentFlow,
    orderFulfillmentFlow,
    customerAccountFlow,
    deferredChoiceOrderProbeFlow,
    cancelCaseOrderProbeFlow,
    offerResponseWindowProbeFlow,
    offerDecisionGateProbeFlow,
    claimDecisionProbeFlow,
  ];
  const registry = new Registry(flows);
  const cacheDirectory = await mkdtemp(join(tmpdir(), "dex-typescript-examples-integ-"));
  const blobCache = openBlobCache({
    directory: cacheDirectory,
    maxBytes: 64 * 1024 * 1024,
  });
  const worker = await startExampleWorker(
    registry,
    blobCache,
    serverAddress,
  );
  const client = new Client(registry, blobCache, {
    serverAddress,
  });
  // Steps that stop child Flows read the Client from the holder.
  setClient(client);
  return {
    client,
    failureRecoveryFlow,
    channelFlow,
    reportGenerationFlow,
    streamFlow,
    moneyTransferFlow,
    orderProcessingFlow,
    engagementFlow,
    dealDSLFlow,
    jobPostingFlow,
    orchestrationFlow,
    subscriptionFlow,
    userOnboardingFlow,
    loanApplicationFlow,
    expenseReimbursementFlow,
    paymentProvider,
    pollingJobs,
    pollingWithTimerFlow,
    shipmentFlow,
    orderFulfillmentFlow,
    customerAccountFlow,
    newFlowId(prefix: string) {
      return `${prefix}-${randomUUID()}`;
    },
    startOptions() {
      return { timeoutMs: HOUR_MS };
    },
    async close() {
      await Promise.race([
        (async () => {
          await client.close();
          await worker.close();
          blobCache.close();
          await rm(cacheDirectory, { recursive: true, force: true });
        })(),
        delay(3_000),
      ]);
    },
  };
}

export async function awaitCondition<T>(
  load: () => Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs: number,
  message: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await load();
    if (predicate(last)) {
      return last;
    }
    await delay(200);
  }
  throw new Error(`${message}; last=${JSON.stringify(last)}`);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
