// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

// Command startruns starts a few runs of one Flow type on a pull Worker target, so Work Queue has rows.
// Usage: startruns <server-address> <flow-type> <count>
package main

import (
	"context"
	"fmt"
	"os"
	"strconv"
	"time"

	"github.com/superdurable/dex/sdk-go/gen/dexpb"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
)

func main() {
	address, flowType := os.Args[1], os.Args[2]
	count, _ := strconv.Atoi(os.Args[3])
	conn, err := grpc.NewClient(address, grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		panic(err)
	}
	defer conn.Close()
	client := dexpb.NewFlowServiceClient(conn)
	for index := 0; index < count; index++ {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		response, err := client.StartFlow(ctx, &dexpb.StartFlowRequest{
			FlowId:   fmt.Sprintf("sim-run-%d", index),
			FlowType:  flowType,
			RequestId: fmt.Sprintf("sim-run-request-%d", index),
			FlowStartOptions: &dexpb.FlowStartOptions{
				FlowConfigOverride: &dexpb.FlowConfig{WorkerTarget: &dexpb.WorkerTarget{IsPullMode: true}},
			},
		})
		cancel()
		fmt.Println(index, response.GetRunId(), err)
	}
}
