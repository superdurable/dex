# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

from dex import (
    Attribute,
    AttributeMap,
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    RPCResult,
    Step,
    StepDecision,
    StepList,
    graceful_complete,
    rpc,
)

CANDIDATES = AttributeMap("candidates", list[str])
WINDOW = Attribute("window", str)
WAKEUPS = Channel("wakeups", str)
NOTES = Attribute("notes", str)


def admit_candidate(context: Context, round_id: str, candidate: str) -> RPCResult[str]:
    if read_window(context) != "open":
        return RPCResult("closed")
    candidates = read_candidates(context, round_id)
    candidates.append(candidate)
    CANDIDATES.set(context, round_id, candidates)
    WAKEUPS.publish(context, round_id)
    return RPCResult("received")


def read_window(context: Context) -> str:
    return WINDOW.get(context) or "closed"


def read_candidates(context: Context, round_id: str) -> list[str]:
    return list(CANDIDATES.get(context, round_id) or [])


def write_value(attribute, context: Context, value: str) -> None:
    attribute.set(context, value)


def forward_value(context: Context, target, value: str) -> None:
    write_value(target, context, value)


# The parameter shadows the module resource, so its delete call is not an access of NOTES.
def clear_entries(NOTES, context: Context) -> None:
    NOTES.delete(context)


def count_down(context: Context, remaining: int) -> None:
    if remaining > 0:
        count_again(context, remaining - 1)


def count_again(context: Context, remaining: int) -> None:
    count_down(context, remaining)


# dex:group group-id:round group-label:"Round"
# dex:explanation text:"Open the round and record the opening."
class OpenRound(Step[str]):
    def execute(self, context: Context, round_id: str) -> StepDecision:
        forward_value(context, WINDOW, "open")
        self.record_opening(context)
        return graceful_complete(round_id)

    def record_opening(self, context: Context) -> None:
        NOTES.set(context, "opened")


class RoundFlow(Flow[str]):
    def __init__(self) -> None:
        self.open_round = OpenRound()

    def get_steps(self) -> StepList[str]:
        return StepList.start_step(self.open_round)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(CANDIDATES, WINDOW, WAKEUPS, NOTES)

    @rpc
    def submit_candidate(self, context: Context, candidate: str) -> RPCResult[str]:
        clear_entries({}, context)
        count_down(context, 3)
        return admit_candidate(context, "round-1", candidate)

    @rpc
    def get_notes(self, context: Context) -> RPCResult[str]:
        return RPCResult(NOTES.get(context) or "")
