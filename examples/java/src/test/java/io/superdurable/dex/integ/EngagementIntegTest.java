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

package io.superdurable.dex.integ;

import io.superdurable.dex.StepExecutionId;
import io.superdurable.dex.TimerId;
import io.superdurable.dex.WaitForStepCompletionOptions;
import io.superdurable.dex.products.engagement.EngagementDescription;
import io.superdurable.dex.products.engagement.EngagementFlow;
import io.superdurable.dex.products.engagement.EngagementInput;
import io.superdurable.dex.products.engagement.Status;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;

import java.time.Duration;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

@ExtendWith(SharedIntegExtension.class)
public class EngagementIntegTest {
    @Test
    void engagementStartChannelRpcAndStatus() throws Exception {
        final IntegEnvironment environment = SharedIntegExtension.environment();
        final EngagementFlow flow = environment.engagementFlow();
        final String flowId = environment.newFlowId("engagement");
        final EngagementInput input = new EngagementInput(
                "employer-ci",
                "job-seeker-ci",
                "created");

        final String runId = environment.client().startFlow(
                flow,
                flowId,
                input,
                environment.startOptions());
        assertNotNull(runId);
        assertFalse(runId.isEmpty());

        environment.awaitAttribute(
                flowId,
                flow.employerId,
                "employer-ci",
                Duration.ofSeconds(20));

        final EngagementFlow stub = environment.client().newRpcStub(EngagementFlow.class, flowId);
        final EngagementDescription description = environment.client().invokeRPC(stub::describe);
        assertEquals(Status.INITIATED, description.currentStatus);

        environment.client().invokeRPC(stub::optOut);
        environment.awaitCondition(
                () -> environment.client().invokeRPC(stub::describe),
                current -> current.notes.contains("user opted out of reminders"),
                Duration.ofSeconds(20),
                "engagement reminder did not stop");

        final Status declined = environment.client().invokeRPC(
                stub::decline,
                "declined in integration test");
        assertEquals(Status.DECLINED, declined);
        environment.awaitCondition(
                () -> environment.client().invokeRPC(stub::describe),
                current -> current.currentStatus == Status.DECLINED,
                Duration.ofSeconds(20),
                "engagement status did not become declined");

        final Status accepted = environment.client().invokeRPC(
                stub::accept,
                "accepted in integration test");
        assertEquals(Status.ACCEPTED, accepted);

        assertEquals(Status.ACCEPTED, environment.client().invokeRPC(stub::describe).currentStatus);

        final String output = environment.client().waitForFlow(flowId, Duration.ofSeconds(45)).getSingleOutput(String.class);
        assertEquals("done", output);
    }

    @Test
    @ExtendWith(OutputCaptureExtension.class)
    void engagementTimeoutStopsReminders(final CapturedOutput capturedOutput) throws Exception {
        assertEngagementTimeout(capturedOutput, Status.TIMED_OUT);
    }

    @Test
    @ExtendWith(OutputCaptureExtension.class)
    void engagementTimeoutPreservesDeclinedStatus(final CapturedOutput capturedOutput) throws Exception {
        assertEngagementTimeout(capturedOutput, Status.DECLINED);
    }

    private void assertEngagementTimeout(final CapturedOutput capturedOutput, final Status expectedStatus)
            throws Exception {
        final IntegEnvironment environment = SharedIntegExtension.environment();
        final String flowId = environment.newFlowId("engagement-timeout");
        environment.client().startFlow(
                environment.engagementFlow(),
                flowId,
                new EngagementInput("timeout-employer", flowId, ""),
                environment.startOptions());
        environment.client().waitForStepCompletion(
                flowId,
                StepExecutionId.of("Reminder"),
                WaitForStepCompletionOptions.newBuilder().requestTimeout(Duration.ofSeconds(20)).build());
        final String reminderEmail = "sending an email to " + flowId + ", title: Reminder: please respond";
        assertTrue(capturedOutput.getOut().contains(reminderEmail));

        final EngagementFlow stub = environment.client().newRpcStub(EngagementFlow.class, flowId);
        if (expectedStatus == Status.DECLINED) {
            assertEquals(Status.DECLINED, environment.client().invokeRPC(stub::decline, "declined in integration test"));
        }

        environment.awaitCondition(
                () -> {
                    try {
                        environment.client().skipTimer(
                                flowId, StepExecutionId.of("ProcessTimeout"), TimerId.byConditionIndex(0));
                        return true;
                    } catch (final RuntimeException ignored) {
                        return false;
                    }
                },
                Boolean.TRUE::equals,
                Duration.ofSeconds(10),
                "engagement deadline timer was not skipped");
        final String output = environment.client()
                .waitForFlow(flowId, Duration.ofSeconds(15)).getSingleOutput(String.class);
        assertEquals("timeout", output);
        assertEquals(expectedStatus, environment.client().invokeRPC(stub::describe).currentStatus);
        assertEquals(1L, capturedOutput.getOut().lines().filter(line -> line.contains(reminderEmail)).count());
    }
}
