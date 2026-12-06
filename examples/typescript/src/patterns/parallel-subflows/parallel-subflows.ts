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

import {
  Attribute,
  AttributeMap,
  Channel,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  IdReusePolicy,
  StepList,
  StepMovement,
  SubFlow,
  Timer,
  Wait,
  booleanCodec,
  doubleCodec,
  forceCompleteIfChannelsEmpty,
  goTo,
  goToMany,
  gracefulComplete,
  jsonCodec,
  rpc,
  stringCodec,
  voidCodec,
  type Codec,
  type Context,
  type Client,
  type Flow,
  type FlowStatus,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

import { getClient } from "../../client-holder.js";
import { isFlowMissingOrInactive } from "../../service-errors.js";

const DEFAULT_CONCURRENCY = 10;
const MAX_BUFFERED_REQUESTS = 100;
const ADMISSION_INTERVAL_MS = 30_000;

export interface ParentInput {
  readonly requests: readonly string[];
  readonly concurrency: number;
}

export interface SubmitRequestInput {
  readonly request: string;
  readonly parentIds: readonly string[];
  readonly waitForCapacity?: boolean;
}

const parentInputCodec: Codec<ParentInput> = jsonCodec<ParentInput>({
  typeName: "ParentInput",
  decode: (value: unknown) => value as ParentInput,
});

const stringArrayCodec: Codec<readonly string[]> = jsonCodec<readonly string[]>({
  typeName: "string[]",
  decode: (value: unknown) => (Array.isArray(value) ? value.map(String) : []),
});

const submitRequestInputCodec: Codec<SubmitRequestInput> = jsonCodec<SubmitRequestInput>({
  typeName: "SubmitRequestInput",
  decode: (value: unknown) => value as SubmitRequestInput,
});

const requestChannel = new Channel("RequestChannel", stringCodec);

class DoWork implements Step<string> {
  public readonly inputCodec = stringCodec;

  public getStepType(): string {
    return "DoWork";
  }

  public async execute(_context: Context, request: string): Promise<StepDecision> {
    await new Promise((resolve) => setTimeout(resolve, 50 + (request.length % 10) * 50));
    return gracefulComplete(request);
  }
}

export class ExampleSubFlow implements Flow<string> {
  private readonly doWork = new DoWork();

  public getFlowType(): string {
    return "ExampleSubFlow";
  }

  public getSteps() {
    return StepList.startStep(this.doWork);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {};
  }
}

class SubFlowsStep implements Step<readonly string[]> {
  public readonly inputCodec = stringArrayCodec;

  public constructor(private readonly exampleSubFlow: ExampleSubFlow) {}

  public getStepType(): string {
    return "SubFlowsStep";
  }

  public waitFor(_context: Context, requests: readonly string[]): Wait {
    return Wait.allOf(...requests.map((request) => SubFlow.run(this.exampleSubFlow, request)));
  }

  public execute(_context: Context, _requests: readonly string[]): StepDecision {
    return gracefulComplete();
  }
}

export class BasicParentFlow implements Flow<readonly string[]> {
  private readonly subFlows: SubFlowsStep;

  public constructor(exampleSubFlow: ExampleSubFlow) {
    this.subFlows = new SubFlowsStep(exampleSubFlow);
  }

  public getFlowType(): string {
    return "BasicParentFlow";
  }

  public getSteps() {
    return StepList.startStep(this.subFlows);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {};
  }
}

const subFlowCompletedCh = new Channel("SubFlowCompletedCh", booleanCodec);
const allDoneCh = new Channel("AllDoneCh", booleanCodec);

interface ChildStopOutcome {
  readonly status: FlowStatus | "stopped" | "unknown";
  readonly result?: string;
}

const childStopOutcomes = new AttributeMap("ChildStopOutcomes", jsonCodec<ChildStopOutcome>());

class WaitForHalfInit implements Step<readonly string[]> {
  public readonly inputCodec = stringArrayCodec;

  public getStepType(): string {
    return "Init";
  }

  public execute(_context: Context, requests: readonly string[]): StepDecision {
    if (requests.length === 0) return gracefulComplete();
    return goToMany(
      StepMovement.of(WaitSubFlows, requests.length),
      ...requests.map((request) => StepMovement.of(SubFlowStep, request)),
    );
  }
}

class SubFlowStep implements Step<string> {
  public readonly inputCodec = stringCodec;

  public constructor(private readonly exampleSubFlow: ExampleSubFlow) {}

  public getStepType(): string {
    return "SubFlowStep";
  }

  public waitFor(_context: Context, request: string): Wait {
    return Wait.anyOf(SubFlow.run(this.exampleSubFlow, request), allDoneCh.forOne());
  }

  public async execute(context: Context, _request: string): Promise<StepDecision> {
    if (SubFlow.getConditionResults(context).status !== "running") {
      subFlowCompletedCh.publish(context, true);
      return gracefulComplete();
    }
    const client = getClient();
    const childFlowId = SubFlow.getFlowId(context);
    let outcome: ChildStopOutcome;
    try {
      await client.stopFlow(childFlowId);
      outcome = { status: "stopped" };
    } catch (error) {
      if (!(error instanceof FlowNotFoundError ||
        error instanceof FlowNotActiveOrNotFoundError ||
        error instanceof FlowClosingError)) {
        throw error;
      }
      outcome = await this.readChildStopOutcome(client, childFlowId);
    }
    childStopOutcomes.set(context, childFlowId, outcome);
    return gracefulComplete();
  }

  private async readChildStopOutcome(client: Client, childFlowId: string): Promise<ChildStopOutcome> {
    try {
      if ((await client.describeFlow(childFlowId)).status === "running") {
        return { status: "unknown" };
      }
    } catch (error) {
      if (error instanceof FlowNotFoundError) return { status: "unknown" };
      throw error;
    }
    const result = await client.waitForFlow(childFlowId);
    return result.completions.length === 0
      ? { status: result.status }
      : { status: result.status, result: result.singleOutput(stringCodec) };
  }
}

class WaitSubFlows implements Step<number> {
  public readonly inputCodec = doubleCodec;

  public getStepType(): string {
    return "WaitSubFlows";
  }

  public waitFor(_context: Context, total: number): Wait {
    return Wait.until(subFlowCompletedCh.forN(Math.ceil(total / 2)));
  }

  public execute(context: Context, total: number): StepDecision {
    const remaining = total - Math.ceil(total / 2);
    for (let index = 0; index < remaining; index++) allDoneCh.publish(context, true);
    return gracefulComplete();
  }
}

export class WaitForHalfParentFlow implements Flow<readonly string[]> {
  private readonly init = new WaitForHalfInit();
  private readonly subFlow: SubFlowStep;
  private readonly waitSubFlows = new WaitSubFlows();

  public constructor(exampleSubFlow: ExampleSubFlow) {
    this.subFlow = new SubFlowStep(exampleSubFlow);
  }

  public getFlowType(): string {
    return "WaitForHalfParentFlow";
  }

  public getSteps() {
    return StepList.startStep(this.init).otherSteps(this.subFlow, this.waitSubFlows);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [childStopOutcomes], channels: [subFlowCompletedCh, allDoneCh] };
  }
}

