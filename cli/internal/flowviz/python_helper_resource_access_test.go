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
	"path/filepath"
	"slices"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestPythonHelperResourceAccess(t *testing.T) {
	directory := t.TempDir()
	source, err := os.ReadFile(filepath.Join("testdata", "python", "helper_resource_access.py"))
	require.NoError(t, err)
	sourcePath := filepath.Join(directory, "helper_resource_access.py")
	require.NoError(t, os.WriteFile(sourcePath, source, 0o644))

	graph, err := Analyze(context.Background(), sourcePath, AnalyzeOptions{})
	require.NoError(t, err)
	require.True(t, graph.Valid, "%+v", graph.Diagnostics)
	require.NotContains(t, diagnosticCodes(graph), "unused_resource")

	var accesses []string
	for _, edge := range graph.Edges {
		if !slices.Contains([]string{"resource_read", "resource_write", "resource_publish"}, edge.Kind) {
			continue
		}
		accesses = append(accesses, fmt.Sprintf("%s %s -> %s %s phase=%v via=%v function=%v",
			edge.Kind, edge.From, edge.To, edge.Label, edge.Metadata["phase"], edge.Metadata["via"], edge.Metadata["function"]))
	}
	slices.Sort(accesses)
	require.Equal(t, []string{
		"resource_publish rpc:submit_candidate -> resource:channel:WAKEUPS publish phase=rpc via=helper function=admit_candidate",
		"resource_read resource:attribute:CANDIDATES -> rpc:submit_candidate get phase=rpc via=helper function=read_candidates",
		"resource_read resource:attribute:NOTES -> rpc:get_notes get phase=rpc via=<nil> function=<nil>",
		"resource_read resource:attribute:WINDOW -> rpc:submit_candidate get phase=rpc via=helper function=read_window",
		"resource_write rpc:submit_candidate -> resource:attribute:CANDIDATES set phase=rpc via=helper function=admit_candidate",
		"resource_write step:OpenRound -> resource:attribute:NOTES set phase=execute via=helper function=OpenRound.record_opening",
		"resource_write step:OpenRound -> resource:attribute:WINDOW set phase=execute via=helper function=write_value",
	}, accesses)
}
