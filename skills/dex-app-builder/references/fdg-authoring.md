# FDG 2.0 authoring

Use this page for Summary, Display, Start input, Actions, Step groups, and
analyzer diagnostics before you search the CLI source. The same definitions
drive local `dexcli dev` and a deployed Dex Web; the application runs no Web
server for them. The
[Flow source analyzer reference](https://docs.superdurable.io/reference/web/flow-visualization)
has each language's source profile and directive placement, the JSON
contract, and every diagnostic.

## Language rule

These rules hold for every application language.

- Use only the `dex:` directives and options that the analyzer reference
  lists for the application's language, and skip a capability it does not
  list.
- Never invent directive or registration syntax.
- Never ask the user to switch languages for a capability.

Each directive is a line comment in the language's comment syntax, above the
declaration the reference names. The grammar is the same in every language.
The blocks below show Go; the language's SDK reference and examples show its
registration and type shapes.

## File and registration boundaries

Keep the Flow, its indexed, view, and Action Attributes, its view RPCs, and its
Action input types in one source file.

- Register every durable primitive in the Flow's persistence schema, every
  Step with the Flow, and every view RPC the Flow defines.
- Use the Flow and Step type names the SDK derives, without overrides. In Go,
  a generic Flow or Step type must implement `GetFlowType` or `GetStepType`.
- A Connector factory Step uses its generated configuration's static Step
  type, connection name, and annotations. Inspect that exact released
  factory type.

## Step groups and explanations

Each ordinary Step type has exactly one group and one explanation: one
sentence that states what the Step does.

```go
// dex:group group-id:process group-label:"Process"
// dex:explanation text:"Perform the accepted operation."
```

A group of two or more Steps must be one of these, so Dex Web can fold it
into one stage:

- **one run**: ordinary transitions inside the group join all its Steps;
- **one choice**: one Step outside the group leads into every part, such as
  an agent's decision Step and its tools.

Any other shape gets a non-blocking warning, and Dex Web shows those Steps
unfolded.

Groups are judged on the main story. A Step reached only by failure
transitions, directly or through other such Steps, is failure handling: Dex
Web hides it until the failing Step is selected or a run went through it. A
failure transition joins no group, and a failure-handling Step's group is not
checked. Give it the group of the Step it handles.

A Step that only records breakage, such as exhausted retries or an uncertain
outcome, is the failing Step's Execute-failure route
(`dex.ProceedToOnExecuteFailure` in Go), not an ordinary decision. Business
rejections and Connector outcome branches stay ordinary decisions. A Step
that catches its own error and picks the next Step makes an ordinary
decision; to show it as failure handling, return the error.

## Steps the analyzer can read

The graph comes from source. In every language:

- **Return analyzer-visible decisions from Execute.** A helper may compute
  the input or record state, but Execute returns the decision.
- **Return an analyzer-visible Wait from WaitFor.** Every successful Wait
  return resolves to a Wait factory, best inline, such as
  `return dex.AnyOf(...)` in Go, `return Wait.anyOf(...)` in Java, or
  `Ok(Wait::any_of([...]))` in Rust. A traceable local variable is fine. Do
  not hide the factory in a helper; a helper may compute a duration or a key.
- **Resolvable targets.** Every target, loops included, uses a static form
  that resolves to a registered Step. In Python, name the registered target
  instead of passing bare `self` to `go_to`.
- **Fan-out.** Use movement builders the language's analyzer supports.
- **Compose Steps.** Implement Execute on each registered Step, and WaitFor
  when it waits. Share behavior through functions or collaborators, not by
  subclassing another Step.
- **Static fields.** Keep analyzer-visible fields statically bound, per the
  language's source profile.

The [supported source profile](https://docs.superdurable.io/reference/web/flow-visualization#supported-source-profile),
[Flow and Step names](https://docs.superdurable.io/reference/web/flow-visualization#flow-and-step-names),
and [diagnostics](https://docs.superdurable.io/reference/web/flow-visualization#unknown-nodes-and-diagnostics)
sections list the supported forms per language.

## Indexed Attributes

Every indexed Attribute has a directive whose values equal the Attribute
definition.

```go
// dex:indexed-attribute attribute-key:status index-key:keyword2 index-type:keyword value-type:string description:"Current status"
var Status = dex.DefineAttribute[string]("status",
	dex.Indexed(dex.AttributeIndex{Type: dex.IndexKeyword, IndexKey: "keyword2"}))
```

The index key can be a generic slot such as `keyword2`. Slots are few: index
an Attribute only when a list needs it.

## Summary and Display

The view RPCs `GetDexSummary` and `GetDexDisplay` take no input and return a
map of field values. Define and register the ones the language's FDG profile
requires; App Builder projects may define both. In Go both are required, with
the signature
`func (flow *F) GetDexSummary(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error)`,
registered with `dex.DefineRPC(flow.GetDexSummary, nil)` and
`dex.DefineRPC(flow.GetDexDisplay, nil)`.

```go
// dex:field attribute-key:status value-type:string editable:false description:"Current status" ui-slot:status
func (*ProcessFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	status, err := Status.Get(ctx)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"status": status}}, nil
}
```

Rules:

- Read only the declared Attributes. Views have no side effects.
- Return one map literal with exactly the declared field keys, with null for
  a missing value. Never build it through loops or helpers.
- `dex:field` takes `attribute-key`, `value-type`, `editable`, `description`,
  and optional `ui-slot`. There is no `field-key`, `rpc`, `dex:display`, or
  implicit label syntax.
- A field names an Attribute declared in this file, never a computed entry.
- An empty view returns an empty map and has no field directives.
- Summary omits indexed Attributes, which the list already shows. Display may
  include them.
- Never expose a hard-delete Attribute in a view or use one as an Action
  condition; Dex rejects such conditions.
- UI slots are `title`, `subtitle`, `status`, `recommendation`, and `reason`.
  Each except `reason` appears at most once per view. Most fields need none.
  A slot is not an index.
- Summary is read-only. Editable Display fields must be supported scalars;
  JSON, objects, arrays, and AttributeMap values stay read-only.
- Expose structured results from their owning Attribute with its real FDG
  type. Never duplicate business state for presentation.
- Directive source order is the column, detail-field, Action, and form order.

## Actions and input

An operator Action is a typed RPC registration option, not a directive. In
Go:

```go
dex.DefineRPC(flow.SubmitDecision, &dex.RPCOptions{
	Action: dex.DefineAction("Submit decision",
		dex.WhenAttributeMatches(Status, dex.AttributeMatchEqual("PENDING")),
		dex.ActionRequiresPermission("process.review")),
	LockAttributes: []dex.AttributeLock{dex.LockAttribute(Status)},
})
```

- Label, permission, and condition values are compile-time constants.
- Declare exactly one stable, granular permission.
- The condition uses a scalar Attribute declared in this file.
- There are no `dex:action` or `dex:when` comments.
- The handler rechecks current state under the locks atomic admission needs.
  The UI condition never authorizes or deduplicates a write. Follow the Flow's
  revision and operation identity rules.

An Action with no fields takes no input (`dex.None` in Go). Otherwise it takes
a named input type in the same file, with one `dex:input` per JSON field on
the RPC method. In Go:

```go
type DecisionInput struct {
	Decision string  `json:"decision"`
	Note     *string `json:"note,omitempty"`
}

// dex:input field-name:decision value-type:string source:user required:true description:"Decision"
// dex:input field-name:note value-type:string source:user required:false description:"Optional note"
func (flow *ProcessFlow) SubmitDecision(ctx dex.Context, input DecisionInput) (*dex.RPCResult[dex.None], error) {
	// Recheck the current state, then write Attributes or publish a Channel message.
	return &dex.RPCResult[dex.None]{}, nil
}
```

- `dex:input` takes `field-name`, `value-type`, `source`, `required`,
  `description`, and optional `attribute-key` or `capture`.
- `source:user` forbids `attribute-key`. `source:attribute` requires a
  matching scalar Attribute key; Dex Web fills it from the Run and hides it.
- `required` matches the field's optionality, such as a pointer field in Go
  for `required:false`.
- `capture:qr-code` applies only to a user-sourced string field.

## Start input

The Start Flow form comes from the start Step's input type. Use a concrete
typed business input with named JSON fields, not an untyped map such as
`map[string]any`. Add no `dex:input` directives to the start Step. Keep
Worker addresses, actor permissions, and engine run IDs out of business
input. Pass the start Step's input type when you start the Flow, or declare
no input and pass none.

## Focused verification

After you change a definition, render every Flow source file in one project
command, not only the one you edited:

```bash
dexcli visualize path/to/flow-source --json --out DIRECTORY/<flow-name>
```

Analysis neither deploys nor calls providers. In every language, require
`valid: true` and fix every error diagnostic before handoff. With blocking
diagnostics the command writes partial JSON and exits non-zero; read its
diagnostics before you fetch unrelated source. Compile or type check first
when a diagnostic reports syntax or type errors.

| Diagnostic | Correction |
| --- | --- |
| `v2_view_rpc` | Define and register the view methods the language's profile requires, with the exact signatures. |
| `v2_view_rpc_output` | Return one literal map with exactly the declared field keys. |
| `v2_directive` | Match the Attribute's real type and the argument names. An unnamed list is `array` (a list of strings is `string-array`), not `json`. |
| `v2_action` | Use direct typed Action registration, a declared scalar condition, and one permission. |
| `v2_action_input` | Declare every JSON field once. Make each `required:false` field optional in the input type. |
| `v2_start_input` | Use a concrete typed start input the form can render. |
| `hidden_dex_decision` | Return Dex decisions directly from Step methods. |
| `unknown_step_target` | Register the target and use its real Step type or the exact static Connector Step reference. |
| `connector_factory_step_type` | Give the operation factory a nonempty compile-time Step type. |
| `unused_resource` | Use the primitive visibly in Step or RPC methods, or helpers the analyzer follows. Remove obsolete scaffold state. |
| `connector_release_required` | Require an exact official published package version with no local replacement. |
| `attribute_map_read_not_loaded`, `attribute_map_enumeration_not_loaded`, `attribute_map_instance_not_loaded`, `channel_messages_not_loaded` | Select the AttributeMap instance or whole map, or the Channel messages, in the options of the Step, RPC, or timeout handler that reads them. An unselected read fails at run time. |
| `step_progress_outside_step` | Write Stream output only in a Step. An RPC publishes a Channel message or returns next Steps to schedule that Step. |
| `start_flow_input_type_mismatch` | Same fix as [Start input](#start-input). |
| `v2_step_group_shape` | A warning only. Split the group so each is one run or one choice. |

A valid FDG proves a definition, not a provider call. Keep source readiness
separate from configured real business acceptance.

## Package Flow definitions

Ship only the `valid: true` output of that command with the Worker build,
never a partial graph. Regenerate it after every Flow change and `dexcli`
upgrade. The Worker publishes it at startup, or a deployment script publishes
it with `dexcli` ([web.md](core/web.md#flow-definition-graphs)). After
deploying, confirm that Designs lists every Flow type with its graph.
