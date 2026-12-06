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
STATUS = Attribute("status", str)
LABEL = Attribute("label", str)
OWNER = Attribute("owner", str)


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


def read_target(target, context: Context) -> None:
    target.get(context)


# The parameter shadows the module resource, so its delete call is not an access of NOTES.
def clear_entries(NOTES, context: Context) -> None:
    NOTES.delete(context)


def count_down(context: Context, remaining: int) -> None:
    if remaining > 0:
        count_again(context, remaining - 1)


def count_again(context: Context, remaining: int) -> None:
    count_down(context, remaining)


# A local, another object's attribute, and a parameter named self are not module resources.
def peek_shadows(client, context: Context) -> None:
    WINDOW = {}
    WINDOW.get(context)
    client.NOTES.get(context)


def peek_self(self, context: Context) -> None:
    self.NOTES.get(context)


# The nested function runs only if a caller invokes it.
def define_only(context: Context):
    def later() -> None:
        WINDOW.set(context, "later")

    return later


def write_through_inner(context: Context) -> None:
    def inner() -> None:
        OWNER.delete(context)

    inner()


def write_default(context: Context, attribute=WINDOW) -> None:
    attribute.set(context, "default")


def write_first(context: Context, *attributes) -> None:
    attributes[0].set(context, "first")


def write_named(context: Context, **attributes) -> None:
    attributes["target"].set(context, "named")


def write_alias(attribute, context: Context) -> None:
    alias = attribute
    alias.set(context, "alias")


async def write_async(context: Context) -> None:
    STATUS.delete(context)


def write_lazily(context: Context):
    LABEL.delete(context)
    yield None


# The yield in the nested default makes this a generator, so calling it writes nothing.
def write_with_hidden_yield(context: Context):
    STATUS.set(context, "hidden")

    def inner(value=(yield None)) -> None:
        pass


# The call runs before the definition binds the name, so it raises NameError.
def call_before_define(context: Context) -> None:
    defined_later(context)

    def defined_later(context: Context) -> None:
        OWNER.set(context, "later")


if False:

    def missing(context: Context) -> None:
        NOTES.set(context, "missing")


def write_swapped(context: Context, first, second, remaining: int) -> None:
    first.set(context, "swapped")
    if remaining > 0:
        write_swapped(context, second, first, remaining - 1)


# Six levels that each call the next 32 times, with a recursive back edge, must stay fast to analyze.
def fan_out_1(context: Context) -> None:
    fan_out_2(context); fan_out_2(context); fan_out_2(context); fan_out_2(context); fan_out_2(context); fan_out_2(context); fan_out_2(context); fan_out_2(context)
    fan_out_2(context); fan_out_2(context); fan_out_2(context); fan_out_2(context); fan_out_2(context); fan_out_2(context); fan_out_2(context); fan_out_2(context)
    fan_out_2(context); fan_out_2(context); fan_out_2(context); fan_out_2(context); fan_out_2(context); fan_out_2(context); fan_out_2(context); fan_out_2(context)
    fan_out_2(context); fan_out_2(context); fan_out_2(context); fan_out_2(context); fan_out_2(context); fan_out_2(context); fan_out_2(context); fan_out_2(context)


def fan_out_2(context: Context) -> None:
    fan_out_3(context); fan_out_3(context); fan_out_3(context); fan_out_3(context); fan_out_3(context); fan_out_3(context); fan_out_3(context); fan_out_3(context)
    fan_out_3(context); fan_out_3(context); fan_out_3(context); fan_out_3(context); fan_out_3(context); fan_out_3(context); fan_out_3(context); fan_out_3(context)
    fan_out_3(context); fan_out_3(context); fan_out_3(context); fan_out_3(context); fan_out_3(context); fan_out_3(context); fan_out_3(context); fan_out_3(context)
    fan_out_3(context); fan_out_3(context); fan_out_3(context); fan_out_3(context); fan_out_3(context); fan_out_3(context); fan_out_3(context); fan_out_3(context)


