// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package movementfailure

import "github.com/superdurable/dex/sdk-go/dex"

type ParentFlow struct{ dex.FlowDefaults }

func (*ParentFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{dex.DefineStartStep(StartStep{}), dex.DefineStep(TargetStep{}), dex.DefineStep(RecoveryStep{})}
}

func (flow *ParentFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(flow.GetDexSummary, nil), dex.DefineRPC(flow.GetDexDisplay, nil)}
}

func (*ParentFlow) GetDexSummary(dex.Context, dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

func (*ParentFlow) GetDexDisplay(dex.Context, dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:group group-id:work group-label:"Work"
// dex:explanation text:"Starts the work Step with a recovery route."
type StartStep struct {
	dex.StepDefaultsNoWaitFor[string]
}

func (StartStep) Execute(_ dex.Context, input string) (*dex.StepDecision, error) {
	options := workStepOptions()
	if input == "one" {
		return dex.GoTo(TargetStep{}, input,
			dex.WithStepOptions(&dex.StepOptions{ExecuteFailure: dex.ProceedToOnExecuteFailure(StartStep{}, nil)}),
			dex.WithStepOptions(options)), nil
	}
	return dex.GoToMany(dex.MovementOf(TargetStep{}, input, dex.WithStepOptions(options))), nil
}

func (StartStep) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteFailure: dex.ProceedToOnExecuteFailure(TargetStep{}, nil)}
}

func workStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteFailure: dex.ProceedToOnExecuteFailure(RecoveryStep{}, nil)}
}

// dex:group group-id:work group-label:"Work"
// dex:explanation text:"Performs the work."
type TargetStep struct {
	dex.StepDefaultsNoWaitFor[string]
}

func (TargetStep) Execute(dex.Context, string) (*dex.StepDecision, error) {
	return dex.DeadEnd(), nil
}

// dex:group group-id:work group-label:"Work"
// dex:explanation text:"Recovers from a failed attempt."
type RecoveryStep struct {
	dex.StepDefaultsNoWaitFor[string]
}

func (RecoveryStep) Execute(dex.Context, string) (*dex.StepDecision, error) {
	return dex.DeadEnd(), nil
}