class LongLiveInit implements Step<ParentInput> {
  public readonly inputCodec = parentInputCodec;

  public getStepType(): string {
    return "Init";
  }

  public execute(context: Context, input: ParentInput): StepDecision {
    for (const request of input.requests) requestChannel.publish(context, request);
    const concurrency = input.concurrency > 0 ? input.concurrency : DEFAULT_CONCURRENCY;
    return goToMany(
      ...Array.from({ length: concurrency }, () =>
        StepMovement.of(LongLiveHandleRequest, undefined),
      ),
    );
  }
}

class LongLiveHandleRequest implements Step<void> {
  public readonly inputCodec = voidCodec;

  public getStepType(): string {
    return "HandleRequest";
  }

  public waitFor(_context: Context, _input: void): Wait {
    return Wait.until(requestChannel.forOne());
  }

  public execute(context: Context, _input: void): StepDecision {
    const request = requestChannel.results(context)[0];
    if (request === undefined) throw new Error("request is missing");
    return goTo(LongLiveHandleSubFlow, request);
  }
}

class LongLiveHandleSubFlow implements Step<string> {
  public readonly inputCodec = stringCodec;

  public constructor(
    private readonly flow: AdvancedLongLiveParentFlow,
    private readonly exampleSubFlow: ExampleSubFlow,
  ) {}

