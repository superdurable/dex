// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package flowviz

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/fstest"

	"github.com/stretchr/testify/require"
)

func TestRustAnalyzerGolden(t *testing.T) {
	requireRustAnalyzerCargo(t)
	source := filepath.Join("testdata", "rust", "workflow.rs")
	graph, err := Analyze(t.Context(), source, AnalyzeOptions{FlowType: "Delivery"})
	require.NoError(t, err)
	require.True(t, graph.Valid, "%+v", graph.Diagnostics)
	require.Empty(t, graph.Diagnostics)
	graph.Source.Path = filepath.Base(source)
	actual, err := MarshalJSON(graph)
	require.NoError(t, err)
	golden := filepath.Join(filepath.Dir(source), "workflow.golden.json")
	if os.Getenv("UPDATE_SCRIPT_GOLDENS") == "1" {
		require.NoError(t, os.WriteFile(golden, actual, 0o644))
	}
	expected, err := os.ReadFile(golden)
	require.NoError(t, err)
	require.Equal(t, string(expected), string(actual))
}

func TestRustAnalyzerDynamicShapes(t *testing.T) {
	requireRustAnalyzerCargo(t)
	tests := []struct {
		source string
		codes  []string
	}{
		{"dynamic_target.rs", []string{"dynamic_step_target"}},
		{"hidden_handlers.rs", []string{"hidden_dex_decision", "hidden_dex_wait"}},
	}
	for _, test := range tests {
		t.Run(test.source, func(t *testing.T) {
			graph, err := Analyze(t.Context(), filepath.Join("testdata", "rust", "shapes", test.source), AnalyzeOptions{})
			require.NoError(t, err)
			require.False(t, graph.Valid)
			require.Equal(t, test.codes, diagnosticCodes(graph))
		})
	}
}

func TestRustAnalyzerStaticTargetsAndEarlyReturns(t *testing.T) {
	requireRustAnalyzerCargo(t)
	source := filepath.Join("testdata", "rust", "shapes", "static_targets.rs")
	graph, err := Analyze(t.Context(), source, AnalyzeOptions{FlowType: "Transfers"})
	require.NoError(t, err)
	require.True(t, graph.Valid, "%+v", graph.Diagnostics)
	require.Empty(t, graph.Diagnostics)
	require.Equal(t, "step:Start", graph.Flow.StartStepID)
	var conditions []string
	for _, edge := range graph.Edges {
		if edge.Kind != "transition" || edge.To != "step:Finished" {
			continue
		}
		for _, node := range graph.Nodes {
			if node.ID == edge.From {
				conditions = append(conditions, node.Condition)
			}
		}
	}
	require.ElementsMatch(t, []string{
		"input == 0",
		"(!(input == 0)) && ((input matches 1) && (enabled()))",
		"!(input == 0)",
	}, conditions)
	require.True(t, rustGraphHasEdge(graph, "failure_transition", "step:Start", "step:Fallback"))
}

func TestRustAnalyzerUnresolvedNamesAndTargets(t *testing.T) {
	requireRustAnalyzerCargo(t)
	source := filepath.Join("testdata", "rust", "shapes", "static_targets.rs")
	contents, err := os.ReadFile(source)
	require.NoError(t, err)
	contentsWithDynamicValues := strings.NewReplacer(
		"FLOW_NAME\n", "external::FLOW_NAME\n",
		"STEP_NAME\n", "get_step_name()\n",
		"FinishAlias::default()", "Default::default()",
		"FinishAlias::new()", "ExternalStep::new()",
	).Replace(string(contents))
	graph, err := analyzeRust(t.Context(), source, []byte(contentsWithDynamicValues), "", "")
	require.NoError(t, err)
	require.False(t, graph.Valid)
	require.ElementsMatch(t, []string{
		"flow_type_unresolved", "step_type_unresolved", "dynamic_step_target", "dynamic_step_target",
	}, diagnosticCodes(graph))
	for _, diagnostic := range graph.Diagnostics {
		if diagnostic.Code != "dynamic_step_target" {
			require.Equal(t, "warning", diagnostic.Severity)
		}
	}
	for _, node := range graph.Nodes {
		require.NotContains(t, []string{"step:Default", "step:ExternalStep"}, node.ID)
	}
}

