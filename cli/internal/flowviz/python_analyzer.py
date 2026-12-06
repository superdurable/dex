# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import ast
import copy
import json
import sys
from collections import deque

# Each of these builtins can run code or read and write attributes by computed name.
# ast.TryStar exists from Python 3.11.
TRY_STATEMENTS = (ast.Try, ast.TryStar) if hasattr(ast, "TryStar") else (ast.Try,)
FALLS_THROUGH = "fall_through"
DYNAMIC_BUILTIN_CALLS = {"getattr", "setattr", "delattr", "__import__", "import_module", "exec", "eval", "globals", "locals"}
CHANNEL_WAIT_METHODS = {"for_one", "for_n", "at_least", "at_most", "for_range"}
# A Join is a ChannelMap; these methods wait on its round instance or build its movements.
JOIN_WAIT_METHODS = {"for_all_branches", "for_first_branch", "for_branches", "for_remaining_branches"}
JOIN_FORK_METHODS = {"fork", "fork_with_round_key"}


class ResourceFactoryArgumentSubstitution(ast.NodeTransformer):
    # Replaces factory parameter names with the call's argument expressions.
    def __init__(self, arguments):
        self.arguments = arguments

    def visit_Name(self, node):
        return self.arguments.get(node.id, node)


class PythonResourceAccess:
    # One resource method call, or a Stream writer's write reference, reached directly or through a helper.
    def __init__(self, node, method_name, resource_id, helper_name, is_writer_reference):
        self.node = node
        self.method_name = method_name
        self.resource_id = resource_id
        self.helper_name = helper_name
        self.is_writer_reference = is_writer_reference


class PythonResourceScope:
    # The handler or helper whose receivers are being resolved, and its bound resources.
    def __init__(self, owner_id, function, parameter_resources, local_resources):
        self.owner_id = owner_id
        self.function = function
        self.parameter_resources = parameter_resources
        self.local_resources = local_resources


