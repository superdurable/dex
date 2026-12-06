// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package flowviz

import (
	"bytes"
	"context"
	"fmt"
	"go/ast"
	"go/constant"
	"go/format"
	"go/parser"
	"go/token"
	"go/types"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"

	"golang.org/x/tools/go/ast/astutil"
	"golang.org/x/tools/go/packages"
)

const goSDKPackage = "github.com/superdurable/dex/sdk-go/dex"
const connectorSDKPackage = "github.com/superdurable/dex-connectors-library/sdkgo"

const goPackagesLoadMode = packages.NeedName | packages.NeedFiles | packages.NeedCompiledGoFiles |
	packages.NeedImports | packages.NeedSyntax | packages.NeedTypes | packages.NeedTypesInfo |
	packages.NeedTypesSizes | packages.NeedDeps | packages.NeedModule

type goAnalyzer struct {
	graph                 *Graph
	file                  *ast.File
	packageFiles          []*ast.File
	fileSet               *token.FileSet
	typeInfo              *types.Info
	typeNames             *goRegisteredTypeNameResolver
	sourcePath            string
	dexAliases            map[string]bool
	methods               map[string]map[string]*ast.FuncDecl
	externalMethods       map[string]map[string]*goExternalMethod
	externalResources     map[types.Object]goExternalResource
	externalTypes         map[string]string
	externalSteps         map[string]bool
	reportedExternal      map[string]bool
	modules               map[string]goModule
	steps                 map[string]string
	registeredStepNodeIDs map[string]string
	resources             map[types.Object]string
	resourceVars          map[string]string
	resourceDefinitions   map[string]*ast.CallExpr
	connectorFactories    map[string]goConnectorFactoryStep
	isApplicationLint     bool
	registeredSteps       []string
	stepValueTypes        map[string]types.Type
	startInputType        types.Type
	startStepType         string
	typeSizes             types.Sizes
	functions             *goFunctionWalker
	optionsEvaluator      *goOptionsEvaluator
	handlerSummaries      []goHandlerSummary
	excludedResources     map[string]bool
	diagnosticResourceIDs map[int]string
}

type goExternalMethod struct {
	declaration *ast.FuncDecl
	filename    string
}

type goExternalResource struct {
	kind     string
	name     string
	filename string
}

type goModule struct {
	path     string
	version  string
	replaced bool
}

type goTransition struct {
	kind            string
	target          string
	isStepRefTarget bool
	label           string
	condition       string
	multiplicity    string
	// hasKnownMultiplicity keeps a Join.Fork movement's multiplicity when spread into GoToMany.
	hasKnownMultiplicity bool
	span                 *Span
	metadata             map[string]any
	lastMovementOption   ast.Expr
}

type goDecisionOutcome struct {
	decisionType    string
	condition       string
	transitions     []goTransition
	checkedChannels []string
	span            *Span
}

func analyzeGo(ctx context.Context, sourcePath string, source []byte, flowType string, isApplicationLint bool) (*Graph, error) {
	graph := NewGraph("go", sourcePath)
	config := &packages.Config{
		Context: ctx,
		Dir:     filepath.Dir(sourcePath),
		Mode:    goPackagesLoadMode,
		Tests:   false,
	}
	loaded, loadErr := packages.Load(config, "file="+sourcePath)
	if loadErr != nil {
		graph.AddDiagnostic("error", "go_load_failed", loadErr.Error(), nil)
	}
	var selectedPackage *packages.Package
	var selectedFile *ast.File
	for _, candidate := range loaded {
		for _, syntax := range candidate.Syntax {
			filename := candidate.Fset.Position(syntax.Pos()).Filename
			absoluteFilename, absoluteErr := filepath.Abs(filename)
			if absoluteErr == nil && absoluteFilename == sourcePath {
				selectedPackage = candidate
				selectedFile = syntax
				break
			}
		}
	}
	if selectedFile == nil {
		fileSet := token.NewFileSet()
		parsed, parseErr := parser.ParseFile(fileSet, sourcePath, source, parser.AllErrors)
		if parseErr != nil {
			graph.AddDiagnostic("error", "go_parse_failed", parseErr.Error(), nil)
			return graph, nil
		}
		selectedFile = parsed
		selectedPackage = &packages.Package{Fset: fileSet, TypesInfo: &types.Info{}}
	}
	for _, packageError := range selectedPackage.Errors {
		graph.AddDiagnostic("error", "go_type_check_failed", packageError.Msg, nil)
	}
	modules := make(map[string]goModule)
	indexGoModules(selectedPackage, modules, make(map[string]bool))
	analyzer := newGoAnalyzer(
		graph,
		selectedFile,
		selectedPackage.Syntax,
		selectedPackage.Fset,
		selectedPackage.TypesInfo,
		selectedPackage.TypesSizes,
		newGoRegisteredTypeNameResolver(selectedPackage),
		modules,
		sourcePath,
		isApplicationLint,
	)
	analyzer.Analyze(flowType)
	return graph, nil
}

func newGoAnalyzer(
	graph *Graph,
	file *ast.File,
	packageFiles []*ast.File,
	fileSet *token.FileSet,
	typeInfo *types.Info,
	typeSizes types.Sizes,
	typeNames *goRegisteredTypeNameResolver,
	modules map[string]goModule,
	sourcePath string,
	isApplicationLint bool,
) *goAnalyzer {
	if typeInfo == nil {
		typeInfo = &types.Info{}
	}
	if len(packageFiles) == 0 {
		packageFiles = []*ast.File{file}
	}
	if typeSizes == nil {
		typeSizes = types.SizesFor("gc", runtime.GOARCH)
	}
	analyzer := &goAnalyzer{
		graph:                 graph,
		file:                  file,
		packageFiles:          packageFiles,
		fileSet:               fileSet,
		typeInfo:              typeInfo,
		typeNames:             typeNames,
		sourcePath:            filepath.Clean(sourcePath),
		dexAliases:            make(map[string]bool),
		methods:               make(map[string]map[string]*ast.FuncDecl),
		externalMethods:       make(map[string]map[string]*goExternalMethod),
		externalResources:     make(map[types.Object]goExternalResource),
		externalTypes:         make(map[string]string),
		externalSteps:         make(map[string]bool),
		reportedExternal:      make(map[string]bool),
		modules:               modules,
		steps:                 make(map[string]string),
		registeredStepNodeIDs: make(map[string]string),
		resources:             make(map[types.Object]string),
		resourceVars:          make(map[string]string),
		resourceDefinitions:   make(map[string]*ast.CallExpr),
		connectorFactories:    make(map[string]goConnectorFactoryStep),
		isApplicationLint:     isApplicationLint,
		registeredSteps:       make([]string, 0),
		stepValueTypes:        make(map[string]types.Type),
		typeSizes:             typeSizes,
	}
	analyzer.functions = newGoFunctionWalker(analyzer)
	return analyzer
}

func indexGoModules(currentPackage *packages.Package, modules map[string]goModule, visited map[string]bool) {
	if currentPackage == nil || visited[currentPackage.PkgPath] {
		return
	}
	visited[currentPackage.PkgPath] = true
	if currentPackage.Module != nil {
		modules[currentPackage.PkgPath] = goModule{
			path: currentPackage.Module.Path, version: currentPackage.Module.Version, replaced: currentPackage.Module.Replace != nil,
		}
	}
	for _, importedPackage := range currentPackage.Imports {
		indexGoModules(importedPackage, modules, visited)
	}
}

func (analyzer *goAnalyzer) Analyze(flowType string) {
	analyzer.indexImportsAndMethods()
	flowMethods := analyzer.findFlowMethods()
	scopeResources := len(flowMethods) > 1
	if scopeResources {
		analyzer.diagnosticResourceIDs = make(map[int]string)
	}
	analyzer.analyzeResources()
	getSteps := analyzer.selectFlowMethod(flowType, flowMethods)
	if !scopeResources || getSteps == nil {
		analyzer.diagnoseExternalResourceReferences(analyzer.file, nil)
	}
	if getSteps == nil {
		return
	}
	flowName := receiverTypeName(getSteps)
	analyzer.diagnoseExternalFlowDeclarations(flowName)
	analyzer.graph.Flow = Flow{Name: analyzer.registeredFlowTypeName(getSteps, flowName, true), Span: analyzer.span(getSteps)}
	analyzer.analyzeStepRegistration(getSteps)
	analyzer.optionsEvaluator = newGoOptionsEvaluator(analyzer, analyzer.functions)
	for stepType, nodeID := range analyzer.steps {
		analyzer.analyzeStep(stepType, nodeID)
	}
	analyzer.analyzeFlowHandlers(flowName)
	if scopeResources {
		analyzer.diagnoseSelectedFlowExternalResourceReferences(flowName)
	} else {
		analyzer.analyzeVisualizationV2(flowName)
	}
	analyzer.reportStateLoadsAndApplicationLints(getSteps, flowName, scopeResources)
}

// State-load and start-input errors are always reported; application lints only with --lint app.
func (analyzer *goAnalyzer) reportStateLoadsAndApplicationLints(getSteps *ast.FuncDecl, flowName string, scopeResources bool) {
	evaluator := analyzer.optionsEvaluator
	var flowObject *types.TypeName
	if receiver := analyzer.flowReceiverType(getSteps); receiver != nil {
		flowObject = receiver.Origin().Obj()
	}
	checker := newGoStateLoadChecker(analyzer, evaluator, flowObject, analyzer.isApplicationLint)
	checker.report()
	rpcLocks := &goRPCLockRecorder{analyzer: analyzer, evaluator: evaluator, sources: checker.sources}
	rpcLocks.record()
	stepLockEdges := analyzer.stepLockEdges(rpcLocks)
	newGoExternalCallFinder(analyzer).record(stepLockEdges)
	if scopeResources {
		registered := analyzer.persistenceResources(flowName, evaluator)
		for _, edge := range stepLockEdges {
			analyzer.graph.AddEdge(edge)
		}
		analyzer.excludedResources = analyzer.graph.retainFlowResources(registered, analyzer.diagnosticResourceIDs)
		analyzer.analyzeVisualizationV2(flowName)
	} else {
		// Single-Flow graphs do not draw Step locks; the locked-method check still needs them.
		analyzer.graph.undrawnLockEdges = stepLockEdges
	}
	rpcLocks.reportUnresolved()
	newGoDeclaredLockChecker(analyzer, evaluator, checker.sources).report()
	newGoStartFlowInputChecker(analyzer).report()
	if analyzer.isApplicationLint {
		newGoApplicationLinter(analyzer, evaluator, checker.sources).report()
	}
}

// stepLockEdges returns the resource_lock edges of every Step's registration and movement locks.
func (analyzer *goAnalyzer) stepLockEdges(locks *goRPCLockRecorder) []Edge {
	var edges []Edge
	lockFields := []struct{ name, phase string }{
		{"WaitForLockAttributes", "wait_for"},
		{"ExecuteLockAttributes", "execute"},
	}
	for stepType, nodeID := range analyzer.steps {
		position := token.NoPos
		execute := analyzer.methods[stepType]["Execute"]
		if execute != nil {
			position = execute.Pos()
		}
		options := locks.evaluator.stepOptionsValue(analyzer.stepValueTypes[stepType], position)
		for _, override := range locks.sources.stepOptionOverrides[nodeID] {
			options.merge(locks.evaluator.evaluateStruct(override))
		}
		for _, field := range lockFields {
			for _, lockList := range options.fields[field.name] {
				for _, lock := range locks.evaluator.evaluateList(lockList).elements {
					if resourceID := locks.lockedResource(lock); resourceID != "" {
						edges = append(edges, Edge{Kind: "resource_lock", From: nodeID, To: resourceID, Label: "Lock", Span: analyzer.span(lock.expression), Metadata: map[string]any{"phase": field.phase}})
					}
				}
			}
		}
	}
	return edges
}