func TestRustAnalyzerDoesNotFollowCrossFileBranchBuilder(t *testing.T) {
	requireRustAnalyzerCargo(t)
	source := filepath.Join("testdata", "rust", "shapes", "static_targets.rs")
	contents, err := os.ReadFile(source)
	require.NoError(t, err)
	withExternalCall := strings.Replace(string(contents), "[build_movement(", "[external::build_movement(", 1)
	graph, err := analyzeRust(t.Context(), source, []byte(withExternalCall), "", "")
	require.NoError(t, err)
	require.False(t, graph.Valid)
	require.Equal(t, []string{"dynamic_step_target"}, diagnosticCodes(graph))
}

func TestRustAnalyzerEveryHiddenDecisionIsBlocking(t *testing.T) {
	requireRustAnalyzerCargo(t)
	source := filepath.Join("testdata", "rust", "shapes", "hidden_handlers.rs")
	contents, err := os.ReadFile(source)
	require.NoError(t, err)
	const recognized = "StepDecision::force_complete(())"
	cases := map[string]struct {
		execute       string
		hiddenCount   int
		hasRecognized bool
	}{
		"helper in one branch":              {"if ready {\n            return Ok(" + recognized + ");\n        }\n        Ok(complete())", 1, true},
		"helper result":                     {"if ready {\n            return Ok(" + recognized + ");\n        }\n        complete_result()", 1, true},
		"variable":                          {"let decision = complete();\n        if ready {\n            return Ok(" + recognized + ");\n        }\n        Ok(decision)", 1, true},
		"if expression arm":                 {"Ok(if ready { " + recognized + " } else { complete() })", 1, true},
		"match expression arm":              {"match ready {\n            true => Ok(" + recognized + "),\n            false => Ok(complete()),\n        }", 1, true},
		"error return":                      {"if !ready {\n            return Err(HandlerError::new(\"not ready\"));\n        }\n        Ok(" + recognized + ")", 0, true},
		"every return hidden":               {"if ready {\n            return Ok(complete());\n        }\n        complete_result()", 2, false},
		"recognized local kept":             {"let decision = " + recognized + ";\n        Ok(decision)", 0, true},
		"loop tail":                         {"loop {\n            if ready {\n                return Ok(" + recognized + ");\n            }\n        }", 0, true},
		"loop value break":                  {"loop {\n            if ready {\n                return Ok(" + recognized + ");\n            }\n            break Ok(complete());\n        }", 1, true},
		"labeled value break":               {"'outer: loop {\n            for _ in 0..1 {\n                if ready {\n                    break 'outer Ok(complete());\n                }\n                break;\n            }\n            return Ok(" + recognized + ");\n        }", 1, true},
		"break in macro":                    {"loop {\n            if ready {\n                return Ok(" + recognized + ");\n            }\n            select! { () => break Ok(complete()) }\n        }", 1, true},
		"async block return":                {"let _future = async { return 7; };\n        Ok(" + recognized + ")", 0, true},
		"mut reassignment":                  {"let mut decision = " + recognized + ";\n        if ready {\n            decision = complete();\n        }\n        Ok(decision)", 1, false},
		"shadowed local":                    {"let decision = complete();\n        let decision = " + recognized + ";\n        Ok(decision)", 1, false},
		"error and panic":                   {"if ready {\n            panic!(\"abort\")\n        } else {\n            Err(HandlerError::new(\"not ready\"))\n        }", 0, false},
		"panic tail":                        {"panic!(\"abort\")", 0, false},
		"early error with try":              {"check_ready(ready)?;\n        Ok(" + recognized + ")", 0, true},
		"try in result":                     {"if ready {\n            return Ok(" + recognized + ");\n        }\n        Ok(complete_result()?)", 1, true},
		"break in macro keeps break values": {"loop {\n            if ready {\n                break Ok(" + recognized + ");\n            }\n            exit_loop!(break Ok(complete()));\n        }", 1, true},
		"shadowed inner label":              {"'outer: loop {\n            let _helper = 'outer: loop {\n                break 'outer complete();\n            };\n            break 'outer Ok(" + recognized + ");\n        }", 0, true},
		"unlabeled break of inner loop":     {"loop {\n            for _ in 0..1 {\n                break;\n            }\n            break Ok(" + recognized + ");\n        }", 0, true},
		"divergent loop":                    {"loop {}", 0, false},
		"async block shadows local":         {"let decision = " + recognized + ";\n        let _future = async { let decision = complete(); decision };\n        Ok(decision)", 0, true},
	}
	for name, testCase := range cases {
		t.Run(name, func(t *testing.T) {
			graph := analyzeRustHiddenExecute(t, source, contents, testCase.execute, "")
			hiddenCount := 0
			for _, diagnostic := range graph.Diagnostics {
				if diagnostic.Code == "hidden_dex_decision" {
					require.Equal(t, "error", diagnostic.Severity)
					require.Equal(t, "execute must directly return a Dex decision such as StepDecision::go_to or StepDecision::graceful_complete", diagnostic.Message)
					hiddenCount++
				}
			}
			require.Equal(t, testCase.hiddenCount, hiddenCount, "%+v", graph.Diagnostics)
			hasRecognized := false
			for _, node := range graph.Nodes {
				if node.Kind == "decision" && node.ParentID == "step:Start" && node.Decision.Type == "forceComplete" {
					hasRecognized = true
				}
			}
			require.Equal(t, testCase.hasRecognized, hasRecognized)
		})
	}
}

