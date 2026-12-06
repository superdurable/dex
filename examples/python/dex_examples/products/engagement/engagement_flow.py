# Copyright (c) 2022-2026 Super Durable, Inc.
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

import time
from datetime import timedelta

from dex import (
    Attribute,
    AttributeIndex,
    Channel,
    Context,
    Flow,
    IndexType,
    PersistenceSchema,
    RPCResult,
    Step,
    StepDecision,
    StepList,
    StepMovement,
    StepOptions,
    Timer,
    Wait,
    dead_end,
    go_to,
    go_to_many,
    graceful_complete,
    rpc,
)

from dex_examples.shared.my_dependency_service import MyDependencyService
from dex_examples.products.engagement.engagement_description import (
    EngagementDescription,
)
from dex_examples.products.engagement.engagement_input import EngagementInput
from dex_examples.products.engagement.status import Status

STATUS_SEARCH_KEY = "keyword1"

def current_time_millis() -> int:
    return int(time.time() * 1000)


# dex:group group-id:notification group-label:"Notification"
# dex:explanation text:"Tell the external system about the engagement status."
class NotifyExternalSystem(Step[Status]):
    def __init__(self, flow: "EngagementFlow") -> None:
        self.flow = flow

    def execute(self, context: Context, input: Status) -> StepDecision:
        self.flow.service.update_external_system(
            f"notify engagement from employer {self.flow.employer_id.get(context)} "
            f"to job seeker {self.flow.job_seeker_id.get(context)} for status {input}"
        )
        return dead_end()


# dex:group group-id:reminders group-label:"Reminders"
# dex:explanation text:"Remind the job seeker until they respond or opt out."
class Reminder(Step[None]):
    def __init__(self, flow: "EngagementFlow") -> None:
        self.flow = flow

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.any_of(
            Timer.by_duration(timedelta(seconds=5)),
            self.flow.opt_out_reminder.for_one(),
        )

    def execute(self, context: Context, input: None) -> StepDecision:
        status = self.flow.engagement_status.get(context)
        if status is not Status.INITIATED:
            return dead_end()
        if self.flow.opt_out_reminder.results(context):
            return go_to(RecordReminderOptOut, None)
        self.flow.service.send_email(
            self.flow.job_seeker_id.get(context),
            "Reminder: please respond",
            "Please respond to the engagement.",
        )
        return go_to(Reminder, None)


# dex:group group-id:reminders group-label:"Reminders"
# dex:explanation text:"Record the reminder opt-out in the notes under the status lock."
class RecordReminderOptOut(Step[None]):
    def __init__(self, flow: "EngagementFlow") -> None:
        self.flow = flow

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(self.flow.engagement_status.lock(),))

    def execute(self, context: Context, input: None) -> StepDecision:
        status = self.flow.engagement_status.get(context)
        if status is not Status.INITIATED:
            return dead_end()
        self.flow.update_status(context, status, "user opted out of reminders")
        return dead_end()


# dex:group group-id:closing group-label:"Closing"
# dex:explanation text:"Wait for completion or the 60-day timeout, then report the final status."
class ProcessTimeout(Step[None]):
    def __init__(self, flow: "EngagementFlow") -> None:
        self.flow = flow

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(self.flow.engagement_status.lock(),))

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.any_of(
            Timer.by_duration(timedelta(days=60)),
            self.flow.complete_process.for_one(),
        )

    def execute(self, context: Context, input: None) -> StepDecision:
        description = self.flow.describe_engagement(context)
        final_status = description.current_status
        result = "timeout"
        if final_status == Status.ACCEPTED:
            result = "done"
        elif final_status == Status.INITIATED:
            final_status = Status.TIMED_OUT
            self.flow.update_status(context, final_status, "")
        self.flow.service.update_external_system(
            f"engagement from employer {description.employer_id} "
            f"to job seeker {description.job_seeker_id} "
            f"finished with status {final_status}"
        )
        return graceful_complete(result)