func (analyzer *goAnalyzer) persistenceResources(flowName string, evaluator *goOptionsEvaluator) map[string]bool {
	registered := make(map[string]bool)
	schemaMethod := analyzer.methods[flowName]["GetPersistenceSchema"]
	if schemaMethod == nil || schemaMethod.Body == nil {
		return registered
	}
	evaluation := evaluator.newEvaluation()
	schema := evaluation.functionResultStruct(schemaMethod, &goEvaluationScope{function: schemaMethod}, 0)
	for _, field := range []string{"Attributes", "Channels", "Streams"} {
		for _, resourceList := range schema.fields[field] {
			for _, resource := range evaluation.listValue(resourceList).elements {
				if resourceID := evaluation.resource(resource); resourceID != "" {
					registered[resourceID] = true
				}
			}
		}
	}
	return registered
}

func (analyzer *goAnalyzer) indexImportsAndMethods() {
	for _, importSpec := range analyzer.file.Imports {
		path, err := strconv.Unquote(importSpec.Path.Value)
		if err != nil || path != goSDKPackage {
			continue
		}
		alias := "dex"
		if importSpec.Name != nil {
			alias = importSpec.Name.Name
		}
		analyzer.dexAliases[alias] = true
	}
	for _, file := range analyzer.packageFiles {
		for _, declaration := range file.Decls {
			switch current := declaration.(type) {
			case *ast.FuncDecl:
				analyzer.indexMethod(file, current)
			case *ast.GenDecl:
				analyzer.indexExternalTypesAndResources(file, current)
			}
		}
	}
}

func (analyzer *goAnalyzer) indexMethod(file *ast.File, function *ast.FuncDecl) {
	if function.Recv == nil {
		return
	}
	receiver := receiverTypeName(function)
	if receiver == "" {
		return
	}
	if file == analyzer.file {
		if analyzer.methods[receiver] == nil {
			analyzer.methods[receiver] = make(map[string]*ast.FuncDecl)
		}
		analyzer.methods[receiver][function.Name.Name] = function
		return
	}
	if analyzer.externalMethods[receiver] == nil {
		analyzer.externalMethods[receiver] = make(map[string]*goExternalMethod)
	}
	analyzer.externalMethods[receiver][function.Name.Name] = &goExternalMethod{
		declaration: function,
		filename:    analyzer.nodeFilename(function),
	}
}

func (analyzer *goAnalyzer) indexExternalTypesAndResources(file *ast.File, declaration *ast.GenDecl) {
	if file == analyzer.file {
		return
	}
	for _, specification := range declaration.Specs {
		valueSpec, isValue := specification.(*ast.ValueSpec)
		if declaration.Tok == token.VAR && isValue {
			analyzer.indexExternalResources(valueSpec)
			continue
		}
		typeSpec, isType := specification.(*ast.TypeSpec)
		if declaration.Tok == token.TYPE && isType {
			analyzer.externalTypes[typeSpec.Name.Name] = analyzer.nodeFilename(typeSpec)
		}
	}
}

func (analyzer *goAnalyzer) indexExternalResources(valueSpec *ast.ValueSpec) {
	for index, name := range valueSpec.Names {
		if index >= len(valueSpec.Values) {
			continue
		}
		call, ok := valueSpec.Values[index].(*ast.CallExpr)
		if !ok {
			continue
		}
		kind := goResourceKind(analyzer.callName(call))
		if kind == "" {
			continue
		}
		object := analyzer.typeInfo.Defs[name]
		if object == nil {
			continue
		}
		analyzer.externalResources[object] = goExternalResource{
			kind:     kind,
			name:     name.Name,
			filename: analyzer.nodeFilename(valueSpec),
		}
	}
}

func (analyzer *goAnalyzer) diagnoseSelectedFlowExternalResourceReferences(flowName string) {
	visited := make(map[*ast.FuncDecl]bool)
	for _, declaration := range analyzer.file.Decls {
		method, isMethod := declaration.(*ast.FuncDecl)
		if !isMethod || method.Recv == nil {
			continue
		}
		receiver := receiverTypeName(method)
		if receiver == flowName || analyzer.steps[receiver] != "" {
			analyzer.diagnoseExternalResourceReferences(method, visited)
		}
	}
}

func (analyzer *goAnalyzer) diagnoseExternalResourceReferences(root ast.Node, visited map[*ast.FuncDecl]bool) {
	if method, isMethod := root.(*ast.FuncDecl); isMethod {
		if visited[method] {
			return
		}
		visited[method] = true
	}
	ast.Inspect(root, func(current ast.Node) bool {
		if call, isCall := current.(*ast.CallExpr); isCall && visited != nil {
			function := analyzer.functions.declarations[analyzer.functions.calledFunction(call)]
			if function != nil && analyzer.nodeFilename(function) == analyzer.sourcePath {
				analyzer.diagnoseExternalResourceReferences(function, visited)
			}
		}
		identifier, ok := current.(*ast.Ident)
		if !ok {
			return true
		}
		object := analyzer.typeInfo.Uses[identifier]
		resource, isExternal := analyzer.externalResources[object]
		if !isExternal {
			return true
		}
		key := "resource:" + resource.kind + ":" + resource.name
		kindName := strings.ToUpper(resource.kind[:1]) + resource.kind[1:]
		message := fmt.Sprintf("%s %s is declared in %s; Dex resources must be declared in %s",
			kindName, resource.name, analyzer.displayFilename(resource.filename), filepath.Base(analyzer.sourcePath))
		analyzer.addExternalDiagnostic(key, "resource_outside_flow_file", message, analyzer.span(identifier))
		return true
	})
}

func (analyzer *goAnalyzer) analyzeResources() {
	for _, declaration := range analyzer.file.Decls {
		general, ok := declaration.(*ast.GenDecl)
		if !ok || general.Tok != token.VAR {
			continue
		}
		for _, specification := range general.Specs {
			valueSpec, valueOK := specification.(*ast.ValueSpec)
			if !valueOK {
				continue
			}
			for index, name := range valueSpec.Names {
				if index >= len(valueSpec.Values) {
					continue
				}
				call, callOK := valueSpec.Values[index].(*ast.CallExpr)
				if !callOK {
					continue
				}
				kind := goResourceKind(analyzer.callName(call))
				if kind == "" {
					continue
				}
				firstDiagnostic := len(analyzer.graph.Diagnostics)
				resourceName := name.Name
				if len(call.Args) > 0 {
					if staticName, ok := analyzer.staticString(call.Args[0]); ok {
						resourceName = staticName
					} else {
						analyzer.graph.AddDiagnostic("error", "dynamic_resource_name", fmt.Sprintf("resource %s must use a static name", name.Name), analyzer.span(call.Args[0]))
					}
				}
				nodeID := "resource:" + kind + ":" + name.Name
				resource := analyzer.resourceDetails(call)
				if resource.ValueType == "unknown" {
					analyzer.graph.AddDiagnostic("warning", "unknown_resource_type", fmt.Sprintf("%s %s has no statically readable value type", kind, resourceName), analyzer.span(call))
				}
				if analyzer.diagnosticResourceIDs != nil {
					for index := firstDiagnostic; index < len(analyzer.graph.Diagnostics); index++ {
						analyzer.diagnosticResourceIDs[index] = nodeID
					}
				}
				analyzer.graph.AddNode(Node{ID: nodeID, Kind: kind, Name: resourceName, Span: analyzer.span(valueSpec), Resource: &resource})
				analyzer.resourceVars[name.Name] = nodeID
				analyzer.resourceDefinitions[nodeID] = call
				if object := analyzer.typeInfo.Defs[name]; object != nil {
					analyzer.resources[object] = nodeID
				}
			}
		}
	}
}

func (analyzer *goAnalyzer) selectFlowMethod(flowType string, methods []*ast.FuncDecl) *ast.FuncDecl {
	if flowType == "" && len(methods) == 1 {
		return methods[0]
	}
	if len(methods) == 0 && flowType == "" {
		analyzer.graph.AddDiagnostic("error", "flow_not_found", "source must define exactly one Flow with GetSteps", nil)
		return nil
	}
	var candidates []string
	var matches []*ast.FuncDecl
	for _, method := range methods {
		name := analyzer.registeredFlowTypeName(method, receiverTypeName(method), false)
		candidates = append(candidates, name)
		if name == flowType {
			matches = append(matches, method)
		}
	}
	if len(matches) == 1 {
		return matches[0]
	}
	code, message := flowSelectionDiagnostic(flowType, candidates)
	analyzer.graph.AddDiagnostic("error", code, message, nil)
	for _, method := range methods {
		name := receiverTypeName(method)
		analyzer.graph.AddNode(Node{ID: "unknown:flow:" + name, Kind: "unknown", Name: name, Span: analyzer.span(method)})
	}
	return nil
}

func (analyzer *goAnalyzer) findFlowMethods() []*ast.FuncDecl {
	methods := make([]*ast.FuncDecl, 0)
	for _, declaration := range analyzer.file.Decls {
		function, ok := declaration.(*ast.FuncDecl)
		if ok && function.Recv != nil && function.Name.Name == "GetSteps" && analyzer.isFlowGetSteps(function) {
			methods = append(methods, function)
		}
	}
	return methods
}

func (analyzer *goAnalyzer) isFlowGetSteps(method *ast.FuncDecl) bool {
	if method.Type.Results == nil || len(method.Type.Results.List) != 1 {
		return false
	}
	result := method.Type.Results.List[0].Type
	if typeAndValue, ok := analyzer.typeInfo.Types[result]; ok && typeAndValue.Type != nil {
		return strings.Contains(typeAndValue.Type.String(), goSDKPackage+".StepDef")
	}
	return strings.Contains(analyzer.expressionString(result), "StepDef")
}

func (analyzer *goAnalyzer) registeredFlowTypeName(getSteps *ast.FuncDecl, flowName string, reportProblem bool) string {
	receiver := analyzer.flowReceiverType(getSteps)
	if receiver == nil {
		return analyzer.parseOnlyTypeName(flowName, "GetFlowType", reportProblem)
	}
	flowTypeName, problem := analyzer.typeNames.resolveFlowTypeName(receiver)
	if problem != nil {
		if reportProblem {
			analyzer.graph.AddDiagnostic("error", problem.code, problem.message, analyzer.span(getSteps))
		}
		return flowName
	}
	return flowTypeName
}

func (analyzer *goAnalyzer) flowReceiverType(getSteps *ast.FuncDecl) *types.Named {
	method, isFunction := analyzer.typeInfo.Defs[getSteps.Name].(*types.Func)
	if !isFunction || method.Signature().Recv() == nil {
		return nil
	}
	return registeredNamedType(method.Signature().Recv().Type())
}