func TestRustAnalyzerHiddenDecisionUsesEachReturnPosition(t *testing.T) {
	requireRustAnalyzerCargo(t)
	source := filepath.Join("testdata", "rust", "shapes", "hidden_handlers.rs")
	contents, err := os.ReadFile(source)
	require.NoError(t, err)
	execute := "let decision = complete();\n        if ready {\n            return Ok(decision);\n        }\n        Ok(decision)"
	graph := analyzeRustHiddenExecute(t, source, contents, execute, "")
	modified := rustHiddenExecuteSource(t, contents, execute, "")
	returnLine, returnColumn := sourcePosition(t, modified, "return Ok(decision);", "decision);")
	tailLine, tailColumn := returnLine+2, strings.Index("        Ok(decision)", "decision")+1
	hidden := make([]Diagnostic, 0)
	for _, diagnostic := range graph.Diagnostics {
		if diagnostic.Code == "hidden_dex_decision" {
			hidden = append(hidden, diagnostic)
		}
	}
	require.Len(t, hidden, 2, "%+v", graph.Diagnostics)
	for index, position := range [][2]int{{returnLine, returnColumn}, {tailLine, tailColumn}} {
		require.Equal(t, position[0], hidden[index].Span.StartLine)
		require.Equal(t, position[1], hidden[index].Span.StartColumn)
		unknownID := fmt.Sprintf("unknown:step:Start:%d:%d", position[0], position[1])
		require.True(t, graphHasNode(graph, unknownID, "unknown"), "%+v", graph.Nodes)
		require.True(t, graphHasLabeledEdge(graph, "transition", "step:Start", unknownID, "dynamic"))
	}
}