  public getStepType(): string {
    return "HandleSubFlow";
  }

  public waitFor(_context: Context, request: string): Wait {
    return Wait.until(SubFlow.run(this.exampleSubFlow, request));
  }

  public execute(context: Context, _request: string): StepDecision {
    return this.flow.stopped.get(context) === true
      ? gracefulComplete()
      : goTo(LongLiveHandleRequest, undefined);
  }
}

export class AdvancedLongLiveParentFlow implements Flow<ParentInput> {
  public readonly stopped = new Attribute("Stopped", booleanCodec);
  private readonly init = new LongLiveInit();
  private readonly handleRequest = new LongLiveHandleRequest();
  private readonly handleSubFlow: LongLiveHandleSubFlow;

  public constructor(exampleSubFlow: ExampleSubFlow) {
    this.handleSubFlow = new LongLiveHandleSubFlow(this, exampleSubFlow);
  }

  public getFlowType(): string {
    return "AdvancedLongLiveParentFlow";
  }

  public getSteps() {
    return StepList.startStep(this.init).otherSteps(this.handleRequest, this.handleSubFlow);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [this.stopped], channels: [requestChannel] };
  }

  @rpc({ inputCodec: stringCodec, outputCodec: booleanCodec })
  public sendRequest(context: Context, request: string): RPCResult<boolean> {
    if (requestChannel.size(context) >= MAX_BUFFERED_REQUESTS) return { output: false };
    requestChannel.publish(context, request);
    return { output: true };
  }

  @rpc()
  public stop(context: Context): void {
    this.stopped.set(context, true);
  }
}

class ShortLiveInit implements Step<ParentInput> {
  public readonly inputCodec = parentInputCodec;

  public constructor(private readonly flow: AdvancedShortLiveParentFlow) {}

  public getStepType(): string {
    return "Init";
  }

  public execute(context: Context, input: ParentInput): StepDecision {
    for (const request of input.requests) requestChannel.publish(context, request);
    this.flow.currSubFlowNum.set(context, 0);
    const concurrency = input.concurrency > 0 ? input.concurrency : DEFAULT_CONCURRENCY;
    return goToMany(
      ...Array.from({ length: concurrency }, () =>
        StepMovement.of(ShortLiveHandleRequest, undefined),
      ),
    );
  }
}

class ShortLiveHandleRequest implements Step<void> {
  public readonly inputCodec = voidCodec;

  public constructor(private readonly flow: AdvancedShortLiveParentFlow) {}

  public getStepType(): string {
    return "HandleRequest";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [this.flow.currSubFlowNum.lock()] };
  }

  public waitFor(_context: Context, _input: void): Wait {
    return Wait.until(requestChannel.forOne());
  }

  public execute(context: Context, _input: void): StepDecision {
    const request = requestChannel.results(context)[0];
    if (request === undefined) throw new Error("request is missing");
    this.flow.currSubFlowNum.set(context, (this.flow.currSubFlowNum.get(context) ?? 0) + 1);
    return goTo(ShortLiveHandleSubFlow, request);
  }
}

class ShortLiveHandleSubFlow implements Step<string> {
  public readonly inputCodec = stringCodec;

  public constructor(
    private readonly flow: AdvancedShortLiveParentFlow,
    private readonly exampleSubFlow: ExampleSubFlow,
  ) {}

  public getStepType(): string {
    return "HandleSubFlow";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [this.flow.currSubFlowNum.lock()] };
  }

  public waitFor(_context: Context, request: string): Wait {
    return Wait.until(SubFlow.run(this.exampleSubFlow, request));
  }

  public execute(context: Context, _request: string): StepDecision {
    const current = (this.flow.currSubFlowNum.get(context) ?? 0) - 1;
    this.flow.currSubFlowNum.set(context, current);
    if (current === 0) {
      return forceCompleteIfChannelsEmpty(
        null,
        StepMovement.of(ShortLiveHandleRequest, undefined),
        requestChannel,
      );
    }
    return goTo(ShortLiveHandleRequest, undefined);
  }
}