func (analyzer *goAnalyzer) analyzeStepRegistration(getSteps *ast.FuncDecl) {
	if getSteps.Body == nil {
		analyzer.graph.AddDiagnostic("error", "dynamic_step_registration", "GetSteps must have a directly visible body", analyzer.span(getSteps))
		return
	}
	registrationCount := 0
	ast.Inspect(getSteps.Body, func(current ast.Node) bool {
		call, ok := current.(*ast.CallExpr)
		if !ok {
			return true
		}
		callName := analyzer.callName(call)
		if callName != "DefineStep" && callName != "DefineStartStep" {
			return true
		}
		registrationCount++
		if len(call.Args) == 0 {
			analyzer.addDynamicTargetDiagnostic("step registration has no static target", call)
			return false
		}
		if factoryKind, factoryCall, factory := analyzer.connectorFactoryCall(call.Args[0]); factory {
			definition, ok := analyzer.parseConnectorFactoryStep(factoryKind, factoryCall)
			if !ok {
				return false
			}
			nodeID := "step:" + definition.stepType
			isStart := callName == "DefineStartStep"
			duplicateMessage := fmt.Sprintf("connector factory Step type %q is already used by another registered Step", definition.stepType)
			if analyzer.isDuplicateStepNode(definition.stepType, duplicateMessage, call) {
				return false
			}
			analyzer.steps[definition.stepType] = nodeID
			analyzer.recordRegisteredStepType(definition.stepType, nodeID, call)
			analyzer.connectorFactories[definition.stepType] = definition
			analyzer.registeredSteps = append(analyzer.registeredSteps, definition.stepType)
			analyzer.graph.AddNode(Node{
				ID: nodeID, Kind: "step", Name: definition.stepType, Start: isStart, Span: analyzer.span(call),
				Metadata: analyzer.connectorFactoryMetadata(factoryKind, definition.connector),
			})
			if isStart {
				analyzer.startStepType = definition.stepType
				analyzer.startInputType = analyzer.registeredStepInputType(call.Args[0])
				if analyzer.graph.Flow.StartStepID != "" {
					analyzer.graph.AddDiagnostic("error", "multiple_start_steps", "Flow defines more than one start Step", analyzer.span(call))
				} else {
					analyzer.graph.Flow.StartStepID = nodeID
				}
			}
			return false
		}
		stepType := analyzer.expressionTypeName(call.Args[0])
		if stepType == "" {
			analyzer.addDynamicTargetDiagnostic("registered Step type must be static", call.Args[0])
			return false
		}
		duplicateMessage := fmt.Sprintf("Step Go type %s is registered more than once", stepType)
		if analyzer.isGenericStepRegistration(call.Args[0]) {
			duplicateMessage = fmt.Sprintf("generic Step %s is registered more than once; the graph needs one registration per generic Step type", stepType)
		}
		if analyzer.isDuplicateStepNode(stepType, duplicateMessage, call.Args[0]) {
			return false
		}
		if filename := analyzer.externalTypes[stepType]; filename != "" {
			analyzer.externalSteps[stepType] = true
			message := fmt.Sprintf("Step %s is declared in %s; registered Steps must be declared in %s",
				stepType, analyzer.displayFilename(filename), filepath.Base(analyzer.sourcePath))
			analyzer.addExternalDiagnostic("step:"+stepType, "step_outside_flow_file", message, analyzer.span(call.Args[0]))
		}
		stepName := analyzer.registeredStepTypeName(call.Args[0], stepType)
		nodeID := "step:" + stepType
		isStart := callName == "DefineStartStep"
		analyzer.steps[stepType] = nodeID
		analyzer.stepValueTypes[stepType] = analyzer.typeInfo.Types[call.Args[0]].Type
		analyzer.recordRegisteredStepType(stepName, nodeID, call.Args[0])
		analyzer.registeredSteps = append(analyzer.registeredSteps, stepType)
		analyzer.graph.AddNode(Node{ID: nodeID, Kind: "step", Name: stepName, Start: isStart, Span: analyzer.span(call)})
		if isStart {
			analyzer.startStepType = stepName
			analyzer.startInputType = analyzer.registeredStepInputType(call.Args[0])
			if analyzer.graph.Flow.StartStepID != "" {
				analyzer.graph.AddDiagnostic("error", "multiple_start_steps", "Flow defines more than one start Step", analyzer.span(call))
			} else {
				analyzer.graph.Flow.StartStepID = nodeID
			}
		}
		return false
	})
	if registrationCount == 0 && !analyzer.hasStaticEmptyStepRegistration(getSteps) {
		analyzer.graph.AddDiagnostic("error", "dynamic_step_registration", "GetSteps must directly call DefineStep or DefineStartStep", analyzer.span(getSteps))
	}
}

// Step nodes are keyed by Go type or connector factory Step type, so each key needs one registration.
func (analyzer *goAnalyzer) isDuplicateStepNode(stepNodeKey string, message string, registration ast.Node) bool {
	if _, isRegistered := analyzer.steps[stepNodeKey]; !isRegistered {
		return false
	}
	analyzer.graph.AddDiagnostic("error", "duplicate_step_type", message, analyzer.span(registration))
	return true
}

func (analyzer *goAnalyzer) isGenericStepRegistration(argument ast.Expr) bool {
	named := registeredNamedType(analyzer.typeInfo.Types[argument].Type)
	return named != nil && named.TypeArgs().Len() > 0
}

func (analyzer *goAnalyzer) registeredStepTypeName(argument ast.Expr, stepType string) string {
	argumentType := analyzer.typeInfo.Types[argument].Type
	if argumentType == nil || argumentType == types.Typ[types.Invalid] {
		return analyzer.parseOnlyTypeName(stepType, "GetStepType", true)
	}
	stepTypeName, problem := analyzer.typeNames.resolveStepTypeName(argumentType)
	if problem != nil {
		analyzer.graph.AddDiagnostic("error", problem.code, problem.message, analyzer.span(argument))
		return stepType
	}
	return stepTypeName
}

// Without type information, only literal overrides declared in the Flow file are readable.
func (analyzer *goAnalyzer) parseOnlyTypeName(typeName string, methodName string, reportProblem bool) string {
	method := analyzer.methods[typeName][methodName]
	if method == nil {
		return typeName
	}
	override, isConstant := analyzer.typeNames.constantReturnValue(method, analyzer.typeInfo)
	if !isConstant {
		if reportProblem {
			analyzer.graph.AddDiagnostic(
				"error",
				"dynamic_type_name",
				fmt.Sprintf("%s of %s must return one compile-time string", methodName, typeName),
				analyzer.span(method),
			)
		}
		return typeName
	}
	if override == "" {
		return typeName
	}
	return override
}

func (analyzer *goAnalyzer) recordRegisteredStepType(registeredStepType string, nodeID string, registration ast.Node) {
	if existingNodeID, isRegistered := analyzer.registeredStepNodeIDs[registeredStepType]; isRegistered {
		analyzer.graph.AddDiagnostic(
			"error",
			"duplicate_step_type",
			fmt.Sprintf("Step type %q is registered by both %s and %s", registeredStepType,
				strings.TrimPrefix(existingNodeID, "step:"), strings.TrimPrefix(nodeID, "step:")),
			analyzer.span(registration),
		)
		return
	}
	analyzer.registeredStepNodeIDs[registeredStepType] = nodeID
}

func (analyzer *goAnalyzer) hasStaticEmptyStepRegistration(getSteps *ast.FuncDecl) bool {
	if getSteps.Body == nil || len(getSteps.Body.List) != 1 {
		return false
	}
	returnStatement, ok := getSteps.Body.List[0].(*ast.ReturnStmt)
	if !ok || len(returnStatement.Results) != 1 {
		return false
	}
	if identifier, isIdentifier := returnStatement.Results[0].(*ast.Ident); isIdentifier {
		return identifier.Name == "nil"
	}
	composite, isComposite := returnStatement.Results[0].(*ast.CompositeLit)
	return isComposite && len(composite.Elts) == 0
}

func (analyzer *goAnalyzer) analyzeStep(stepType string, nodeID string) {
	if factory, ok := analyzer.connectorFactories[stepType]; ok {
		analyzer.analyzeConnectorFactoryStep(nodeID, factory)
		return
	}
	if analyzer.externalSteps[stepType] {
		return
	}
	stepMethods := analyzer.methods[stepType]
	for _, methodName := range []string{"Execute", "WaitFor", "GetStepOptions"} {
		externalMethod := analyzer.externalMethods[stepType][methodName]
		if externalMethod == nil {
			continue
		}
		message := fmt.Sprintf("Step %s.%s is declared in %s; Step handlers must be declared in %s",
			stepType, methodName, analyzer.displayFilename(externalMethod.filename), filepath.Base(analyzer.sourcePath))
		analyzer.addExternalDiagnostic("step-method:"+stepType+":"+methodName, "step_outside_flow_file", message, nil)
	}
	if stepMethods == nil || stepMethods["Execute"] == nil {
		if analyzer.externalMethods[stepType]["Execute"] != nil {
			return
		}
		analyzer.graph.AddDiagnostic("error", "step_handler_not_in_file", fmt.Sprintf("Step %s Execute must be defined in the source file", stepType), nil)
		return
	}
	phase := "execute"
	if stepMethods["WaitFor"] != nil {
		phase = "wait_for+execute"
	}
	analyzer.graph.SetNodePhase(nodeID, phase)
	execute := stepMethods["Execute"]
	analyzer.analyzeDecisionHandler(nodeID, execute, "execute")
	analyzer.analyzeResourceAccess(nodeID, execute, "execute")
	if waitFor := stepMethods["WaitFor"]; waitFor != nil {
		analyzer.analyzeWaitFor(nodeID, stepType, waitFor)
	}
	if options := stepMethods["GetStepOptions"]; options != nil {
		analyzer.analyzeFailurePolicy(nodeID, options)
	}
}

func (analyzer *goAnalyzer) analyzeFlowHandlers(flowType string) {
	for name, method := range analyzer.methods[flowType] {
		switch name {
		case "GetSteps", "GetPersistenceSchema", "GetFlowType", "GetFlowOptions", "GetFlowConfig":
			continue
		case "HandleTimeout":
			nodeID := "timeout_handler:" + flowType
			analyzer.graph.AddNode(Node{ID: nodeID, Kind: "timeout_handler", Name: "handleTimeout", Span: analyzer.span(method)})
			analyzer.analyzeDecisionHandler(nodeID, method, "timeout")
			analyzer.analyzeResourceAccess(nodeID, method, "timeout")
		default:
			if !ast.IsExported(name) || !analyzer.isRPCMethod(method) {
				continue
			}
			nodeID := "rpc:" + name
			analyzer.graph.AddNode(Node{ID: nodeID, Kind: "rpc", Name: name, Span: analyzer.span(method)})
			analyzer.analyzeDecisionHandler(nodeID, method, "rpc")
			analyzer.analyzeResourceAccess(nodeID, method, "rpc")
		}
	}
}

func (analyzer *goAnalyzer) diagnoseExternalFlowDeclarations(flowType string) {
	if filename := analyzer.externalTypes[flowType]; filename != "" {
		message := fmt.Sprintf("Flow %s is declared in %s; the Flow type must be declared in %s",
			flowType, analyzer.displayFilename(filename), filepath.Base(analyzer.sourcePath))
		analyzer.addExternalDiagnostic("flow:"+flowType, "flow_outside_flow_file", message, nil)
	}
	for name, method := range analyzer.externalMethods[flowType] {
		if ast.IsExported(name) && analyzer.isRPCMethod(method.declaration) {
			message := fmt.Sprintf("RPC %s is declared in %s; Flow RPCs must be declared in %s",
				name, analyzer.displayFilename(method.filename), filepath.Base(analyzer.sourcePath))
			analyzer.addExternalDiagnostic("rpc:"+flowType+":"+name, "rpc_outside_flow_file", message, nil)
			continue
		}
		switch name {
		case "GetPersistenceSchema", "GetFlowOptions", "GetFlowConfig", "HandleTimeout":
			message := fmt.Sprintf("Flow method %s is declared in %s; Dex Flow methods must be declared in %s",
				name, analyzer.displayFilename(method.filename), filepath.Base(analyzer.sourcePath))
			analyzer.addExternalDiagnostic("flow-method:"+flowType+":"+name, "flow_method_outside_flow_file", message, nil)
		}
	}
}

