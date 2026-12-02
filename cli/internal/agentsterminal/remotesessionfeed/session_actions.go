// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package remotesessionfeed

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"

	dexagents "github.com/superdurable/dex/agents/go/core"
	"github.com/superdurable/dex/cli/internal/agentsterminal/launchcontract"
	"github.com/superdurable/dex/cli/internal/agentsterminal/launcherchannel"
	"github.com/superdurable/dex/cli/internal/agentsterminal/sessionfeed"
	"github.com/superdurable/dex/cli/internal/agentsterminal/typedpaths"
	"github.com/superdurable/dex/sdk-go/dex"
)

// The slash commands the feed runs.
const (
	modelCommandName      = "model"
	effortCommandName     = "effort"
	imageCommandName      = "image"
	newCommandName        = "new"
	webCommandName        = "web"
	connectorsCommandName = "connectors"
	sessionsCommandName   = "sessions"
)

// The session settings keys /model and /effort write.
const (
	modelSettingKey           = "model"
	reasoningEffortSettingKey = "reasoning_effort"
)

// defaultReasoningEffort is the /effort choice that removes the setting.
const defaultReasoningEffort = "default"

// maxLockRetryDelay caps the pause between lock conflict retries.
const maxLockRetryDelay = time.Second

func (feed *RemoteSessionFeed) runAction(ctx context.Context, action sessionfeed.UserAction) error {
	switch typed := action.(type) {
	case sessionfeed.RunSlashCommand:
		return feed.runSlashCommand(ctx, typed)
	case sessionfeed.MoveSessionStartToBackground:
		// The screen already decided; the request goes on, and no cancel is sent.
		feed.notice(sessionfeed.NoticeSeverityInfo, "The new session keeps starting; this chat goes on meanwhile.")
		return nil
	case sessionfeed.SwitchSession:
		return feed.switchSession(ctx, typed)
	case sessionfeed.ReadEarlierMessages:
		// The read names its session, and the screen drops answers for another.
		feed.readEarlierMessages(ctx, typed)
		return nil
	case sessionfeed.DetachImage:
		_, endAction, isCurrent := feed.beginSessionAction(ctx)
		defer endAction()
		if isCurrent {
			feed.detachImage()
		}
		return nil
	case sessionfeed.AttachImage:
		feed.runImageAttach(ctx, typed.RequestID, typedpaths.QuoteTypedPath(typed.Path))
		return nil
	}
	sessionID, endAction, isCurrent := feed.beginSessionAction(ctx)
	defer endAction()
	if !isCurrent {
		feed.refuseSwitchedAction(action)
		return nil
	}
	return feed.runSessionAction(ctx, sessionID, action)
}

// switchedSessionReason says why an action of the previous session did not run.
const switchedSessionReason = "the chat switched sessions."

// refuseSwitchedAction shows that an action accepted for the previous
// session did not run.
func (feed *RemoteSessionFeed) refuseSwitchedAction(action sessionfeed.UserAction) {
	if message, isMessage := action.(sessionfeed.SendUserMessage); isMessage {
		feed.emit(sessionfeed.UserMessageRejected{Text: message.Text, Reason: switchedSessionReason})
		return
	}
	feed.notice(sessionfeed.NoticeSeverityWarning, "Not sent: "+switchedSessionReason)
}

// runSessionAction writes one action to sessionID, the session the chat
// showed when the action began.
func (feed *RemoteSessionFeed) runSessionAction(ctx context.Context, sessionID string, action sessionfeed.UserAction) error {
	switch typed := action.(type) {
	case sessionfeed.SendUserMessage:
		return feed.sendUserMessage(ctx, sessionID, typed)
	case sessionfeed.ResolveApproval:
		if typed.IsApproved && typed.RememberRuleKind != "" {
			return feed.approveAndRemember(ctx, sessionID, typed)
		}
		var reason *string
		if !typed.IsApproved && strings.TrimSpace(typed.Reason) != "" {
			reason = &typed.Reason
		}
		resolution := sessionfeed.InterruptApproved
		if !typed.IsApproved {
			resolution = sessionfeed.InterruptRejected
		}
		return feed.resolveInterrupt(ctx, sessionID, typed.InterruptID, resolution, func(callContext context.Context) (bool, error) {
			return feed.sessions.ResolveInterrupt(callContext, sessionID, typed.InterruptID, typed.IsApproved, reason)
		})
	case sessionfeed.AnswerQuestion:
		return feed.resolveInterrupt(ctx, sessionID, typed.InterruptID, sessionfeed.InterruptAnswered, func(callContext context.Context) (bool, error) {
			return feed.sessions.AnswerQuestion(callContext, sessionID, typed.InterruptID, typed.Answer)
		})
	case sessionfeed.DeclineQuestion:
		return feed.resolveInterrupt(ctx, sessionID, typed.InterruptID, sessionfeed.InterruptDeclined, func(callContext context.Context) (bool, error) {
			return feed.sessions.ResolveInterrupt(callContext, sessionID, typed.InterruptID, false, nil)
		})
	case sessionfeed.CancelTurn:
		feed.cancelTurn(ctx, sessionID, typed.TurnID)
		return nil
	case sessionfeed.SteerQueuedMessage:
		return feed.changeQueuedMessage(ctx, "steer", func(callContext context.Context) (bool, error) {
			messageID := typed.MessageID
			return feed.sessions.SteerUserMessage(callContext, sessionID, dexagents.SteerUserMessageRequest{MessageID: &messageID})
		})
	case sessionfeed.DeleteQueuedMessage:
		return feed.changeQueuedMessage(ctx, "delete", func(callContext context.Context) (bool, error) {
			return feed.sessions.DeleteQueuedMessage(callContext, sessionID, typed.MessageID)
		})
	case sessionfeed.ExecutePlan:
		return feed.executePlan(ctx, sessionID, typed.Revision)
	case sessionfeed.SetApprovalPolicy:
		return feed.setApprovalPolicy(ctx, sessionID, typed)
	}
	return fmt.Errorf("remotesessionfeed: unknown action %T", action)
}

