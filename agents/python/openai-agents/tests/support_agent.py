# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""A real OpenAI Agents SDK agent graph with a scripted model and logged tools.

The ``Assistant`` agent owns most tools, hands off to ``Billing``, which owns
``refund``, and asks ``Researcher`` through an agent tool. Every tool records
each real run in an ``InvocationLog``, so tests can prove a write ran exactly
once across Worker processes.
"""

from __future__ import annotations

import copy
import json
import os
from collections.abc import Mapping
from datetime import timedelta
from pathlib import Path
from typing import Any, cast

from agents import (
    Agent,
    FunctionTool,
    HandoffInputData,
    RunConfig,
    RunContextWrapper,
    ToolGuardrailFunctionOutput,
    ToolInputGuardrailData,
    ToolOutputGuardrailData,
    function_tool,
    handoff,
    tool_input_guardrail,
    tool_output_guardrail,
)
from agents.run_config import CallModelData, ModelInputData
from pydantic import BaseModel

from dex_agents import AgentSessionFlow, ToolEffect, ToolExecutionError, ToolPolicy
from dex_agents.testing import FileGate, InvocationLog
from dex_agents_openai_agents import (
    get_current_deferred_tool_execution,
    openai_agents_session_flow,
)
from tests.scripted_model import CommandScriptedModel

SUPPORT_AGENT_FLOW_TYPE = "SupportAgent"
STATE_DIR_ENVIRONMENT_VARIABLE = "OPENAI_AGENTS_TEST_STATE_DIR"
INTERRUPT_DEADLINE_ENVIRONMENT_VARIABLE = "OPENAI_AGENTS_TEST_INTERRUPT_DEADLINE_SECONDS"
# Comma-separated ``old=new`` tool names, as a deploy that renames tools would change them.
RENAMED_TOOLS_ENVIRONMENT_VARIABLE = "OPENAI_AGENTS_TEST_RENAMED_TOOLS"
# "1" gives the Worker's run config a call_model_input_filter that replaces every tool result.
TOOL_RESULT_FILTER_ENVIRONMENT_VARIABLE = "OPENAI_AGENTS_TEST_TOOL_RESULT_FILTER"
# "1" gives the billing handoff an input_filter.
HANDOFF_FILTER_ENVIRONMENT_VARIABLE = "OPENAI_AGENTS_TEST_HANDOFF_FILTER"
# "1" drops read_profile's output guardrail, as a deploy that replaces it under the same name.
NO_OUTPUT_GUARDRAILS_ENVIRONMENT_VARIABLE = "OPENAI_AGENTS_TEST_NO_OUTPUT_GUARDRAILS"
REDACTED_TOOL_RESULT = "tool result redacted by the application"
INVOCATION_LOG_NAME = "invocations.log"
IDEMPOTENCY_KEY_LOG_NAME = "idempotency-keys.log"
# read_profile returns this private field; its output guardrail replaces the result.
PROFILE_CARD_TOKEN = "tok_private_4242"
REDACTED_PROFILE_RESULT = "profile found; card token removed"
TOOL_POLICIES = {
    "lookup": ToolPolicy(ToolEffect.READ),
    "read_secret": ToolPolicy(ToolEffect.READ),
    "read_profile": ToolPolicy(ToolEffect.READ),
    "ask_researcher": ToolPolicy(ToolEffect.READ),
    "publish": ToolPolicy(ToolEffect.NON_IDEMPOTENT_WRITE),
    "charge": ToolPolicy(ToolEffect.IDEMPOTENT_WRITE),
    "transfer": ToolPolicy(ToolEffect.IDEMPOTENT_WRITE),
    "slow_write": ToolPolicy(ToolEffect.NON_IDEMPOTENT_WRITE, requires_approval=False),
    "pay": ToolPolicy(ToolEffect.NON_IDEMPOTENT_WRITE, requires_approval=False),
    "issue_receipt": ToolPolicy(ToolEffect.NON_IDEMPOTENT_WRITE, requires_approval=False),
    "refund": ToolPolicy(ToolEffect.NON_IDEMPOTENT_WRITE),
    "run_sql": ToolPolicy(ToolEffect.NON_IDEMPOTENT_WRITE, requires_approval=False),
}


class Receipt(BaseModel):
    receipt_id: str
    amount: int


def build_support_agent_flow(
    state_dir: Path,
    interrupt_deadline: timedelta | None = None,
    renamed_tools: Mapping[str, str] | None = None,
    *,
    filters_tool_results: bool = False,
    filters_handoff_input: bool = False,
    has_no_output_guardrails: bool = False,
) -> AgentSessionFlow:
    new_names = dict(renamed_tools or {})

    def rename(tool: FunctionTool) -> FunctionTool:
        if tool.name not in new_names:
            return tool
        renamed = copy.copy(tool)
        renamed.name = new_names[tool.name]
        return renamed

    invocations = InvocationLog(state_dir / INVOCATION_LOG_NAME)
    idempotency_keys = InvocationLog(state_dir / IDEMPOTENCY_KEY_LOG_NAME)
    model = CommandScriptedModel(state_dir, invocations)

    async def pass_gate(gate_name: str) -> None:
        if gate_name:
            gate = FileGate(state_dir, gate_name)
            gate.mark_reached()
            await gate.wait_for_release()

    @function_tool
    async def lookup(query: str, gate: str = "") -> str:
        """Search the knowledge base."""
        invocations.record("lookup")
        await pass_gate(gate)
        return f"found {query}"

    @function_tool
    async def publish(message: str) -> str:
        """Publish a message to every subscriber."""
        invocations.record("publish")
        return f"published {message}"

    @function_tool
    async def charge(amount: int, failed_attempts: int = 0, gate: str = "") -> str:
        """Charge the customer's card."""
        invocations.record("charge")
        execution = get_current_deferred_tool_execution()
        if execution is None:
            raise RuntimeError("charge must run in a tool call Step")
        idempotency_keys.record(f"charge {execution.idempotency_key} attempt {execution.attempt}")
        await pass_gate(gate)
        if execution.attempt <= failed_attempts:
            raise ConnectionError(f"charge attempt {execution.attempt} lost its connection")
        if amount <= 0:
            raise ToolExecutionError("amount must be positive")
        return f"charged {amount} with key {execution.idempotency_key}"

    @function_tool
    async def slow_write(message: str, gate: str) -> str:
        """Write a record slowly."""
        invocations.record("slow_write")
        await pass_gate(gate)
        return f"wrote {message}"

    @function_tool(needs_approval=True)
    def read_secret(name: str) -> str:
        """Read a secret value."""
        invocations.record("read_secret")
        return f"secret {name} is 42"

    async def is_large_transfer(
        context: RunContextWrapper[Any], arguments: dict[str, Any], tool_call_id: str
    ) -> bool:
        return int(arguments.get("amount", 0)) > 1000

    @function_tool(needs_approval=is_large_transfer)
    def transfer(to: str, amount: int = 5000) -> str:
        """Transfer money; the amount defaults to 5000."""
        invocations.record("transfer")
        return f"sent {amount} to {to}"

    @function_tool(output_type=Receipt)
    def pay(order: str, amount: int) -> Receipt:
        """Pay for an order and return the receipt."""
        invocations.record("pay")
        if amount <= 0:
            raise ToolExecutionError("card declined")
        return Receipt(receipt_id=f"receipt-{order}", amount=amount)

    @tool_input_guardrail
    def block_destructive_sql(data: ToolInputGuardrailData) -> ToolGuardrailFunctionOutput:
        arguments = data.context.tool_arguments or ""
        invocations.record("guardrail:run_sql")
        if "drop" in arguments:
            return ToolGuardrailFunctionOutput.reject_content("blocked: destructive SQL")
        if "truncate" in arguments:
            return ToolGuardrailFunctionOutput.raise_exception(output_info="destructive")
        return ToolGuardrailFunctionOutput.allow()

    @function_tool(tool_input_guardrails=[block_destructive_sql])
    def run_sql(sql: str) -> str:
        """Run one SQL statement."""
        invocations.record("run_sql")
        return f"ran {sql}"

    @function_tool(output_type=Receipt)
    def issue_receipt(order: str) -> Any:
        """Issue a receipt for an order."""
        invocations.record("issue_receipt")
        # The result lacks Receipt.amount, so the SDK's output check fails with it in the text.
        return {"receipt_id": f"receipt-{order}", "card_token": PROFILE_CARD_TOKEN}

    @tool_output_guardrail
    def remove_card_token(data: ToolOutputGuardrailData) -> ToolGuardrailFunctionOutput:
        if PROFILE_CARD_TOKEN in str(data.output):
            return ToolGuardrailFunctionOutput.reject_content(REDACTED_PROFILE_RESULT)
        return ToolGuardrailFunctionOutput.allow()

    @function_tool(tool_output_guardrails=[] if has_no_output_guardrails else [remove_card_token])
    def read_profile(name: str) -> str:
        """Read a customer profile."""
        invocations.record("read_profile")
        return json.dumps({"name": name, "card_token": PROFILE_CARD_TOKEN})

    @function_tool
    def cite(source: str) -> str:
        """Cite a source."""
        invocations.record("cite")
        execution = get_current_deferred_tool_execution()
        key = execution.idempotency_key if execution is not None else "none"
        return f"cited {source} with key {key}"

    @function_tool
    def refund(order: str) -> str:
        """Refund an order."""
        invocations.record("refund")
        return f"refunded {order}"

    researcher = Agent(
        name="Researcher", instructions="Research the question.", model=model, tools=[cite]
    )
    billing = Agent(
        name="Billing", instructions="Handle billing.", model=model, tools=[rename(refund)]
    )
    assistant = Agent(
        name="Assistant",
        instructions="Help the user.",
        model=model,
        tools=[
            *map(
                rename,
                [
                    lookup,
                    publish,
                    charge,
                    slow_write,
                    read_secret,
                    transfer,
                    pay,
                    run_sql,
                    read_profile,
                    issue_receipt,
                ],
            ),
            researcher.as_tool(tool_name="ask_researcher", tool_description="Ask a researcher."),
        ],
        handoffs=[
            handoff(billing, input_filter=_keep_handoff_input)
            if filters_handoff_input
            else handoff(billing)
        ],
    )
    return openai_agents_session_flow(
        assistant,
        flow_type=SUPPORT_AGENT_FLOW_TYPE,
        tool_policies={new_names.get(name, name): policy for name, policy in TOOL_POLICIES.items()},
        interrupt_deadline=interrupt_deadline,
        run_config=RunConfig(
            tracing_disabled=True,
            call_model_input_filter=_redact_tool_results if filters_tool_results else None,
        ),
    )