func (analyzer *goAnalyzer) analyzeDecisionHandler(ownerID string, method *ast.FuncDecl, phase string) {
	if method.Body == nil {
		return
	}
	collector := &goDecisionCollector{
		analyzer:       analyzer,
		method:         method,
		phase:          phase,
		localMovements: analyzer.collectLocalMovements(method.Body),
	}
	if phase == "rpc" {
		analyzer.walkStatements(method.Body.List, "", collector.visitRPCResult)
	} else {
		analyzer.walkReturnStatements(method.Body.List, "", collector.visitDecisionReturn)
	}
	outcomes := collector.outcomes
	hiddenDecisions := collector.hiddenDecisions
	hasCondition := false
	for _, outcome := range outcomes {
		if outcome.condition != "" {
			hasCondition = true
			break
		}
	}
	if hasCondition && len(outcomes) > 1 {
		for index := range outcomes {
			if outcomes[index].condition == "" {
				outcomes[index].condition = "otherwise"
			}
		}
	}
	if len(outcomes) == 0 && len(hiddenDecisions) == 0 && analyzer.returnsStepDecisionCall(method) {
		hiddenDecisions = append(hiddenDecisions, goHiddenDecision{node: method, message: goHiddenDecisionMessage(phase, "")})
	}
	for _, hidden := range hiddenDecisions {
		analyzer.addHiddenDecision(ownerID, hidden)
	}
	if len(outcomes) == 0 {
		return
	}
	if len(outcomes) > 1 {
		dispatchID := "decision-dispatch:" + ownerID
		analyzer.graph.AddNode(Node{ID: dispatchID, Kind: "decision_dispatch", Name: "Decision", ParentID: ownerID, Phase: phase, Span: analyzer.span(method)})
	}
	for _, outcome := range outcomes {
		position := analyzer.fileSet.Position(method.Pos())
		if outcome.span != nil {
			position.Line = outcome.span.StartLine
			position.Column = outcome.span.StartColumn
		}
		decisionID := fmt.Sprintf("decision:%s:%d:%d", ownerID, position.Line, position.Column)
		details := DecisionDetails{Type: outcome.decisionType, CheckedChannels: outcome.checkedChannels}
		for _, transition := range outcome.transitions {
			if transition.kind != "cancel" {
				continue
			}
			targetID := analyzer.resolveTransitionTarget(transition.target, transition.isStepRefTarget, transition.span)
			details.Cancellations = append(details.Cancellations, Cancellation{StepID: targetID, Scope: cancellationScope(transition.label)})
		}
		analyzer.graph.AddNode(Node{
			ID: decisionID, Kind: "decision", Name: outcome.decisionType, ParentID: ownerID,
			Condition: outcome.condition, Phase: phase, Span: outcome.span, Decision: &details,
		})
		for _, transition := range outcome.transitions {
			if transition.kind == "terminal" {
				continue
			}
			targetID := analyzer.resolveTransitionTarget(transition.target, transition.isStepRefTarget, transition.span)
			analyzer.graph.AddEdge(Edge{
				Kind:         transition.kind,
				From:         decisionID,
				To:           targetID,
				Label:        transition.label,
				Multiplicity: transition.multiplicity,
				Span:         transition.span,
				Metadata:     transition.metadata,
			})
			if transition.lastMovementOption != nil {
				analyzer.analyzeMovementFailure(targetID, transition.lastMovementOption, method)
			}
		}
	}
}

type goHiddenDecision struct {
	node    ast.Node
	message string
}

// goDecisionCollector classifies each return of one decision handler.
type goDecisionCollector struct {
	analyzer        *goAnalyzer
	method          *ast.FuncDecl
	phase           string
	localMovements  map[string][]goTransition
	outcomes        []goDecisionOutcome
	hiddenDecisions []goHiddenDecision
}

func (collector *goDecisionCollector) visitRPCResult(expression ast.Expr, condition string) bool {
	if collector.analyzer.decisionType(expression, true) == "" {
		return false
	}
	collector.addOutcome(expression, expression, condition)
	return true
}

// Returns whether the statement ends the handler with a decision, recognized or hidden.
func (collector *goDecisionCollector) visitDecisionReturn(statement *ast.ReturnStmt, condition string) bool {
	analyzer := collector.analyzer
	if len(statement.Results) == 0 {
		if !analyzer.namedResultIsNeverAssigned(collector.method, 0) {
			collector.addHidden(statement, "")
			return true
		}
		if !analyzer.namedResultIsNeverAssigned(collector.method, 1) {
			return false
		}
		collector.hiddenDecisions = append(collector.hiddenDecisions, goHiddenDecision{
			node:    statement,
			message: goNilDecisionMessage(collector.phase),
		})
		return true
	}
	returned := statement.Results[0]
	decision := ast.Unparen(returned)
	if analyzer.decisionType(decision, false) != "" {
		collector.addOutcome(returned, decision, condition)
		return true
	}
	if len(statement.Results) > 1 && analyzer.isNilValue(decision) {
		if !analyzer.isNilError(ast.Unparen(statement.Results[1])) {
			return false
		}
		collector.hiddenDecisions = append(collector.hiddenDecisions, goHiddenDecision{
			node:    statement,
			message: goNilDecisionMessage(collector.phase),
		})
		return true
	}
	collector.addHidden(returned, analyzer.expressionString(returned))
	return true
}

func (collector *goDecisionCollector) addOutcome(returned ast.Expr, decision ast.Expr, condition string) {
	analyzer := collector.analyzer
	collector.outcomes = append(collector.outcomes, goDecisionOutcome{
		decisionType:    analyzer.decisionType(decision, collector.phase == "rpc"),
		condition:       condition,
		transitions:     analyzer.transitionsFromExpression(decision, condition, collector.phase == "rpc", collector.localMovements, collector.method),
		checkedChannels: analyzer.checkedChannels(decision),
		span:            analyzer.span(returned),
	})
}

func (collector *goDecisionCollector) addHidden(node ast.Node, returnedText string) {
	collector.hiddenDecisions = append(collector.hiddenDecisions, goHiddenDecision{
		node:    node,
		message: goHiddenDecisionMessage(collector.phase, returnedText),
	})
}

func goHiddenDecisionMessage(phase string, returnedText string) string {
	if phase != "timeout" {
		return "Execute must directly return a Dex decision such as dex.GoTo or dex.GracefulComplete"
	}
	message := "HandleTimeout must directly return a Dex decision such as dex.GoTo or dex.ForceFail"
	if returnedText != "" {
		message += fmt.Sprintf(" (%s)", returnedText)
	}
	return message
}

func goNilDecisionMessage(phase string) string {
	handler := "Execute"
	if phase == "timeout" {
		handler = "HandleTimeout"
	}
	return handler + " returns a nil Dex decision without an error; return a Dex decision such as dex.GoTo, or a non-nil error"
}

func (analyzer *goAnalyzer) addHiddenDecision(ownerID string, hidden goHiddenDecision) {
	span := analyzer.span(hidden.node)
	unknownID := fmt.Sprintf("unknown:%s:%d:%d", ownerID, span.StartLine, span.StartColumn)
	analyzer.graph.AddNode(Node{ID: unknownID, Kind: "unknown", Name: "Dynamic Dex decision", Span: span})
	analyzer.graph.AddEdge(Edge{Kind: "transition", From: ownerID, To: unknownID, Label: "dynamic", Span: span})
	analyzer.graph.AddDiagnostic("error", "hidden_dex_decision", hidden.message, span)
}

// isNilValue reports untyped nil and a conversion of nil, such as (*dex.StepDecision)(nil).
func (analyzer *goAnalyzer) isNilValue(expression ast.Expr) bool {
	if analyzer.isPredeclaredNil(expression) {
		return true
	}
	conversion, ok := expression.(*ast.CallExpr)
	if !ok || len(conversion.Args) != 1 || !analyzer.isTypeExpression(conversion.Fun) {
		return false
	}
	return analyzer.isNilValue(ast.Unparen(conversion.Args[0]))
}

// isNilError reports nil or error(nil); a typed nil pointer converted to error is non-nil.
func (analyzer *goAnalyzer) isNilError(expression ast.Expr) bool {
	if analyzer.isPredeclaredNil(expression) {
		return true
	}
	conversion, ok := expression.(*ast.CallExpr)
	if !ok || len(conversion.Args) != 1 || !analyzer.isTypeExpression(conversion.Fun) {
		return false
	}
	isInterface := false
	if function, typed := analyzer.typeInfo.Types[conversion.Fun]; typed {
		_, isInterface = function.Type.Underlying().(*types.Interface)
	} else if identifier, isIdentifier := ast.Unparen(conversion.Fun).(*ast.Ident); isIdentifier {
		isInterface = identifier.Name == "error"
	}
	return isInterface && analyzer.isNilError(ast.Unparen(conversion.Args[0]))
}

func (analyzer *goAnalyzer) isPredeclaredNil(expression ast.Expr) bool {
	if typeAndValue, ok := analyzer.typeInfo.Types[expression]; ok {
		return typeAndValue.IsNil()
	}
	identifier, ok := expression.(*ast.Ident)
	if !ok || identifier.Name != "nil" {
		return false
	}
	if object := analyzer.typeInfo.Uses[identifier]; object != nil {
		_, isNil := object.(*types.Nil)
		return isNil
	}
	// Files outside the type-checked package, such as _test.go files, have no type information.
	return !nameIsDeclaredAt(analyzer.file, identifier)
}

func (analyzer *goAnalyzer) isTypeExpression(expression ast.Expr) bool {
	if typeAndValue, ok := analyzer.typeInfo.Types[expression]; ok {
		return typeAndValue.IsType()
	}
	switch current := ast.Unparen(expression).(type) {
	case *ast.StarExpr:
		return true
	case *ast.Ident:
		return current.Name == "error"
	}
	return false
}

// nameIsDeclaredAt reports whether a declaration of identifier's name is in scope at identifier.
func nameIsDeclaredAt(file *ast.File, identifier *ast.Ident) bool {
	if file == nil {
		return false
	}
	path, _ := astutil.PathEnclosingInterval(file, identifier.Pos(), identifier.End())
	for _, node := range path {
		for _, declared := range scopeDeclarations(node, identifier.Pos()) {
			if declared.Name == identifier.Name {
				return true
			}
		}
	}
	return false
}

// scopeDeclarations returns the names that node's scope declares and that are visible at position.
func scopeDeclarations(node ast.Node, position token.Pos) []*ast.Ident {
	switch current := node.(type) {
	case *ast.File:
		names := make([]*ast.Ident, 0)
		for _, declaration := range current.Decls {
			switch topLevel := declaration.(type) {
			case *ast.FuncDecl:
				if topLevel.Recv == nil {
					names = append(names, topLevel.Name)
				}
			case *ast.GenDecl:
				names = append(names, genericDeclarationNames(topLevel)...)
			}
		}
		return names
	case *ast.FuncDecl:
		return append(fieldNames(current.Recv), append(fieldNames(current.Type.Params), fieldNames(current.Type.Results)...)...)
	case *ast.FuncLit:
		return append(fieldNames(current.Type.Params), fieldNames(current.Type.Results)...)
	case *ast.BlockStmt:
		return statementDeclarations(current.List, position)
	case *ast.CaseClause:
		return statementDeclarations(current.Body, position)
	case *ast.CommClause:
		return statementDeclarations(append([]ast.Stmt{current.Comm}, current.Body...), position)
	case *ast.IfStmt:
		return statementDeclarations([]ast.Stmt{current.Init}, position)
	case *ast.SwitchStmt:
		return statementDeclarations([]ast.Stmt{current.Init}, position)
	case *ast.TypeSwitchStmt:
		return statementDeclarations([]ast.Stmt{current.Init, current.Assign}, position)
	case *ast.ForStmt:
		return statementDeclarations([]ast.Stmt{current.Init}, position)
	case *ast.RangeStmt:
		names := make([]*ast.Ident, 0)
		if current.Tok == token.DEFINE && position >= current.Body.Pos() {
			for _, target := range []ast.Expr{current.Key, current.Value} {
				if identifier, ok := target.(*ast.Ident); ok {
					names = append(names, identifier)
				}
			}
		}
		return names
	}
	return nil
}