# dex:group group-id:setup group-label:"Setup"
# dex:explanation text:"Store the engagement and start the timeout, reminder, and notification paths."
class Initialize(Step[EngagementInput]):
    def __init__(self, flow: "EngagementFlow") -> None:
        self.flow = flow

    def execute(self, context: Context, input: EngagementInput) -> StepDecision:
        self.flow.employer_id.set(context, input.employer_id)
        self.flow.job_seeker_id.set(context, input.job_seeker_id)
        self.flow.engagement_status.set(context, Status.INITIATED)
        self.flow.last_update_timestamp.set(context, current_time_millis())
        self.flow.notes.set(context, input.notes or "")
        return go_to_many(
            StepMovement.of(ProcessTimeout, None),
            StepMovement.of(Reminder, None),
            StepMovement.of(NotifyExternalSystem, Status.INITIATED),
        )


class EngagementFlow(Flow[EngagementInput]):
    employer_id = Attribute("EmployerId", str)
    job_seeker_id = Attribute("JobSeekerId", str)
    # dex:indexed-attribute attribute-key:EngagementStatus index-key:keyword1 index-type:keyword value-type:string description:"Current engagement status"
    engagement_status = Attribute(
        "EngagementStatus",
        Status,
        AttributeIndex(IndexType.KEYWORD, STATUS_SEARCH_KEY),
    )
    last_update_timestamp = Attribute("LastUpdateTimeMillis", int)
    notes = Attribute("notes", str)
    opt_out_reminder = Channel[None]("OptOutReminder", type(None))
    complete_process = Channel[None]("CompleteProcess", type(None))

    def __init__(self, service: MyDependencyService) -> None:
        self.service = service
        self.initialize = Initialize(self)
        self.process_timeout = ProcessTimeout(self)
        self.reminder = Reminder(self)
        self.record_reminder_opt_out = RecordReminderOptOut(self)
        self.notify_external_system = NotifyExternalSystem(self)

    def get_steps(self) -> StepList[EngagementInput]:
        return StepList.start_step(self.initialize).other_steps(
            self.process_timeout,
            self.reminder,
            self.record_reminder_opt_out,
            self.notify_external_system,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            self.employer_id,
            self.job_seeker_id,
            self.engagement_status,
            self.last_update_timestamp,
            self.notes,
            self.opt_out_reminder,
            self.complete_process,
        )

    @rpc
    def describe(self, context: Context) -> RPCResult[EngagementDescription]:
        return RPCResult(self.describe_engagement(context))

    @rpc
    def opt_out(self, context: Context) -> None:
        self.opt_out_reminder.publish(context, None)

    @rpc(lock_attributes=(engagement_status.lock(),))
    def decline(self, context: Context, note: str) -> RPCResult[Status]:
        status = self.engagement_status.get(context)
        if status is not Status.INITIATED:
            raise RuntimeError(
                "can only decline an initiated engagement; "
                f'current status is "{status}"'
            )
        self.update_status(context, Status.DECLINED, note)
        return RPCResult(
            Status.DECLINED,
            next_steps=(
                StepMovement.of(NotifyExternalSystem, Status.DECLINED),
            ),
        )

    @rpc(lock_attributes=(engagement_status.lock(),))
    def accept(self, context: Context, note: str) -> RPCResult[Status]:
        status = self.engagement_status.get(context)
        if status is not Status.INITIATED and status is not Status.DECLINED:
            raise RuntimeError(
                "can only accept an initiated or declined engagement; "
                f'current status is "{status}"'
            )
        self.update_status(context, Status.ACCEPTED, note)
        self.complete_process.publish(context, None)
        return RPCResult(
            Status.ACCEPTED,
            next_steps=(
                StepMovement.of(NotifyExternalSystem, Status.ACCEPTED),
            ),
        )

    def describe_engagement(self, context: Context) -> EngagementDescription:
        return EngagementDescription(
            self.employer_id.get(context),
            self.job_seeker_id.get(context),
            self.notes.get(context),
            self.engagement_status.get(context),
        )

    def update_status(self, context: Context, status: Status, note: str) -> None:
        self.engagement_status.set(context, status)
        self.last_update_timestamp.set(context, current_time_millis())
        current_notes = self.notes.get(context) or ""
        if note:
            current_notes += ";" + note
        self.notes.set(context, current_notes)
