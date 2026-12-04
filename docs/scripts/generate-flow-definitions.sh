#!/usr/bin/env bash

set -euo pipefail

script_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repository_root="$(cd "${script_directory}/../.." && pwd)"
cd "${repository_root}"
GOWORK=off go -C cli build -trimpath -o dexcli ./cmd/dexcli

generate_flow_definition() {
  local source_path="$1"
  local output_path="$2"
  local arguments=("${source_path}" --schema-version 2.0 --json --out "docs/src/data/flow-definitions/${output_path}")
  # An optional third argument picks one Flow type from a source with several Flows.
  if [[ -n "${3:-}" ]]; then
    arguments+=(--flow "$3")
  fi
  if [[ -n "${DEX_FLOW_PYTHON:-}" && "${source_path}" == *.py ]]; then
    arguments+=(--python "${DEX_FLOW_PYTHON}")
  fi
  # Stamp generatedAt with the source's last commit time so regeneration is stable.
  local source_commit_time
  source_commit_time="$(git log -1 --format=%ct -- "${source_path}")"
  if [[ -z "${source_commit_time}" ]]; then
    echo "error: ${source_path} has no git commit; commit it before generating its Flow definition" >&2
    exit 1
  fi
  SOURCE_DATE_EPOCH="${source_commit_time}" ./cli/dexcli visualize "${arguments[@]}"
}

generate_flow_definition examples/python/dex_examples/products/deal_dsl/deal_dsl_flow.py deal-dsl
generate_flow_definition examples/python/dex_examples/products/job-post/job_post_flow.py job-post
generate_flow_definition examples/python/dex_examples/products/engagement/engagement_flow.py job-seeker-engagement
generate_flow_definition examples/python/dex_examples/products/microservices/orchestration_flow.py microservice-orchestration
generate_flow_definition examples/python/dex_examples/products/money-transfer/money_transfer_flow.py money-transfer
generate_flow_definition examples/python/dex_examples/products/subscription/subscription_flow.py subscription
generate_flow_definition examples/python/dex_examples/products/signup/user_signup_flow.py user-onboarding-process
generate_flow_definition examples/python/dex_examples/products/customer_refund/refund_flow.py customer-refund-python
generate_flow_definition examples/go/products/customer-refund/managerapproval/workflow.go customer-refund-manager-approval-go
generate_flow_definition examples/go/products/customer-refund/deterministic/workflow.go customer-refund
generate_flow_definition examples/go/products/customer-refund/agentic/workflow.go customer-refund-agentic
generate_flow_definition examples/go/products/connector-factory/workflow.go connector-factory

generate_flow_definition examples/python/dex_examples/products/order-processing/order_processing_flow.py intro/order-processing

generate_flow_definition examples/python/dex_examples/patterns/drain-channels/internal/drain_internal_channels_flow.py design-patterns/drain-internal-channels
generate_flow_definition examples/python/dex_examples/patterns/drain-channels/external_publishing/draining_channel_flow.py design-patterns/draining-external-channel
generate_flow_definition examples/python/dex_examples/patterns/cron/cron_schedule_flow.py design-patterns/cron
generate_flow_definition examples/python/dex_examples/patterns/inactiveness-tracker-timer/inactiveness_tracker_flow.py design-patterns/inactiveness-tracker
generate_flow_definition examples/python/dex_examples/patterns/inbound-event-loop/support_ticket_flow.py design-patterns/inbound-event-loop
generate_flow_definition examples/python/dex_examples/patterns/reminders/reminder_flow.py design-patterns/reminder
generate_flow_definition examples/python/dex_examples/patterns/recovery/failure_recovery_flow.py design-patterns/execute-failure-recovery
generate_flow_definition examples/python/dex_examples/patterns/fail-fast/expense_reimbursement_flow.py design-patterns/fail-fast-on-permanent-errors
generate_flow_definition examples/python/dex_examples/patterns/intervention/manual_recovery_flow.py design-patterns/manual-recovery
generate_flow_definition examples/python/dex_examples/primitives/proceed_on_wait_failure/proceed_on_wait_failure_flow.py design-patterns/wait-for-failure-recovery
generate_flow_definition examples/python/dex_examples/patterns/timeout/flow_graceful_timeout.py design-patterns/graceful-timeout
generate_flow_definition examples/python/dex_examples/patterns/control-long-running-work/record_backfill_flow.py design-patterns/control-long-running-work
generate_flow_definition examples/python/dex_examples/patterns/parallel-subflows/submit_request_flow.py design-patterns/parallel-subflows-submit-request
generate_flow_definition examples/python/dex_examples/patterns/parallel-subflows/basic_parent_flow.py design-patterns/parallel-subflows-basic
generate_flow_definition examples/python/dex_examples/patterns/parallel-subflows/advanced_long_live_parent_flow.py design-patterns/parallel-subflows-long-lived
generate_flow_definition examples/python/dex_examples/patterns/parallel-subflows/advanced_short_live_parent_flow.py design-patterns/parallel-subflows-short-lived
generate_flow_definition examples/python/dex_examples/patterns/parallel-subflows/wait_for_half_parent_flow.py design-patterns/parallel-subflows-wait-for-half
generate_flow_definition examples/python/dex_examples/patterns/parallel/await_parallel_steps_flow.py design-patterns/parallel-await
generate_flow_definition examples/python/dex_examples/patterns/parallel/dynamic_parallel_steps_flow.py design-patterns/parallel-dynamic
generate_flow_definition examples/python/dex_examples/patterns/parallel/first_win_parallel_steps_flow.py design-patterns/parallel-first-win
generate_flow_definition examples/python/dex_examples/patterns/parallel/static_parallel_steps_flow.py design-patterns/parallel-static
generate_flow_definition examples/python/dex_examples/patterns/polling/polling_flow.py design-patterns/polling-with-long-running-step-heartbeat
generate_flow_definition examples/python/dex_examples/patterns/polling-with-timer/polling_with_timer_flow.py design-patterns/polling-with-wait-for-timer
generate_flow_definition examples/python/dex_examples/patterns/deferred-choice/offer_response_flow.py design-patterns/deferred-choice
generate_flow_definition examples/python/dex_examples/patterns/critical-section/contract_edit_flow.py design-patterns/critical-section
generate_flow_definition examples/python/dex_examples/patterns/locked-decision-rounds/claim_decision_flow.py design-patterns/locked-decision-rounds
generate_flow_definition examples/python/dex_examples/patterns/cancel-case/loan_application_flow.py design-patterns/cancel-case
generate_flow_definition examples/python/dex_examples/patterns/child-flows-business-identity/order_fulfillment_flow.py design-patterns/child-flows-business-identity-order OrderFulfillmentFlow
generate_flow_definition examples/python/dex_examples/patterns/child-flows-business-identity/order_fulfillment_flow.py design-patterns/child-flows-business-identity-shipment ShipmentFlow
generate_flow_definition examples/python/dex_examples/patterns/entity-flow/customer_account_flow.py design-patterns/entity-flow