// statementDeclarations returns the names declared by statements that end before position.
func statementDeclarations(statements []ast.Stmt, position token.Pos) []*ast.Ident {
	names := make([]*ast.Ident, 0)
	for _, statement := range statements {
		if statement == nil || statement.End() > position {
			continue
		}
		switch current := statement.(type) {
		case *ast.AssignStmt:
			if current.Tok == token.DEFINE {
				for _, target := range current.Lhs {
					if identifier, ok := target.(*ast.Ident); ok {
						names = append(names, identifier)
					}
				}
			}
		case *ast.DeclStmt:
			if declaration, ok := current.Decl.(*ast.GenDecl); ok {
				names = append(names, genericDeclarationNames(declaration)...)
			}
		}
	}
	return names
}

func genericDeclarationNames(declaration *ast.GenDecl) []*ast.Ident {
	names := make([]*ast.Ident, 0)
	for _, specification := range declaration.Specs {
		switch current := specification.(type) {
		case *ast.ValueSpec:
			names = append(names, current.Names...)
		case *ast.TypeSpec:
			names = append(names, current.Name)
		}
	}
	return names
}

func fieldNames(fields *ast.FieldList) []*ast.Ident {
	names := make([]*ast.Ident, 0)
	if fields == nil {
		return names
	}
	for _, field := range fields.List {
		names = append(names, field.Names...)
	}
	return names
}

// namedResultIsNeverAssigned reports whether the named result at index keeps its zero value.
func (analyzer *goAnalyzer) namedResultIsNeverAssigned(method *ast.FuncDecl, index int) bool {
	results := method.Type.Results
	if results == nil {
		return false
	}
	var name *ast.Ident
	position := 0
	for _, field := range results.List {
		for _, fieldName := range field.Names {
			if position == index {
				name = fieldName
			}
			position++
		}
	}
	if name == nil {
		return false
	}
	namedResult := analyzer.typeInfo.Defs[name]
	if namedResult == nil {
		return false
	}
	assigned := false
	ast.Inspect(method.Body, func(current ast.Node) bool {
		switch node := current.(type) {
		case *ast.AssignStmt:
			for _, target := range node.Lhs {
				if identifier, ok := ast.Unparen(target).(*ast.Ident); ok && analyzer.typeInfo.Uses[identifier] == namedResult {
					assigned = true
				}
			}
		case *ast.UnaryExpr:
			if identifier, ok := ast.Unparen(node.X).(*ast.Ident); ok && node.Op == token.AND && analyzer.typeInfo.Uses[identifier] == namedResult {
				assigned = true
			}
		}
		return !assigned
	})
	return !assigned
}

// isStepDecisionType matches *dex.StepDecision or a tuple whose first item is one.
func isStepDecisionType(valueType types.Type) bool {
	if tuple, ok := valueType.(*types.Tuple); ok {
		if tuple.Len() == 0 {
			return false
		}
		valueType = tuple.At(0).Type()
	}
	if pointer, ok := valueType.(*types.Pointer); ok {
		valueType = pointer.Elem()
	}
	named, ok := valueType.(*types.Named)
	if !ok || named.Obj().Pkg() == nil {
		return false
	}
	return named.Obj().Name() == "StepDecision" && named.Obj().Pkg().Path() == goSDKPackage
}

func (analyzer *goAnalyzer) analyzeWaitFor(ownerID string, stepType string, method *ast.FuncDecl) {
	type waitReturn struct {
		call      *ast.CallExpr
		condition string
	}
	returns := make([]waitReturn, 0)
	analyzer.walkStatements(method.Body.List, "", func(expression ast.Expr, condition string) bool {
		call, ok := ast.Unparen(expression).(*ast.CallExpr)
		if !ok || goWaitType(analyzer.callName(call)) == "" {
			return false
		}
		returns = append(returns, waitReturn{call: call, condition: condition})
		return true
	})
	if len(returns) == 0 {
		if analyzer.returnsOnlyWaitFailure(method) {
			position := analyzer.fileSet.Position(method.Pos())
			waitID := fmt.Sprintf("wait:%s:%d:%d", stepType, position.Line, position.Column)
			analyzer.graph.AddNode(Node{
				ID: waitID, Kind: "wait", Name: "failure", ParentID: ownerID,
				Phase: "wait_for", Span: analyzer.span(method), Wait: &WaitDetails{Type: "failure", Conditions: []WaitCondition{}},
			})
			analyzer.analyzeResourceAccess(ownerID, method, "wait_for")
			return
		}
		unknownID := fmt.Sprintf("unknown:wait:%s:%d", stepType, analyzer.fileSet.Position(method.Pos()).Line)
		analyzer.graph.AddNode(Node{ID: unknownID, Kind: "unknown", Name: "Dynamic WaitFor", ParentID: ownerID, Span: analyzer.span(method)})
		analyzer.graph.AddDiagnostic("error", "hidden_dex_wait", fmt.Sprintf("%s hides its Dex Wait in a helper", method.Name.Name), analyzer.span(method))
		return
	}
	if len(returns) > 1 {
		analyzer.graph.AddNode(Node{ID: "wait-dispatch:" + stepType, Kind: "wait_dispatch", Name: "WaitFor", ParentID: ownerID, Phase: "wait_for", Span: analyzer.span(method)})
	}
	for _, result := range returns {
		position := analyzer.fileSet.Position(result.call.Pos())
		waitID := fmt.Sprintf("wait:%s:%d:%d", stepType, position.Line, position.Column)
		waitType := goWaitType(analyzer.callName(result.call))
		conditions := analyzer.goWaitConditions(waitID, result.call, method)
		analyzer.graph.AddNode(Node{
			ID: waitID, Kind: "wait", Name: waitType, ParentID: ownerID, Condition: result.condition,
			Phase: "wait_for", Span: analyzer.span(result.call), Wait: &WaitDetails{Type: waitType, Conditions: conditions},
		})
	}
	analyzer.analyzeResourceAccess(ownerID, method, "wait_for")
}

func (analyzer *goAnalyzer) returnsOnlyWaitFailure(method *ast.FuncDecl) bool {
	hasFailureReturn := false
	hasOtherReturn := false
	ast.Inspect(method.Body, func(current ast.Node) bool {
		if _, isFunction := current.(*ast.FuncLit); isFunction {
			return false
		}
		returnStatement, ok := current.(*ast.ReturnStmt)
		if !ok {
			return true
		}
		if len(returnStatement.Results) != 2 || !isNilIdentifier(returnStatement.Results[0]) || isNilIdentifier(returnStatement.Results[1]) {
			hasOtherReturn = true
			return false
		}
		hasFailureReturn = true
		return false
	})
	return hasFailureReturn && !hasOtherReturn
}

func isNilIdentifier(expression ast.Expr) bool {
	identifier, ok := expression.(*ast.Ident)
	return ok && identifier.Name == "nil"
}

func (analyzer *goAnalyzer) analyzeFailurePolicy(ownerID string, method *ast.FuncDecl) {
	ast.Inspect(method.Body, func(current ast.Node) bool {
		call, ok := current.(*ast.CallExpr)
		if !ok || analyzer.callName(call) != "ProceedToOnExecuteFailure" {
			return true
		}
		analyzer.addFailureTransition(ownerID, call)
		return false
	})
}

func (analyzer *goAnalyzer) analyzeMovementFailure(ownerID string, option ast.Expr, method *ast.FuncDecl) {
	scope := &goEvaluationScope{function: method}
	value := analyzer.movementOptionValue(goScopedExpression{expression: option, scope: scope})
	call, isCall := ast.Unparen(value.expression).(*ast.CallExpr)
	if !isCall || analyzer.callName(call) != "WithStepOptions" || len(call.Args) != 1 {
		return
	}
	fields := analyzer.optionsEvaluator.evaluateStruct(value.with(call.Args[0])).fields
	for _, failure := range fields["ExecuteFailure"] {
		failure = analyzer.movementOptionValue(failure)
		if route, isCall := ast.Unparen(failure.expression).(*ast.CallExpr); isCall && analyzer.callName(route) == "ProceedToOnExecuteFailure" {
			analyzer.addFailureTransition(ownerID, route)
		}
	}
}

func (analyzer *goAnalyzer) movementOptionValue(value goScopedExpression) goScopedExpression {
	for depth := 0; depth < goMaximumHelperDepth; depth++ {
		definition, found := analyzer.optionsEvaluator.definingValue(value)
		if !found {
			break
		}
		value = definition
	}
	return value
}

func (analyzer *goAnalyzer) addFailureTransition(ownerID string, call *ast.CallExpr) {
	if len(call.Args) == 0 {
		analyzer.addDynamicTargetDiagnostic("execute failure recovery target must be static", call)
		return
	}
	target := analyzer.expressionTypeName(call.Args[0])
	metadata := map[string]any{}
	if target != "" {
		metadata["skipWaitFor"] = analyzer.methods[target]["WaitFor"] == nil
	}
	targetID := analyzer.resolveTransitionTarget(target, false, analyzer.span(call.Args[0]))
	for _, edge := range analyzer.graph.Edges {
		if edge.Kind == "failure_transition" && edge.From == ownerID && edge.To == targetID {
			return
		}
	}
	analyzer.graph.AddEdge(Edge{Kind: "failure_transition", From: ownerID, To: targetID, Label: "Execute failure", Span: analyzer.span(call), Metadata: metadata})
}

func (analyzer *goAnalyzer) analyzeResourceAccess(ownerID string, method *ast.FuncDecl, phase string) {
	summary := analyzer.functions.summarizeHandler(method)
	handler := goHandlerSummary{
		ownerID: ownerID, phase: phase, method: method, summary: summary,
	}
	analyzer.handlerSummaries = append(analyzer.handlerSummaries, handler)
	analyzer.diagnoseStreamInvocation(handler)
	seen := make(map[string]bool)
	for _, isHelperAccess := range []bool{false, true} {
		for _, access := range summary.accesses {
			if (access.reach.helper != nil) == isHelperAccess {
				analyzer.addResourceAccessEdge(ownerID, phase, access, seen)
			}
		}
	}
}