func TestRustAnalyzerLocalBranchesGetDistinctNodes(t *testing.T) {
	requireRustAnalyzerCargo(t)
	source := filepath.Join("testdata", "rust", "shapes", "hidden_handlers.rs")
	contents, err := os.ReadFile(source)
	require.NoError(t, err)
	cases := map[string]struct {
		preamble   string
		thenBranch string
		elseBranch string
		kind       string
		prefix     string
	}{
		"recognized branches": {"", "StepDecision::force_complete(())", "StepDecision::graceful_complete(())", "decision", "decision:step:Start"},
		"hidden branches":     {"", "complete()", "complete()", "unknown", "unknown:step:Start"},
		"aliased branches":    {"let completed = StepDecision::force_complete(());\n        let closed = StepDecision::graceful_complete(());\n        ", "completed", "closed", "decision", "decision:step:Start"},
	}
	for name, testCase := range cases {
		t.Run(name, func(t *testing.T) {
			execute := testCase.preamble + "let decision = if ready { " + testCase.thenBranch + " } else { " + testCase.elseBranch + " };\n        Ok(decision)"
			graph := analyzeRustHiddenExecute(t, source, contents, execute, "")
			modified := rustHiddenExecuteSource(t, contents, execute, "")
			useLine, useColumn := sourcePosition(t, modified, "        Ok(decision)", "decision)")
			initializerLine, _ := sourcePosition(t, modified, "let decision = if ready", "if ready")
			thenColumn := strings.Index(strings.Split(modified, "\n")[initializerLine-1], testCase.thenBranch) + 1
			elseColumn := strings.LastIndex(strings.Split(modified, "\n")[initializerLine-1], testCase.elseBranch) + 1
			branchConditions := []string{"ready", "!(ready)"}
			for index, branchColumn := range []int{thenColumn, elseColumn} {
				id := fmt.Sprintf("%s:%d:%d:%d:%d", testCase.prefix, useLine, useColumn, initializerLine, branchColumn)
				require.True(t, graphHasNode(graph, id, testCase.kind), "%s %+v", id, graph.Nodes)
				for _, node := range graph.Nodes {
					if node.ID == id {
						require.Equal(t, useLine, node.Span.StartLine)
						require.Equal(t, useColumn, node.Span.StartColumn)
						if testCase.kind == "decision" {
							require.Equal(t, branchConditions[index], node.Condition)
							require.Equal(t, "step:Start", node.ParentID)
						}
					}
				}
				if testCase.kind == "unknown" {
					require.True(t, graphHasLabeledEdge(graph, "transition", "step:Start", id, "dynamic"))
				}
			}
		})
	}
}

func TestRustAnalyzerNestedAliasBranchesGetDistinctNodes(t *testing.T) {
	requireRustAnalyzerCargo(t)
	source := filepath.Join("testdata", "rust", "shapes", "hidden_handlers.rs")
	contents, err := os.ReadFile(source)
	require.NoError(t, err)
	const execute = "let preferred = if ready { StepDecision::force_complete(()) } else { StepDecision::graceful_complete(()) };\n" +
		"        let select_preferred = !ready;\n" +
		"        let decision = if select_preferred { preferred } else { StepDecision::force_complete(()) };\n" +
		"        Ok(decision)"
	graph := analyzeRustHiddenExecute(t, source, contents, execute, "")
	modified := rustHiddenExecuteSource(t, contents, execute, "")
	lines := strings.Split(modified, "\n")
	useLine, useColumn := sourcePosition(t, modified, "        Ok(decision)", "decision)")
	outerLine, _ := sourcePosition(t, modified, "let decision = if select_preferred", "if select_preferred")
	innerLine, _ := sourcePosition(t, modified, "let preferred = if ready", "if ready")
	aliasColumn := strings.Index(lines[outerLine-1], "preferred }") + 1
	outerForceColumn := strings.Index(lines[outerLine-1], "StepDecision::force_complete") + 1
	innerForceColumn := strings.Index(lines[innerLine-1], "StepDecision::force_complete") + 1
	innerGracefulColumn := strings.Index(lines[innerLine-1], "StepDecision::graceful_complete") + 1
	returnID := fmt.Sprintf("decision:step:Start:%d:%d", useLine, useColumn)
	expected := map[string]string{
		fmt.Sprintf("%s:%d:%d:%d:%d", returnID, outerLine, aliasColumn, innerLine, innerForceColumn):    "(select_preferred) && (ready)",
		fmt.Sprintf("%s:%d:%d:%d:%d", returnID, outerLine, aliasColumn, innerLine, innerGracefulColumn): "(select_preferred) && (!(ready))",
		fmt.Sprintf("%s:%d:%d", returnID, outerLine, outerForceColumn):                                  "!(select_preferred)",
	}
	found := 0
	for _, node := range graph.Nodes {
		condition, ok := expected[node.ID]
		if !ok {
			continue
		}
		found++
		require.Equal(t, "decision", node.Kind)
		require.Equal(t, condition, node.Condition, node.ID)
		require.Equal(t, "step:Start", node.ParentID)
		require.Equal(t, useLine, node.Span.StartLine)
		require.Equal(t, useColumn, node.Span.StartColumn)
	}
	require.Equal(t, len(expected), found, "%v %+v", expected, graph.Nodes)
}