export class AdvancedShortLiveParentFlow implements Flow<ParentInput> {
  public readonly currSubFlowNum = new Attribute("CurrSubFlowNum", doubleCodec);
  private readonly init = new ShortLiveInit(this);
  private readonly handleRequest = new ShortLiveHandleRequest(this);
  private readonly handleSubFlow: ShortLiveHandleSubFlow;

  public constructor(exampleSubFlow: ExampleSubFlow) {
    this.handleSubFlow = new ShortLiveHandleSubFlow(this, exampleSubFlow);
  }

  public getFlowType(): string {
    return "AdvancedShortLiveParentFlow";
  }

  public getSteps() {
    return StepList.startStep(this.init).otherSteps(this.handleRequest, this.handleSubFlow);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [this.currSubFlowNum], channels: [requestChannel] };
  }

  @rpc({ inputCodec: stringCodec, outputCodec: booleanCodec })
  public sendRequest(context: Context, request: string): RPCResult<boolean> {
    if (requestChannel.size(context) >= MAX_BUFFERED_REQUESTS) return { output: false };
    requestChannel.publish(context, request);
    return { output: true };
  }
}

class SubmitStep implements Step<SubmitRequestInput> {
  public readonly inputCodec = submitRequestInputCodec;

  public constructor(private readonly parentFlow: AdvancedShortLiveParentFlow) {}

  public getStepType(): string {
    return "SubmitStep";
  }

  public waitFor(_context: Context, input: SubmitRequestInput): Wait {
    if (!input.waitForCapacity) return Wait.skipImmediately();
    return Wait.until(Timer.byDuration(ADMISSION_INTERVAL_MS));
  }

  public async execute(_context: Context, input: SubmitRequestInput): Promise<StepDecision> {
    if (input.parentIds.length === 0) throw new Error("parent Flow IDs are required");
    const parentId = input.parentIds[partition(input.request, input.parentIds.length)];
    if (parentId === undefined) throw new Error("parent Flow ID is missing");
    const accepted = await enqueueRequest(getClient(), this.parentFlow, parentId, input.request);
    if (!accepted) return goTo(SubmitStep, { ...input, waitForCapacity: true });
    return gracefulComplete(parentId);
  }
}

async function enqueueRequest(
  client: Client,
  parentFlow: AdvancedShortLiveParentFlow,
  parentId: string,
  request: string,
): Promise<boolean> {
  try {
    return await client.invokeRPC(parentFlow.sendRequest, parentId, request);
  } catch (error) {
    if (!isFlowMissingOrInactive(error)) throw error;
  }
  await client.startFlow(
    parentFlow,
    parentId,
    { requests: [request], concurrency: DEFAULT_CONCURRENCY },
    { idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING },
  );
  return true;
}

function partition(request: string, partitions: number): number {
  let hash = 2_166_136_261;
  for (const byte of new TextEncoder().encode(request)) {
    hash ^= byte;
    hash = Math.imul(hash, 16_777_619) >>> 0;
  }
  return hash % partitions;
}

export class SubmitRequestFlow implements Flow<SubmitRequestInput> {
  private readonly submit: SubmitStep;

  public constructor(parentFlow: AdvancedShortLiveParentFlow) {
    this.submit = new SubmitStep(parentFlow);
  }

  public getFlowType(): string {
    return "SubmitRequestFlow";
  }

  public getSteps() {
    return StepList.startStep(this.submit);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {};
  }
}

export const exampleSubFlow = new ExampleSubFlow();
export const basicParentFlow = new BasicParentFlow(exampleSubFlow);
export const waitForHalfParentFlow = new WaitForHalfParentFlow(exampleSubFlow);
export const advancedLongLiveParentFlow = new AdvancedLongLiveParentFlow(exampleSubFlow);
export const advancedShortLiveParentFlow = new AdvancedShortLiveParentFlow(exampleSubFlow);
export const submitRequestFlow = new SubmitRequestFlow(advancedShortLiveParentFlow);