func (analyzer *goAnalyzer) diagnoseStreamInvocation(handler goHandlerSummary) {
	if handler.phase != "rpc" && handler.phase != "timeout" {
		return
	}
	seen := make(map[string]bool)
	for _, accesses := range [][]goResourceAccess{handler.summary.accesses, handler.summary.streamWriterCalls} {
		for _, access := range accesses {
			resource := analyzer.node(access.resourceID)
			if resource.Kind != "stream" ||
				(access.methodName != "Write" && access.methodName != "NewBufferedTextStream") {
				continue
			}
			span := analyzer.functions.reachedSpan(access.call, access.reach)
			key := fmt.Sprintf("%s:%s:%d:%d", access.resourceID, access.methodName, span.StartLine, span.StartColumn)
			if seen[key] {
				continue
			}
			seen[key] = true
			message := fmt.Sprintf(
				"%s uses Stream %q (%s%s). Stream.Write and NewBufferedTextStream are only available in Step WaitFor and Execute. Move this Stream output to a Step; an RPC can publish a Channel message or return NextSteps to schedule it.",
				goHandlerLabel(analyzer, handler), resource.Name, access.methodName,
				analyzer.functions.reachedLocation(access.call, access.reach),
			)
			analyzer.graph.AddDiagnostic("error", "step_progress_outside_step", message, span)
		}
	}
}

// Direct accesses are added first, so an edge found both ways keeps its direct span.
func (analyzer *goAnalyzer) addResourceAccessEdge(ownerID string, phase string, access goResourceAccess, seen map[string]bool) {
	kind := goResourceEdgeKind(access.methodName, phase)
	if kind == "" || kind == "wait_condition" {
		return
	}
	key := kind + ":" + access.resourceID + ":" + access.methodName
	if seen[key] {
		return
	}
	seen[key] = true
	span := analyzer.functions.reachedSpan(access.call, access.reach)
	metadata := map[string]any{"phase": phase}
	if access.reach.helper != nil {
		metadata["via"] = "helper"
		metadata["function"] = goHelperName(access.reach.helper)
	}
	if strings.HasPrefix(access.resourceID, "resource:stream:") && access.methodName == "Write" {
		metadata["bestEffort"] = true
		metadata["repeatable"] = true
		metadata["role"] = "progress"
	}
	from := ownerID
	to := access.resourceID
	if kind == "resource_read" {
		from, to = access.resourceID, ownerID
	}
	analyzer.graph.AddEdge(Edge{Kind: kind, From: from, To: to, Label: access.methodName, Span: span, Metadata: metadata})
}

func (analyzer *goAnalyzer) decisionType(expression ast.Expr, allowRPC bool) string {
	if allowRPC {
		if typeAndValue, ok := analyzer.typeInfo.Types[expression]; ok && typeAndValue.Type != nil && strings.Contains(typeAndValue.Type.String(), goSDKPackage+".RPCResult") {
			return "rpcResult"
		}
	}
	call, ok := expression.(*ast.CallExpr)
	if !ok {
		return ""
	}
	if selector, selectorOK := unwrapCallFun(call.Fun).(*ast.SelectorExpr); selectorOK && (selector.Sel.Name == "CancelSteps" || selector.Sel.Name == "CancelSiblingSteps") {
		return analyzer.decisionType(selector.X, allowRPC)
	}
	switch analyzer.callName(call) {
	case "GoTo":
		return "goTo"
	case "GoToMany":
		return "goToMany"
	case "GracefulComplete":
		return "gracefulComplete"
	case "ForceComplete":
		return "forceComplete"
	case "ForceFail":
		return "forceFail"
	case "DeadEnd", "EndBranch":
		return "deadEnd"
	case "ForceCompleteIfChannelsEmpty":
		return "forceCompleteIfChannelsEmpty"
	case "RPCResult":
		if allowRPC {
			return "rpcResult"
		}
	}
	return ""
}

func (analyzer *goAnalyzer) checkedChannels(expression ast.Expr) []string {
	call, ok := expression.(*ast.CallExpr)
	if !ok {
		return nil
	}
	if selector, selectorOK := unwrapCallFun(call.Fun).(*ast.SelectorExpr); selectorOK && (selector.Sel.Name == "CancelSteps" || selector.Sel.Name == "CancelSiblingSteps") {
		return analyzer.checkedChannels(selector.X)
	}
	if analyzer.callName(call) != "ForceCompleteIfChannelsEmpty" || len(call.Args) < 2 {
		return nil
	}
	channels := make([]string, 0)
	ast.Inspect(call.Args[1], func(current ast.Node) bool {
		expression, ok := current.(ast.Expr)
		if !ok {
			return true
		}
		if resourceID := analyzer.resourceForExpression(expression); strings.HasPrefix(resourceID, "resource:channel:") {
			channels = appendUnique(channels, resourceID)
			return false
		}
		return true
	})
	return channels
}

func (analyzer *goAnalyzer) goWaitConditions(waitID string, waitCall *ast.CallExpr, method *ast.FuncDecl) []WaitCondition {
	collector := &goWaitConditionCollector{analyzer: analyzer, waitID: waitID, method: method, conditions: make([]WaitCondition, 0)}
	for index, argument := range waitCall.Args {
		if waitCall.Ellipsis.IsValid() && index == len(waitCall.Args)-1 {
			collector.collectSpread(waitCall, argument, index)
			continue
		}
		collector.collect(argument, index, nil, goMaximumHelperDepth, goCallReach{})
	}
	return collector.conditions
}

// The SubFlow node is display-only, so an unknowable child name falls back to its Go type.
func (analyzer *goAnalyzer) subFlowTypeName(argument ast.Expr) string {
	child := registeredNamedType(analyzer.typeInfo.Types[argument].Type)
	if child == nil || types.IsInterface(child) {
		return ""
	}
	flowTypeName, problem := analyzer.typeNames.resolveFlowTypeName(child)
	if problem != nil {
		return ""
	}
	return flowTypeName
}

func (analyzer *goAnalyzer) goChannelConditionLabel(resourceID string, method string, arguments []ast.Expr) (string, string) {
	resource := analyzer.node(resourceID)
	name := resource.Name
	isMap := resource.Resource != nil && resource.Resource.Map
	argumentStrings := make([]string, 0, len(arguments))
	for _, argument := range arguments {
		argumentStrings = append(argumentStrings, analyzer.expressionString(argument))
	}
	instance := ""
	counts := argumentStrings
	if isMap && len(argumentStrings) > 0 {
		instance = "[" + argumentStrings[0] + "]"
		counts = argumentStrings[1:]
	}
	count := func(index int, fallback string) string {
		if index < len(counts) {
			return counts[index]
		}
		return fallback
	}
	label := name + instance
	switch method {
	case "ForAllBranches":
		label += ".for all branches"
	case "ForFirstBranch":
		label += ".for first branch"
	case "ForBranches":
		label += ".for " + count(0, "N") + " branches"
	case "ForRemainingBranches":
		label += ".for remaining branches after " + count(0, "N")
	case "ForOne":
		label += ".for 1"
	case "ForN":
		label += ".for " + count(0, "N")
	case "AtLeast":
		label += ".at least " + count(0, "N")
	case "AtMost":
		label += ".at most " + count(0, "N")
	case "AtLeastAtMost":
		label += ".for " + count(0, "N") + "…" + count(1, "N")
	}
	return label, strings.Join(argumentStrings, ", ")
}

func (analyzer *goAnalyzer) node(nodeID string) Node {
	for _, node := range analyzer.graph.Nodes {
		if node.ID == nodeID {
			return node
		}
	}
	return Node{}
}

func (analyzer *goAnalyzer) transitionsFromExpression(expression ast.Expr, condition string, allowMovement bool, locals map[string][]goTransition, method *ast.FuncDecl) []goTransition {
	call, ok := ast.Unparen(expression).(*ast.CallExpr)
	if !ok {
		if allowMovement {
			result := make([]goTransition, 0)
			ast.Inspect(expression, func(current ast.Node) bool {
				if movements, isLocalNextSteps := analyzer.localNextSteps(current, locals); isLocalNextSteps {
					for _, movement := range movements {
						movement.condition = condition
						result = append(result, movement)
					}
					return false
				}
				movement, movementOK := current.(*ast.CallExpr)
				if movementOK && analyzer.callName(movement) == "MovementOf" {
					result = append(result, analyzer.movementTransition(movement, condition))
					return false
				}
				return true
			})
			return result
		}
		return nil
	}
	if selector, selectorOK := unwrapCallFun(call.Fun).(*ast.SelectorExpr); selectorOK && (selector.Sel.Name == "CancelSteps" || selector.Sel.Name == "CancelSiblingSteps") {
		receiver := selector.X
		if allowMovement && analyzer.decisionType(receiver, true) == "rpcResult" {
			receiver = analyzer.rpcResultInitializer(receiver, method)
		}
		result := analyzer.transitionsFromExpression(receiver, condition, allowMovement, locals, method)
		for _, argument := range call.Args {
			target := analyzer.expressionTypeName(argument)
			result = append(result, goTransition{kind: "cancel", target: target, label: selector.Sel.Name, condition: condition, span: analyzer.span(argument)})
		}
		return result
	}
	name := analyzer.callName(call)
	switch name {
	case "GoTo":
		if len(call.Args) == 0 {
			return []goTransition{{kind: "transition", target: "", label: "GoTo", condition: condition, span: analyzer.span(call)}}
		}
		target, isStepRefTarget := analyzer.goTransitionTarget(call.Args[0])
		return []goTransition{{kind: "transition", target: target, isStepRefTarget: isStepRefTarget, label: "GoTo", condition: condition, span: analyzer.span(call), lastMovementOption: lastGoMovementOption(call)}}
	case "GoToMany":
		result := make([]goTransition, 0)
		for _, argument := range call.Args {
			if movementCall, movementOK := argument.(*ast.CallExpr); movementOK && analyzer.callName(movementCall) == "MovementOf" {
				result = append(result, analyzer.movementTransition(movementCall, condition))
				continue
			}
			if identifier, identifierOK := argument.(*ast.Ident); identifierOK {
				for _, movement := range locals[identifier.Name] {
					movement.condition = condition
					if call.Ellipsis.IsValid() && !movement.hasKnownMultiplicity {
						movement.multiplicity = "×N"
					}
					result = append(result, movement)
				}
			}
		}
		return result
	case "ForceCompleteIfChannelsEmpty":
		result := make([]goTransition, 0)
		for _, argument := range call.Args[2:] {
			if movementCall, movementOK := argument.(*ast.CallExpr); movementOK && analyzer.callName(movementCall) == "MovementOf" {
				result = append(result, analyzer.movementTransition(movementCall, condition))
			}
		}
		if len(result) == 0 {
			result = append(result, goTransition{kind: "terminal", target: name, label: terminalLabel(name), condition: condition, span: analyzer.span(call)})
		}
		return result
	case "MovementOf":
		if allowMovement {
			return []goTransition{analyzer.movementTransition(call, condition)}
		}
	case "GracefulComplete", "ForceComplete", "ForceFail", "DeadEnd":
		return []goTransition{{kind: "terminal", target: name, label: terminalLabel(name), condition: condition, span: analyzer.span(call)}}
	case "EndBranch":
		return []goTransition{{kind: "terminal", target: "DeadEnd", label: terminalLabel("DeadEnd"), condition: condition, span: analyzer.span(call)}}
	}
	return nil
}

func (analyzer *goAnalyzer) rpcResultInitializer(expression ast.Expr, method *ast.FuncDecl) ast.Expr {
	scope := &goEvaluationScope{function: method}
	for {
		identifier, isIdentifier := ast.Unparen(expression).(*ast.Ident)
		if !isIdentifier {
			return expression
		}
		object := analyzer.typeInfo.Uses[identifier]
		if object == nil || object.Pos() <= method.Pos() || object.Pos() >= identifier.Pos() {
			return expression
		}
		assignments := analyzer.localAssignments(object, scope)
		if assignments.isEscaping || len(assignments.fields) != 0 || len(assignments.values) != 1 {
			return expression
		}
		value := assignments.values[0]
		if value.resultIndex != 0 || value.expression.Pos() >= identifier.Pos() {
			return expression
		}
		expression = value.expression
	}
}