class Analyzer(ConnectorAnalyzer, StepBindingAnalyzer, V2MetadataAnalyzer, ExternalCallAnalyzer):
    def __init__(self, path, source, flow_type):
        self.path = path
        self.source = source
        self.flow_type = flow_type
        self.graph = {
            "schemaVersion": "2.0",
            "valid": True,
            "source": {"language": "python", "path": path},
            "flow": {"name": ""},
            "nodes": [],
            "edges": [],
            "diagnostics": [],
        }
        self.imports = {}
        self.module_aliases = set()
        self.classes = {}
        self.functions = {}
        self.step_classes = {}
        self.flow_classes = {}
        self.flow_class = None
        self.registered = {}
        self.step_instances = {}
        self.registered_identities = {}
        self.current_frame = EvaluationFrame()
        self.target_failures = {}
        self.parents = {}
        self.resources = {}
        self.resource_calls = {}
        self.resource_declarations = {}
        self.persistence_resource_ids = None
        self.diagnostic_resource_ids = {}
        self.join_resources = set()
        self.step_resources = {}
        self.failure_transitions = set()
        self.node_ids = set()
        self.actions = []
        self.rpc_lock_errors = []
        self.lock_handlers = []
        self.unreadable_step_options = []
        self.declared_lock_missing_severity = "warning"
        self.view_rpcs = []
        self.start_input = None
        self.initialize_connectors()
        self.initialize_external_calls()

    def analyze(self):
        if sys.version_info < (3, 11):
            self.error("python_version", "Python analysis requires Python 3.11 or newer")
            return self.graph
        try:
            self.tree = ast.parse(self.source, filename=self.path, type_comments=True)
        except SyntaxError as error:
            self.error("python_parse_failed", error.msg, self.syntax_span(error))
            return self.graph
        self.parents = {child: parent for parent in ast.walk(self.tree) for child in ast.iter_child_nodes(parent)}
        self.index_imports()
        self.index_connector_imports()
        self.index_classes()
        self.index_bindings()
        self.validate_dynamic_constructs()
        selected_flow = self.select_flow()
        if selected_flow is not None:
            self.flow_class = selected_flow[1]
        self.index_resources()
        if selected_flow is None:
            return self.graph
        flow_name, flow_class = selected_flow
        self.validate_class_customization(flow_class)
        self.graph["flow"] = {"name": self.custom_type_name(flow_class, "get_flow_type", flow_name), "span": self.span(flow_class)}
        self.index_flow_fields(flow_class)
        self.index_connector_fields(flow_class)
        self.analyze_registration(flow_class)
        for step_name, node_id in list(self.registered.items()):
            self.analyze_step(step_name, node_id)
        self.analyze_flow_handlers(flow_class)
        self.report_unreadable_step_options()
        self.record_deferred_method_external_calls()
        self.check_declared_locks()
        if len(self.flow_classes) > 1:
            self.persistence_resource_ids = self.persistence_resources(flow_class)
        return self.graph

    def persistence_resources(self, flow_class):
        method = self.method(flow_class, "get_persistence_schema")
        if method is None:
            return []
        pending = [statement.value for statement in self.function_returns(method)]
        registered = set()
        seen = set()
        while pending:
            expression, _ = self.resolved_value(pending.pop(), EvaluationFrame())
            if expression in seen:
                continue
            seen.add(expression)
            resource_id = self.resource_calls.get(expression)
            if resource_id:
                registered.add(resource_id)
            elif isinstance(expression, (ast.List, ast.Tuple)):
                pending.extend(expression.elts)
            elif isinstance(expression, ast.Starred):
                pending.append(expression.value)
            elif isinstance(expression, ast.IfExp):
                pending.extend((expression.body, expression.orelse))
            elif isinstance(expression, ast.Call):
                if isinstance(expression.func, ast.Attribute) and expression.func.attr == "of" and self.is_dex_reference(expression.func.value, "PersistenceSchema"):
                    pending.extend(expression.args)
                elif self.is_dex_reference(expression.func, "PersistenceSchema"):
                    pending.extend(expression.args)
                    pending.extend(keyword.value for keyword in expression.keywords if keyword.arg in {"attributes", "channels", "streams"})
        return sorted(registered)

    def select_flow(self):
        if not self.flow_type and len(self.flow_classes) == 1:
            return next(iter(self.flow_classes.items()))
        if not self.flow_type and not self.flow_classes:
            self.error("flow_not_found", "source must define exactly one Flow")
            return None
        candidates = []
        matches = []
        for name, node in self.flow_classes.items():
            registered_name = self.custom_type_name(node, "get_flow_type", name, report_problem=False)
            candidates.append(registered_name)
            if registered_name == self.flow_type:
                matches.append((name, node))
        if len(matches) == 1:
            return matches[0]
        available = ", ".join(candidates) or "(none)"
        requested = json.dumps(self.flow_type, ensure_ascii=False)
        if not self.flow_type:
            self.error("multiple_flows", f"source defines multiple Flows; use --flow with one of: {available}")
        elif matches:
            self.error("multiple_flows", f"multiple Flows have type {requested}; available Flow types: {available}")
        else:
            self.error("flow_not_found", f"Flow type {requested} was not found; available Flow types: {available}")
        for name, node in self.flow_classes.items():
            self.add_node({"id": f"unknown:flow:{name}", "kind": "unknown", "name": name, "span": self.span(node)})
        return None

    def index_imports(self):
        for node in self.tree.body:
            if isinstance(node, ast.ImportFrom) and node.module == "dex":
                for imported in node.names:
                    if imported.name == "*":
                        self.error("wildcard_import", "from dex import * is not supported", self.span(node))
                        continue
                    self.imports[imported.asname or imported.name] = imported.name
            elif isinstance(node, ast.Import):
                for imported in node.names:
                    if imported.name == "dex":
                        self.module_aliases.add(imported.asname or imported.name)

    def index_classes(self):
        for node in self.tree.body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                self.functions[node.name] = node
                continue
            if not isinstance(node, ast.ClassDef):
                continue
            self.classes[node.name] = node
            if any(self.is_dex_reference(base, "Step") for base in node.bases):
                self.step_classes[node.name] = node
            if any(self.is_dex_reference(base, "Flow") for base in node.bases):
                self.flow_classes[node.name] = node

    def validate_dynamic_constructs(self):
        for name, imported in self.imports.items():
            for bindings in self.scope_bindings.values():
                for binding in bindings.get(name, []):
                    statement = self.parents.get(binding)
                    if isinstance(binding, ast.alias) and isinstance(statement, ast.ImportFrom) and statement.module == "dex" and binding.name == imported:
                        continue
                    self.error("dex_alias_rebinding", f"Dex import alias {name} must not be rebound", self.span(binding))
        for alias in self.module_aliases:
            for bindings in self.scope_bindings.values():
                for binding in bindings.get(alias, []):
                    if not self.is_dex_module_import(binding, alias):
                        self.error("dex_alias_rebinding", f"Dex module alias {alias} must not be rebound", self.span(binding))
        for node in ast.walk(self.tree):
            if isinstance(node, ast.Call) and self.symbol(node.func) in DYNAMIC_BUILTIN_CALLS:
                self.error("dynamic_python", f"{self.symbol(node.func)} is not supported in Flow source", self.span(node))
                self.add_node({"id": f"unknown:python:{node.lineno}", "kind": "unknown", "name": "Dynamic Python", "span": self.span(node)})
            if self.is_dynamic_builtin_value(node):
                self.error("dynamic_python", f"{node.id} is not supported as a value in Flow source", self.span(node))
                self.add_node({"id": f"unknown:python:{node.lineno}", "kind": "unknown", "name": "Dynamic Python", "span": self.span(node)})
            if isinstance(node, ast.ClassDef) and any(keyword.arg == "metaclass" for keyword in node.keywords):
                self.error("dynamic_class", f"class {node.name} uses a metaclass", self.span(node))
            if self.is_builtins_reference(node):
                self.error("dynamic_python", "builtins is not supported in Flow source", self.span(node))
            if isinstance(node, ast.ImportFrom) and node.module != "dex" and any(imported.name == "*" for imported in node.names):
                module = "." * node.level + (node.module or "")
                self.error("wildcard_import", f"from {module} import * is not supported because it can rebind names the analyzer resolves", self.span(node))
            dex_root = self.modified_dex_name(node)
            if dex_root is not None:
                self.error("dex_alias_rebinding", f"Dex name {dex_root} must not be modified", self.span(node))

    def is_known_class_decorator(self, decorator):
        # These return the decorated class itself and leave its methods in place.
        if isinstance(decorator, ast.Call):
            return self.imported_name(decorator.func) == "dataclasses.dataclass"
        return self.imported_name(decorator) in {"typing.final", "typing_extensions.final", "dataclasses.dataclass"}

    def is_known_method_decorator(self, decorator):
        function = decorator.func if isinstance(decorator, ast.Call) else decorator
        if self.is_dex_reference(function, "rpc"):
            return True
        if isinstance(decorator, ast.Name) and decorator.id in {"staticmethod", "classmethod"}:
            return not any(decorator.id in bindings for bindings in self.scope_bindings.values())
        return not isinstance(decorator, ast.Call) and self.imported_name(decorator) in {"typing.override", "typing_extensions.override", "typing.final", "typing_extensions.final"}

    def is_unshadowed_property(self, declaration, method, decorator):
        # A built-in property answers only its own name, which must not be a field or entry method.
        if not isinstance(decorator, ast.Name) or decorator.id != "property" or len(method.decorator_list) != 1:
            return False
        if any("property" in bindings for bindings in self.scope_bindings.values()):
            return False
        name = method.name
        if name.startswith("__") or name in DEX_ENTRY_METHOD_NAMES or len(self.scope_bindings.get(declaration, {}).get(name, [])) != 1:
            return False
        return name not in self.self_attribute_stores.get(declaration, {}) and not self.is_foreign_attribute(name)

    def imported_name(self, expression):
        """Return the module-qualified name that expression reaches through an import, or None."""
        if isinstance(expression, ast.Attribute):
            module = self.imported_name(expression.value)
            return f"{module}.{expression.attr}" if module else None
        if not isinstance(expression, ast.Name):
            return None
        binding = self.static_binding(self.binding_scope(expression), expression.id)
        statement = self.parents.get(binding)
        if isinstance(binding, ast.alias) and isinstance(statement, ast.ImportFrom) and statement.level == 0:
            return f"{statement.module}.{binding.name}"
        if isinstance(binding, ast.alias) and isinstance(statement, ast.Import) and (binding.asname or "." not in binding.name):
            return binding.name
        return None

    def is_dynamic_builtin_value(self, node):
        # An alias or a callback argument calls these builtins where the call checks cannot see it.
        if not isinstance(node, ast.Name) or not isinstance(node.ctx, ast.Load) or self.symbol(node) not in DYNAMIC_BUILTIN_CALLS | {"vars"}:
            return False
        parent = self.parents.get(node)
        return not (isinstance(parent, ast.Call) and parent.func is node)

    def is_builtins_reference(self, node):
        # Builtins reach setattr, exec, and globals under names the checks above do not see.
        if isinstance(node, ast.Import):
            return any(imported.name.split(".")[0] == "builtins" for imported in node.names)
        if isinstance(node, ast.ImportFrom):
            return node.module == "builtins"
        return isinstance(node, ast.Name) and node.id == "__builtins__"

    def is_dex_module_import(self, binding, alias):
        if not isinstance(binding, ast.alias) or not isinstance(self.parents.get(binding), ast.Import):
            return False
        if binding.asname is not None:
            return binding.name == "dex" and binding.asname == alias
        return binding.name.split(".")[0] == "dex" and alias == "dex"

    def modified_dex_name(self, node):
        """Return the Dex import or module alias that node writes through, or None."""
        if isinstance(node, (ast.Attribute, ast.Subscript)) and (isinstance(node.ctx, (ast.Store, ast.Del)) or getattr(node, "attr", "") == "__dict__"):
            target = node.value
        elif isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "vars" and node.args:
            target = node.args[0]
        else:
            return None
        while isinstance(target, (ast.Attribute, ast.Subscript)):
            target = target.value
        if isinstance(target, ast.Name) and (target.id in self.imports or target.id in self.module_aliases):
            return target.id
        return None

    def validate_class_customization(self, flow_class):
        # The analyzer reads fields and methods from class bodies; these forms make another value answer the read.
        for declaration in [*self.step_classes.values(), flow_class]:
            intercepted = sorted(ATTRIBUTE_INTERCEPTION_METHODS & set(self.scope_bindings.get(declaration, {})))
            if intercepted:
                self.error("dynamic_class", f"class {declaration.name} defines {', '.join(intercepted)}, so its attribute reads are not static", self.span(declaration))
            if self.has_dynamic_attributes:
                self.error("dynamic_class", f"class {declaration.name} attributes can change through __dict__, vars, __setattr__, __delattr__, or __class__", self.span(declaration))
            if self.has_escaped_receiver(declaration):
                self.error("dynamic_class", f"class {declaration.name} passes its receiver outside a field access or a local class constructor", self.span(declaration))
            method_nodes = [statement for statement in declaration.body if isinstance(statement, (ast.FunctionDef, ast.AsyncFunctionDef))]
            decorators = [decorator for decorator in declaration.decorator_list if not self.is_known_class_decorator(decorator)]
            decorators.extend(
                decorator
                for method in method_nodes
                for decorator in method.decorator_list
                if not self.is_known_method_decorator(decorator) and not self.is_unshadowed_property(declaration, method, decorator)
            )
            if decorators:
                names = ", ".join(sorted({self.unparse(decorator) for decorator in decorators}))
                self.error("dynamic_class", f"class {declaration.name} uses decorator {names}, which can replace the class or its methods", self.span(declaration))
            methods = [method.name for method in method_nodes]
            stores = self.self_attribute_stores.get(declaration, {})
            reassigned = sorted({name for name in methods if name in stores or self.is_foreign_attribute(name)})
            if reassigned:
                self.error("dynamic_class", f"class {declaration.name} method {', '.join(reassigned)} is reassigned outside the class body", self.span(declaration))

    def index_resources(self):
        self.index_resource_statements(self.tree.body, "")
        for flow_name, flow_class in self.flow_classes.items():
            self.index_resource_statements(flow_class.body, flow_name)

    def index_resource_statements(self, statements, owner):
        for statement in statements:
            target = None
            value = None
            if isinstance(statement, ast.Assign) and len(statement.targets) == 1:
                target, value = statement.targets[0], statement.value
            elif isinstance(statement, ast.AnnAssign):
                target, value = statement.target, statement.value
            if not isinstance(target, ast.Name) or not isinstance(value, ast.Call):
                continue
            factory_call = value
            value = self.resource_factory_call(value) or value
            kind = self.resource_kind(self.symbol(value.func))
            if not kind or not self.is_dex_reference(value.func, self.symbol(value.func).rsplit(".", 1)[-1]):
                continue
            first_diagnostic = len(self.graph["diagnostics"])
            resource_name = self.resource_name(value, target.id, owner)
            key = f"{owner}.{target.id}" if owner else target.id
            node_id = f"resource:{kind}:{key}"
            self.resources[key] = node_id
            if not owner or self.flow_class is None or owner == self.flow_class.name:
                self.resources[target.id] = node_id
            self.resource_calls[factory_call] = node_id
            self.resource_calls[value] = node_id
            self.resource_declarations[node_id] = (value, statement)
            self.record_join_resource(value, node_id)
            resource = self.resource_details(value)
            if resource["valueType"] == "unknown":
                self.warning("unknown_resource_type", f"{kind} {resource_name} has no statically readable value type", self.span(value))
            self.record_resource_diagnostics(node_id, first_diagnostic)
            self.add_node({"id": node_id, "kind": kind, "name": resource_name, "span": self.span(statement), "resource": resource})

    # Returns the Dex resource call that a same-module factory function returns, with the call's arguments substituted, or None.
    def resource_factory_call(self, call):
        if not isinstance(call.func, ast.Name) or any(isinstance(argument, ast.Starred) for argument in call.args) or any(keyword.arg is None for keyword in call.keywords):
            return None
        # The call site must see the module-level function, not a local name that shadows it.
        if self.binding_scope(call.func) is not self.tree:
            return None
        function = self.static_binding(self.tree, call.func.id)
        if not isinstance(function, ast.FunctionDef) or function.decorator_list or function.args.vararg or function.args.kwarg:
            return None
        statements = [statement for statement in function.body if not (isinstance(statement, ast.Expr) and isinstance(statement.value, ast.Constant))]
        if len(statements) != 1 or not isinstance(statements[0], ast.Return) or not isinstance(statements[0].value, ast.Call):
            return None
        returned = statements[0].value
        if not self.resource_kind(self.symbol(returned.func)) or not self.is_dex_reference(returned.func, self.symbol(returned.func).rsplit(".", 1)[-1]):
            return None
        parameters = [*function.args.posonlyargs, *function.args.args]
        if len(call.args) > len(parameters):
            return None
        arguments = {}
        defaults = function.args.defaults
        for index, parameter in enumerate(parameters):
            default_index = index - (len(parameters) - len(defaults))
            if default_index >= 0:
                arguments[parameter.arg] = defaults[default_index]
        for parameter, default in zip(function.args.kwonlyargs, function.args.kw_defaults):
            if default is not None:
                arguments[parameter.arg] = default
        for parameter, argument in zip(parameters, call.args):
            arguments[parameter.arg] = argument
        names = {parameter.arg for parameter in [*parameters, *function.args.kwonlyargs]}
        for keyword in call.keywords:
            if keyword.arg not in names:
                return None
            arguments[keyword.arg] = keyword.value
        if names - arguments.keys():
            return None
        substituted = ResourceFactoryArgumentSubstitution(arguments).visit(copy.deepcopy(returned))
        ast.copy_location(substituted, call)
        ast.fix_missing_locations(substituted)
        self.parents[substituted] = self.parents.get(call)
        for parent in ast.walk(substituted):
            for child in ast.iter_child_nodes(parent):
                self.parents.setdefault(child, parent)
        return substituted

    def index_flow_fields(self, flow_class):
        local_resources = {}
        for statement in flow_class.body:
            target = None
            value = None
            if isinstance(statement, ast.Assign) and len(statement.targets) == 1:
                target, value = statement.targets[0], statement.value
            elif isinstance(statement, ast.AnnAssign):
                target, value = statement.target, statement.value
            if isinstance(target, ast.Name):
                resource_id = self.flow_resource_for(value, flow_class.name, local_resources)
                if resource_id:
                    self.resources[f"{flow_class.name}.{target.id}"] = resource_id
                    self.resources[target.id] = resource_id
                    local_resources[target.id] = resource_id
                    continue
            if not isinstance(target, ast.Name) or not isinstance(value, ast.Call):
                continue
            class_name = self.symbol(value.func)
            if class_name in self.step_classes:
                self.index_step_resource_wiring(class_name, value, flow_class.name, local_resources)

        initializer = self.method(flow_class, "__init__")
        if initializer is None:
            return
        for statement in initializer.body:
            target = None
            value = None
            if isinstance(statement, ast.Assign) and len(statement.targets) == 1:
                target, value = statement.targets[0], statement.value
            elif isinstance(statement, ast.AnnAssign):
                target, value = statement.target, statement.value
            if not isinstance(value, ast.Call):
                continue
            factory_call = value
            value = self.resource_factory_call(value) or value
            kind = self.resource_kind(self.symbol(value.func))
            if not kind or not self.is_dex_reference(value.func, self.symbol(value.func).rsplit(".", 1)[-1]):
                continue
            target_name = target.id if isinstance(target, ast.Name) else self.target_attribute(target)
            if not target_name:
                continue
            node_id = self.add_resource(kind, target_name, value, flow_class.name, statement)
            self.resource_calls[factory_call] = node_id
            local_resources[target_name] = node_id
        for node in ast.walk(initializer):
            if not isinstance(node, (ast.Assign, ast.AnnAssign)):
                continue
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            value = node.value
            if not isinstance(value, ast.Call):
                continue
            target_name = self.target_attribute(targets[0]) if targets else None
            class_name = self.symbol(value.func)
            if target_name and class_name in self.step_classes:
                self.index_step_resource_wiring(class_name, value, flow_class.name, local_resources)

    def index_step_resource_wiring(self, step_name, constructor, flow_name, local_resources):
        initializer = self.method(self.step_classes[step_name], "__init__")
        if initializer is None:
            return
        parameters = [argument.arg for argument in initializer.args.args if argument.arg != "self"]
        arguments = {}
        for index, argument in enumerate(constructor.args):
            if index < len(parameters):
                arguments[parameters[index]] = argument
        for keyword in constructor.keywords:
            if keyword.arg:
                arguments[keyword.arg] = keyword.value
        parameter_resources = {}
        for parameter, argument in arguments.items():
            resource_id = self.flow_resource_for(argument, flow_name, local_resources)
            if resource_id:
                parameter_resources[parameter] = resource_id
        for node in ast.walk(initializer):
            if not isinstance(node, (ast.Assign, ast.AnnAssign)):
                continue
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            if not targets or not isinstance(node.value, ast.Name):
                continue
            field = self.target_attribute(targets[0])
            resource_id = parameter_resources.get(node.value.id)
            if field and resource_id:
                self.step_resources.setdefault(step_name, {})[field] = resource_id

    def flow_resource_for(self, expression, flow_name, local_resources):
        if isinstance(expression, ast.Name):
            return local_resources.get(expression.id) or self.resources.get(expression.id)
        if isinstance(expression, ast.Attribute):
            return self.resources.get(f"{flow_name}.{expression.attr}") or self.resources.get(expression.attr)
        return None

    def add_resource(self, kind, target_name, call, owner, source_node):
        first_diagnostic = len(self.graph["diagnostics"])
        resource_name = self.resource_name(call, target_name, owner)
        key = f"{owner}.{target_name}" if owner else target_name
        node_id = f"resource:{kind}:{key}"
        self.resources[key] = node_id
        self.resources[target_name] = node_id
        self.resource_calls[call] = node_id
        self.resource_declarations[node_id] = (call, source_node)
        self.record_join_resource(call, node_id)
        resource = self.resource_details(call)
        if resource["valueType"] == "unknown":
            self.warning("unknown_resource_type", f"{kind} {resource_name} has no statically readable value type", self.span(call))
        self.record_resource_diagnostics(node_id, first_diagnostic)
        self.add_node({"id": node_id, "kind": kind, "name": resource_name, "span": self.span(source_node), "resource": resource})
        return node_id

    def resource_name(self, call, target_name, owner):
        expression = self.argument_value(call, "name", 0)
        if expression is None:
            return target_name
        name = self.static_python_string(expression)
        if name is None and owner and isinstance(expression, ast.Name):
            name = self.class_constant(owner, expression.id)
        if name is None:
            self.error("dynamic_resource_name", f"resource {target_name} must use a static name", self.span(expression))
            return target_name
        return name

    def record_resource_diagnostics(self, resource_id, first_diagnostic):
        if len(self.flow_classes) > 1:
            for index in range(first_diagnostic, len(self.graph["diagnostics"])):
                self.diagnostic_resource_ids[index] = resource_id

    def analyze_registration(self, flow_class):
        method = self.method(flow_class, "get_steps")
        if method is None:
            self.error("step_registration_missing", "Flow must define get_steps in the source file", self.span(flow_class))
            return
        registrations = []
        for node in ast.walk(method):
            if not isinstance(node, ast.Call) or not isinstance(node.func, ast.Attribute):
                continue
            if node.func.attr not in {"start_step", "other_steps"}:
                continue
            for index, argument in enumerate(node.args):
                is_start = node.func.attr == "start_step" and index == 0
                registrations.append((argument, is_start))
        starts = 0
        seen = set()
        for expression, is_start in registrations:
            step_name, instance = self.registration_target(expression)
            if step_name is None:
                continue
            if not step_name:
                self.report_missing_connector_manifest(expression)
                self.dynamic_target("registered Step type must be static", expression)
                continue
            if step_name in seen:
                self.error("duplicate_step_type", f"Step {step_name} is registered more than once", self.span(expression))
                continue
            seen.add(step_name)
            if step_name in self.connector_steps:
                node_id = f"step:{step_name}"
                self.registered[step_name] = node_id
                self.add_node({"id": node_id, "kind": "step", "name": step_name, "phase": "execute", "start": is_start, "span": self.span(expression)})
                if is_start:
                    starts += 1
                    self.graph["flow"]["startStepId"] = node_id
                continue
            self.step_instances[step_name] = instance
            self.registered_identities.setdefault(instance.identity, step_name)
            step_class = instance.declaration
            node_id = f"step:{step_name}"
            self.registered[step_name] = node_id
            self.add_node({
                "id": node_id,
                "kind": "step",
                "name": step_name,
                "phase": "wait_for+execute" if self.method(step_class, "wait_for") else "execute",
                "start": is_start,
                "span": self.span(expression),
            })
            if is_start:
                starts += 1
                self.graph["flow"]["startStepId"] = node_id
                self.start_input = self.start_input_fact(step_name, step_class, expression)
        if starts > 1:
            self.error("multiple_start_steps", "Flow defines more than one start Step", self.span(method))
        step_types = [node["name"] for node in self.graph["nodes"] if node["kind"] == "step"]
        for step_type in sorted({name for name in step_types if step_types.count(name) > 1}):
            self.error("duplicate_step_type", f"Step type {step_type} is registered by more than one Step", self.span(method))
        if not registrations and not self.has_static_empty_registration(method):
            self.error("dynamic_step_registration", "get_steps must directly call StepList.start_step or other_steps", self.span(method))

    def has_static_empty_registration(self, method):
        if len(method.body) != 1 or not isinstance(method.body[0], ast.Return):
            return False
        expression = method.body[0].value
        return (
            isinstance(expression, ast.Call)
            and isinstance(expression.func, ast.Attribute)
            and expression.func.attr == "empty"
            and self.is_dex_reference(expression.func.value, "StepList")
            and not expression.args
            and not expression.keywords
        )

    def analyze_step(self, step_name, node_id):
        if step_name in self.connector_steps:
            return
        instance = self.step_instances[step_name]
        step_class = instance.declaration
        self.current_frame = EvaluationFrame(instance)
        execute = self.method(step_class, "execute")
        if execute is None:
            self.error("step_handler_not_in_file", f"Step {step_name} execute must be defined in the source file", self.span(step_class))
            self.current_frame = EvaluationFrame()
            return
        self.analyze_decisions(node_id, execute, rpc=False)
        self.analyze_resources(node_id, execute, "execute")
        step_locks = self.registration_step_locks(step_class, node_id)
        self.record_lock_handler(node_id, execute, "execute", f"Step {step_name} execute", step_locks["execute_lock_attributes"])
        self.defer_method_external_calls(node_id, step_class, "execute")
        self.defer_method_external_calls(node_id, step_class, "wait_for")
        wait_for = self.method(step_class, "wait_for")
        if wait_for is not None:
            self.analyze_wait(node_id, step_name, wait_for)
            self.record_lock_handler(node_id, wait_for, "wait_for", f"Step {step_name} wait_for", step_locks["wait_for_lock_attributes"])
        options = self.method(step_class, "get_step_options")
        if options is not None:
            self.analyze_step_options(node_id, options, self.current_frame)
            for statement in self.function_returns(options):
                if statement.value is None:
                    continue
                expression, frame = self.resolved_value(statement.value, self.current_frame)
                if expression is not statement.value:
                    self.analyze_step_options(node_id, expression, frame)
                self.analyze_returned_step_locks(node_id, statement.value, expression, frame)
        self.current_frame = EvaluationFrame()

    def analyze_step_options(self, owner_id, expression, frame):
        step_frame = self.current_frame
        self.current_frame = frame
        for source in self.option_sources(expression):
            self.analyze_failure(owner_id, source)
        self.current_frame = step_frame

    # Step locks come only from a StepOptions call that get_step_options returns; any other options value is reported.
    def analyze_returned_step_locks(self, owner_id, returned, expression, frame):
        if isinstance(expression, ast.Constant) and expression.value is None:
            return
        # A builder chain, such as StepOptions(...).on_execute_failure_proceed_to(...), starts at its StepOptions call.
        while isinstance(expression, ast.Call) and isinstance(expression.func, ast.Attribute) and isinstance(expression.func.value, ast.Call):
            expression = expression.func.value
        if not isinstance(expression, ast.Call) or not self.is_dex_reference(expression.func, "StepOptions"):
            self.unreadable_step_options.append((owner_id, returned))
            return
        step_frame = self.current_frame
        self.current_frame = frame
        self.analyze_locks(owner_id, [expression], {"wait_for_lock_attributes": "wait_for", "execute_lock_attributes": "execute"})
        self.current_frame = step_frame

    def option_sources(self, expression):
        sources = []
        pending = [expression]
        seen_functions = set()
        while pending:
            source = pending.pop()
            sources.append(source)
            for call in [node for node in ast.walk(source) if isinstance(node, ast.Call)]:
                function_name = self.symbol(call.func)
                function = self.functions.get(function_name)
                if function is None or function_name in seen_functions:
                    continue
                seen_functions.add(function_name)
                pending.append(function)
        return sources

    def analyze_flow_handlers(self, flow_class):
        ignored = {"__init__", "get_steps", "get_persistence_schema", "get_flow_type", "get_flow_options", "get_flow_config"}
        for statement in flow_class.body:
            if not isinstance(statement, (ast.FunctionDef, ast.AsyncFunctionDef)) or statement.name in ignored:
                continue
            if statement.name == "handle_timeout":
                node_id = f"timeout_handler:{flow_class.name}"
                self.add_node({"id": node_id, "kind": "timeout_handler", "name": "handleTimeout", "span": self.span(statement)})
                self.analyze_decisions(node_id, statement, rpc=False)
                self.analyze_resources(node_id, statement, "timeout")
                self.record_lock_handler(node_id, statement, "timeout", "handle_timeout", None)
            elif any(self.is_dex_reference(decorator.func if isinstance(decorator, ast.Call) else decorator, "rpc") for decorator in statement.decorator_list):
                node_id = f"rpc:{statement.name}"
                protocol_name = self.rpc_protocol_name(statement)
                rpc_name = protocol_name or statement.name
                self.add_node({"id": node_id, "kind": "rpc", "name": statement.name, "span": self.span(statement)})
                if protocol_name is None:
                    self.error("dynamic_rpc_declaration", "RPC name must be a string literal or a module-level string constant", self.span(self.rpc_decorator(statement)))
                self.analyze_locks(node_id, statement.decorator_list, {"lock_attributes": "rpc"}, {"rpcName": rpc_name})
                is_view = protocol_name in {"GetDexSummary", "GetDexDisplay"}
                if is_view:
                    self.view_rpcs.append(self.view_rpc_fact(rpc_name, statement))
                self.analyze_rpc_action(node_id, rpc_name, statement, is_view)
                self.analyze_decisions(node_id, statement, rpc=True)
                self.analyze_resources(node_id, statement, "rpc")
                self.analyze_rpc_state_loads(node_id, statement.decorator_list)
                self.record_lock_handler(node_id, statement, "rpc", f"RPC {rpc_name}", self.registration_rpc_locks(statement))

    # Dex Web invokes an Action RPC, so its Action fields and lock list must be read statically.
    PYTHON_ACTION_VALUE_TYPES = {"str": "string", "int": "int64", "float": "double", "bool": "bool", "datetime": "datetime", "datetime.datetime": "datetime"}

    def rpc_decorator(self, method):
        for decorator in method.decorator_list:
            if isinstance(decorator, ast.Call) and self.is_dex_reference(decorator.func, "rpc"):
                return decorator
        return None

    def rpc_protocol_name(self, method):
        decorator = self.rpc_decorator(method)
        if decorator is None:
            return method.name
        if any(keyword.arg is None for keyword in decorator.keywords):
            return None
        for keyword in decorator.keywords:
            if keyword.arg == "name":
                if isinstance(keyword.value, ast.Constant) and keyword.value.value is None:
                    return method.name
                return self.static_python_string(keyword.value)
        return method.name

    def static_python_string(self, expression):
        if isinstance(expression, ast.Constant) and isinstance(expression.value, str):
            return expression.value
        if isinstance(expression, ast.Name):
            return self.module_constant(expression.id)
        return None

    def static_python_scalar(self, expression):
        if isinstance(expression, ast.Name):
            expression = self.module_assignment(expression.id) or expression
        if isinstance(expression, ast.UnaryOp) and isinstance(expression.op, ast.USub) and isinstance(expression.operand, ast.Constant):
            value = expression.operand.value
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                return True, -value
            return False, None
        if isinstance(expression, ast.Constant) and isinstance(expression.value, (str, bool, int, float)):
            return True, expression.value
        return False, None

    def module_assignment(self, name):
        for statement in self.tree.body:
            if isinstance(statement, ast.Assign) and len(statement.targets) == 1 and isinstance(statement.targets[0], ast.Name) and statement.targets[0].id == name:
                return statement.value
            if isinstance(statement, ast.AnnAssign) and isinstance(statement.target, ast.Name) and statement.target.id == name:
                return statement.value
        return None

    def python_action_value_type(self, annotation_text):
        text = annotation_text.replace(" ", "")
        for wrapper in ("Optional[", "typing.Optional["):
            if text.startswith(wrapper) and text.endswith("]"):
                text = text[len(wrapper):-1]
        members = [member for member in text.split("|") if member != "None"]
        if len(members) == 1:
            text = members[0]
        return self.PYTHON_ACTION_VALUE_TYPES.get(text, text)

    def rpc_directives(self, method):
        first_line = min([method.lineno, *(decorator.lineno for decorator in method.decorator_list)]) - 1
        return self.preceding_directives(first_line)

    def preceding_directives(self, first_line):
        return [line["text"] for line in self.preceding_directive_lines(first_line)]

    def analyze_rpc_action(self, node_id, rpc_name, method, is_view):
        decorator = self.rpc_decorator(method)
        keywords = {keyword.arg: keyword.value for keyword in decorator.keywords} if decorator else {}
        expression = keywords.get("action")
        has_action = expression is not None and not (isinstance(expression, ast.Constant) and expression.value is None)
        if has_action or is_view:
            self.check_action_rpc_locks(node_id, rpc_name, keywords.get("lock_attributes"))
        if not has_action:
            return
        entry = {
            "rpcNodeId": node_id, "rpcName": rpc_name, "span": self.span(expression), "error": "",
            "label": "", "requiredPermission": "", "condition": None,
            "directives": self.rpc_directives(method), "input": self.rpc_action_input(method),
        }
        try:
            self.read_action_expression(entry, expression)
        except ValueError as error:
            entry["error"] = f"RPC {rpc_name} Action {error}"
        self.actions.append(entry)

    def unreadable(self, expression, construct, instead):
        return ValueError(f"{construct} is not static ({self.unparse(expression)} at line {getattr(expression, 'lineno', 0)}); {instead}")

    def read_action_expression(self, entry, expression):
        call = expression
        if isinstance(call, ast.Name):
            call = self.module_assignment(call.id) or call
        if not isinstance(call, ast.Call) or not self.is_dex_reference(call.func, "Action"):
            raise self.unreadable(expression, "action", "pass dex.Action(...) directly or through a module-level constant")
        arguments = {keyword.arg: keyword.value for keyword in call.keywords}
        if call.args:
            arguments.setdefault("label", call.args[0])
        if len(call.args) > 1 or None in arguments:
            raise self.unreadable(call, "Action arguments", "pass the label first and the other fields by keyword")
        label = self.static_python_string(arguments.get("label"))
        if not label:
            raise self.unreadable(arguments.get("label", call), "label", "use a string literal or a module-level string constant")
        permission = self.static_python_string(arguments.get("required_permission"))
        if permission is None:
            raise self.unreadable(arguments.get("required_permission", call), "required_permission", "use a string literal or a module-level string constant")
        entry["label"], entry["requiredPermission"] = label, permission
        condition = arguments.get("condition")
        if condition is None or (isinstance(condition, ast.Constant) and condition.value is None):
            return
        entry["condition"] = self.read_action_condition(condition)

    def read_action_condition(self, expression):
        call = expression
        if isinstance(call, ast.Name):
            call = self.module_assignment(call.id) or call
        if not isinstance(call, ast.Call) or not self.is_dex_reference(call.func, "when_attribute_matches") or not call.args or call.keywords:
            raise self.unreadable(expression, "condition", "call dex.when_attribute_matches(attribute, AttributeMatch.equal_to(value), ...) directly")
        resource_id = self.resource_for(call.args[0], "")
        node = next((node for node in self.graph["nodes"] if node["id"] == resource_id), None)
        if node is None or node["kind"] != "attribute":
            raise self.unreadable(call.args[0], "condition Attribute", "reference an Attribute declared in this file")
        values = []
        for match in call.args[1:]:
            if not (isinstance(match, ast.Call) and isinstance(match.func, ast.Attribute) and match.func.attr == "equal_to" and self.is_dex_reference(match.func.value, "AttributeMatch") and len(match.args) == 1 and not match.keywords):
                raise self.unreadable(match, "condition match", "use AttributeMatch.equal_to(value); Actions support only equality")
            is_static, value = self.static_python_scalar(match.args[0])
            if not is_static:
                raise self.unreadable(match.args[0], "condition value", "use a str, bool, int, or float literal or module-level constant")
            values.append(value)
        return {"attributeKey": node["name"], "values": values, "span": self.span(call)}

    def rpc_action_input(self, method):
        parameters = [*method.args.posonlyargs, *method.args.args]
        if len(parameters) <= 2:
            return {"kind": "none", "typeName": "", "error": "", "fields": []}
        annotation = parameters[2].annotation
        type_name = self.unparse(annotation) if annotation is not None else ""
        declaration = self.classes.get(type_name)
        if declaration is None or not any(self.unparse(decorator.func if isinstance(decorator, ast.Call) else decorator) in {"dataclass", "dataclasses.dataclass"} for decorator in declaration.decorator_list):
            return {"kind": "object", "typeName": type_name, "fields": [], "error": f"input {type_name or 'without an annotation'} must be a dataclass declared in the Flow file"}
        fields = []
        for statement in declaration.body:
            if not isinstance(statement, ast.AnnAssign) or not isinstance(statement.target, ast.Name):
                continue
            if self.unparse(statement.annotation).startswith(("ClassVar", "typing.ClassVar")):
                continue
            fields.append({
                "fieldName": statement.target.id,
                "valueType": self.python_action_value_type(self.unparse(statement.annotation)),
                "required": statement.value is None or self.is_required_dataclass_field(statement.value),
            })
        return {"kind": "object", "typeName": type_name, "error": "", "fields": fields}

    def is_required_dataclass_field(self, value):
        return isinstance(value, ast.Call) and self.unparse(value.func) in {"field", "dataclasses.field"} and not any(keyword.arg in {"default", "default_factory"} for keyword in value.keywords)

    def check_action_rpc_locks(self, node_id, rpc_name, expression):
        if expression is None:
            return
        locks = expression
        if isinstance(locks, ast.Name):
            locks = self.module_assignment(locks.id) or locks
        if not isinstance(locks, (ast.List, ast.Set, ast.Tuple)):
            self.rpc_lock_errors.append({"rpcNodeId": node_id, "rpcName": rpc_name, "span": self.span(expression), "message": f"dexcli cannot resolve the lock_attributes of RPC {rpc_name} ({self.unparse(expression)} at line {expression.lineno}); Dex Web must take them to invoke it. List Attribute lock() calls in the rpc decorator."})
            return
        for lock in locks.elts:
            is_lock_call = isinstance(lock, ast.Call) and isinstance(lock.func, ast.Attribute) and lock.func.attr == "lock"
            if not is_lock_call or not self.resource_for(lock.func.value, node_id):
                self.rpc_lock_errors.append({"rpcNodeId": node_id, "rpcName": rpc_name, "span": self.span(lock), "message": f"dexcli cannot resolve the lock_attributes of RPC {rpc_name} ({self.unparse(lock)} at line {lock.lineno}); Dex Web must take them to invoke it. List Attribute lock() calls in the rpc decorator."})
                return

    def metadata_analysis_result(self):
        attribute_nodes = [node for node in self.graph["nodes"] if node["kind"] == "attribute"]
        attribute_nodes.sort(key=lambda node: (node["span"]["startLine"], node["span"]["startColumn"]))
        attributes = [self.attribute_fact(node) for node in attribute_nodes]
        return {"attributes": attributes, "actions": self.actions, "rpcLockErrors": self.rpc_lock_errors, "persistenceResourceIds": self.persistence_resource_ids, "diagnosticResourceIds": self.diagnostic_resource_ids, "viewRPCs": self.view_rpcs, "startInput": self.start_input}

    def attribute_fact(self, node):
        resource = node["resource"]
        call, declaration = self.resource_declarations[node["id"]]
        type_expression = self.argument_value(call, "value_type", 1)
        if type_expression is None and isinstance(call.func, ast.Subscript):
            type_expression = call.func.slice
        value_type, unresolved = self.attribute_value_type(type_expression)
        fact = {"resourceId": node["id"], "key": node["name"], "valueType": value_type, "valueTypeUnresolved": unresolved, "isMap": resource["map"]}
        if self.flow_class is None:
            return fact
        index = self.argument_value(call, "index", 2)
        index, _ = self.resolved_value(index, EvaluationFrame())
        if index is not None and not (isinstance(index, ast.Constant) and index.value is None):
            fact["isIndexed"] = True
            fact["indexType"] = "unknown"
            if isinstance(index, ast.Call) and self.is_dex_reference(index.func, "AttributeIndex"):
                index_type, _ = self.resolved_value(self.argument_value(index, "type", 0), EvaluationFrame())
                index_key, _ = self.resolved_value(self.argument_value(index, "index_key", 1), EvaluationFrame())
                index_name = index_type.attr if isinstance(index_type, ast.Attribute) and self.is_dex_reference(index_type.value, "IndexType") else ""
                key = index_key.value if isinstance(index_key, ast.Constant) and isinstance(index_key.value, str) else ""
                fact["indexKey"] = key or ("" if resource["map"] else node["name"])
                fact["indexType"] = index_name.lower().replace("full_text", "fulltext").replace("_", "-") or "unknown"
        fact["directives"] = [
            line for line in self.preceding_directive_lines(declaration.lineno - 1)
            if line["text"].split(maxsplit=1)[0] == "dex:indexed-attribute"
        ]
        fact["span"] = node["span"]
        return fact

    def attribute_value_type(self, expression):
        base = expression.value if isinstance(expression, ast.Subscript) else expression
        name = self.imported_name(base) or self.unparse(base)
        if name == "datetime.datetime":
            return "datetime", False
        if name in {"dict", "typing.Dict"}:
            return "object", False
        if name in {"list", "typing.List"}:
            is_string_array = isinstance(expression, ast.Subscript) and self.unparse(expression.slice) == "str"
            return "string-array" if is_string_array else "array", False
        if name == "bytes":
            return "array", False
        root = base
        while isinstance(root, ast.Attribute):
            root = root.value
        if isinstance(root, ast.Name) and isinstance(self.static_binding(self.binding_scope(root), root.id), ast.alias):
            return "json", True
        return self.PYTHON_ACTION_VALUE_TYPES.get(name, "json"), False

    def argument_value(self, call, name, position):
        if position < len(call.args):
            return call.args[position]
        return next((keyword.value for keyword in call.keywords if keyword.arg == name), None)

    def analyze_rpc_state_loads(self, owner_id, decorators):
        option_methods = {
            "load_attribute_map_instances": {"load"},
            "load_channel_map_instances": {"load_messages"},
        }
        direct_options = {"load_attribute_maps", "load_channels", "load_channel_maps"}
        for decorator in decorators:
            if not isinstance(decorator, ast.Call) or not self.is_dex_reference(decorator.func, "rpc"):
                continue
            for keyword in decorator.keywords:
                if keyword.arg in direct_options:
                    selections = keyword.value.elts if isinstance(keyword.value, (ast.List, ast.Set, ast.Tuple)) else [keyword.value]
                    for selection in selections:
                        self.add_rpc_state_read(owner_id, selection, keyword.arg)
                    continue
                methods = option_methods.get(keyword.arg)
                if methods is None:
                    continue
                selections = keyword.value.elts if isinstance(keyword.value, (ast.List, ast.Set, ast.Tuple)) else [keyword.value]
                for selection in selections:
                    if not isinstance(selection, ast.Call) or not isinstance(selection.func, ast.Attribute) or selection.func.attr not in methods:
                        continue
                    self.add_rpc_state_read(owner_id, selection.func.value, selection.func.attr)

    def add_rpc_state_read(self, owner_id, selection, label):
        resource_id = self.resource_for(selection, owner_id)
        if not resource_id:
            return
        if any(edge["kind"] == "resource_read" and edge["from"] == resource_id and edge["to"] == owner_id for edge in self.graph["edges"]):
            return
        self.add_edge(
            "resource_read",
            resource_id,
            owner_id,
            label=label,
            span=self.span(selection),
            metadata={"phase": "rpc"},
        )

    # Registration locks of a Step: get_step_options must return StepOptions(...) calls whose lock lists dexcli can read.
    def registration_step_locks(self, step_class, owner_id):
        fields = ("execute_lock_attributes", "wait_for_lock_attributes")
        locks = {field: {"locks": [], "unresolved": None} for field in fields}
        method = self.method(step_class, "get_step_options")
        if method is None:
            return locks
        returns = self.function_returns(method)
        if len(returns) > 1:
            for field in fields:
                locks[field]["hasSeveralConfigurations"] = True
        for statement in returns or [None]:
            value = statement.value if statement is not None else None
            if not isinstance(value, ast.Call) or not self.is_dex_reference(value.func, "StepOptions") or value.args:
                for field in fields:
                    locks[field]["unresolved"] = locks[field]["unresolved"] or "get_step_options"
                continue
            keywords = {keyword.arg: keyword.value for keyword in value.keywords}
            for field in fields:
                if None in keywords:
                    locks[field]["unresolved"] = locks[field]["unresolved"] or "**options"
                elif field in keywords:
                    self.merge_lock_list(locks[field], keywords[field], owner_id, scope_method=method)
        return locks

    # The outermost @rpc registers the method; an unknown decorator outside it may replace the registration.
    def registration_rpc_locks(self, method):
        locks = {"locks": [], "unresolved": None}
        for decorator in method.decorator_list:
            function = decorator.func if isinstance(decorator, ast.Call) else decorator
            if not self.is_dex_reference(function, "rpc"):
                locks["unresolved"] = locks["unresolved"] or self.unparse(decorator)
                continue
            if not isinstance(decorator, ast.Call):
                return locks
            for keyword in decorator.keywords:
                if keyword.arg is None:
                    locks["unresolved"] = locks["unresolved"] or "**options"
                elif keyword.arg == "lock_attributes":
                    self.merge_lock_list(locks, keyword.value, f"rpc:{method.name}", class_call=decorator)
            return locks
        return locks

    def merge_lock_list(self, locks, expression, owner_id, scope_method=None, class_call=None):
        is_named = isinstance(expression, ast.Name)
        if is_named:
            # A named list may be rebound or changed elsewhere; its locks count as held but cannot prove one missing.
            locks["notLiteral"] = locks.get("notLiteral") or f"the lock list {expression.id} is a variable"
            # The lock-edge path resolves names the same way, through the frame of get_step_options.
            expression, _ = self.resolved_value(expression, self.current_frame)
        if not isinstance(expression, (ast.List, ast.Tuple, ast.Set)):
            locks["unresolved"] = locks["unresolved"] or self.unparse(expression)
            return
        for listed_lock in expression.elts:
            lock, _ = self.resolved_value(listed_lock, self.current_frame)
            is_lock_named = is_named or lock is not listed_lock
            if lock is not listed_lock:
                locks["notLiteral"] = locks.get("notLiteral") or f"the lock {self.unparse(listed_lock)} is a variable"
            is_lock_call = isinstance(lock, ast.Call) and isinstance(lock.func, ast.Attribute) and lock.func.attr == "lock"
            resource_id = self.resource_for(lock.func.value, owner_id) if is_lock_call else None
            keywords = {keyword.arg: keyword.value for keyword in lock.keywords} if is_lock_call else {}
            if not resource_id or len(lock.args) + len(keywords) > 1 or (keywords and "instance" not in keywords):
                locks["unresolved"] = locks["unresolved"] or self.unparse(lock)
                continue
            proven_id = None if is_lock_named else self.registration_lock_resource(lock.func.value, owner_id, scope_method, class_call)
            if proven_id is not None:
                resource_id = proven_id
            elif not is_lock_named:
                locks["notLiteral"] = locks.get("notLiteral") or f"the lock {self.unparse(lock)} is not proven in its registration scope"
            instance = lock.args[0] if lock.args else keywords.get("instance")
            locks["locks"].append((resource_id, self.constant_instance(instance), instance is not None))

    # Resolves a registration lock in its own scope: a method body sees module names, a class body sees earlier class bindings.
    def registration_lock_resource(self, expression, owner_id, scope_method, class_call):
        if class_call is not None and isinstance(expression, ast.Name) and self.flow_class is not None:
            module_id = self.proven_resource_reference(expression, owner_id, set())
            return self.class_body_binding(self.flow_class.name, expression.id, class_call, module_id)
        local_names = self.locally_bound_names(scope_method) if scope_method is not None else set()
        return self.proven_resource_reference(expression, owner_id, local_names)

    def constant_instance(self, expression):
        if isinstance(expression, ast.Constant) and isinstance(expression.value, str):
            return expression.value
        return None

    # Records one handler's resolved resource accesses; the frame that resolves self fields is current here.
    def record_lock_handler(self, owner_id, method, phase, label, locks):
        accesses = []
        local_resources = self.local_resource_aliases(owner_id, method)
        executed = self.surely_reached_nodes(method)
        local_names = self.locally_bound_names(method)
        for call in ast.walk(method):
            if not isinstance(call, ast.Call) or not isinstance(call.func, ast.Attribute):
                continue
            resource_id = local_resources.get(call.func.value.id) if isinstance(call.func.value, ast.Name) else None
            resource_id = resource_id or self.resource_for(call.func.value, owner_id)
            if not resource_id:
                continue
            instance = None
            if resource_id in self.resource_declarations and self.resource_details(self.resource_declarations[resource_id][0])["map"]:
                instance = call.args[1] if len(call.args) > 1 else next((keyword.value for keyword in call.keywords if keyword.arg == "instance"), None)
            unproven = None
            if call not in executed:
                unproven = "the write is in a nested function or a branch that may not run"
            elif self.proven_resource_reference(call.func.value, owner_id, local_names) != resource_id:
                unproven = "the receiver is not a module or Flow class resource"
            accesses.append({
                "resourceId": resource_id,
                "method": call.func.attr,
                "instance": self.constant_instance(instance),
                "span": self.span(call),
                "unproven": unproven,
            })
        self.lock_handlers.append({
            "ownerId": owner_id, "phase": phase, "label": label, "locks": locks, "accesses": accesses,
            "mayReadAny": self.context_reaches_other_code(owner_id, method), "method": method,
        })

    # Reading an Attribute needs the context. The handler's reads are fully known only when the context appears
    # solely as the first argument of a resource method call or in an attribute lookup such as context.flow_id.
    def context_reaches_other_code(self, owner_id, method):
        # The context's position follows the method binding: first for a staticmethod, second otherwise.
        context_index = 1
        for decorator in method.decorator_list:
            function = decorator.func if isinstance(decorator, ast.Call) else decorator
            if isinstance(decorator, ast.Name) and decorator.id == "staticmethod":
                context_index = 0
            elif isinstance(decorator, ast.Name) and decorator.id == "classmethod":
                context_index = 1
            elif not self.is_dex_reference(function, "rpc"):
                return True
        positional = [*method.args.posonlyargs, *method.args.args]
        if len(positional) <= context_index or method.args.vararg is not None or method.args.kwarg is not None:
            return True
        context_name = positional[context_index].arg
        allowed = set()
        for node in ast.walk(method):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.args and self.resource_for(node.func.value, owner_id):
                allowed.add(node.args[0])
            elif isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and node.value.id == context_name:
                allowed.add(node.value)
        called_lookups = {node.func.value for node in ast.walk(method) if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)}
        for node in ast.walk(method):
            if isinstance(node, ast.Name) and node.id == context_name and (node not in allowed or node in called_lookups):
                return True
        return False

    # Nodes that run whenever the function body runs past them: no nested scopes and no constant-false branches.
    def surely_reached_nodes(self, function):
        reached = set()
        pending = list(function.body)
        while pending:
            node = pending.pop()
            reached.add(node)
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef)):
                continue
            if isinstance(node, (ast.If, ast.While)) and isinstance(node.test, ast.Constant):
                pending.append(node.test)
                pending.extend(node.body if node.test.value else node.orelse)
                continue
            # Short-circuit and conditional expressions may skip every operand after the first.
            if isinstance(node, ast.BoolOp):
                pending.append(node.values[0])
                continue
            if isinstance(node, ast.IfExp):
                pending.append(node.test)
                continue
            pending.extend(ast.iter_child_nodes(node))
        return reached

    def locally_bound_names(self, function):
        names = {argument.arg for argument in [*function.args.posonlyargs, *function.args.args, *function.args.kwonlyargs]}
        for node in ast.walk(function):
            if isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
                names.add(node.id)
            elif isinstance(node, (ast.Import, ast.ImportFrom)):
                names.update((alias.asname or alias.name).split(".", 1)[0] for alias in node.names)
        return names

    # Resolves a resource reference only through module names, Flow class attributes, and self of a Flow method or wired Step.
    def proven_resource_reference(self, expression, owner_id, local_names):
        rebound = self.rebound_references()
        if isinstance(expression, ast.Name):
            if expression.id in local_names or expression.id in rebound:
                return None
            return next((f"resource:{kind}:{expression.id}" for kind in ("attribute", "channel", "stream") if f"resource:{kind}:{expression.id}" in self.resource_declarations), None)
        if not isinstance(expression, ast.Attribute) or not isinstance(expression.value, ast.Name):
            return None
        owner = expression.value.id
        if owner in self.flow_classes and owner not in local_names:
            key = f"{owner}.{expression.attr}"
            return None if key in rebound else self.resources.get(key)
        if owner != "self":
            return None
        if owner_id.startswith("step:"):
            return self.step_resources.get(owner_id.split(":", 1)[1], {}).get(expression.attr)
        flow_class = self.flow_class
        key = f"{flow_class.name}.{expression.attr}" if flow_class is not None else ""
        if flow_class is None or key in rebound or self.assigns_self_attribute(flow_class, expression.attr):
            return None
        return self.resources.get(key)

    # In a class body, a bare name refers to the class binding executed before the call, else to the module binding.
    def class_body_binding(self, owner, name, call, module_resource_id):
        class_node = next((statement for statement in self.tree.body if isinstance(statement, ast.ClassDef) and statement.name == owner), None)
        if class_node is None:
            return None
        binding = None
        for member in class_node.body:
            if member.lineno >= call.lineno:
                break
            targets = member.targets if isinstance(member, ast.Assign) else [member.target] if isinstance(member, (ast.AnnAssign, ast.AugAssign)) else []
            if any(isinstance(target, ast.Name) and target.id == name for target in targets) or (isinstance(member, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and member.name == name):
                binding = member
        if binding is None:
            return module_resource_id
        class_resource_id = self.resources.get(f"{owner}.{name}")
        declaration = self.resource_declarations.get(class_resource_id, (None, None))[1] if class_resource_id else None
        if declaration is binding and f"{owner}.{name}" not in self.rebound_references():
            return class_resource_id
        return None

    # Module names and Flow class attributes that the module binds more than once, so they may not hold their resource.
    def rebound_references(self):
        if getattr(self, "_rebound_references", None) is not None:
            return self._rebound_references
        counts = {}
        rebound = set()

        def count(key):
            counts[key] = counts.get(key, 0) + 1
            if counts[key] > 1:
                rebound.add(key)

        def targets_of(node):
            if isinstance(node, ast.Assign):
                return node.targets
            if isinstance(node, (ast.AnnAssign, ast.AugAssign)):
                return [node.target]
            if isinstance(node, ast.Delete):
                return node.targets
            return []

        for statement in self.tree.body:
            for target in targets_of(statement):
                if isinstance(target, ast.Name):
                    count(target.id)
            if isinstance(statement, ast.ClassDef) and statement.name in self.flow_classes:
                for member in statement.body:
                    for target in targets_of(member):
                        if isinstance(target, ast.Name):
                            count(f"{statement.name}.{target.id}")
        for node in ast.walk(self.tree):
            if isinstance(node, ast.Global):
                rebound.update(node.names)
            for target in targets_of(node):
                if isinstance(target, ast.Attribute) and isinstance(target.value, ast.Name) and target.value.id in self.flow_classes:
                    rebound.add(f"{target.value.id}.{target.attr}")
        self._rebound_references = rebound
        return rebound

    def assigns_self_attribute(self, class_node, attribute):
        for node in ast.walk(class_node):
            targets = node.targets if isinstance(node, ast.Assign) else [node.target] if isinstance(node, (ast.AnnAssign, ast.AugAssign)) else []
            for target in targets:
                if isinstance(target, ast.Attribute) and target.attr == attribute and isinstance(target.value, ast.Name) and target.value.id == "self":
                    return True
        return False

    # Binds a constructor argument by keyword or by its position in the SDK signature.
    def resource_argument(self, call, keyword_name, position):
        for keyword in call.keywords:
            if keyword.arg == keyword_name:
                return keyword.value
        return call.args[position] if len(call.args) > position else None

    # Reads writes_require_lock and publishes_require_lock; returns (requirement, readable) for one resource.
    # Unpacked arguments may or may not declare a lock, so the resource is neither checked nor nudged.
    def declared_lock_requirement(self, resource_id):
        call, _ = self.resource_declarations[resource_id]
        is_map = self.resource_details(call)["map"]
        if any(keyword.arg is None for keyword in call.keywords) or any(isinstance(argument, ast.Starred) for argument in call.args):
            return None, False
        short = self.symbol(call.func).rsplit(".", 1)[-1]
        if short in {"Attribute", "AttributeMap"}:
            value = self.resource_argument(call, "writes_require_lock", 6)
        elif short in {"Channel", "ChannelMap"}:
            value = self.resource_argument(call, "publishes_require_lock", 2)
        else:
            return None, True
        if value is None or (isinstance(value, ast.Constant) and value.value in (None, False)):
            return None, True
        if short.startswith("Attribute") and isinstance(value, ast.Constant) and value.value is True:
            return {"lock": resource_id, "sameInstance": is_map}, True
        lock_id = self.proven_resource_reference(value, "", set())
        owner = resource_id.split(":", 2)[-1].rpartition(".")[0]
        if isinstance(value, ast.Name) and owner:
            lock_id = self.class_body_binding(owner, value.id, call, lock_id)
        lock_call = self.resource_declarations.get(lock_id, (None, None))[0] if lock_id else None
        if not lock_id or not lock_id.startswith("resource:attribute:") or lock_call is None or self.resource_details(lock_call)["map"]:
            return {"unresolved": self.unparse(value)}, False
        return {"lock": lock_id, "sameInstance": False}, True

    def check_declared_locks(self):
        requirements = {}
        readable = {}
        for resource_id in self.resource_declarations:
            requirement, readable[resource_id] = self.declared_lock_requirement(resource_id)
            if requirement is not None:
                requirements[resource_id] = requirement
        # The nudge is left out only when every writer is fully analyzable and either all writers hold one exact
        # common lock with no read in a Step's other phase, or no writer reads the Attribute. Anything else warns.
        handler_reads = []
        handler_writes = []
        phase_facts = {}
        has_step_option_overrides = self.has_step_option_overrides()
        for handler in self.lock_handlers:
            reads = set()
            writes = set()
            for access in handler["accesses"]:
                resource_id = access["resourceId"]
                edge_kind = self.resource_edge_kind(access["method"], handler["phase"])
                is_attribute = resource_id.startswith("resource:attribute:")
                if is_attribute and edge_kind == "resource_read":
                    reads.add(resource_id)
                if is_attribute and edge_kind == "resource_write":
                    writes.add(resource_id)
                is_guarded = (is_attribute and access["method"] in {"set", "delete"}) or (resource_id.startswith("resource:channel:") and access["method"] == "publish")
                if is_guarded and resource_id in requirements and handler["phase"] != "timeout":
                    self.check_declared_lock(handler, access, requirements[resource_id])
            held = self.exact_held_locks(handler, has_step_option_overrides)
            facts = {"reads": reads, "mayReadAny": handler.get("mayReadAny", False), "held": held}
            facts["isFullyAnalyzed"] = held is not None and not facts["mayReadAny"]
            handler_reads.append(facts)
            handler_writes.append(writes)
            if handler["phase"] in {"execute", "wait_for"}:
                phase_facts.setdefault(handler["ownerId"], {})[handler["phase"]] = facts

        def reads_attribute(facts, resource_id):
            return facts is not None and (facts["mayReadAny"] or resource_id in facts["reads"])

        other_phase = {"execute": "wait_for", "wait_for": "execute"}
        writers = {}
        rpc_writers = set()
        read_writers = set()
        rpc_read_writers = {}
        rpc_read_facts = {}
        common_locks = {}
        blocked_exemptions = set()
        cross_phase_reads = set()
        for handler, facts, writes in zip(self.lock_handlers, handler_reads, handler_writes):
            sibling = phase_facts.get(handler["ownerId"], {}).get(other_phase.get(handler["phase"], ""))
            # Only writes that can overlap count: an RPC can run beside any handler, while Steps alone may run in sequence.
            is_rpc = handler["phase"] == "rpc"
            for resource_id in writes:
                writers.setdefault(resource_id, set()).add(handler["label"])
                reads_here = reads_attribute(facts, resource_id)
                # A read in the other phase of the same Step runs under a separate lock hold, so no lock protects it.
                reads_in_other_phase = reads_attribute(sibling, resource_id)
                if reads_here or reads_in_other_phase:
                    read_writers.add(resource_id)
                if is_rpc:
                    rpc_writers.add(resource_id)
                    if reads_here:
                        rpc_read_writers.setdefault(resource_id, set()).add(handler["label"])
                        rpc_read_facts.setdefault(resource_id, []).append(facts)
                if sibling is not None and resource_id in sibling["reads"]:
                    cross_phase_reads.add(resource_id)
                if not facts["isFullyAnalyzed"] or reads_in_other_phase or (sibling is not None and not sibling["isFullyAnalyzed"]):
                    blocked_exemptions.add(resource_id)
                    continue
                common_locks[resource_id] = common_locks[resource_id] & facts["held"] if resource_id in common_locks else set(facts["held"])

        # States why the nudge fires; it claims a missing lock only when every writer was fully analyzed.
        def cause(resource_id, proven_cause):
            if resource_id in cross_phase_reads:
                return ", and a Step reads it in its other phase, which holds its locks separately"
            if resource_id in blocked_exemptions:
                return ", and dexcli cannot prove that the writes are blind or share one exact registration lock"
            return proven_cause

        for resource_id in sorted(writers):
            if resource_id in requirements or not readable.get(resource_id, False):
                continue
            if resource_id not in blocked_exemptions and common_locks.get(resource_id):
                continue
            if len(writers[resource_id]) >= 2 and resource_id in rpc_writers and (resource_id in read_writers or resource_id in blocked_exemptions):
                reason = "is written by " + ", ".join(sorted(writers[resource_id])) + cause(resource_id, ", at least one of them reads it, and no exact registration lock is held by every writer")
            elif resource_id in rpc_read_writers:
                labels = ", ".join(sorted(rpc_read_writers[resource_id]))
                # A read seen in the code is named; a read only possible through the context is not.
                if any(resource_id in facts["reads"] for facts in rpc_read_facts[resource_id]):
                    reason = "is both read and written by " + labels + cause(resource_id, " without an exact registration lock")
                else:
                    reason = "is written by " + labels + ", and dexcli cannot prove that the write is blind or protected by an exact registration lock"
            else:
                continue
            call, _ = self.resource_declarations[resource_id]
            name = self.node_name(resource_id)
            self.warning("lock_requirement_not_declared", f"attribute {name} {reason}; its definition declares no lock requirement. If these writes can run concurrently, declare writes_require_lock and register that lock", self.span(call))

    # Lock identities that a handler surely holds, for the nudge only: a singleton's ID, or a map ID with a constant key.
    # Returns None unless the registration is direct, literal, single, and, for a Step, never overridden.
    def exact_held_locks(self, handler, has_step_option_overrides):
        locks = handler["locks"]
        if locks is None or locks["unresolved"] is not None or locks.get("notLiteral") or locks.get("hasSeveralConfigurations"):
            return None
        if handler["phase"] in {"execute", "wait_for"} and has_step_option_overrides:
            return None
        held = set()
        for resource_id, instance, has_instance in locks["locks"]:
            if not has_instance:
                held.add(resource_id)
            elif instance is not None:
                held.add(f"{resource_id}\x00{instance}")
        return held

    # Fails closed: Step registration locks prove something only when every movement in the file has the one
    # allowed form, StepMovement.of(target, input) with no options, no failure route is configured, and no
    # StepOptions is built outside get_step_options.
    def has_step_option_overrides(self):
        registration_nodes = set()
        for node in ast.walk(self.tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == "get_step_options":
                registration_nodes.update(ast.walk(node))
        annotation_nodes = set()
        for node in ast.walk(self.tree):
            annotations = []
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                annotations.append(node.returns)
                arguments = node.args
                annotations.extend(argument.annotation for argument in [*arguments.posonlyargs, *arguments.args, *arguments.kwonlyargs, arguments.vararg, arguments.kwarg] if argument is not None)
            elif isinstance(node, ast.AnnAssign):
                annotations.append(node.annotation)
            for annotation in annotations:
                if annotation is not None:
                    annotation_nodes.update(ast.walk(annotation))
        allowed_movement_references = set(annotation_nodes)
        allowed_option_references = set(annotation_nodes)
        for node in ast.walk(self.tree):
            if not isinstance(node, ast.Call):
                continue
            if (isinstance(node.func, ast.Attribute) and node.func.attr == "of"
                    and self.is_dex_reference(node.func.value, "StepMovement") and len(node.args) == 2 and not node.keywords):
                allowed_movement_references.add(node.func.value)
            if node in registration_nodes and self.is_dex_reference(node.func, "StepOptions"):
                allowed_option_references.add(node.func)
        for node in ast.walk(self.tree):
            if not isinstance(node, (ast.Name, ast.Attribute)):
                continue
            if self.is_dex_reference(node, "StepOptions") and node not in allowed_option_references:
                return True
            if self.is_dex_reference(node, "StepMovement") and node not in allowed_movement_references:
                return True
            if isinstance(node, ast.Attribute) and node.attr in {"on_execute_failure_proceed_to", "on_failure_proceed_to"}:
                return True
        return not self.movements_are_literal()

    # Fails closed: every movement that reaches a decision, an RPC result, or a Join fork must visibly be the allowed
    # StepMovement.of(target, input), directly or through a local list built only from such calls. Every handler
    # return must be a direct SDK call, so a helper cannot hand back a decision built elsewhere.
    def movements_are_literal(self):
        def is_allowed_movement(node):
            return (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "of"
                    and self.is_dex_reference(node.func.value, "StepMovement") and len(node.args) == 2 and not node.keywords)

        def enclosing_function(target):
            return next((node for node in ast.walk(self.tree) if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and target in set(ast.walk(node))), None)

        # A local list is known only when every binding of the name in the function is a plain or annotated
        # assignment of a literal list of allowed movements; any other binding, or none, leaves it unknown.
        def is_literal_list(name, function):
            if function is None or name in {argument.arg for argument in ast.walk(function.args) if isinstance(argument, ast.arg)}:
                return False
            allowed_bindings = set()
            for node in ast.walk(function):
                targets = node.targets if isinstance(node, ast.Assign) else [node.target] if isinstance(node, ast.AnnAssign) else []
                for target in targets:
                    if isinstance(target, ast.Name) and target.id == name:
                        value = node.value
                        if isinstance(value, (ast.List, ast.Tuple)) and all(is_allowed_movement(element) for element in value.elts):
                            allowed_bindings.add(target)
            bindings = [node for node in ast.walk(function) if isinstance(node, ast.Name) and node.id == name and isinstance(node.ctx, (ast.Store, ast.Del))]
            if not bindings or any(binding not in allowed_bindings for binding in bindings):
                return False
            allowed_uses = set()
            for node in ast.walk(function):
                if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and isinstance(node.func.value, ast.Name) and node.func.value.id == name:
                    if node.func.attr == "append" and len(node.args) == 1 and is_allowed_movement(node.args[0]):
                        allowed_uses.add(node.func.value)
                    elif node.func.attr == "extend" and len(node.args) == 1 and isinstance(node.args[0], (ast.List, ast.Tuple)) and all(is_allowed_movement(element) for element in node.args[0].elts):
                        allowed_uses.add(node.func.value)
                elif isinstance(node, ast.Starred) and isinstance(node.value, ast.Name) and node.value.id == name:
                    allowed_uses.add(node.value)
            for node in ast.walk(function):
                if isinstance(node, ast.Name) and node.id == name and isinstance(node.ctx, ast.Load) and node not in allowed_uses:
                    return False
            return True

        def is_allowed_argument(node):
            if is_allowed_movement(node):
                return True
            if isinstance(node, ast.Starred) and isinstance(node.value, ast.Name):
                return is_literal_list(node.value.id, enclosing_function(node))
            if isinstance(node, (ast.List, ast.Tuple)):
                return all(is_allowed_argument(element) for element in node.elts)
            return False

        for node in ast.walk(self.tree):
            if not isinstance(node, ast.Call):
                continue
            if self.is_dex_reference(node.func, "go_to_many"):
                if node.keywords or not all(is_allowed_argument(argument) for argument in node.args):
                    return False
            elif self.is_dex_reference(node.func, "go_to"):
                if node.keywords or len(node.args) != 2:
                    return False
            elif self.is_dex_reference(node.func, "RPCResult"):
                movements = [keyword.value for keyword in node.keywords if keyword.arg == "next_steps"] + node.args[1:]
                if (any(keyword.arg is None for keyword in node.keywords) or any(isinstance(argument, ast.Starred) for argument in node.args)
                        or not all(is_allowed_argument(movement) for movement in movements)):
                    return False
            elif self.is_dex_reference(node.func, "force_complete_if_channels_empty"):
                fallbacks = [keyword.value for keyword in node.keywords if keyword.arg == "fallback"] + node.args[1:2]
                if any(keyword.arg is None for keyword in node.keywords) or any(isinstance(argument, ast.Starred) for argument in node.args) or len(fallbacks) != 1 or not is_allowed_movement(fallbacks[0]):
                    return False
            elif self.is_dex_reference(node.func, "StepDecision"):
                return False
            elif isinstance(node.func, ast.Attribute) and node.func.attr in {"fork", "fork_with_round_key"}:
                for builder_list in [*node.args[1:], *(keyword.value for keyword in node.keywords)]:
                    builders = builder_list.elts if isinstance(builder_list, (ast.List, ast.Tuple)) else [builder_list.elt] if isinstance(builder_list, (ast.ListComp, ast.GeneratorExp)) else [builder_list]
                    if not all(isinstance(builder, ast.Lambda) and is_allowed_movement(builder.body) for builder in builders):
                        return False
        for handler in self.lock_handlers:
            method = handler.get("method")
            for statement in self.function_returns(method) if method is not None else []:
                value = statement.value
                if value is None or isinstance(value, ast.Constant):
                    continue
                if not isinstance(value, ast.Call) or not self.is_dex_callee(value.func):
                    return False
        return True

    # A callee is a Dex SDK name, such as go_to_many, or an attribute of one, such as Wait.any_of.
    def is_dex_callee(self, function):
        root = function
        while isinstance(root, ast.Attribute):
            root = root.value
        if not isinstance(root, ast.Name):
            return False
        return root.id in self.imports or root.id in self.module_aliases

    def node_name(self, node_id):
        for node in self.graph["nodes"]:
            if node["id"] == node_id:
                return node.get("name") or node_id
        return node_id.rsplit(":", 1)[-1]

    # Writes the lock as code that the registration scope can evaluate, or describes it when no binding is visible there.
    def registration_lock_text(self, lock_id, phase, same_instance, instance):
        key = lock_id.split(":", 2)[-1]
        owner, _, attribute = key.rpartition(".")
        if not owner:
            reference = key
        elif phase == "rpc" and self.flow_class is not None and owner == self.flow_class.name:
            reference = attribute
        else:
            reference = key
        if not reference.isidentifier() and not all(part.isidentifier() for part in reference.split(".")):
            return f"the lock of {self.node_name(lock_id)}"
        if not same_instance:
            return f"{reference}.lock()"
        return f"{reference}.lock({instance!r})" if instance is not None else f"{reference}.lock(<written instance>)"

    def check_declared_lock(self, handler, access, requirement):
        resource_id = access["resourceId"]
        name = self.node_name(resource_id)
        action = "publishes to channel" if resource_id.startswith("resource:channel:") else "writes attribute"
        subject = f"{handler['label']} {action} {name}"
        if "unresolved" in requirement:
            self.warning("declared_lock_unresolved", f"{subject}, but dexcli cannot read the lock requirement of its declaration ({requirement['unresolved']})", access["span"])
            return
        lock_id = requirement["lock"]
        is_write_key_known = not requirement["sameInstance"] or access["instance"] is not None
        lock_text = self.registration_lock_text(lock_id, handler["phase"], requirement["sameInstance"], access["instance"] if is_write_key_known else None)
        locks = handler["locks"]
        reason = locks["unresolved"] or locks.get("notLiteral")
        is_uncertain = reason is not None
        for held_id, held_instance, has_instance in locks["locks"]:
            if held_id != lock_id:
                continue
            if not requirement["sameInstance"]:
                return
            if (held_instance is None and has_instance) or not is_write_key_known:
                is_uncertain = True
                if reason is None and not is_write_key_known:
                    reason = "the written instance key is dynamic"
                continue
            if held_instance == access["instance"]:
                return
        if is_uncertain:
            reason = reason or "a lock with a dynamic instance key"
            self.warning("declared_lock_unresolved", f"{subject}, which requires {lock_text}, but dexcli cannot prove that the registration locks include it ({reason})", access["span"])
            return
        field = {"execute": "execute_lock_attributes", "wait_for": "wait_for_lock_attributes"}.get(handler["phase"], "the rpc lock_attributes")
        if access["unproven"]:
            self.warning("declared_lock_unresolved", f"{subject}, which requires {lock_text}, but dexcli cannot prove the write ({access['unproven']})", access["span"])
            return
        report = self.error if self.declared_lock_missing_severity == "error" else self.warning
        report("declared_lock_missing", f"{subject} without the lock its declaration requires; add {lock_text} to {field}", access["span"])

    def analyze_locks(self, owner_id, expressions, phases, extra_metadata=None):
        seen = set()
        for expression in expressions:
            if not isinstance(expression, ast.Call):
                continue
            # Only Dex StepOptions and rpc calls register locks; other calls with these keywords add no lock.
            is_registration_call = self.is_dex_reference(expression.func, "StepOptions") or self.is_dex_reference(expression.func, "rpc")
            if not is_registration_call:
                continue
            unpacked = next((keyword for keyword in expression.keywords if keyword.arg is None), None)
            if unpacked is not None:
                self.report_unresolved_registration_options(owner_id, unpacked.value)
            for keyword in expression.keywords:
                phase = phases.get(keyword.arg)
                if not phase:
                    continue
                lock_list, _ = self.resolved_value(keyword.value, self.current_frame)
                locks = lock_list.elts if isinstance(lock_list, (ast.List, ast.Set, ast.Tuple)) else [lock_list]
                for listed_lock in locks:
                    lock, _ = self.resolved_value(listed_lock, self.current_frame)
                    is_lock_call = isinstance(lock, ast.Call) and isinstance(lock.func, ast.Attribute) and lock.func.attr == "lock"
                    resource_id = self.resource_for(lock.func.value, owner_id) if is_lock_call else None
                    if not resource_id:
                        if not (isinstance(lock, ast.Constant) and lock.value is None):
                            self.report_unresolved_registration_lock(owner_id, keyword.arg, listed_lock)
                        continue
                    key = (resource_id, phase)
                    if key in seen:
                        continue
                    seen.add(key)
                    self.add_edge(
                        "resource_lock",
                        owner_id,
                        resource_id,
                        label="lock",
                        span=self.span(lock),
                        metadata={"phase": phase, **(extra_metadata or {})},
                    )

    def report_unresolved_registration_lock(self, owner_id, field, lock):
        kind, _, name = owner_id.partition(":")
        owner = f"RPC {name}" if kind == "rpc" else f"Step {name}"
        self.warning(
            "registration_lock_unresolved",
            f"{owner} lists {self.unparse(lock)} in {field}, but dexcli cannot resolve it to an Attribute lock of this Flow; lock checks such as locked_method_external_call skip it",
            self.span(lock),
        )

    # Unreadable Step options matter only when an RPC takes a lock, which the Step might share.
    def report_unreadable_step_options(self):
        if not any(edge["kind"] == "resource_lock" and edge.get("metadata", {}).get("phase") == "rpc" for edge in self.graph["edges"]):
            return
        for owner_id, returned in self.unreadable_step_options:
            _, _, name = owner_id.partition(":")
            self.warning(
                "registration_lock_unresolved",
                f"Step {name} get_step_options returns {self.unparse(returned)}, which is not a StepOptions call dexcli can read; lock checks such as locked_method_external_call skip its locks",
                self.span(returned),
            )

    def report_unresolved_registration_options(self, owner_id, options):
        kind, _, name = owner_id.partition(":")
        owner = f"RPC {name}" if kind == "rpc" else f"Step {name}"
        self.warning(
            "registration_lock_unresolved",
            f"{owner} unpacks **{self.unparse(options)} into its options, but dexcli cannot read the locks in it; lock checks such as locked_method_external_call skip them",
            self.span(options),
        )

    def analyze_decisions(self, owner_id, method, rpc):
        locals_map = self.local_movements(method)
        outcomes = []
        hidden_decisions = []

        def collect_decisions(expression, condition):
            hidden_count = len(hidden_decisions)
            found = self.decision_outcomes(expression, condition, rpc, locals_map, hidden_decisions)
            outcomes.extend(found)
            return bool(found) or len(hidden_decisions) > hidden_count

        self.walk_statements(method.body, "", collect_decisions)
        if any(outcome.get("condition") for outcome in outcomes) and len(outcomes) > 1:
            for outcome in outcomes:
                if not outcome.get("condition"):
                    outcome["condition"] = "otherwise"
        for hidden in hidden_decisions:
            self.add_hidden_decision(owner_id, hidden)
        if not outcomes:
            return
        if len(outcomes) > 1:
            self.add_node({
                "id": f"decision-dispatch:{owner_id}", "kind": "decision_dispatch", "name": "Decision",
                "parentId": owner_id, "phase": "rpc" if rpc else "execute", "span": self.span(method),
            })
        for outcome in outcomes:
            source_span = outcome["span"]
            decision_id = f"decision:{owner_id}:{source_span['startLine']}:{source_span['startColumn']}"
            details = {
                "type": outcome["decisionType"],
                "checkedChannels": outcome.get("checkedChannels", []),
                "cancellations": [],
            }
            for transition in outcome["transitions"]:
                if transition["kind"] != "cancel":
                    continue
                target_id = self.resolve_target(transition["target"], transition["span"], transition.get("targetNode"))
                scope = "siblings" if transition.get("label") == "with_canceling_sibling_steps" else "all"
                details["cancellations"].append({"stepId": target_id, "scope": scope})
            self.add_node({
                "id": decision_id, "kind": "decision", "name": outcome["decisionType"],
                "parentId": owner_id, "condition": outcome.get("condition", ""),
                "phase": "rpc" if rpc else "execute", "span": source_span, "decision": details,
            })
            for transition in outcome["transitions"]:
                if transition["kind"] == "terminal":
                    continue
                target_id = self.resolve_target(transition["target"], transition["span"], transition.get("targetNode"))
                self.add_edge(
                    transition["kind"], decision_id, target_id,
                    label=transition.get("label", ""), multiplicity=transition.get("multiplicity", ""),
                    span=transition.get("span"), metadata=transition.get("metadata"),
                )
                if transition.get("movementOptions") is not None:
                    options, frame = self.resolved_value(transition["movementOptions"], self.current_frame)
                    self.analyze_step_options(target_id, options, frame)

    def add_hidden_decision(self, owner_id, node):
        source_span = self.span(node)
        node_id = f"unknown:{owner_id}:{source_span['startLine']}:{source_span['startColumn']}"
        self.add_node({"id": node_id, "kind": "unknown", "name": "Dynamic Dex decision", "span": source_span})
        self.add_edge("transition", owner_id, node_id, label="dynamic", span=source_span)
        if owner_id.startswith("timeout_handler:"):
            message = "handle_timeout must directly return a Dex decision such as dex.go_to or dex.force_fail"
            if isinstance(node, ast.expr):
                message += f" ({self.unparse(node)})"
        else:
            message = "execute must directly return a Dex decision such as dex.go_to or dex.graceful_complete"
        self.error("hidden_dex_decision", message, source_span)

    def analyze_wait(self, owner_id, step_name, method):
        outcomes = []

        def collect_waits(expression, condition):
            found = self.wait_outcomes(expression, condition)
            outcomes.extend(found)
            return bool(found)

        self.walk_statements(method.body, "", collect_waits)
        if any(outcome.get("condition") for outcome in outcomes) and len(outcomes) > 1:
            for outcome in outcomes:
                if not outcome.get("condition"):
                    outcome["condition"] = "otherwise"
        if not outcomes:
            if self.raises_wait_failure(method):
                source_span = self.span(method)
                wait_id = f"wait:{step_name}:{source_span['startLine']}:{source_span['startColumn']}:0"
                self.add_node({
                    "id": wait_id,
                    "kind": "wait",
                    "name": "failure",
                    "parentId": owner_id,
                    "phase": "wait_for",
                    "span": source_span,
                    "wait": {"type": "failure", "conditions": []},
                })
                self.analyze_resources(owner_id, method, "wait_for")
                return
            node_id = f"unknown:wait:{step_name}:{method.lineno}"
            self.add_node({"id": node_id, "kind": "unknown", "name": "Dynamic WaitFor", "parentId": owner_id, "span": self.span(method)})
            self.error("hidden_dex_wait", f"{method.name} hides its Dex Wait in a helper", self.span(method))
            return
        if len(outcomes) > 1:
            self.add_node({
                "id": f"wait-dispatch:{step_name}", "kind": "wait_dispatch", "name": "WaitFor",
                "parentId": owner_id, "phase": "wait_for", "span": self.span(method),
            })
        for index, outcome in enumerate(outcomes):
            call = outcome["call"]
            source_span = self.span(call)
            wait_id = f"wait:{step_name}:{source_span['startLine']}:{source_span['startColumn']}:{index}"
            wait_type = self.wait_type(call)
            conditions = self.wait_conditions(owner_id, wait_id, call, outcome["conditionExpressions"], outcome.get("resourceOverride"))
            self.add_node({
                "id": wait_id, "kind": "wait", "name": wait_type, "parentId": owner_id,
                "condition": outcome.get("condition", ""), "phase": "wait_for", "span": source_span,
                "wait": {"type": wait_type, "conditions": conditions},
            })
        self.analyze_resources(owner_id, method, "wait_for")

    def raises_wait_failure(self, method):
        has_raise = False
        for node in ast.walk(method):
            if isinstance(node, ast.Return):
                return False
            if isinstance(node, ast.Raise):
                has_raise = True
        return has_raise

    # RPCs may return plain output values, so only Step and timeout returns can hide a decision.
    def decision_outcomes(self, expression, condition, rpc, locals_map, hidden_decisions):
        if isinstance(expression, ast.IfExp):
            branch = self.unparse(expression.test)
            return (
                self.decision_outcomes(expression.body, self.combine(condition, branch), rpc, locals_map, hidden_decisions)
                + self.decision_outcomes(expression.orelse, self.combine(condition, self.negate(branch)), rpc, locals_map, hidden_decisions)
            )
        decision_type = self.decision_type(expression, rpc)
        if not decision_type:
            if not rpc:
                hidden_decisions.append(expression)
            return []
        return [{
            "decisionType": decision_type,
            "condition": condition,
            "transitions": self.parse_decision(expression, condition, rpc, locals_map),
            "checkedChannels": self.checked_channels(expression),
            "span": self.span(expression),
        }]

    def decision_type(self, expression, rpc):
        if not isinstance(expression, ast.Call):
            return None
        if isinstance(expression.func, ast.Attribute) and expression.func.attr in {"with_canceling_steps", "with_canceling_sibling_steps"}:
            return self.decision_type(expression.func.value, rpc)
        if not rpc and self.is_join_call(expression, {"end_branch"}):
            return "deadEnd"
        short = self.symbol(expression.func).rsplit(".", 1)[-1]
        names = {
            "go_to": "goTo",
            "go_to_many": "goToMany",
            "graceful_complete": "gracefulComplete",
            "force_complete": "forceComplete",
            "force_fail": "forceFail",
            "dead_end": "deadEnd",
            "force_complete_if_channels_empty": "forceCompleteIfChannelsEmpty",
        }
        if short in names and self.is_dex_reference(expression.func, short):
            return names[short]
        if rpc and short == "RPCResult" and self.is_dex_reference(expression.func, "RPCResult"):
            return "rpcResult"
        return None

    def checked_channels(self, expression):
        if not isinstance(expression, ast.Call):
            return []
        if isinstance(expression.func, ast.Attribute) and expression.func.attr in {"with_canceling_steps", "with_canceling_sibling_steps"}:
            return self.checked_channels(expression.func.value)
        if self.symbol(expression.func).rsplit(".", 1)[-1] != "force_complete_if_channels_empty":
            return []
        result = []
        for argument in expression.args[2:]:
            resource_id = self.resource_for(argument, "")
            if resource_id and resource_id.startswith("resource:channel:") and resource_id not in result:
                result.append(resource_id)
        return result

    def wait_outcomes(self, expression, condition):
        if isinstance(expression, ast.IfExp):
            branch = self.unparse(expression.test)
            return (
                self.wait_outcomes(expression.body, self.combine(condition, branch))
                + self.wait_outcomes(expression.orelse, self.combine(condition, self.negate(branch)))
            )
        if not isinstance(expression, ast.Call) or not self.wait_type(expression):
            return []
        condition_expressions = list(self.wait_condition_expressions(expression))
        outcome = {"call": expression, "condition": condition, "conditionExpressions": condition_expressions}
        conditional_resource = self.conditional_wait_resource(condition_expressions)
        if conditional_resource is None:
            return [outcome]
        return [
            {
                **outcome,
                "condition": self.combine(condition, self.unparse(conditional_resource.test)),
                "resourceOverride": conditional_resource.body,
            },
            {
                **outcome,
                "condition": self.combine(condition, self.negate(self.unparse(conditional_resource.test))),
                "resourceOverride": conditional_resource.orelse,
            },
        ]

    def wait_type(self, call):
        if not isinstance(call, ast.Call) or not isinstance(call.func, ast.Attribute) or not self.is_dex_reference(call.func.value, "Wait"):
            return None
        return {
            "skip_immediately": "skipWaitImmediately",
            "until": "until",
            "all_of": "allOf",
            "any_of": "anyOf",
            "any_combination_of": "anyComboOf",
        }.get(call.func.attr)

    def conditional_wait_resource(self, condition_expressions):
        for node in condition_expressions:
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and isinstance(node.func.value, ast.IfExp):
                if node.func.attr in CHANNEL_WAIT_METHODS | JOIN_WAIT_METHODS:
                    return node.func.value
        return None

    def wait_conditions(self, owner_id, wait_id, wait_call, condition_expressions, resource_override):
        conditions = []
        for call in condition_expressions:
            if not isinstance(call, ast.Call):
                conditions.append(self.unsupported_wait_condition(call))
                continue
            if self.is_dex_method_call(call, "Timer", "by_duration"):
                expression = self.unparse(call.args[0]) if call.args else "duration"
                conditions.append({
                    "kind": "timer", "label": f"{self.humanize_duration(call.args[0] if call.args else None)} timer",
                    "expression": expression, "span": self.span(call),
                })
                continue
            if self.is_dex_method_call(call, "SubFlow", "run"):
                name = self.unparse(call.args[0]) if call.args else "SubFlow"
                subflow_id = f"subflow:{name}:{call.lineno}"
                self.add_node({"id": subflow_id, "kind": "subflow", "name": name, "external": True, "span": self.span(call)})
                self.add_edge("subflow", wait_id, subflow_id, label="start", span=self.span(call))
                conditions.append({"kind": "subflow", "label": name, "subFlowId": subflow_id, "span": self.span(call)})
                continue
            if not isinstance(call.func, ast.Attribute) or call.func.attr not in CHANNEL_WAIT_METHODS | JOIN_WAIT_METHODS:
                if (
                    self.is_direct_wait_condition_argument(call, wait_call)
                    and not self.is_dex_method_call(call, "ConditionCombination", "of")
                    and not self.is_dex_reference(call.func, "graceful_completion_requested")
                ):
                    conditions.append(self.unsupported_wait_condition(call))
                continue
            resource_expression = resource_override if isinstance(call.func.value, ast.IfExp) and resource_override is not None else call.func.value
            resource_id = self.resource_for(resource_expression, owner_id)
            if not resource_id or not resource_id.startswith("resource:channel:"):
                continue
            label, expression = self.channel_condition_label(resource_id, call)
            conditions.append({
                "kind": "channel", "label": label, "resourceId": resource_id,
                "expression": expression, "span": self.span(call),
            })
            self.add_edge("wait_condition", resource_id, wait_id, label=label, span=self.span(call))
        return conditions

    def unsupported_wait_condition(self, argument):
        span = self.span(argument)
        expression = self.unparse(argument)
        message = "Pass Wait conditions as individual arguments or unpack a SubFlow.run comprehension with a fixed child Flow"
        self.error("dynamic_wait_condition", message, span)
        return {"kind": "unknown", "label": expression, "expression": expression, "span": span}

    def wait_condition_expressions(self, wait_call):
        accepts_subflow_unpacking = self.wait_type(wait_call) in {"allOf", "anyOf"}
        pending = deque(ast.iter_child_nodes(wait_call))
        while pending:
            node = pending.popleft()
            parent = self.parents[node]
            if isinstance(node, ast.Starred):
                inline_comprehension = isinstance(node.value, (ast.ListComp, ast.GeneratorExp))
                if inline_comprehension and self.is_dex_method_call(node.value.elt, "Timer", "by_duration"):
                    pending.append(node.value)
                    continue
                if parent is wait_call:
                    subflow_run = self.comprehension_subflow_run(node.value) if accepts_subflow_unpacking else None
                    if inline_comprehension and subflow_run is not None:
                        pending.append(node.value)
                        continue
                    if subflow_run is not None:
                        yield subflow_run
                        continue
            if self.is_direct_wait_condition_argument(node, wait_call):
                if isinstance(node, ast.Name):
                    subflow_run = self.bound_wait_subflow_run(node)
                    if subflow_run is not None:
                        node = subflow_run
                known_conditions = self.classify_unsupported_wait_argument(node)
                if known_conditions is not None:
                    if known_conditions:
                        self.warning("dynamic_wait_condition", f"The graph may omit conditions from the Wait argument {self.unparse(node)}", self.span(node))
                        pending.extend(ast.iter_child_nodes(node))
                        continue
                    yield node
                    continue
            if isinstance(node, ast.Call):
                yield node
            pending.extend(ast.iter_child_nodes(node))

    def is_direct_wait_condition_argument(self, argument, wait_call):
        parent = self.parents[argument]
        call = self.parents[parent] if isinstance(parent, ast.keyword) and parent.arg is not None else parent
        return (
            (call is wait_call or self.is_dex_method_call(call, "ConditionCombination", "of"))
            and argument is not call.func
        )

    def classify_unsupported_wait_argument(self, argument):
        """Return whether an unsupported argument can only hold non-SubFlow conditions, or None for other arguments."""
        if isinstance(argument, ast.Starred):
            return self.is_known_non_subflow_condition_sequence(argument.value, frozenset())
        if isinstance(argument, ast.keyword) and argument.arg is None:
            return self.is_known_non_subflow_condition_sequence(argument.value, frozenset(), keyword_unpacking=True)
        if isinstance(argument, (ast.List, ast.Tuple, ast.ListComp, ast.GeneratorExp, ast.Name, ast.Attribute, ast.Subscript)):
            return (
                self.is_known_non_subflow_condition_sequence(argument, frozenset())
                or self.is_known_non_subflow_condition(argument, frozenset())
            )
        return None

    def bound_wait_subflow_run(self, reference):
        _, assignment = self.local_wait_assignment(reference)
        if assignment is None or not self.is_dex_method_call(assignment.value, "SubFlow", "run"):
            return None
        run = assignment.value
        flow_reference = self.argument_value(run, "flow", 0)
        return run if self.is_fixed_subflow_reference(flow_reference) else None

    def is_known_non_subflow_condition_sequence(self, expression, bindings, keyword_unpacking=False):
        if keyword_unpacking and isinstance(expression, ast.Dict):
            return all(
                self.is_known_non_subflow_condition(value, bindings) if key is not None
                else self.is_known_non_subflow_condition_sequence(value, bindings, keyword_unpacking=True)
                for key, value in zip(expression.keys, expression.values)
            )
        if isinstance(expression, (ast.List, ast.Tuple)):
            return not keyword_unpacking and all(self.is_known_non_subflow_condition_argument(element, bindings) for element in expression.elts)
        if isinstance(expression, (ast.ListComp, ast.GeneratorExp)):
            return not keyword_unpacking and self.is_known_non_subflow_condition(expression.elt, bindings)
        if isinstance(expression, ast.IfExp):
            return all(
                self.is_known_non_subflow_condition_sequence(branch, bindings, keyword_unpacking)
                for branch in (expression.body, expression.orelse)
            )
        if isinstance(expression, ast.BinOp) and isinstance(expression.op, ast.Add):
            return not keyword_unpacking and all(
                self.is_known_non_subflow_condition_sequence(part, bindings) for part in (expression.left, expression.right)
            )
        if isinstance(expression, ast.Name):
            scope = self.binding_scope(expression)
            assignments = self.local_wait_sequence_assignments(expression, scope)
            if not assignments or bindings.intersection(assignments):
                return False
            bindings = bindings.union(assignments)
            if not all(
                self.is_known_non_subflow_condition_sequence(assignment.value, bindings, keyword_unpacking)
                for assignment in assignments
            ):
                return False
            return all(
                self.is_known_condition_list_use(node, bindings)
                for node in ast.walk(scope)
                if isinstance(node, ast.Name) and node is not expression and node.id == expression.id
                and isinstance(node.ctx, ast.Load) and self.binding_scope(node) is scope
            )
        return False

    def local_wait_sequence_assignments(self, reference, scope):
        if not isinstance(scope, (ast.FunctionDef, ast.AsyncFunctionDef)) or reference.id in self.declared_global_names:
            return []
        assignments = []
        has_initialization = False
        for target in self.scope_bindings.get(scope, {}).get(reference.id, []):
            assignment = self.parents.get(target)
            if self.assignment_statement(scope, target) is not None:
                has_initialization = has_initialization or not self.is_used_before_binding(reference, assignment, scope)
            elif not (
                isinstance(assignment, ast.AugAssign) and assignment.target is target and isinstance(assignment.op, ast.Add)
            ):
                return []
            assignments.append(assignment)
        return assignments if has_initialization else []

    def is_known_condition_list_use(self, reference, bindings):
        parent = self.parents[reference]
        if isinstance(parent, ast.Starred):
            call = self.parents[parent]
            return bool(self.wait_type(call) or self.is_dex_method_call(call, "ConditionCombination", "of"))
        if isinstance(parent, ast.Call) and isinstance(parent.func, ast.Name) and parent.func.id == "len":
            return "len" not in self.scope_bindings.get(self.binding_scope(parent.func), {})
        if not isinstance(parent, ast.Attribute) or parent.value is not reference:
            return False
        call = self.parents[parent]
        if not isinstance(call, ast.Call) or call.func is not parent or call.keywords or any(isinstance(arg, ast.Starred) for arg in call.args):
            return False
        if parent.attr == "append" and len(call.args) == 1:
            return self.is_known_non_subflow_condition(call.args[0], bindings)
        if parent.attr == "insert" and len(call.args) == 2:
            return self.is_known_non_subflow_condition(call.args[1], bindings)
        if parent.attr == "extend" and len(call.args) == 1:
            return self.is_known_non_subflow_condition_sequence(call.args[0], bindings)
        return False

    def is_known_non_subflow_condition_argument(self, expression, bindings):
        if isinstance(expression, ast.Starred):
            return self.is_known_non_subflow_condition_sequence(expression.value, bindings)
        return self.is_known_non_subflow_condition(expression, bindings)

    def is_known_non_subflow_condition(self, expression, bindings):
        if isinstance(expression, ast.IfExp):
            return all(self.is_known_non_subflow_condition(branch, bindings) for branch in (expression.body, expression.orelse))
        if isinstance(expression, ast.Name):
            _, assignment = self.local_wait_assignment(expression)
            return (
                assignment is not None and assignment not in bindings
                and self.is_known_non_subflow_condition(assignment.value, bindings | {assignment})
            )
        if self.is_dex_method_call(expression, "Timer", "by_duration"):
            return True
        if isinstance(expression, ast.Call) and self.is_dex_reference(expression.func, "graceful_completion_requested"):
            return True
        if self.is_dex_method_call(expression, "ConditionCombination", "of"):
            return not expression.keywords and all(
                self.is_known_non_subflow_condition_argument(argument, bindings) for argument in expression.args
            )
        if not isinstance(expression, ast.Call) or not isinstance(expression.func, ast.Attribute):
            return False
        if expression.func.attr not in CHANNEL_WAIT_METHODS | JOIN_WAIT_METHODS:
            return False
        resource, _ = self.resolved_value(expression.func.value, self.current_frame)
        return self.resource_calls.get(resource, "").startswith("resource:channel:")

    def comprehension_subflow_run(self, expression):
        if isinstance(expression, ast.Name):
            expression = self.local_wait_list_comprehension(expression)
        if not isinstance(expression, (ast.ListComp, ast.GeneratorExp)) or any(generator.is_async for generator in expression.generators):
            return None
        subflow_run = expression.elt
        if not self.is_dex_method_call(subflow_run, "SubFlow", "run"):
            return None
        if any(isinstance(argument, ast.Starred) for argument in subflow_run.args) or any(keyword.arg is None for keyword in subflow_run.keywords):
            return None
        if any(isinstance(node, ast.NamedExpr) for node in ast.walk(expression)):
            return None
        flow_reference = self.argument_value(subflow_run, "flow", 0)
        generator_names = {
            target.id for generator in expression.generators for target in ast.walk(generator.target)
            if isinstance(target, ast.Name) and isinstance(target.ctx, ast.Store)
        }
        for reference in (flow_reference, subflow_run.func.value):
            while isinstance(reference, ast.Attribute):
                reference = reference.value
            if not isinstance(reference, ast.Name) or reference.id in generator_names:
                return None
        return subflow_run if self.is_fixed_subflow_reference(flow_reference) else None

    def local_wait_list_comprehension(self, reference):
        scope, assignment = self.local_wait_assignment(reference)
        if assignment is None or not isinstance(assignment.value, ast.ListComp):
            return None
        # Another load could mutate the list or let it escape.
        if any(
            isinstance(node, ast.Name) and node is not reference and node.id == reference.id and isinstance(node.ctx, ast.Load)
            for node in ast.walk(scope)
        ):
            return None
        return assignment.value

    def local_wait_assignment(self, reference):
        scope = self.binding_scope(reference)
        if not isinstance(scope, (ast.FunctionDef, ast.AsyncFunctionDef)):
            return scope, None
        binding = self.static_binding(scope, reference.id)
        assignment = self.assignment_statement(scope, binding)
        if assignment is not None and self.is_used_before_binding(reference, assignment, scope):
            return scope, None
        return scope, assignment

    def is_fixed_subflow_reference(self, reference):
        value, frame = self.resolved_value(reference, self.current_frame)
        if self.is_external_flow_import(value, frame):
            return True
        if isinstance(value, ast.Call):
            declaration = self.constructed_class(value, frame)
            return self.is_local_flow_declaration(declaration) and self.has_modeled_construction(declaration, "Flow")
        if not isinstance(value, ast.Name) or value is reference:
            return False
        constructor = self.binding_scope(value)
        if constructor is not self.method(self.flow_class, "__init__"):
            return False
        parameter = self.static_binding(constructor, value.id)
        if not isinstance(parameter, ast.arg) or parameter in (constructor.args.vararg, constructor.args.kwarg):
            return False
        declared_type, annotation_frame = self.resolved_value(parameter.annotation, EvaluationFrame())
        return self.is_local_flow_declaration(declared_type) or self.is_external_flow_import(declared_type, annotation_frame)

    def is_local_flow_declaration(self, declaration):
        return isinstance(declaration, ast.ClassDef) and self.flow_classes.get(declaration.name) is declaration

    def is_external_flow_import(self, reference, frame):
        if isinstance(reference, ast.Attribute):
            root = reference.value
            while isinstance(root, ast.Attribute):
                root = root.value
            declaration, _ = self.resolved_value(root, frame)
            if not isinstance(self.parents.get(declaration), ast.Import):
                return False
            module = declaration.name
        else:
            statement = self.parents.get(reference)
            if not isinstance(reference, ast.alias) or not isinstance(statement, ast.ImportFrom):
                return False
            module = statement.module or ""
        return module not in {"dex", "typing"} and not module.startswith("dex.")

    def is_dex_method_call(self, call, owner, method):
        return (
            isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute) and call.func.attr == method
            and self.is_dex_reference(call.func.value, owner)
        )

    def channel_condition_label(self, resource_id, call):
        resource = next((node for node in self.graph["nodes"] if node["id"] == resource_id), {})
        name = resource.get("name", "Channel")
        is_map = resource.get("resource", {}).get("map", False)
        arguments = [self.unparse(argument) for argument in call.args]
        instance = ""
        counts = arguments
        if is_map and arguments:
            instance = f"[{arguments[0]}]"
            counts = arguments[1:]
        keywords = {keyword.arg: self.unparse(keyword.value) for keyword in call.keywords if keyword.arg}
        if call.func.attr == "for_all_branches":
            suffix = "for all branches"
        elif call.func.attr == "for_first_branch":
            suffix = "for first branch"
        elif call.func.attr == "for_branches":
            suffix = f"for {counts[0] if counts else 'N'} branches"
        elif call.func.attr == "for_remaining_branches":
            suffix = f"for remaining branches after {counts[0] if counts else 'N'}"
        elif call.func.attr == "for_one":
            suffix = "for 1"
        elif call.func.attr == "for_n":
            suffix = f"for {counts[0] if counts else 'N'}"
        elif call.func.attr == "at_least":
            suffix = f"at least {counts[0] if counts else 'N'}"
        elif call.func.attr == "at_most":
            suffix = f"at most {counts[0] if counts else 'N'}"
        else:
            lower = keywords.get("at_least", "0")
            upper = keywords.get("at_most", "∞")
            suffix = f"for {lower}…{upper}"
        expression = ", ".join(arguments + [f"{key}={value}" for key, value in keywords.items()])
        return f"{name}{instance}.{suffix}", expression

    def humanize_duration(self, expression):
        if isinstance(expression, ast.Call) and self.symbol(expression.func).rsplit(".", 1)[-1] == "timedelta":
            units = [("days", "day"), ("hours", "hour"), ("minutes", "minute"), ("seconds", "second"), ("milliseconds", "millisecond")]
            values = {keyword.arg: keyword.value for keyword in expression.keywords if keyword.arg}
            for keyword, label in units:
                value = values.get(keyword)
                if isinstance(value, ast.Constant) and isinstance(value.value, (int, float)):
                    suffix = label if value.value == 1 else label + "s"
                    return f"{value.value:g} {suffix}"
        return self.unparse(expression) or "duration"

    def analyze_failure(self, owner_id, method):
        for call in [node for node in ast.walk(method) if isinstance(node, ast.Call)]:
            if not isinstance(call.func, ast.Attribute) or call.func.attr != "on_execute_failure_proceed_to":
                continue
            if not call.args:
                self.dynamic_target("execute failure recovery target must be static", call)
                continue
            target = self.step_target(call.args[0])
            target_id = self.resolve_target(target, self.span(call.args[0]), call.args[0])
            transition = (owner_id, target_id)
            if transition in self.failure_transitions:
                continue
            self.failure_transitions.add(transition)
            metadata = {}
            if target in self.step_instances:
                metadata["skipWaitFor"] = self.method(self.step_instances[target].declaration, "wait_for") is None
            self.add_edge("failure_transition", owner_id, target_id, label="Execute failure", span=self.span(call), metadata=metadata)

    def analyze_resources(self, owner_id, method, phase):
        accesses, _ = self.collect_resource_accesses(owner_id, method, None, None, ((method, ()),), {})
        seen = set()
        # Direct accesses come first, so an edge found both ways keeps its direct span.
        for access in sorted(accesses, key=lambda access: access.helper_name is not None):
            edge_kind = "resource_write" if access.is_writer_reference else self.resource_edge_kind(access.method_name, phase)
            if not edge_kind or edge_kind == "wait_condition":
                continue
            key = (edge_kind, access.resource_id, access.method_name)
            if key in seen:
                continue
            seen.add(key)
            metadata = {"phase": phase}
            if access.helper_name is not None:
                metadata.update({"via": "helper", "function": access.helper_name})
            if access.resource_id.startswith("resource:stream:") and access.method_name == "write":
                metadata.update({
                    "bestEffort": True,
                    "repeatable": True,
                    "role": "progress",
                })
                if phase in {"rpc", "timeout"}:
                    self.error(
                        "step_progress_outside_step",
                        "Stream.write is only available in wait_for and execute",
                        self.span(access.node),
                    )
            source = access.resource_id if edge_kind == "resource_read" else owner_id
            target = owner_id if edge_kind == "resource_read" else access.resource_id
            self.add_edge(edge_kind, source, target, label=access.method_name, span=self.span(access.node), metadata=metadata)

    # Returns (accesses, whether recursion was cut); parameter_resources is None for a handler.
    def collect_resource_accesses(self, owner_id, function, helper_name, parameter_resources, call_chain, cache):
        cache_key = (call_chain[-1], PYTHON_MAXIMUM_HELPER_DEPTH - len(call_chain))
        if cache_key in cache:
            return cache[cache_key], False
        is_handler = parameter_resources is None
        scope = PythonResourceScope(owner_id, function, parameter_resources, self.local_resource_aliases(owner_id, function) if is_handler else {})
        # Helpers are found only in code that runs with the function, not in nested functions or lambdas.
        body_nodes = list(self.function_nodes(function))
        access_nodes = list(ast.walk(function)) if is_handler else body_nodes
        accesses = []
        # Helper results keep one access per resource method, so repeated calls do not grow them.
        seen_keys = set()
        for call in [node for node in access_nodes if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)]:
            resource_id = self.accessed_resource(call.func.value, scope)
            if resource_id:
                self.append_resource_access(accesses, seen_keys, PythonResourceAccess(call, call.func.attr, resource_id, helper_name, False), is_handler)
        # Equivalent calls of one caller share its call chain, so each is followed once.
        helper_calls = {}
        for call in [node for node in body_nodes if isinstance(node, ast.Call)]:
            helper = self.resource_helper(call, function)
            if helper is None or len(call_chain) > PYTHON_MAXIMUM_HELPER_DEPTH:
                continue
            helper_function, name, binds_self = helper
            bound_resources = self.helper_parameter_resources(helper_function, call, binds_self, scope)
            helper_calls.setdefault((helper_function, tuple(sorted(bound_resources.items()))), (name, bound_resources))
        is_cut = False
        for state, (name, bound_resources) in helper_calls.items():
            if state in call_chain:
                is_cut = True
                continue
            helper_accesses, is_helper_cut = self.collect_resource_accesses(owner_id, state[0], name, bound_resources, (*call_chain, state), cache)
            for access in helper_accesses:
                self.append_resource_access(accesses, seen_keys, access, False)
            is_cut = is_cut or is_helper_cut
        for reference in [node for node in access_nodes if isinstance(node, ast.Attribute)]:
            if reference.attr != "write" or not isinstance(reference.value, ast.Name):
                continue
            resource_id = scope.local_resources.get(reference.value.id)
            if resource_id and resource_id.startswith("resource:stream:"):
                accesses.append(PythonResourceAccess(reference, reference.attr, resource_id, helper_name, True))
        if not is_cut:
            cache[cache_key] = accesses
        return accesses, is_cut

    # A handler keeps every direct access; analyze_resources lets a direct access win over a helper one.
    def append_resource_access(self, accesses, seen_keys, access, is_direct_handler_access):
        key = (access.resource_id, access.method_name, access.is_writer_reference)
        if is_direct_handler_access or key not in seen_keys:
            seen_keys.add(key)
            accesses.append(access)

    def accessed_resource(self, receiver, scope):
        if scope.parameter_resources is None:
            if isinstance(receiver, ast.Name) and receiver.id in scope.local_resources:
                return scope.local_resources[receiver.id]
            return self.resource_for(receiver, scope.owner_id)
        if isinstance(receiver, ast.Name):
            return self.named_resource(receiver, scope)
        if isinstance(receiver, ast.Attribute):
            # Only a proven Flow or Step field, or a class attribute, resolves to its declaration.
            value, _ = self.resolved_value(receiver, self.current_frame)
            return self.resource_calls.get(value)
        return None

    # A name is a resource only as a module resource declaration or a helper parameter bound to one.
    def named_resource(self, name, scope):
        binding_scope = self.binding_scope(name)
        if binding_scope is self.tree:
            binding = self.static_binding(self.tree, name.id)
            statement = self.assignment_statement(self.tree, binding) if isinstance(binding, ast.Name) else None
            return self.resource_calls.get(statement.value) if statement is not None else None
        if scope.parameter_resources is None or binding_scope is not scope.function:
            return None
        bindings = self.scope_bindings.get(scope.function, {}).get(name.id, [])
        if len(bindings) != 1 or not isinstance(bindings[0], ast.arg):
            return None
        return scope.parameter_resources.get(name.id)

    # Returns (function, name, binds_self) for a followed helper call, else None.
    # Followed: an undecorated module function, a function nested in caller, or a self method.
    def resource_helper(self, call, caller):
        helper = self.called_helper(call, caller)
        if helper is None:
            return None
        function = helper[0]
        if isinstance(function, ast.AsyncFunctionDef) and not isinstance(self.parents.get(call), ast.Await):
            return None
        if self.is_generator_function(function):
            return None
        return helper

    # A yield in the body, or in a nested definition's header evaluated there, makes a generator.
    def is_generator_function(self, function):
        pending = list(function.body)
        while pending:
            node = pending.pop()
            if isinstance(node, (ast.Yield, ast.YieldFrom)):
                return True
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
                pending.extend(self.function_header_expressions(node))
                pending.extend(getattr(node, "decorator_list", []))
            elif isinstance(node, ast.ClassDef):
                pending.extend([*node.decorator_list, *node.bases, *(keyword.value for keyword in node.keywords)])
            else:
                pending.extend(ast.iter_child_nodes(node))
        return False

    # Follows a function defined directly in the module body, or in the caller's body before the call.
    def called_helper(self, call, caller):
        if isinstance(call.func, ast.Name):
            binding_scope = self.binding_scope(call.func)
            if binding_scope is not self.tree and binding_scope is not caller:
                return None
            function = self.static_binding(binding_scope, call.func.id)
            if not isinstance(function, (ast.FunctionDef, ast.AsyncFunctionDef)) or function.decorator_list:
                return None
            if self.parents.get(function) is not binding_scope:
                return None
            if binding_scope is caller and (function.end_lineno, function.end_col_offset) > (call.lineno, call.col_offset):
                return None
            return function, function.name, False
        elif isinstance(call.func, ast.Attribute):
            declaration = self.self_reference_class(call.func.value)
            name = call.func.attr
            if declaration is None or self.has_dynamic_attributes or self.is_foreign_attribute(name):
                return None
            # An instance store or a second class binding may replace the method.
            if self.self_attribute_stores.get(declaration, {}).get(name) or len(self.scope_bindings.get(declaration, {}).get(name, [])) != 1:
                return None
            function = self.method(declaration, name)
            if function is not None and not function.decorator_list:
                return function, f"{declaration.name}.{function.name}", True
        return None

    # Binds a parameter only to a plain name of a resource; unpacking, defaults, and other arguments bind nothing.
    def helper_parameter_resources(self, helper, call, binds_self, caller_scope):
        if any(isinstance(argument, ast.Starred) for argument in call.args) or any(keyword.arg is None for keyword in call.keywords):
            return {}
        arguments = helper.args
        positional = [*arguments.posonlyargs, *arguments.args][1 if binds_self else 0:]
        candidates = list(zip([parameter.arg for parameter in positional], call.args))
        keyword_names = {parameter.arg for parameter in [*arguments.args, *arguments.kwonlyargs]}
        candidates.extend((keyword.arg, keyword.value) for keyword in call.keywords if keyword.arg in keyword_names)
        bound = {}
        for name, argument in candidates:
            resource_id = self.named_resource(argument, caller_scope) if isinstance(argument, ast.Name) else None
            if resource_id:
                bound[name] = resource_id
        return bound

    def local_resource_aliases(self, owner_id, method):
        aliases = {}
        for statement in ast.walk(method):
            target = None
            value = None
            if isinstance(statement, ast.Assign) and len(statement.targets) == 1:
                target, value = statement.targets[0], statement.value
            elif isinstance(statement, ast.AnnAssign):
                target, value = statement.target, statement.value
            if not isinstance(target, ast.Name) or not isinstance(value, ast.Call):
                continue
            if not isinstance(value.func, ast.Attribute) or value.func.attr != "buffered_text":
                continue
            resource_id = self.resource_for(value.func.value, owner_id)
            if resource_id and resource_id.startswith("resource:stream:"):
                aliases[target.id] = resource_id
        return aliases

    def parse_decision(self, expression, condition, rpc, locals_map):
        if isinstance(expression, ast.IfExp):
            branch = self.unparse(expression.test)
            return self.parse_decision(expression.body, self.combine(condition, branch), rpc, locals_map) + self.parse_decision(expression.orelse, self.combine(condition, self.negate(branch)), rpc, locals_map)
        if not isinstance(expression, ast.Call):
            return []
        if isinstance(expression.func, ast.Attribute) and expression.func.attr in {"with_canceling_steps", "with_canceling_sibling_steps"}:
            transitions = self.parse_decision(expression.func.value, condition, rpc, locals_map)
            for argument in expression.args:
                transitions.append({"kind": "cancel", "target": self.step_target(argument), "targetNode": argument, "label": expression.func.attr, "condition": condition, "span": self.span(argument)})
            return transitions
        if not rpc and self.is_join_call(expression, {"end_branch"}):
            return [{"kind": "terminal", "target": "dead_end", "label": "Dead end", "condition": condition, "span": self.span(expression)}]
        symbol = self.symbol(expression.func)
        short = symbol.rsplit(".", 1)[-1]
        if short == "go_to" and self.is_dex_reference(expression.func, "go_to"):
            target = self.step_target(expression.args[0]) if expression.args else None
            return [{"kind": "transition", "target": target, "targetNode": expression.args[0] if expression.args else None, "label": "go_to", "condition": condition, "span": self.span(expression)}]
        if short == "go_to_many" and self.is_dex_reference(expression.func, "go_to_many"):
            result = []
            for argument in expression.args:
                if isinstance(argument, ast.Starred) and isinstance(argument.value, ast.Name):
                    for movement in locals_map.get(argument.value.id, []):
                        multiplicity = movement.get("multiplicity") or ("" if movement.get("hasExactMultiplicity") else "×N")
                        result.append({**movement, "condition": condition, "multiplicity": multiplicity})
                elif isinstance(argument, ast.Starred) and self.is_join_call(argument.value, JOIN_FORK_METHODS):
                    for movement in self.join_fork_movements(argument.value):
                        result.append({**movement, "condition": condition})
                elif isinstance(argument, ast.Starred) and isinstance(argument.value, (ast.GeneratorExp, ast.ListComp)):
                    movement = self.parse_movement(argument.value.elt, condition)
                    if movement:
                        movement["multiplicity"] = "×N"
                        result.append(movement)
                elif isinstance(argument, ast.Name):
                    for movement in locals_map.get(argument.id, []):
                        result.append({**movement, "condition": condition})
                else:
                    movement = self.parse_movement(argument, condition)
                    if movement:
                        result.append(movement)
                    else:
                        self.dynamic_target("fan-out movements must be built directly in the handler", argument)
            if not expression.args:
                self.dynamic_target("go_to_many must contain a statically analyzable movement", expression)
            return result
        if short == "force_complete_if_channels_empty" and self.is_dex_reference(expression.func, short):
            movement = self.parse_movement(expression.args[1], condition) if len(expression.args) > 1 else None
            if movement:
                return [movement]
            return [{"kind": "terminal", "target": short, "label": "Complete if channels empty", "condition": condition, "span": self.span(expression)}]
        if short in {"graceful_complete", "force_complete", "force_fail", "dead_end", "force_complete_if_channels_empty"} and self.is_dex_reference(expression.func, short):
            labels = {
                "graceful_complete": "Graceful complete", "force_complete": "Force complete",
                "force_fail": "Force fail", "dead_end": "Dead end",
                "force_complete_if_channels_empty": "Complete if channels empty",
            }
            return [{"kind": "terminal", "target": short, "label": labels[short], "condition": condition, "span": self.span(expression)}]
        if rpc and short == "RPCResult" and self.is_dex_reference(expression.func, "RPCResult"):
            result = []
            for node in ast.walk(expression):
                movement = self.parse_movement(node, condition)
                if movement:
                    result.append(movement)
                elif isinstance(node, ast.Name):
                    result.extend({**local_movement, "condition": condition} for local_movement in locals_map.get(node.id, []))
            return result
        if rpc:
            movement = self.parse_movement(expression, condition)
            return [movement] if movement else []
        return []

    def parse_movement(self, expression, condition):
        if not isinstance(expression, ast.Call) or not isinstance(expression.func, ast.Attribute) or expression.func.attr != "of" or not self.is_dex_reference(expression.func.value, "StepMovement"):
            return None
        target = self.argument_value(expression, "step", 0)
        if target is None:
            return None
        return {"kind": "transition", "target": self.step_target(target), "targetNode": target, "label": "fan-out", "condition": condition, "span": self.span(expression), "movementOptions": self.argument_value(expression, "options", 2)}

    def local_movements(self, method):
        result = {}
        for node in ast.walk(method):
            if isinstance(node, (ast.Assign, ast.AnnAssign)):
                targets = node.targets if isinstance(node, ast.Assign) else [node.target]
                value = node.value
                if not targets or not isinstance(targets[0], ast.Name):
                    continue
                name = targets[0].id
                if self.is_join_call(value, JOIN_FORK_METHODS):
                    result[name] = self.join_fork_movements(value)
                elif isinstance(value, (ast.List, ast.Tuple)):
                    result[name] = [movement for element in value.elts if (movement := self.parse_movement(element, ""))]
                elif isinstance(value, ast.ListComp):
                    movement = self.parse_movement(value.elt, "")
                    if movement:
                        movement["multiplicity"] = "×N"
                        result[name] = [movement]
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and isinstance(node.func.value, ast.Name) and node.args:
                if node.func.attr == "append":
                    movement = self.parse_movement(node.args[0], "")
                    if movement:
                        movement["multiplicity"] = "×N"
                        result.setdefault(node.func.value.id, []).append(movement)
                elif node.func.attr == "extend":
                    extension = node.args[0]
                    elements = extension.elts if isinstance(extension, (ast.List, ast.Tuple)) else [getattr(extension, "elt", None)]
                    for element in elements:
                        movement = self.parse_movement(element, "")
                        if movement:
                            movement["multiplicity"] = "×N"
                            result.setdefault(node.func.value.id, []).append(movement)
        return result

    def walk_statements(self, statements, condition, visit):
        has_outcome = False
        for statement in statements:
            if isinstance(statement, ast.Return) and statement.value is not None:
                has_outcome = visit(statement.value, condition) or has_outcome
            elif isinstance(statement, ast.If):
                branch = self.unparse(statement.test)
                body_has_outcome = self.walk_statements(statement.body, self.combine(condition, branch), visit)
                has_outcome = body_has_outcome or has_outcome
                if statement.orelse:
                    has_outcome = self.walk_statements(statement.orelse, self.combine(condition, self.negate(branch)), visit) or has_outcome
                elif body_has_outcome and self.statements_always_return(statement.body):
                    condition = self.combine(condition, self.negate(branch))
            elif isinstance(statement, ast.Match):
                for case in statement.cases:
                    has_outcome = self.walk_statements(case.body, self.combine(condition, self.unparse(case.pattern)), visit) or has_outcome
            elif isinstance(statement, (ast.For, ast.AsyncFor, ast.While, ast.With, ast.AsyncWith)):
                has_outcome = self.walk_statements(statement.body, condition, visit) or has_outcome
                has_outcome = self.walk_statements(getattr(statement, "orelse", []), condition, visit) or has_outcome
            elif isinstance(statement, TRY_STATEMENTS):
                # A finally block that always leaves, by return, raise, break, or continue, replaces pending returns.
                if FALLS_THROUGH in self.list_outcomes(statement.finalbody):
                    has_outcome = self.walk_statements(statement.body, condition, visit) or has_outcome
                    for handler in statement.handlers:
                        has_outcome = self.walk_statements(handler.body, self.combine(condition, "exception"), visit) or has_outcome
                    if FALLS_THROUGH in self.list_outcomes(statement.body):
                        has_outcome = self.walk_statements(statement.orelse, condition, visit) or has_outcome
                has_outcome = self.walk_statements(statement.finalbody, condition, visit) or has_outcome
            if FALLS_THROUGH not in self.statement_outcomes(statement):
                break
        return has_outcome

    def list_outcomes(self, statements):
        """Returns how a statement list can end; later statements run only after FALLS_THROUGH."""
        exits = set()
        for statement in statements:
            outcomes = self.statement_outcomes(statement)
            exits |= outcomes - {FALLS_THROUGH}
            if FALLS_THROUGH not in outcomes:
                return exits
        return exits | {FALLS_THROUGH}

    def statement_outcomes(self, statement):
        if isinstance(statement, ast.Return):
            return {"return"}
        if isinstance(statement, ast.Raise):
            return {"raise"}
        if isinstance(statement, ast.Break):
            return {"break"}
        if isinstance(statement, ast.Continue):
            return {"continue"}
        if isinstance(statement, ast.If):
            return self.list_outcomes(statement.body) | self.list_outcomes(statement.orelse)
        if isinstance(statement, (ast.With, ast.AsyncWith)):
            # A context manager may suppress a raise, but never a return, break, or continue.
            outcomes = self.list_outcomes(statement.body)
            return outcomes | {FALLS_THROUGH} if "raise" in outcomes else outcomes
        if isinstance(statement, (ast.For, ast.AsyncFor, ast.While)):
            # A break or a finished loop continues after the loop.
            body = self.list_outcomes(statement.body) - {"break", "continue"}
            return body | self.list_outcomes(statement.orelse) | {FALLS_THROUGH}
        if isinstance(statement, TRY_STATEMENTS):
            final = self.list_outcomes(statement.finalbody)
            if FALLS_THROUGH not in final:
                return final
            body = self.list_outcomes(statement.body)
            outcomes = body - {FALLS_THROUGH}
            if FALLS_THROUGH in body:
                outcomes |= self.list_outcomes(statement.orelse)
            for handler in statement.handlers:
                outcomes |= self.list_outcomes(handler.body)
            return outcomes | (final - {FALLS_THROUGH})
        if isinstance(statement, ast.Match):
            outcomes = {FALLS_THROUGH}
            for case in statement.cases:
                outcomes |= self.list_outcomes(case.body)
            return outcomes
        return {FALLS_THROUGH}

    def statements_always_return(self, statements):
        if not statements:
            return False
        statement = statements[-1]
        if isinstance(statement, (ast.Return, ast.Raise)):
            return True
        if isinstance(statement, ast.If) and statement.orelse:
            return self.statements_always_return(statement.body) and self.statements_always_return(statement.orelse)
        return False

    def negate(self, condition):
        return f"not ({condition})"

    def resolve_target(self, target, span, target_node=None):
        if target in self.registered:
            return self.registered[target]
        target_name = target or "Dynamic Step"
        node_id = f"unknown:step:{target_name}"
        self.add_node({"id": node_id, "kind": "unknown", "name": target_name, "span": span})
        if target:
            message = f"Step {target} is not registered in this Flow"
        else:
            message = self.target_failures.get(target_node, "Dex transition target must be a registered Step instance, a class with one registered instance, or a StepRef with a string literal")
        self.error("unknown_step_target", message, span)
        return node_id

    def dynamic_target(self, message, node):
        span = self.span(node)
        self.add_node({"id": f"unknown:step:{span['startLine']}", "kind": "unknown", "name": "Dynamic Step", "span": span})
        self.error("dynamic_step_target", message, span)

    def resource_for(self, expression, owner_id):
        value, _ = self.resolved_value(expression, self.current_frame)
        if value in self.resource_calls:
            return self.resource_calls[value]
        if isinstance(expression, ast.Name):
            return self.resources.get(expression.id)
        if isinstance(expression, ast.Attribute):
            if isinstance(expression.value, ast.Name) and expression.value.id == "self":
                owner_step = owner_id.split(":", 1)[1] if ":" in owner_id else ""
                if owner_step.startswith("wait:"):
                    owner_step = owner_step.split(":", 1)[1]
                wired = self.step_resources.get(owner_step, {}).get(expression.attr)
                if wired:
                    return wired
                return self.resources.get(expression.attr) or self.resources.get(f"{next(iter(self.flow_classes), '')}.{expression.attr}")
            return self.resources.get(expression.attr)
        return None

    def registration_target(self, expression):
        """Resolve one get_steps argument.

        Returns (step_type, instance). The instance is None for a Connector factory
        Step. An empty step_type means the registration is not static; None means
        a diagnostic was already reported.
        """
        node, frame = self.resolved_value(expression, EvaluationFrame())
        if isinstance(node, ast.Call) and self.is_dex_reference(node.func, "StepRef"):
            self.dynamic_target("registered Step must be a Step instance or Connector factory, not a StepRef", expression)
            return None, None
        connector_target = self.connector_step_target(node) if isinstance(node, ast.Call) else None
        if connector_target:
            return connector_target, None
        declaration = self.constructed_class(node, frame) if isinstance(node, ast.Call) else None
        if declaration is not None and (self.local_step_base(declaration) or (declaration.name in self.step_classes and self.has_unknown_bases(declaration, "Step"))):
            bases = ", ".join(self.unparse(base) for base in declaration.bases)
            self.error("step_inheritance_unsupported", f"Step class {declaration.name} extends {bases}; the analyzer reads Step methods only from classes that extend Step directly", self.span(expression))
            return None, None
        instance = self.step_instance_value(node, frame)
        if instance is None:
            return "", None
        return self.instance_step_type(instance, report_errors=True) or "", instance

    def step_target(self, expression):
        node, frame = self.resolved_value(expression, self.current_frame)
        if isinstance(node, ast.Call) and self.is_dex_reference(node.func, "StepRef"):
            return self.step_reference_type(node)
        connector_target = self.connector_step_target(node) if isinstance(node, ast.Call) else None
        if connector_target:
            return connector_target
        if isinstance(node, ast.ClassDef):
            return self.class_step_target(node, expression)
        instance = self.step_instance_value(node, frame)
        if instance is None:
            return None
        step_type = self.registered_identities.get(instance.identity)
        if step_type is None:
            self.target_failures[expression] = "Step instance is not the registered instance; target the registered instance, its class, or a StepRef"
        return step_type

    def class_step_target(self, declaration, expression):
        if self.step_classes.get(declaration.name) is not declaration:
            return None
        candidates = [step_type for step_type, instance in self.step_instances.items() if instance.declaration is declaration]
        if len(candidates) == 1:
            return candidates[0]
        if candidates:
            self.target_failures[expression] = f"Step class {declaration.name} has {len(candidates)} registered instances; target a registered instance or a StepRef"
        else:
            self.target_failures[expression] = f"Step class {declaration.name} has no registered instance"
        return None

    def custom_type_name(self, class_node, method_name, fallback, report_problem=True):
        method = self.method(class_node, method_name)
        if method:
            for statement in method.body:
                if isinstance(statement, ast.Return) and isinstance(statement.value, ast.Constant) and isinstance(statement.value.value, str):
                    return statement.value.value or fallback
            if report_problem:
                self.error("dynamic_type_name", f"{method_name} must return a static string", self.span(method))
        return fallback

    def target_attribute(self, expression):
        if isinstance(expression, ast.Attribute) and isinstance(expression.value, ast.Name) and expression.value.id == "self":
            return expression.attr
        return None

    def method(self, class_node, name):
        for statement in class_node.body:
            if isinstance(statement, (ast.FunctionDef, ast.AsyncFunctionDef)) and statement.name == name:
                return statement
        return None

    def module_constant(self, name):
        for statement in self.tree.body:
            if isinstance(statement, ast.Assign) and len(statement.targets) == 1 and isinstance(statement.targets[0], ast.Name) and statement.targets[0].id == name:
                if isinstance(statement.value, ast.Constant) and isinstance(statement.value.value, str):
                    return statement.value.value
        return None

    def class_constant(self, class_name, name):
        class_node = self.classes.get(class_name)
        if class_node is None:
            return None
        for statement in class_node.body:
            if isinstance(statement, ast.Assign) and len(statement.targets) == 1 and isinstance(statement.targets[0], ast.Name) and statement.targets[0].id == name:
                if isinstance(statement.value, ast.Constant) and isinstance(statement.value.value, str):
                    return statement.value.value
        return None

    def symbol(self, expression):
        if isinstance(expression, ast.Name):
            return self.imports.get(expression.id, expression.id)
        if isinstance(expression, ast.Attribute):
            prefix = self.symbol(expression.value)
            if prefix in self.module_aliases:
                return expression.attr
            return f"{prefix}.{expression.attr}" if prefix else expression.attr
        if isinstance(expression, ast.Subscript):
            return self.symbol(expression.value)
        return ""

    def is_dex_reference(self, expression, expected):
        if isinstance(expression, ast.Subscript):
            return self.is_dex_reference(expression.value, expected)
        if isinstance(expression, ast.Name):
            return self.imports.get(expression.id) == expected
        if isinstance(expression, ast.Attribute) and isinstance(expression.value, ast.Name):
            return expression.value.id in self.module_aliases and expression.attr == expected
        return False

    def resource_kind(self, name):
        short = name.rsplit(".", 1)[-1]
        if short in {"Attribute", "AttributeMap"}:
            return "attribute"
        if short in {"Channel", "ChannelMap", "Join"}:
            return "channel"
        if short == "Stream":
            return "stream"
        return None

    def resource_details(self, call):
        short = self.symbol(call.func).rsplit(".", 1)[-1]
        value_type = "unknown"
        explicit_type = self.argument_value(call, "value_type", 1)
        if explicit_type is not None:
            value_type = self.unparse(explicit_type)
            if value_type == "type(None)":
                value_type = "None"
        elif isinstance(call.func, ast.Subscript):
            value_type = self.unparse(call.func.slice)
        return {"valueType": value_type or "unknown", "map": short in {"AttributeMap", "ChannelMap", "Join"}}

    def record_join_resource(self, call, node_id):
        if self.symbol(call.func).rsplit(".", 1)[-1] == "Join":
            self.join_resources.add(node_id)

    def is_join_call(self, expression, methods):
        return (
            isinstance(expression, ast.Call)
            and isinstance(expression.func, ast.Attribute)
            and expression.func.attr in methods
            and self.resource_for(expression.func.value, "") in self.join_resources
        )

    def join_fork_movements(self, call):
        """Return the branch movements, then the join movement, built by one Join fork call."""
        keywords = {keyword.arg: keyword.value for keyword in call.keywords if keyword.arg}
        branch_builders = keywords.get("branch_builders", call.args[1] if len(call.args) > 1 else None)
        join_builder = keywords.get("join_builder", call.args[2] if len(call.args) > 2 else None)
        movements = []
        if isinstance(branch_builders, (ast.List, ast.Tuple)):
            for builder in branch_builders.elts:
                movements.extend(self.join_builder_movements(builder, ""))
        elif isinstance(branch_builders, (ast.ListComp, ast.GeneratorExp)):
            movements.extend(self.join_builder_movements(branch_builders.elt, "×N"))
        else:
            self.dynamic_target("Join fork branch builders must be a list literal or a comprehension", branch_builders or call)
        if join_builder is None:
            self.dynamic_target("Join fork must pass a join builder", call)
        else:
            movements.extend(self.join_builder_movements(join_builder, ""))
        return movements

    def join_builder_movements(self, builder, multiplicity):
        expression = self.join_builder_movement_expression(builder)
        movement = self.parse_movement(expression, "") if expression is not None else None
        if movement is None:
            self.dynamic_target("Join fork builders must be lambdas or module functions that return StepMovement.of", builder)
            return []
        movement["multiplicity"] = multiplicity
        movement["hasExactMultiplicity"] = True
        return [movement]

    def join_builder_movement_expression(self, builder):
        if isinstance(builder, ast.Lambda):
            return builder.body
        if isinstance(builder, ast.Name):
            return self.function_return_value(self.functions.get(builder.id))
        if isinstance(builder, ast.Call) and isinstance(builder.func, ast.Name):
            factory_result = self.function_return_value(self.functions.get(builder.func.id))
            if isinstance(factory_result, ast.Lambda):
                return factory_result.body
        return None

    def function_return_value(self, function):
        if function is None:
            return None
        for statement in function.body:
            if isinstance(statement, ast.Return) and statement.value is not None:
                return statement.value
        return None

    def resource_edge_kind(self, method, phase):
        if phase == "wait_for" and method in CHANNEL_WAIT_METHODS | JOIN_WAIT_METHODS:
            return "wait_condition"
        if method in {"get", "size", "map_size", "all_instance_keys", "get_map_size", "get_all_instance_keys", "results", "pending_messages", "find_pending_message", "branch_results", "remaining_branch_results"}:
            return "resource_read"
        if method in {"set", "delete", "write"}:
            return "resource_write"
        if method in {"publish", "end_branch", "report_branch_result"}:
            return "resource_publish"
        return None

    def add_node(self, node):
        if node["id"] in self.node_ids:
            return
        self.node_ids.add(node["id"])
        self.graph["nodes"].append(node)

    def add_edge(self, kind, source, target, label="", condition="", multiplicity="", span=None, metadata=None):
        edge = {"kind": kind, "from": source, "to": target}
        if label:
            edge["label"] = label
        if condition:
            edge["condition"] = condition
        if multiplicity:
            edge["multiplicity"] = multiplicity
        if span:
            edge["span"] = span
        if metadata:
            edge["metadata"] = metadata
        self.graph["edges"].append(edge)

    def error(self, code, message, span=None):
        diagnostic = {"severity": "error", "code": code, "message": message}
        if span:
            diagnostic["span"] = span
        if diagnostic not in self.graph["diagnostics"]:
            self.graph["diagnostics"].append(diagnostic)
        self.graph["valid"] = False

    def warning(self, code, message, span=None):
        diagnostic = {"severity": "warning", "code": code, "message": message}
        if span:
            diagnostic["span"] = span
        if diagnostic not in self.graph["diagnostics"]:
            self.graph["diagnostics"].append(diagnostic)

    def span(self, node):
        return {
            "startLine": getattr(node, "lineno", 1),
            "startColumn": getattr(node, "col_offset", 0) + 1,
            "endLine": getattr(node, "end_lineno", getattr(node, "lineno", 1)),
            "endColumn": getattr(node, "end_col_offset", getattr(node, "col_offset", 0)) + 1,
        }

    def syntax_span(self, error):
        return {
            "startLine": error.lineno or 1,
            "startColumn": error.offset or 1,
            "endLine": error.end_lineno or error.lineno or 1,
            "endColumn": error.end_offset or error.offset or 1,
        }

    def unparse(self, node):
        if node is None:
            return ""
        try:
            return ast.unparse(node)
        except Exception:
            return "condition"

    def combine(self, parent, child):
        return child if not parent else f"{parent} and {child}"


def main():
    request = json.load(sys.stdin)
    analyzer = Analyzer(request["path"], request["source"], request.get("flowType", ""))
    analyzer.declared_lock_missing_severity = request.get("declaredLockMissingSeverity", "warning")
    graph = analyzer.analyze()
    result = analyzer.connector_analysis_result(graph)
    result.update(analyzer.metadata_analysis_result())
    result["methodExternalCalls"] = analyzer.method_external_calls
    json.dump(result, sys.stdout, ensure_ascii=False, separators=(",", ":"))


main()