func TestRustAnalyzerBreakConditionsAndAsyncResources(t *testing.T) {
	requireRustAnalyzerCargo(t)
	source := filepath.Join("testdata", "rust", "workflow.rs")
	contents, err := os.ReadFile(source)
	require.NoError(t, err)
	const asyncWrite = "let attribute = STATUS.clone();\n        attribute.set(ctx, input.clone())?;\n        let _write = async {\n            let attribute = ITEMS.clone();\n            attribute.set(ctx, \"first\", String::new());\n            return 7;\n        };\n        loop {\n            if input.is_empty() {\n                break Ok(StepDecision::force_complete(()));\n            }\n            break Ok(StepDecision::go_to_many(["
	modified := strings.Replace(string(contents), "STATUS.set(ctx, input.clone())?;", "", 1)
	modified = strings.Replace(modified, "ITEMS.set(ctx, \"first\", input.clone())?;", "", 1)
	modified = strings.Replace(modified, "Ok(StepDecision::go_to_many([\n            StepMovement::to(&Complete, ()),\n            StepMovement::to(&Confirm, ()),\n        ]))",
		asyncWrite+"\n                StepMovement::to(&Complete, ()),\n                StepMovement::to(&Confirm, ()),\n            ]));\n        }", 1)
	require.NotContains(t, modified, "ITEMS.set(ctx, \"first\", input.clone())")
	require.Contains(t, modified, "let _write = async")
	graph, err := analyzeRust(t.Context(), source, []byte(modified), "", "Delivery")
	require.NoError(t, err)
	for _, diagnostic := range graph.Diagnostics {
		require.NotEqual(t, "hidden_dex_decision", diagnostic.Code, "%+v", graph.Diagnostics)
	}
	for _, resource := range []string{"resource:attribute:status", "resource:attribute:items"} {
		hasWrite := false
		for _, edge := range graph.Edges {
			hasWrite = hasWrite || (edge.Kind == "resource_write" && edge.From == "step:Submit" && edge.To == resource)
		}
		require.True(t, hasWrite, "%s %+v", resource, graph.Edges)
	}
	conditions := map[string]string{}
	for _, node := range graph.Nodes {
		if node.Kind == "decision" && node.ParentID == "step:Submit" {
			conditions[node.Decision.Type] = node.Condition
		}
	}
	require.Equal(t, "input.is_empty()", conditions["forceComplete"], "%+v", conditions)
	require.Equal(t, "otherwise", conditions["goToMany"], "%+v", conditions)
}

func TestRustAnalyzerHiddenTimeoutDecisionIsBlocking(t *testing.T) {
	requireRustAnalyzerCargo(t)
	source := filepath.Join("testdata", "rust", "shapes", "hidden_handlers.rs")
	contents, err := os.ReadFile(source)
	require.NoError(t, err)
	const timeoutHandler = "impl Flow for Sample {\n" +
		"    fn timeout_handler(&self) -> Option<FlowTimeoutHandler<Self>> {\n        Some(Self::handle_timeout)\n    }\n\n" +
		"    fn steps(&self)"
	const timeoutMethod = "\nimpl Sample {\n" +
		"    fn handle_timeout(&self, context: &mut Context) -> HandlerResult<StepDecision> {\n" +
		"        if context.ready() {\n            return Ok(StepDecision::force_fail(\"late\"));\n        }\n" +
		"        Ok(timeout_decision())\n    }\n}\n"
	modified := strings.Replace(string(contents), "impl Flow for Sample {\n    fn steps(&self)", timeoutHandler, 1)
	require.NotEqual(t, string(contents), modified)
	modified += timeoutMethod
	graph, err := analyzeRust(t.Context(), source, []byte(modified), "", "")
	require.NoError(t, err)
	line, column := sourcePosition(t, modified, "        Ok(timeout_decision())", "timeout_decision()")
	hidden := make([]Diagnostic, 0)
	for _, diagnostic := range graph.Diagnostics {
		if diagnostic.Code == "hidden_dex_decision" && strings.HasPrefix(diagnostic.Message, "handle_timeout") {
			hidden = append(hidden, diagnostic)
		}
	}
	require.Len(t, hidden, 1, "%+v", graph.Diagnostics)
	require.Equal(t, "error", hidden[0].Severity)
	require.Equal(t, "handle_timeout must directly return a Dex decision such as StepDecision::go_to or StepDecision::force_fail (timeout_decision())", hidden[0].Message)
	require.Equal(t, line, hidden[0].Span.StartLine)
	require.Equal(t, column, hidden[0].Span.StartColumn)
	unknownID := fmt.Sprintf("unknown:timeout_handler:Sample:%d:%d", line, column)
	require.True(t, graphHasNode(graph, unknownID, "unknown"), "%+v", graph.Nodes)
	require.True(t, graphHasLabeledEdge(graph, "transition", "timeout_handler:Sample", unknownID, "dynamic"))
	hasRecognized := false
	for _, node := range graph.Nodes {
		if node.Kind == "decision" && node.ParentID == "timeout_handler:Sample" && node.Decision.Type == "forceFail" {
			hasRecognized = true
		}
	}
	require.True(t, hasRecognized)
}