// beginSessionAction pins the session an action writes to; a switch waits
// for end. isCurrent is false for an action accepted for another session.
func (feed *RemoteSessionFeed) beginSessionAction(ctx context.Context) (sessionID string, end func(), isCurrent bool) {
	feed.switchGate.RLock()
	feed.sessionActionCount.Add(1)
	sessionID = feed.SessionID()
	target, isTargeted := sessionfeed.TargetSessionOf(ctx)
	return sessionID, func() {
		feed.sessionActionCount.Add(-1)
		feed.switchGate.RUnlock()
	}, !isTargeted || target == sessionID
}

// switchSession cancels the old session's image requests and waits for its
// other actions.
func (feed *RemoteSessionFeed) switchSession(ctx context.Context, request sessionfeed.SwitchSession) error {
	feed.stateMutex.Lock()
	feed.cancelImageRequests()
	feed.stateMutex.Unlock()
	if feed.sessionActionCount.Load() > 0 {
		feed.notice(sessionfeed.NoticeSeverityInfo, "switching once this session's requests finish…")
	}
	feed.switchGate.Lock()
	defer feed.switchGate.Unlock()
	if feed.launch.Capabilities.HasLauncherSessionSwitch {
		feed.handOffSessionSwitch(request)
		return nil
	}
	feed.stateMutex.Lock()
	feed.sessionID = request.SessionID
	feed.attachedImages = 0
	feed.imageRequests, feed.cancelImageRequests = context.WithCancel(context.Background())
	feed.stateMutex.Unlock()
	return feed.postInput(ctx, sessionSwitchRequested{sessionID: request.SessionID, isResumed: request.IsResumed})
}

// handOffSessionSwitch keeps the first switch for the launcher, which opens
// that session after dexcli exits.
func (feed *RemoteSessionFeed) handOffSessionSwitch(request sessionfeed.SwitchSession) {
	feed.stateMutex.Lock()
	isFirst := feed.handedOffSwitch == nil
	if isFirst {
		feed.handedOffSwitch = &request
	}
	feed.stateMutex.Unlock()
	if isFirst {
		feed.emit(sessionfeed.SessionSwitchHandedOff{SessionID: request.SessionID})
	}
}

// HandedOffSessionSwitch returns the switch the launcher must open, once the
// chat ended; isHandedOff is false when the chat ended without one.
func (feed *RemoteSessionFeed) HandedOffSessionSwitch() (request sessionfeed.SwitchSession, isHandedOff bool) {
	feed.stateMutex.Lock()
	defer feed.stateMutex.Unlock()
	if feed.handedOffSwitch == nil {
		return sessionfeed.SwitchSession{}, false
	}
	return *feed.handedOffSwitch, true
}