func (analyzer *goAnalyzer) movementTransition(call *ast.CallExpr, condition string) goTransition {
	target := ""
	isStepRefTarget := false
	if len(call.Args) > 0 {
		target, isStepRefTarget = analyzer.goTransitionTarget(call.Args[0])
	}
	return goTransition{kind: "transition", target: target, isStepRefTarget: isStepRefTarget, label: "fan-out", condition: condition, span: analyzer.span(call), lastMovementOption: lastGoMovementOption(call)}
}

func lastGoMovementOption(call *ast.CallExpr) ast.Expr {
	if len(call.Args) <= 2 {
		return nil
	}
	return call.Args[len(call.Args)-1]
}

func (analyzer *goAnalyzer) goTransitionTarget(expression ast.Expr) (string, bool) {
	if target, isStepRefTarget, ok := analyzer.connectorBranchTarget(expression); ok {
		return target, isStepRefTarget
	}
	return analyzer.expressionTypeName(expression), false
}

func (analyzer *goAnalyzer) collectLocalMovements(body *ast.BlockStmt) map[string][]goTransition {
	locals := make(map[string][]goTransition)
	ast.Inspect(body, func(current ast.Node) bool {
		switch node := current.(type) {
		case *ast.AssignStmt:
			for index, left := range node.Lhs {
				identifier, ok := left.(*ast.Ident)
				if !ok || index >= len(node.Rhs) {
					continue
				}
				switch value := node.Rhs[index].(type) {
				case *ast.CompositeLit:
					for _, element := range value.Elts {
						if call, callOK := element.(*ast.CallExpr); callOK && analyzer.callName(call) == "MovementOf" {
							locals[identifier.Name] = append(locals[identifier.Name], analyzer.movementTransition(call, ""))
							continue
						}
						if builder, builderOK := element.(*ast.FuncLit); builderOK {
							locals[identifier.Name] = append(locals[identifier.Name], analyzer.joinBuilderMovements(builder, "")...)
						}
					}
				case *ast.FuncLit:
					locals[identifier.Name] = append(locals[identifier.Name], analyzer.joinBuilderMovements(value, "")...)
				case *ast.CallExpr:
					if name := analyzer.callName(value); name == "Fork" || name == "ForkWithRoundKey" {
						locals[identifier.Name] = append(locals[identifier.Name], analyzer.joinForkMovements(value, locals)...)
					}
				}
			}
		case *ast.CallExpr:
			if analyzer.callName(node) != "append" || len(node.Args) < 2 {
				return true
			}
			identifier, ok := node.Args[0].(*ast.Ident)
			if builder, builderOK := node.Args[1].(*ast.FuncLit); ok && builderOK {
				locals[identifier.Name] = append(locals[identifier.Name], analyzer.joinBuilderMovements(builder, "×N")...)
				return true
			}
			movement, movementOK := node.Args[1].(*ast.CallExpr)
			if !ok || !movementOK || analyzer.callName(movement) != "MovementOf" {
				return true
			}
			transition := analyzer.movementTransition(movement, "")
			transition.multiplicity = "×N"
			locals[identifier.Name] = append(locals[identifier.Name], transition)
		}
		return true
	})
	return locals
}

// localNextSteps resolves RPCResult{NextSteps: movements} when movements is a collected local.
func (analyzer *goAnalyzer) localNextSteps(node ast.Node, locals map[string][]goTransition) ([]goTransition, bool) {
	field, isField := node.(*ast.KeyValueExpr)
	if !isField {
		return nil, false
	}
	key, isKeyIdentifier := field.Key.(*ast.Ident)
	value, isValueIdentifier := field.Value.(*ast.Ident)
	if !isKeyIdentifier || !isValueIdentifier || key.Name != "NextSteps" {
		return nil, false
	}
	movements, found := locals[value.Name]
	return movements, found
}

// joinForkMovements returns the branch and join movements that a Join.Fork call builds.
func (analyzer *goAnalyzer) joinForkMovements(call *ast.CallExpr, locals map[string][]goTransition) []goTransition {
	movements := make([]goTransition, 0)
	for _, argument := range call.Args {
		if identifier, isIdentifier := argument.(*ast.Ident); isIdentifier {
			movements = append(movements, locals[identifier.Name]...)
			continue
		}
		movements = append(movements, analyzer.joinBuilderMovements(argument, "")...)
	}
	for index := range movements {
		movements[index].hasKnownMultiplicity = true
	}
	return movements
}

func (analyzer *goAnalyzer) joinBuilderMovements(builder ast.Node, multiplicity string) []goTransition {
	movements := make([]goTransition, 0)
	ast.Inspect(builder, func(current ast.Node) bool {
		movement, isMovement := current.(*ast.CallExpr)
		if isMovement && analyzer.callName(movement) == "MovementOf" {
			transition := analyzer.movementTransition(movement, "")
			transition.multiplicity = multiplicity
			movements = append(movements, transition)
			return false
		}
		return true
	})
	return movements
}

func (analyzer *goAnalyzer) walkStatements(statements []ast.Stmt, condition string, visit func(ast.Expr, string) bool) bool {
	return analyzer.walkReturnStatements(statements, condition, func(statement *ast.ReturnStmt, condition string) bool {
		hasOutcome := false
		for _, result := range statement.Results {
			hasOutcome = visit(result, condition) || hasOutcome
		}
		return hasOutcome
	})
}

// Function literals are separate scopes, so their returns are never visited.
// Returns whether a visited return reported an outcome.
func (analyzer *goAnalyzer) walkReturnStatements(statements []ast.Stmt, condition string, visit func(*ast.ReturnStmt, string) bool) bool {
	hasOutcome := false
	for _, statement := range statements {
		switch current := statement.(type) {
		case *ast.ReturnStmt:
			hasOutcome = visit(current, condition) || hasOutcome
		case *ast.IfStmt:
			branch := analyzer.expressionString(current.Cond)
			bodyHasOutcome := analyzer.walkReturnStatements(current.Body.List, combineCondition(condition, branch), visit)
			hasOutcome = bodyHasOutcome || hasOutcome
			if current.Else != nil {
				fallbackCondition := combineCondition(condition, negateGoCondition(branch))
				switch otherwise := current.Else.(type) {
				case *ast.BlockStmt:
					hasOutcome = analyzer.walkReturnStatements(otherwise.List, fallbackCondition, visit) || hasOutcome
				case *ast.IfStmt:
					hasOutcome = analyzer.walkReturnStatements([]ast.Stmt{otherwise}, fallbackCondition, visit) || hasOutcome
				}
			} else if bodyHasOutcome && statementsAlwaysReturn(current.Body.List) {
				condition = combineCondition(condition, negateGoCondition(branch))
			}
		case *ast.TypeSwitchStmt:
			subject := analyzer.nodeString(current.Assign)
			for _, clauseNode := range current.Body.List {
				clause, ok := clauseNode.(*ast.CaseClause)
				if !ok {
					continue
				}
				branch := "default"
				if len(clause.List) > 0 {
					typeNames := make([]string, 0, len(clause.List))
					for _, typeName := range clause.List {
						typeNames = append(typeNames, analyzer.expressionString(typeName))
					}
					branch = subject + " is " + strings.Join(typeNames, " or ")
				}
				hasOutcome = analyzer.walkReturnStatements(clause.Body, combineCondition(condition, branch), visit) || hasOutcome
			}
		case *ast.SelectStmt:
			for _, clauseNode := range current.Body.List {
				clause, ok := clauseNode.(*ast.CommClause)
				if !ok {
					continue
				}
				branch := "default"
				if clause.Comm != nil {
					branch = "select " + analyzer.nodeString(clause.Comm)
				}
				hasOutcome = analyzer.walkReturnStatements(clause.Body, combineCondition(condition, branch), visit) || hasOutcome
			}
		case *ast.SwitchStmt:
			tag := analyzer.expressionString(current.Tag)
			for _, clauseNode := range current.Body.List {
				clause, ok := clauseNode.(*ast.CaseClause)
				if !ok {
					continue
				}
				branch := "default"
				if len(clause.List) > 0 {
					values := make([]string, 0, len(clause.List))
					for _, value := range clause.List {
						values = append(values, analyzer.expressionString(value))
					}
					branch = tag + " == " + strings.Join(values, " or ")
				}
				hasOutcome = analyzer.walkReturnStatements(clause.Body, combineCondition(condition, branch), visit) || hasOutcome
			}
		case *ast.BlockStmt:
			hasOutcome = analyzer.walkReturnStatements(current.List, condition, visit) || hasOutcome
		case *ast.ForStmt:
			hasOutcome = analyzer.walkReturnStatements(current.Body.List, condition, visit) || hasOutcome
		case *ast.RangeStmt:
			hasOutcome = analyzer.walkReturnStatements(current.Body.List, condition, visit) || hasOutcome
		case *ast.LabeledStmt:
			hasOutcome = analyzer.walkReturnStatements([]ast.Stmt{current.Stmt}, condition, visit) || hasOutcome
		}
	}
	return hasOutcome
}

func statementsAlwaysReturn(statements []ast.Stmt) bool {
	if len(statements) == 0 {
		return false
	}
	switch last := statements[len(statements)-1].(type) {
	case *ast.ReturnStmt:
		return true
	case *ast.BlockStmt:
		return statementsAlwaysReturn(last.List)
	case *ast.IfStmt:
		if last.Else == nil || !statementsAlwaysReturn(last.Body.List) {
			return false
		}
		switch otherwise := last.Else.(type) {
		case *ast.BlockStmt:
			return statementsAlwaysReturn(otherwise.List)
		case *ast.IfStmt:
			return statementsAlwaysReturn([]ast.Stmt{otherwise})
		}
	}
	return false
}

// A StepRef names a registered Step type; a composite literal names a Go type.
func (analyzer *goAnalyzer) resolveTransitionTarget(target string, isStepRefTarget bool, span *Span) string {
	nodeID := analyzer.steps[target]
	if isStepRefTarget {
		nodeID = analyzer.registeredStepNodeIDs[target]
	}
	if nodeID != "" {
		return nodeID
	}
	unknownID := "unknown:step:dynamic"
	message := "Dex transition target must be a registered static Step"
	if target != "" {
		unknownID = "unknown:step:" + target
		message = fmt.Sprintf("Step %s is not registered in this Flow", target)
	}
	analyzer.graph.AddNode(Node{ID: unknownID, Kind: "unknown", Name: valueOr(target, "Dynamic Step"), Span: span})
	analyzer.graph.AddDiagnostic("error", "unknown_step_target", message, span)
	return unknownID
}

func (analyzer *goAnalyzer) resourceForExpression(expression ast.Expr) string {
	switch current := expression.(type) {
	case *ast.UnaryExpr:
		return analyzer.resourceForExpression(current.X)
	case *ast.ParenExpr:
		return analyzer.resourceForExpression(current.X)
	case *ast.Ident:
		if object := analyzer.typeInfo.Uses[current]; object != nil {
			if nodeID := analyzer.resources[object]; nodeID != "" {
				return nodeID
			}
		}
		return analyzer.resourceVars[current.Name]
	case *ast.SelectorExpr:
		return analyzer.resourceVars[current.Sel.Name]
	}
	return ""
}