func rustHiddenExecuteSource(t *testing.T, contents []byte, execute string, extra string) string {
	t.Helper()
	modified := strings.Replace(string(contents),
		"fn execute(&self, _context: &mut Context, _input: ()) -> HandlerResult<StepDecision> {\n        Ok(complete())",
		"fn execute(&self, _context: &mut Context, ready: bool) -> HandlerResult<StepDecision> {\n        "+execute, 1)
	require.NotEqual(t, string(contents), modified)
	return modified + "\nfn complete_result() -> HandlerResult<StepDecision> {\n    Ok(StepDecision::graceful_complete(()))\n}\n" + extra
}

func analyzeRustHiddenExecute(t *testing.T, source string, contents []byte, execute string, extra string) *Graph {
	t.Helper()
	graph, err := analyzeRust(t.Context(), source, []byte(rustHiddenExecuteSource(t, contents, execute, extra)), "", "")
	require.NoError(t, err)
	return graph
}

func rustGraphHasEdge(graph *Graph, kind, source, target string) bool {
	for _, edge := range graph.Edges {
		if edge.Kind == kind && edge.From == source && edge.To == target {
			return true
		}
	}
	return false
}

func TestRustAnalyzerParseFailure(t *testing.T) {
	requireRustAnalyzerCargo(t)
	graph, err := analyzeRust(t.Context(), "broken.rs", []byte("struct Example {"), "", "")
	require.NoError(t, err)
	require.False(t, graph.Valid)
	require.Equal(t, []string{"rust_parse_failed"}, diagnosticCodes(graph))
	require.Positive(t, graph.Diagnostics[0].Span.StartColumn)
}

func TestRustAnalyzerCacheBuildsOnceAndInvalidatesOnSourceChange(t *testing.T) {
	cache := t.TempDir()
	cargo := filepath.Join(cache, "cargo")
	require.NoError(t, os.WriteFile(cargo, []byte(fakeRustAnalyzerCargo), 0o700))
	crate := fstest.MapFS{
		"rust_analyzer/Cargo.toml":  {Data: []byte("manifest")},
		"rust_analyzer/Cargo.lock":  {Data: []byte("lock")},
		"rust_analyzer/src/main.rs": {Data: []byte("first version")},
	}
	var group sync.WaitGroup
	var binaries [2]string
	var buildErrors [2]error
	for index := range binaries {
		group.Go(func() {
			resolved, err := resolveRustAnalyzerBinary(t.Context(), cargo, cache, crate)
			if err == nil {
				binaries[index] = resolved.binary
				err = resolved.lock.Close()
			}
			buildErrors[index] = err
		})
	}
	group.Wait()
	for _, err := range buildErrors {
		require.NoError(t, err)
	}
	require.Equal(t, binaries[0], binaries[1])
	reused, err := resolveRustAnalyzerBinary(t.Context(), cargo, cache, crate)
	require.NoError(t, err)
	require.NoError(t, reused.lock.Close())
	require.Equal(t, binaries[0], reused.binary)
	requireRustAnalyzerBuildCount(t, cache, 1)
	cargoConfigDirectory := filepath.Join(filepath.Dir(filepath.Dir(reused.binary)), ".cargo")
	require.NoError(t, os.Mkdir(cargoConfigDirectory, 0o700))

	crate["rust_analyzer/src/main.rs"].Data = []byte("second version")
	updated, err := resolveRustAnalyzerBinary(t.Context(), cargo, cache, crate)
	require.NoError(t, err)
	require.NoError(t, updated.lock.Close())
	require.NotEqual(t, filepath.Dir(reused.binary), filepath.Dir(updated.binary))
	require.NoDirExists(t, filepath.Dir(reused.binary))
	require.DirExists(t, cargoConfigDirectory)
	entries, err := os.ReadDir(filepath.Dir(updated.binary))
	require.NoError(t, err)
	var names []string
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	require.Equal(t, []string{"Cargo.lock", "Cargo.toml", rustAnalyzerExecutable, "src"}, names)
	requireRustAnalyzerBuildCount(t, cache, 2)
}