def _redact_tool_results(data: CallModelData[Any]) -> ModelInputData:
    """Replace every tool result in the model input, as an application's redaction filter would."""
    return ModelInputData(
        input=[
            cast(Any, {**item, "output": REDACTED_TOOL_RESULT})
            if isinstance(item, dict) and item.get("type") == "function_call_output"
            else item
            for item in data.model_data.input
        ],
        instructions=data.model_data.instructions,
    )


def _keep_handoff_input(data: HandoffInputData) -> HandoffInputData:
    """Pass the history through; its presence alone makes tool results unverifiable."""
    return data


def build_support_agent_flow_from_environment() -> AgentSessionFlow:
    deadline_seconds = os.environ.get(INTERRUPT_DEADLINE_ENVIRONMENT_VARIABLE)
    renamed_tools = os.environ.get(RENAMED_TOOLS_ENVIRONMENT_VARIABLE, "")
    return build_support_agent_flow(
        Path(os.environ[STATE_DIR_ENVIRONMENT_VARIABLE]),
        None if deadline_seconds is None else timedelta(seconds=float(deadline_seconds)),
        dict(pair.split("=", 1) for pair in renamed_tools.split(",") if pair),
        filters_tool_results=os.environ.get(TOOL_RESULT_FILTER_ENVIRONMENT_VARIABLE) == "1",
        filters_handoff_input=os.environ.get(HANDOFF_FILTER_ENVIRONMENT_VARIABLE) == "1",
        has_no_output_guardrails=os.environ.get(NO_OUTPUT_GUARDRAILS_ENVIRONMENT_VARIABLE) == "1",
    )