func (analyzer *goAnalyzer) expressionTypeName(expression ast.Expr) string {
	switch current := expression.(type) {
	case *ast.CompositeLit:
		return baseTypeName(current.Type)
	case *ast.UnaryExpr:
		return analyzer.expressionTypeName(current.X)
	case *ast.CallExpr:
		if typeAndValue, ok := analyzer.typeInfo.Types[current]; ok {
			if name := namedTypeName(typeAndValue.Type); name != "" {
				return name
			}
		}
		if name := baseTypeName(unwrapCallFun(current.Fun)); name != "" && !analyzer.dexAliases[name] {
			return name
		}
	case *ast.Ident, *ast.SelectorExpr:
		if typeAndValue, ok := analyzer.typeInfo.Types[expression]; ok {
			if name := namedTypeName(typeAndValue.Type); name != "" {
				return name
			}
		}
		return baseTypeName(expression)
	}
	if typeAndValue, ok := analyzer.typeInfo.Types[expression]; ok {
		return namedTypeName(typeAndValue.Type)
	}
	return ""
}

func (analyzer *goAnalyzer) callName(call *ast.CallExpr) string {
	function := unwrapCallFun(ast.Unparen(call.Fun))
	switch current := function.(type) {
	case *ast.Ident:
		if object := analyzer.typeInfo.Uses[current]; object != nil && object.Pkg() != nil && object.Pkg().Path() == goSDKPackage {
			return object.Name()
		}
		if builtin, isBuiltin := analyzer.typeInfo.Uses[current].(*types.Builtin); isBuiltin {
			return builtin.Name()
		}
		return ""
	case *ast.SelectorExpr:
		if object := analyzer.typeInfo.Uses[current.Sel]; object != nil && object.Pkg() != nil && object.Pkg().Path() == goSDKPackage {
			return object.Name()
		}
		if identifier, ok := current.X.(*ast.Ident); ok && analyzer.dexAliases[identifier.Name] {
			return current.Sel.Name
		}
		return ""
	default:
		return ""
	}
}

func (analyzer *goAnalyzer) staticString(expression ast.Expr) (string, bool) {
	if basic, ok := expression.(*ast.BasicLit); ok && basic.Kind == token.STRING {
		value, err := strconv.Unquote(basic.Value)
		return value, err == nil
	}
	if typeAndValue, ok := analyzer.typeInfo.Types[expression]; ok && typeAndValue.Value != nil && typeAndValue.Value.Kind() == constant.String {
		return constant.StringVal(typeAndValue.Value), true
	}
	return "", false
}

func (analyzer *goAnalyzer) isRPCMethod(method *ast.FuncDecl) bool {
	if method.Type.Results == nil {
		return false
	}
	for _, result := range method.Type.Results.List {
		if strings.Contains(analyzer.expressionString(result.Type), "RPCResult") {
			return true
		}
	}
	return false
}

func (analyzer *goAnalyzer) bodyHasDexCall(body *ast.BlockStmt, name string) bool {
	found := false
	ast.Inspect(body, func(current ast.Node) bool {
		call, ok := current.(*ast.CallExpr)
		if ok && analyzer.callName(call) == name {
			found = true
			return false
		}
		return !found
	})
	return found
}

func (analyzer *goAnalyzer) returnsStepDecisionCall(method *ast.FuncDecl) bool {
	found := false
	ast.Inspect(method.Body, func(current ast.Node) bool {
		if _, isFunctionLiteral := current.(*ast.FuncLit); isFunctionLiteral {
			return false
		}
		returnStatement, ok := current.(*ast.ReturnStmt)
		if !ok || len(returnStatement.Results) == 0 {
			return true
		}
		call, callOK := ast.Unparen(returnStatement.Results[0]).(*ast.CallExpr)
		if !callOK {
			return true
		}
		if typeAndValue, typeOK := analyzer.typeInfo.Types[call]; typeOK && typeAndValue.Type != nil && isStepDecisionType(typeAndValue.Type) && !analyzer.isNilValue(call) {
			found = true
		}
		return !found
	})
	return found
}

func (analyzer *goAnalyzer) expressionString(expression ast.Expr) string {
	if expression == nil {
		return ""
	}
	return analyzer.nodeString(expression)
}

func (analyzer *goAnalyzer) nodeString(node ast.Node) string {
	if node == nil {
		return ""
	}
	var output bytes.Buffer
	if err := format.Node(&output, analyzer.fileSet, node); err != nil {
		return "condition"
	}
	return output.String()
}

func (analyzer *goAnalyzer) nodeFilename(node ast.Node) string {
	if node == nil {
		return ""
	}
	return filepath.Clean(analyzer.fileSet.Position(node.Pos()).Filename)
}

func (analyzer *goAnalyzer) displayFilename(filename string) string {
	if filepath.Dir(filename) == filepath.Dir(analyzer.sourcePath) {
		return filepath.Base(filename)
	}
	return filepath.ToSlash(filename)
}

func (analyzer *goAnalyzer) addExternalDiagnostic(key string, code string, message string, span *Span) {
	if analyzer.reportedExternal[key] {
		return
	}
	analyzer.reportedExternal[key] = true
	analyzer.graph.AddDiagnostic("error", code, message, span)
}

func (analyzer *goAnalyzer) span(node ast.Node) *Span {
	if node == nil {
		return nil
	}
	start := analyzer.fileSet.Position(node.Pos())
	end := analyzer.fileSet.Position(node.End())
	return &Span{StartLine: start.Line, StartColumn: start.Column, EndLine: end.Line, EndColumn: end.Column}
}

func (analyzer *goAnalyzer) addDynamicTargetDiagnostic(message string, node ast.Node) {
	span := analyzer.span(node)
	unknownID := fmt.Sprintf("unknown:step:%d", span.StartLine)
	analyzer.graph.AddNode(Node{ID: unknownID, Kind: "unknown", Name: "Dynamic Step", Span: span})
	analyzer.graph.AddDiagnostic("error", "dynamic_step_target", message, span)
}

func receiverTypeName(function *ast.FuncDecl) string {
	if function.Recv == nil || len(function.Recv.List) == 0 {
		return ""
	}
	return baseTypeName(function.Recv.List[0].Type)
}

func baseTypeName(expression ast.Expr) string {
	switch current := expression.(type) {
	case *ast.Ident:
		return current.Name
	case *ast.StarExpr:
		return baseTypeName(current.X)
	case *ast.IndexExpr:
		return baseTypeName(current.X)
	case *ast.IndexListExpr:
		return baseTypeName(current.X)
	case *ast.SelectorExpr:
		return current.Sel.Name
	}
	return ""
}

func namedTypeName(value types.Type) string {
	for {
		switch current := value.(type) {
		case *types.Pointer:
			value = current.Elem()
		case *types.Named:
			if current.Obj() != nil {
				return current.Obj().Name()
			}
			return ""
		default:
			return ""
		}
	}
}

func unwrapCallFun(expression ast.Expr) ast.Expr {
	switch current := expression.(type) {
	case *ast.IndexExpr:
		return unwrapCallFun(current.X)
	case *ast.IndexListExpr:
		return unwrapCallFun(current.X)
	default:
		return expression
	}
}

func (analyzer *goAnalyzer) resourceDetails(call *ast.CallExpr) ResourceDetails {
	details := ResourceDetails{ValueType: "unknown"}
	name := analyzer.callName(call)
	details.Map = goResourceConstructors[name].isMap
	switch function := call.Fun.(type) {
	case *ast.IndexExpr:
		details.ValueType = analyzer.expressionString(function.Index)
	case *ast.IndexListExpr:
		if len(function.Indices) > 0 {
			details.ValueType = analyzer.expressionString(function.Indices[0])
		}
	}
	if details.ValueType == "" {
		details.ValueType = "unknown"
	}
	return details
}

func goWaitType(name string) string {
	switch name {
	case "SkipWaitImmediately":
		return "skipWaitImmediately"
	case "Until":
		return "until"
	case "AllOf":
		return "allOf"
	case "AnyOf":
		return "anyOf"
	case "AnyComboOf":
		return "anyComboOf"
	default:
		return ""
	}
}

func isGoChannelCondition(name string) bool {
	switch name {
	case "ForOne", "ForN", "AtLeast", "AtMost", "AtLeastAtMost",
		"ForAllBranches", "ForFirstBranch", "ForBranches", "ForRemainingBranches":
		return true
	default:
		return false
	}
}

func humanizeGoDuration(expression string) string {
	trimmed := strings.TrimSpace(expression)
	units := []struct {
		source string
		label  string
	}{
		{source: "time.Nanosecond", label: "nanosecond"},
		{source: "time.Microsecond", label: "microsecond"},
		{source: "time.Millisecond", label: "millisecond"},
		{source: "time.Second", label: "second"},
		{source: "time.Minute", label: "minute"},
		{source: "time.Hour", label: "hour"},
	}
	for _, unit := range units {
		if trimmed == unit.source {
			return "1 " + unit.label
		}
		suffix := " * " + unit.source
		if strings.HasSuffix(trimmed, suffix) {
			count := strings.TrimSpace(strings.TrimSuffix(trimmed, suffix))
			if _, err := strconv.Atoi(count); err == nil {
				label := unit.label
				if count != "1" {
					label += "s"
				}
				return count + " " + label
			}
		}
	}
	return trimmed
}

func cancellationScope(label string) string {
	if label == "CancelSiblingSteps" {
		return "siblings"
	}
	return "all"
}

func appendUnique(values []string, value string) []string {
	for _, existing := range values {
		if existing == value {
			return values
		}
	}
	return append(values, value)
}

type goResourceConstructor struct {
	kind               string
	isMap              bool
	acceptsLockOptions bool
}

// goResourceConstructors lists every SDK function that defines a resource.
var goResourceConstructors = map[string]goResourceConstructor{
	"DefineAttribute":             {kind: "attribute", acceptsLockOptions: true},
	"DefineAttributeMap":          {kind: "attribute", isMap: true, acceptsLockOptions: true},
	"DefineChannel":               {kind: "channel"},
	"DefineChannelWithOptions":    {kind: "channel", acceptsLockOptions: true},
	"DefineChannelMap":            {kind: "channel", isMap: true},
	"DefineChannelMapWithOptions": {kind: "channel", isMap: true, acceptsLockOptions: true},
	"DefineJoin":                  {kind: "channel", isMap: true},
	"DefineStream":                {kind: "stream"},
}

func goResourceKind(name string) string {
	return goResourceConstructors[name].kind
}

func goResourceEdgeKind(method string, phase string) string {
	if phase == "wait_for" {
		switch method {
		case "ForOne", "ForN", "AtLeast", "AtMost", "AtLeastAtMost",
			"ForAllBranches", "ForFirstBranch", "ForBranches", "ForRemainingBranches":
			return "wait_condition"
		}
	}
	switch method {
	case "Get", "Size", "MapSize", "AllInstanceKeys", "GetConditionResults", "PendingMessages", "FindPendingMessage",
		"BranchResults", "RemainingBranchResults":
		return "resource_read"
	case "Set", "Delete":
		return "resource_write"
	case "Publish", "EndBranch", "ReportBranchResult":
		return "resource_publish"
	case "Write":
		return "resource_write"
	default:
		return ""
	}
}

func terminalLabel(name string) string {
	switch name {
	case "GracefulComplete":
		return "Graceful complete"
	case "ForceComplete":
		return "Force complete"
	case "ForceFail":
		return "Force fail"
	case "DeadEnd":
		return "Dead end"
	case "ForceCompleteIfChannelsEmpty":
		return "Complete if channels empty"
	default:
		return name
	}
}

func combineCondition(parent string, child string) string {
	if parent == "" {
		return child
	}
	return parent + " and " + child
}

func negateGoCondition(condition string) string {
	return "!(" + condition + ")"
}

func valueOr(value string, fallback string) string {
	if value == "" {
		return fallback
	}
	return value
}