func TestRustAnalyzerCacheInsideCargoWorkspace(t *testing.T) {
	requireRustAnalyzerCargo(t)
	workspace := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(workspace, "Cargo.toml"), []byte("[workspace]\nmembers = []\n"), 0o600))
	crate := fstest.MapFS{
		"rust_analyzer/Cargo.toml":  rustAnalyzerTestManifest(t),
		"rust_analyzer/Cargo.lock":  {Data: []byte("version = 4\n\n[[package]]\nname = \"dex-flowviz-rust\"\nversion = \"0.1.0\"\n")},
		"rust_analyzer/src/main.rs": {Data: []byte("fn main() {}\n")},
	}
	resolved, err := resolveRustAnalyzerBinary(t.Context(), "cargo", filepath.Join(workspace, "cache"), crate)
	require.NoError(t, err)
	require.NoError(t, resolved.lock.Close())
	require.FileExists(t, resolved.binary)
}

func rustAnalyzerTestManifest(t *testing.T) *fstest.MapFile {
	t.Helper()
	contents, err := rustAnalyzerCrate.ReadFile("rust_analyzer/Cargo.toml")
	require.NoError(t, err)
	require.Contains(t, string(contents), "\n[workspace]\n")
	manifest, _, _ := strings.Cut(string(contents), "[dependencies]")
	return &fstest.MapFile{Data: []byte(manifest)}
}

func TestRustAnalyzerBuildFailureIncludesLogTail(t *testing.T) {
	cache := t.TempDir()
	cargo := filepath.Join(cache, "cargo")
	require.NoError(t, os.WriteFile(cargo, []byte("#!/bin/sh\nif [ \"$1\" = --version ]; then echo cargo-test; exit 0; fi\necho 'failed to download build-sentinel' >&2\nexit 1\n"), 0o700))
	_, err := resolveRustAnalyzerBinary(context.Background(), cargo, cache, rustAnalyzerCrate)
	require.ErrorContains(t, err, "build-sentinel")
	require.ErrorContains(t, err, "build.log")
	require.ErrorContains(t, err, "Build once online or configure a vendored Cargo registry.")
}

func requireRustAnalyzerBuildCount(t *testing.T, directory string, expected int) {
	t.Helper()
	count, err := os.ReadFile(filepath.Join(directory, "build-count"))
	require.NoError(t, err)
	require.Equal(t, expected, strings.Count(string(count), "\n"))
}

func requireRustAnalyzerCargo(t *testing.T) {
	t.Helper()
	if _, err := exec.LookPath("cargo"); err != nil {
		t.Skip("Rust visualization requires Cargo on PATH")
	}
}

const fakeRustAnalyzerCargo = `#!/bin/sh
set -eu
if [ "$1" = --version ]; then
    echo cargo-test
    exit 0
fi
test "$*" = "build --release --locked --target-dir $PWD/target --message-format=json"
echo build >> "$(dirname "$0")/build-count"
executable="$PWD/target/custom-triple/release/dex-flowviz-rust"
mkdir -p "$(dirname "$executable")"
touch "$executable"
chmod 700 "$executable"
printf '{"reason":"compiler-artifact","target":{"name":"dex-flowviz-rust"},"executable":"%s"}\n' "$executable"
`