// postInput hands an input to the session loop.
func (feed *RemoteSessionFeed) postInput(ctx context.Context, input loopInput) error {
	select {
	case feed.inputs <- input:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// callWithLockRetries retries call while a Step or another RPC holds one of
// its locks, for at most LockConflictBudget. Interrupts often meet a lock at
// first, while the turn's Step still runs.
// call writes to the session its action pinned, on every retry.
func (feed *RemoteSessionFeed) callWithLockRetries(ctx context.Context, call func(context.Context) (bool, error)) (bool, error) {
	deadline := time.Now().Add(feed.timings.LockConflictBudget)
	delay := 50 * time.Millisecond
	for {
		callContext, cancel := context.WithTimeout(ctx, feed.timings.RPCTimeout)
		isAccepted, err := call(callContext)
		cancel()
		var lockConflict *dex.RPCLockConflictError
		if !errors.As(err, &lockConflict) {
			return isAccepted, err
		}
		if time.Now().Add(delay).After(deadline) {
			return false, fmt.Errorf("the session stayed locked for %s: %w", feed.timings.LockConflictBudget, err)
		}
		if !sleepFor(ctx, delay) {
			return false, ctx.Err()
		}
		delay = min(delay*2, maxLockRetryDelay)
	}
}

func (feed *RemoteSessionFeed) sendUserMessage(ctx context.Context, sessionID string, message sessionfeed.SendUserMessage) error {
	reply := make(chan struct{})
	if err := feed.postInput(ctx, localSendStarted{text: message.Text, reply: reply}); err != nil {
		return err
	}
	select {
	case <-reply:
	case <-ctx.Done():
		return ctx.Err()
	}
	feed.stateMutex.Lock()
	feed.attachedImages = 0
	feed.stateMutex.Unlock()
	userMessage := dexagents.AgentUserMessage{Text: message.Text, PlanMode: message.IsPlanMode}
	for _, attachment := range message.Images {
		var image dexagents.AgentImageReference
		if err := json.Unmarshal(attachment.Reference, &image); err != nil {
			return fmt.Errorf("read the attached image %s: %w", attachment.Name, err)
		}
		userMessage.Images = append(userMessage.Images, image)
	}
	isQueued, err := feed.callWithLockRetries(ctx, func(callContext context.Context) (bool, error) {
		return feed.sessions.SendUserMessage(callContext, sessionID, userMessage)
	})
	if err != nil || !isQueued {
		if forgetErr := feed.postInput(ctx, localSendRejected{text: message.Text}); forgetErr != nil {
			return forgetErr
		}
	}
	if err != nil {
		return errors.New(feed.describeFailure(err))
	}
	if !isQueued {
		feed.emit(sessionfeed.UserMessageRejected{Text: message.Text, Reason: rejectedMessageReason(message)})
		return nil
	}
	return feed.postInput(ctx, refreshRequested{})
}

func rejectedMessageReason(message sessionfeed.SendUserMessage) string {
	switch {
	case len(message.Images) > 0:
		return "this agent does not take these images. Send the message again without them."
	case message.IsPlanMode:
		return "this agent has no plan mode. Send the message again without /plan."
	}
	return "the session did not take the message. Press Up to edit it and send again."
}

func (feed *RemoteSessionFeed) resolveInterrupt(
	ctx context.Context,
	sessionID string,
	interruptID string,
	resolution sessionfeed.InterruptResolution,
	call func(context.Context) (bool, error),
) error {
	if err := feed.postInput(ctx, interruptResolving{interruptID: interruptID, resolution: resolution}); err != nil {
		return err
	}
	isResolved, err := feed.callWithLockRetries(ctx, call)
	if err != nil || !isResolved {
		if forgetErr := feed.postInput(ctx, interruptResolving{interruptID: interruptID, isForgotten: true}); forgetErr != nil {
			return forgetErr
		}
	}
	if err != nil {
		return errors.New(feed.describeFailure(err))
	}
	if !isResolved {
		feed.notice(sessionfeed.NoticeSeverityInfo, "It is no longer pending; the session record shows what happened.")
		return feed.postInput(ctx, refreshRequested{})
	}
	return nil
}

// approveAndRemember approves and adds a rule in one commit. A refusal
// changed nothing, so the approval stays open for a plain answer.
func (feed *RemoteSessionFeed) approveAndRemember(ctx context.Context, sessionID string, approval sessionfeed.ResolveApproval) error {
	if err := feed.postInput(ctx, interruptResolving{interruptID: approval.InterruptID, resolution: sessionfeed.InterruptApproved}); err != nil {
		return err
	}
	request := dexagents.ResolveInterruptRequest{InterruptID: approval.InterruptID, Approved: true, RememberRuleKind: approval.RememberRuleKind}
	isResolved, err := feed.callWithLockRetries(ctx, func(callContext context.Context) (bool, error) {
		return feed.sessions.ResolveInterruptWithRequest(callContext, sessionID, request)
	})
	if err != nil || !isResolved {
		if forgetErr := feed.postInput(ctx, interruptResolving{interruptID: approval.InterruptID, isForgotten: true}); forgetErr != nil {
			return forgetErr
		}
	}
	if err != nil {
		return errors.New(feed.describeFailure(err))
	}
	if !isResolved {
		feed.emit(sessionfeed.ApprovalRememberRefused{InterruptID: approval.InterruptID})
	}
	return feed.postInput(ctx, refreshRequested{})
}

// setApprovalPolicy answers with ApprovalPolicyAnswered once the session
// took or refused the change.
func (feed *RemoteSessionFeed) setApprovalPolicy(ctx context.Context, sessionID string, change sessionfeed.SetApprovalPolicy) error {
	var request dexagents.SetApprovalPolicyRequest
	if change.Mode != "" {
		request.Mode = &change.Mode
	}
	if change.RemoveRuleID != "" {
		request.RemoveRuleID = &change.RemoveRuleID
	}
	isStored, err := feed.callWithLockRetries(ctx, func(callContext context.Context) (bool, error) {
		return feed.sessions.SetApprovalPolicy(callContext, sessionID, request)
	})
	if err != nil {
		return errors.New(feed.describeFailure(err))
	}
	feed.emit(sessionfeed.ApprovalPolicyAnswered{Request: change, IsStored: isStored})
	return feed.postInput(ctx, refreshRequested{})
}

// cancelTurn reports the answer only from the RPC result and the snapshot:
// false means no matching turn runs, or the turn refuses turn control.
func (feed *RemoteSessionFeed) cancelTurn(ctx context.Context, sessionID string, turnID string) {
	answer := sessionfeed.CancelRequestAnswered{TurnID: turnID}
	isAccepted, err := feed.callWithLockRetries(ctx, func(callContext context.Context) (bool, error) {
		return feed.sessions.CancelTurn(callContext, sessionID, &turnID)
	})
	switch {
	case err != nil:
		answer.Outcome = sessionfeed.CancelOutcomeNotConfirmed
		answer.Reason = feed.describeFailure(err)
	case isAccepted:
		answer.Outcome = sessionfeed.CancelOutcomeAccepted
		if postErr := feed.postInput(ctx, cancelAccepted{turnID: turnID}); postErr != nil {
			return
		}
	default:
		answer.Outcome = feed.refusedCancelOutcome(ctx, sessionID, turnID)
	}
	feed.emit(answer)
}

func (feed *RemoteSessionFeed) refusedCancelOutcome(ctx context.Context, sessionID string, turnID string) sessionfeed.CancelOutcome {
	snapshotContext, cancel := context.WithTimeout(ctx, feed.timings.SnapshotTimeout)
	defer cancel()
	snapshot, err := feed.sessions.GetAgentSnapshot(snapshotContext, sessionID)
	if err != nil || snapshot.State == nil {
		return sessionfeed.CancelOutcomeRefused
	}
	if snapshot.State.ActiveTurnID == nil || *snapshot.State.ActiveTurnID != turnID {
		return sessionfeed.CancelOutcomeTurnAlreadyEnded
	}
	return sessionfeed.CancelOutcomeRefused
}

func (feed *RemoteSessionFeed) changeQueuedMessage(ctx context.Context, verb string, call func(context.Context) (bool, error)) error {
	isChanged, err := feed.callWithLockRetries(ctx, call)
	var notFound *dex.ChannelMessageNotFoundError
	switch {
	case errors.As(err, &notFound):
		feed.notice(sessionfeed.NoticeSeverityInfo, "The message already started a turn.")
	case err != nil:
		return errors.New(feed.describeFailure(err))
	case !isChanged && verb == "steer":
		feed.notice(sessionfeed.NoticeSeverityWarning, "Cannot steer the message now; it stays queued.")
	case !isChanged:
		feed.notice(sessionfeed.NoticeSeverityInfo, "The message already left the queue.")
	}
	return feed.postInput(ctx, refreshRequested{})
}

func (feed *RemoteSessionFeed) executePlan(ctx context.Context, sessionID string, revision int64) error {
	isAccepted, err := feed.callWithLockRetries(ctx, func(callContext context.Context) (bool, error) {
		return feed.sessions.ExecutePlan(callContext, sessionID, revision)
	})
	if err != nil {
		return errors.New(feed.describeFailure(err))
	}
	if !isAccepted {
		feed.notice(sessionfeed.NoticeSeverityWarning, "The plan cannot run now: it changed, it runs already, or the session is busy.")
	}
	return feed.postInput(ctx, refreshRequested{})
}

func (feed *RemoteSessionFeed) runSlashCommand(ctx context.Context, command sessionfeed.RunSlashCommand) error {
	switch command.Name {
	case modelCommandName:
		sessionID, endAction, isCurrent := feed.beginSessionAction(ctx)
		defer endAction()
		if !isCurrent {
			feed.refuseSwitchedAction(command)
			return nil
		}
		return feed.changeModel(ctx, sessionID, command.Argument)
	case effortCommandName:
		sessionID, endAction, isCurrent := feed.beginSessionAction(ctx)
		defer endAction()
		if !isCurrent {
			feed.refuseSwitchedAction(command)
			return nil
		}
		return feed.changeReasoningEffort(ctx, sessionID, command.Argument)
	case imageCommandName:
		feed.runImageAttach(ctx, 0, command.Argument)
		return nil
	case newCommandName:
		return feed.startSession(ctx)
	case webCommandName:
		feed.actionMutex.Lock()
		defer feed.actionMutex.Unlock()
		feed.openSessionInDexWeb(ctx)
		return nil
	case connectorsCommandName:
		feed.actionMutex.Lock()
		defer feed.actionMutex.Unlock()
		feed.listConnectors(ctx)
		return nil
	case sessionsCommandName:
		if feed.openSessionPicker != nil {
			feed.openSessionPicker()
		}
		return nil
	}
	return fmt.Errorf("/%s is not a command of this session", command.Name)
}

func (feed *RemoteSessionFeed) changeModel(ctx context.Context, sessionID string, model string) error {
	if strings.ContainsFunc(model, isSpaceOrControl) {
		feed.notice(sessionfeed.NoticeSeverityError, "A model ID has no spaces or control characters; the model did not change.")
		return nil
	}
	if model == "" {
		settings, err := feed.readSessionSettings(ctx, sessionID)
		if err != nil {
			return err
		}
		current, _ := settings[modelSettingKey].(string)
		switch {
		case current != "":
		case feed.launch.Display.Model != nil && *feed.launch.Display.Model != "":
			current = *feed.launch.Display.Model + " (the command's default)"
		default:
			current = "the command's default"
		}
		feed.notice(sessionfeed.NoticeSeverityInfo, "The model is "+current+". Type a model ID after /model to change it.")
		return nil
	}
	isStored, err := feed.writeSessionSetting(ctx, sessionID, modelSettingKey, &model)
	if err != nil {
		return err
	}
	if !isStored {
		feed.notice(sessionfeed.NoticeSeverityWarning, "The session did not take the model yet; try again after it loads.")
		return nil
	}
	feed.notice(sessionfeed.NoticeSeverityInfo, "The next turn uses "+model+".")
	return feed.postInput(ctx, refreshRequested{})
}

func isSpaceOrControl(character rune) bool {
	return unicode.IsSpace(character) || unicode.IsControl(character)
}

// changeReasoningEffort sets reasoning_effort to one of the launch
// document's values, or removes it for "default".
func (feed *RemoteSessionFeed) changeReasoningEffort(ctx context.Context, sessionID string, effort string) error {
	var values []string
	if feed.launch.Capabilities.ReasoningEffort != nil {
		values = feed.launch.Capabilities.ReasoningEffort.Values
	}
	if len(values) == 0 {
		feed.notice(sessionfeed.NoticeSeverityInfo, "This agent has no reasoning effort setting.")
		return nil
	}
	choices := strings.Join(append(slices.Clone(values), defaultReasoningEffort), ", ")
	if effort == "" {
		settings, err := feed.readSessionSettings(ctx, sessionID)
		if err != nil {
			return err
		}
		current, _ := settings[reasoningEffortSettingKey].(string)
		if current == "" {
			current = "the model's default"
		}
		feed.notice(sessionfeed.NoticeSeverityInfo, "The reasoning effort is "+current+". Choices: "+choices+".")
		return nil
	}
	if effort != defaultReasoningEffort && !slices.Contains(values, effort) {
		feed.notice(sessionfeed.NoticeSeverityError, "Unknown reasoning effort "+strconv.Quote(effort)+"; choose one of "+choices+".")
		return nil
	}
	var value *string
	if effort != defaultReasoningEffort {
		value = &effort
	}
	isStored, err := feed.writeSessionSetting(ctx, sessionID, reasoningEffortSettingKey, value)
	if err != nil {
		return err
	}
	if !isStored {
		feed.notice(sessionfeed.NoticeSeverityWarning, "The session did not take the reasoning effort yet; try again after it loads.")
		return nil
	}
	if value == nil {
		feed.notice(sessionfeed.NoticeSeverityInfo, "The next turn uses the model's default reasoning effort.")
	} else {
		feed.notice(sessionfeed.NoticeSeverityInfo, "The next turn uses "+effort+" reasoning effort.")
	}
	return feed.postInput(ctx, refreshRequested{})
}

// readSessionSettings returns the session settings of a fresh snapshot.
func (feed *RemoteSessionFeed) readSessionSettings(ctx context.Context, sessionID string) (map[string]any, error) {
	snapshotContext, cancel := context.WithTimeout(ctx, feed.timings.SnapshotTimeout)
	defer cancel()
	snapshot, err := feed.sessions.GetAgentSnapshot(snapshotContext, sessionID)
	if err != nil {
		return nil, errors.New(feed.describeFailure(err))
	}
	return snapshot.SessionSettings, nil
}

// writeSessionSetting writes the whole settings object with key set to
// value, or without key when value is nil. It returns whether the session
// stored the settings.
func (feed *RemoteSessionFeed) writeSessionSetting(ctx context.Context, sessionID string, key string, value *string) (bool, error) {
	feed.settingsMutex.Lock()
	defer feed.settingsMutex.Unlock()
	current, err := feed.readSessionSettings(ctx, sessionID)
	if err != nil {
		return false, err
	}
	settings := maps.Clone(current)
	if settings == nil {
		settings = map[string]any{}
	}
	if value == nil {
		delete(settings, key)
	} else {
		settings[key] = *value
	}
	isStored, err := feed.callWithLockRetries(ctx, func(callContext context.Context) (bool, error) {
		return feed.sessions.UpdateSessionSettings(callContext, sessionID, settings)
	})
	if err != nil {
		return false, errors.New(feed.describeFailure(err))
	}
	return isStored, nil
}

// runImageAttach attaches the image that argument names, for /image or a
// pasted path. For an AttachImage requestID, it answers with ImageAttached
// or, after the notice that says why, ImageAttachFailed.
func (feed *RemoteSessionFeed) runImageAttach(ctx context.Context, requestID int64, argument string) {
	feed.actionMutex.Lock()
	defer feed.actionMutex.Unlock()
	// The chip belongs to the session shown now, so a switch waits for it.
	_, endAction, isCurrent := feed.beginSessionAction(ctx)
	defer endAction()
	isAttached := false
	if isCurrent {
		isAttached = feed.attachImage(ctx, requestID, argument)
	} else {
		feed.notice(sessionfeed.NoticeSeverityWarning, "Image not attached: "+switchedSessionReason)
	}
	if !isAttached && requestID != 0 {
		feed.emit(sessionfeed.ImageAttachFailed{RequestID: requestID})
	}
}

// attachImage checks the file locally, then stores it through put_image. It
// reports whether it emitted ImageAttached; otherwise a notice says why.
func (feed *RemoteSessionFeed) attachImage(ctx context.Context, requestID int64, argument string) bool {
	limits := feed.launch.Capabilities.Images
	if limits == nil {
		feed.notice(sessionfeed.NoticeSeverityError, "This agent takes no images.")
		return false
	}
	if !feed.requests.HasMethod(launchcontract.MethodPutImage) {
		feed.notice(sessionfeed.NoticeSeverityWarning, "/image is not available with this command version.")
		return false
	}
	path, err := feed.imagePath(argument)
	if err != nil {
		feed.pathNotice(sessionfeed.NoticeSeverityError, "Image not attached: "+err.Error()+".")
		return false
	}
	name := filepath.Base(path)
	feed.stateMutex.Lock()
	attached := feed.attachedImages
	feed.stateMutex.Unlock()
	if int64(attached) >= limits.MaxPerMessage {
		feed.notice(sessionfeed.NoticeSeverityError, fmt.Sprintf("Image not attached: a message carries at most %d images.", limits.MaxPerMessage))
		return false
	}
	info, err := os.Stat(path)
	switch {
	case errors.Is(err, os.ErrNotExist):
		feed.pathNotice(sessionfeed.NoticeSeverityError, "Image not attached: "+path+" does not exist.")
		return false
	case err != nil:
		feed.pathNotice(sessionfeed.NoticeSeverityError, "Image not attached: "+err.Error()+".")
		return false
	case !info.Mode().IsRegular():
		feed.pathNotice(sessionfeed.NoticeSeverityError, "Image not attached: "+path+" is not a regular file.")
		return false
	case info.Size() > limits.MaxBytes:
		feed.notice(sessionfeed.NoticeSeverityError, fmt.Sprintf("Image not attached: %s has %s bytes; an image may have at most %s.", name, formatThousands(info.Size()), formatThousands(limits.MaxBytes)))
		return false
	}
	key, err := launchcontract.NewIdempotencyKey()
	if err != nil {
		feed.pathNotice(sessionfeed.NoticeSeverityError, "Image not attached: "+err.Error()+".")
		return false
	}
	requestContext, stopRequest := feed.imageRequestContext(ctx)
	defer stopRequest()
	outcome := feed.requests.CallWithRecoveryKey(requestContext, launchcontract.MethodPutImage, key, map[string]any{"path": path}, nil)
	if requestContext.Err() != nil && ctx.Err() == nil {
		feed.notice(sessionfeed.NoticeSeverityInfo, "Image not attached: the chat switched sessions.")
		return false
	}
	attachment, isAttached := feed.imageAttachment(outcome, name)
	if !isAttached {
		return false
	}
	feed.stateMutex.Lock()
	feed.attachedImages++
	feed.stateMutex.Unlock()
	feed.emit(sessionfeed.ImageAttached{Attachment: attachment, RequestID: requestID})
	return true
}

// imageRequestContext ends with ctx or when the chat switches sessions.
func (feed *RemoteSessionFeed) imageRequestContext(ctx context.Context) (context.Context, func()) {
	feed.stateMutex.Lock()
	sessionRequests := feed.imageRequests
	feed.stateMutex.Unlock()
	requestContext, cancel := context.WithCancel(ctx)
	stopAfter := context.AfterFunc(sessionRequests, cancel)
	return requestContext, func() {
		stopAfter()
		cancel()
	}
}

func (feed *RemoteSessionFeed) imageAttachment(outcome launcherchannel.RequestOutcome, name string) (sessionfeed.ImageAttachment, bool) {
	switch outcome.Kind {
	case launcherchannel.OutcomeDone:
		var result struct {
			Image json.RawMessage `json:"image"`
			Name  string          `json:"name"`
		}
		if launchcontract.CheckMethodResultJSON(launchcontract.MethodPutImage, outcome.Result) != nil ||
			json.Unmarshal(outcome.Result, &result) != nil {
			feed.pathNotice(sessionfeed.NoticeSeverityError, "Image not attached: the command returned an invalid image reference.")
			return sessionfeed.ImageAttachment{}, false
		}
		var image dexagents.AgentImageReference
		if err := json.Unmarshal(result.Image, &image); err != nil {
			feed.pathNotice(sessionfeed.NoticeSeverityError, "Image not attached: the command returned an invalid image reference.")
			return sessionfeed.ImageAttachment{}, false
		}
		return sessionfeed.ImageAttachment{Name: result.Name, MimeType: image.MimeType, SizeBytes: image.SizeBytes, Reference: result.Image}, true
	case launcherchannel.OutcomeFailed:
		if feed.isUnknownMethod(outcome, launchcontract.MethodPutImage, "/image") {
			return sessionfeed.ImageAttachment{}, false
		}
		feed.pathNotice(sessionfeed.NoticeSeverityError, "Image not attached: "+outcome.Error.Message)
		return sessionfeed.ImageAttachment{}, false
	}
	feed.notice(sessionfeed.NoticeSeverityWarning, "Could not attach "+name+"; try again.")
	return sessionfeed.ImageAttachment{}, false
}

// isUnknownMethod turns a feature off after unknown_method and says so.
func (feed *RemoteSessionFeed) isUnknownMethod(outcome launcherchannel.RequestOutcome, method string, command string) bool {
	if outcome.Error == nil || outcome.Error.Code != launchcontract.ErrorCodeUnknownMethod {
		return false
	}
	feed.requests.DisableMethod(method)
	feed.notice(sessionfeed.NoticeSeverityWarning, command+" is not available with this command version.")
	return true
}

// imagePath removes one level of quotes, expands ~, and makes the path
// absolute.
func (feed *RemoteSessionFeed) imagePath(argument string) (string, error) {
	path, err := typedpaths.NewPathResolver(feed.home, feed.workDir).ResolveTypedPath(argument)
	if errors.Is(err, typedpaths.ErrEmptyPath) {
		return "", errors.New("usage: /image PATH")
	}
	return path, err
}

// pathNotice shows a notice that may name local paths, writing the home
// directory as ~.
func (feed *RemoteSessionFeed) pathNotice(severity sessionfeed.NoticeSeverity, text string) {
	feed.notice(severity, typedpaths.NewPathResolver(feed.home, feed.workDir).ShortenHomePaths(text))
}

// detachImage forgets the newest attached image, so the per-message limit
// counts only the images still attached.
func (feed *RemoteSessionFeed) detachImage() {
	feed.stateMutex.Lock()
	defer feed.stateMutex.Unlock()
	feed.attachedImages = max(feed.attachedImages-1, 0)
}

// startSession starts a session through the launcher and reports it with
// SessionStartFinished. The screen decides on its event loop whether to
// switch at once or ask, because only it knows whether Esc moved the wait to
// the background. No cancel is ever sent for it.
func (feed *RemoteSessionFeed) startSession(ctx context.Context) error {
	if !feed.requests.HasMethod(launchcontract.MethodStartSession) {
		feed.notice(sessionfeed.NoticeSeverityWarning, "/new is not available with this command version.")
		return nil
	}
	if !feed.isStartingSession.CompareAndSwap(false, true) {
		feed.notice(sessionfeed.NoticeSeverityInfo, "A new session is already starting.")
		return nil
	}
	defer feed.isStartingSession.Store(false)
	key, err := launchcontract.NewIdempotencyKey()
	if err != nil {
		return err
	}
	feed.emit(sessionfeed.SessionStartChanged{IsWaiting: true})
	feed.notice(sessionfeed.NoticeSeverityInfo, "starting a session… Esc keeps it starting in the background")
	outcome := feed.requests.CallWithRecoveryKey(ctx, launchcontract.MethodStartSession, key, map[string]any{}, func() {
		feed.notice(sessionfeed.NoticeSeverityInfo, "still starting…")
	})
	if sessionID, isStarted := feed.startedSessionID(key, outcome); isStarted {
		// The screen reads it while its wait state still says how to go on.
		feed.emit(sessionfeed.SessionStartFinished{SessionID: sessionID})
	}
	feed.emit(sessionfeed.SessionStartChanged{IsWaiting: false})
	return nil
}

// startedSessionID returns the session a start_session outcome started, or
// shows why there is none.
func (feed *RemoteSessionFeed) startedSessionID(key string, outcome launcherchannel.RequestOutcome) (string, bool) {
	switch outcome.Kind {
	case launcherchannel.OutcomeDone:
		var result struct {
			SessionID string `json:"session_id"`
		}
		if json.Unmarshal(outcome.Result, &result) != nil || !launchcontract.IsSessionIDOfKey(feed.launch.Command.Harness, key, result.SessionID) {
			feed.notice(sessionfeed.NoticeSeverityError, "Could not confirm the new session; check /sessions.")
			return "", false
		}
		return result.SessionID, true
	case launcherchannel.OutcomeFailed:
		switch {
		case feed.isUnknownMethod(outcome, launchcontract.MethodStartSession, "/new"):
		case outcome.Error.Code == "id_conflict":
			feed.notice(sessionfeed.NoticeSeverityWarning, "Session ID conflict; press /new again.")
		default:
			feed.notice(sessionfeed.NoticeSeverityError, "Could not start a session: "+outcome.Error.Message)
		}
		return "", false
	}
	feed.notice(sessionfeed.NoticeSeverityWarning, "Could not confirm the new session; check /sessions.")
	return "", false
}

func (feed *RemoteSessionFeed) openSessionInDexWeb(ctx context.Context) {
	webURL := feed.launch.WebURL()
	if webURL == "" || !feed.requests.HasMethod(launchcontract.MethodOpenURL) {
		feed.notice(sessionfeed.NoticeSeverityWarning, "/web is not available with this command version.")
		return
	}
	target := strings.TrimRight(webURL, "/") + "/v1/flows/" + url.PathEscape(feed.SessionID())
	if !launchcontract.IsOpenURLAllowed(webURL, target) {
		feed.notice(sessionfeed.NoticeSeverityError, "Cannot open this session in Dex Web.")
		return
	}
	key, err := launchcontract.NewIdempotencyKey()
	if err != nil {
		feed.notice(sessionfeed.NoticeSeverityError, err.Error())
		return
	}
	outcome := feed.requests.Call(ctx, launchcontract.MethodOpenURL, key, map[string]any{"url": target})
	switch outcome.Kind {
	case launcherchannel.OutcomeDone:
		feed.notice(sessionfeed.NoticeSeverityInfo, "opened "+target)
	case launcherchannel.OutcomeFailed:
		switch {
		case feed.isUnknownMethod(outcome, launchcontract.MethodOpenURL, "/web"):
		case outcome.Error.Code == launchcontract.ErrorCodeBrowserOff:
			// The user switched the browser off, so the link is the answer.
			feed.notice(sessionfeed.NoticeSeverityInfo, "Dex Web: "+target)
		default:
			feed.notice(sessionfeed.NoticeSeverityError, "Dex Web did not open: "+outcome.Error.Message+" Open "+target+" yourself.")
		}
	default:
		feed.notice(sessionfeed.NoticeSeverityWarning, "Dex Web may not have opened. Open "+target+" yourself.")
	}
}

func (feed *RemoteSessionFeed) listConnectors(ctx context.Context) {
	if !feed.requests.HasMethod(launchcontract.MethodListConnectors) {
		feed.notice(sessionfeed.NoticeSeverityWarning, "/connectors is not available with this command version.")
		return
	}
	key, err := launchcontract.NewIdempotencyKey()
	if err != nil {
		feed.notice(sessionfeed.NoticeSeverityError, err.Error())
		return
	}
	outcome := feed.requests.Call(ctx, launchcontract.MethodListConnectors, key, map[string]any{})
	switch outcome.Kind {
	case launcherchannel.OutcomeDone:
		feed.showConnectors(outcome.Result)
	case launcherchannel.OutcomeFailed:
		if !feed.isUnknownMethod(outcome, launchcontract.MethodListConnectors, "/connectors") {
			feed.notice(sessionfeed.NoticeSeverityError, "Connectors not listed: "+outcome.Error.Message)
		}
	default:
		feed.notice(sessionfeed.NoticeSeverityWarning, "Connectors not listed: the command did not answer. Try /connectors again.")
	}
}

func (feed *RemoteSessionFeed) showConnectors(result json.RawMessage) {
	var list struct {
		Tools []struct {
			Name      string `json:"name"`
			IsEnabled bool   `json:"is_enabled"`
		} `json:"tools"`
	}
	if launchcontract.CheckMethodResultJSON(launchcontract.MethodListConnectors, result) != nil ||
		json.Unmarshal(result, &list) != nil {
		feed.notice(sessionfeed.NoticeSeverityError, "Connectors not listed: the command returned an invalid list.")
		return
	}
	if len(list.Tools) == 0 {
		feed.notice(sessionfeed.NoticeSeverityInfo, "No connector tools. Add a connection in Dex Web, then try /connectors again.")
		return
	}
	var enabled, disabled []string
	for _, tool := range list.Tools {
		if tool.IsEnabled {
			enabled = append(enabled, tool.Name)
		} else {
			disabled = append(disabled, tool.Name)
		}
	}
	text := fmt.Sprintf("%d connector tools: %s", len(enabled), strings.Join(enabled, ", "))
	if len(disabled) > 0 {
		text += fmt.Sprintf("; %d not enabled: %s", len(disabled), strings.Join(disabled, ", "))
	}
	feed.notice(sessionfeed.NoticeSeverityInfo, text)
}
