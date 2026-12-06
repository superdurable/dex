// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package flowviz

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestAnalyzerMovementFailureRoutes(t *testing.T) {
	fixtures := []struct{ language, extension string }{
		{"go", "go"}, {"python", "py"}, {"java", "java"}, {"typescript", "ts"}, {"rust", "rs"},
	}
	for _, fixture := range fixtures {
		t.Run(fixture.language, func(t *testing.T) {
			path := filepath.Join("testdata", fixture.language, "movement_failure."+fixture.extension)
			options := AnalyzeOptions{SchemaVersion: SchemaVersionV2}
			var graph *Graph
			var err error
			switch fixture.language {
			case "go":
				source, readErr := os.ReadFile(path)
				require.NoError(t, readErr)
				graph = analyzeGoSpreadWaitSource(t, string(source))
			case "java":
				options.JavaPath = javaAnalyzerTestExecutable(t)
				graph, err = Analyze(t.Context(), path, options)
			case "typescript":
				root, pathErr := filepath.Abs(filepath.Join("..", "..", ".."))
				require.NoError(t, pathErr)
				t.Setenv("NODE_PATH", filepath.Join(root, "web", "node_modules"))
				graph, err = Analyze(t.Context(), path, options)
			case "rust":
				requireRustAnalyzerCargo(t)
				graph, err = Analyze(t.Context(), path, options)
			default:
				graph, err = Analyze(t.Context(), path, options)
			}
			require.NoError(t, err)
			require.True(t, graph.Valid, "%+v", graph.Diagnostics)
			var routes [][2]string
			for _, edge := range graph.Edges {
				if edge.Kind == "failure_transition" {
					routes = append(routes, [2]string{edge.From, edge.To})
					require.Equal(t, true, edge.Metadata["skipWaitFor"])
				}
			}
			require.ElementsMatch(t, [][2]string{
				{"step:StartStep", "step:TargetStep"},
				{"step:TargetStep", "step:RecoveryStep"},
			}, routes, "%+v", graph.Diagnostics)
			require.NotContains(t, diagnosticCodes(graph), "unreachable_step")
		})
	}
}