def fan_out_3(context: Context) -> None:
    fan_out_4(context); fan_out_4(context); fan_out_4(context); fan_out_4(context); fan_out_4(context); fan_out_4(context); fan_out_4(context); fan_out_4(context)
    fan_out_4(context); fan_out_4(context); fan_out_4(context); fan_out_4(context); fan_out_4(context); fan_out_4(context); fan_out_4(context); fan_out_4(context)
    fan_out_4(context); fan_out_4(context); fan_out_4(context); fan_out_4(context); fan_out_4(context); fan_out_4(context); fan_out_4(context); fan_out_4(context)
    fan_out_4(context); fan_out_4(context); fan_out_4(context); fan_out_4(context); fan_out_4(context); fan_out_4(context); fan_out_4(context); fan_out_4(context)


def fan_out_4(context: Context) -> None:
    fan_out_5(context); fan_out_5(context); fan_out_5(context); fan_out_5(context); fan_out_5(context); fan_out_5(context); fan_out_5(context); fan_out_5(context)
    fan_out_5(context); fan_out_5(context); fan_out_5(context); fan_out_5(context); fan_out_5(context); fan_out_5(context); fan_out_5(context); fan_out_5(context)
    fan_out_5(context); fan_out_5(context); fan_out_5(context); fan_out_5(context); fan_out_5(context); fan_out_5(context); fan_out_5(context); fan_out_5(context)
    fan_out_5(context); fan_out_5(context); fan_out_5(context); fan_out_5(context); fan_out_5(context); fan_out_5(context); fan_out_5(context); fan_out_5(context)


def fan_out_5(context: Context) -> None:
    fan_out_1(context)
    fan_out_6(context);fan_out_6(context); fan_out_6(context); fan_out_6(context); fan_out_6(context); fan_out_6(context); fan_out_6(context); fan_out_6(context)
    fan_out_6(context); fan_out_6(context); fan_out_6(context); fan_out_6(context); fan_out_6(context); fan_out_6(context); fan_out_6(context); fan_out_6(context)
    fan_out_6(context); fan_out_6(context); fan_out_6(context); fan_out_6(context); fan_out_6(context); fan_out_6(context); fan_out_6(context); fan_out_6(context)
    fan_out_6(context); fan_out_6(context); fan_out_6(context); fan_out_6(context); fan_out_6(context); fan_out_6(context); fan_out_6(context); fan_out_6(context)


def fan_out_6(context: Context) -> None:
    STATUS.get(context)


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
        return PersistenceSchema.of(CANDIDATES, WINDOW, WAKEUPS, NOTES, STATUS, LABEL, OWNER)

    @rpc
    def submit_candidate(self, context: Context, candidate: str) -> RPCResult[str]:
        clear_entries({}, context)
        count_down(context, 3)
        return admit_candidate(context, "round-1", candidate)

    @rpc
    def get_notes(self, context: Context) -> RPCResult[str]:
        return RPCResult(NOTES.get(context) or "")

    # Every call here binds nothing or runs no resource access.
    @rpc
    def inspect_unproven(self, context: Context) -> RPCResult[str]:
        WINDOW = {}
        read_target(WINDOW, context)
        peek_shadows({}, context)
        peek_self({}, context)
        define_only(context)
        write_default(context)
        write_first(context, STATUS)
        write_named(context, target=LABEL)
        write_value(*(OWNER, context, "unpacked"))
        write_alias(NOTES, context)
        write_async(context)
        write_lazily(context)
        write_with_hidden_yield(context)
        call_before_define(context)
        missing(context)

        def unused() -> None:
            write_value(NOTES, context, "unused")

        return RPCResult("")

    @rpc
    async def write_followed(self, context: Context) -> RPCResult[str]:
        await write_async(context)
        write_through_inner(context)
        write_swapped(context, LABEL, NOTES, 2)
        fan_out_1(context)
        return RPCResult("")
