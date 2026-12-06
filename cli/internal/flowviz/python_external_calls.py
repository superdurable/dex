# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import ast
import builtins
import datetime
import decimal
import os
import sys

# Standard-library modules whose functions and objects do no I/O; PYTHON_DENIED_STANDARD_LIBRARY_CALLS lists exceptions.
PYTHON_PURE_STANDARD_LIBRARY_MODULES = {
    "abc", "base64", "binascii", "bisect", "calendar", "cmath", "collections", "contextlib", "copy",
    "dataclasses", "datetime", "decimal", "difflib", "enum", "fractions", "functools", "hashlib", "heapq",
    "hmac", "html", "ipaddress", "itertools", "json", "keyword", "logging", "math", "numbers", "operator",
    "random", "re", "statistics", "string", "struct", "textwrap", "time", "types", "typing",
    "typing_extensions", "unicodedata", "urllib.parse", "uuid", "zlib", "zoneinfo",
}

# These read or write files, block, or read host state.
PYTHON_DENIED_STANDARD_LIBRARY_CALLS = {
    "json.load", "json.dump", "time.sleep", "uuid.uuid1", "uuid.getnode",
}

# Single I/O-free functions of modules that otherwise do I/O.
PYTHON_PURE_STANDARD_LIBRARY_CALLS = {
    "os.getenv", "os.environ.get", "os.path.basename", "os.path.dirname", "os.path.join",
    "os.path.normpath", "os.path.splitext", "io.BytesIO", "io.StringIO", "asyncio.gather",
}

# Dex SDK names that reach the Dex server, files, or other processes.
PYTHON_DEX_EXTERNAL_NAMES = {
    "Client", "AsyncClient", "Worker", "AsyncWorker", "BlobCache", "open_blob_cache",
    "FileCredential", "ApiKeyCredential", "FilePayloadEncryptionKeyProvider",
}

PYTHON_EXTERNAL_BUILTINS = {
    "open", "input", "print", "breakpoint", "exit", "quit", "help",
    "getattr", "setattr", "delattr", "exec", "eval", "compile", "__import__", "globals", "locals", "vars",
}

# Printing writes locally and reaches no external system, so dexcli cannot tell whether it matters.
PYTHON_UNCERTAIN_BUILTINS = {"print"}

# Third-party packages that do network or database I/O; other third-party packages may be pure.
PYTHON_KNOWN_IO_PACKAGES = {
    "aiohttp", "anthropic", "boto3", "botocore", "elasticsearch", "google", "grpc", "httpx", "kafka", "openai",
    "paramiko", "pika", "psycopg", "psycopg2", "pymongo", "pymysql", "redis", "requests", "slack_sdk", "smtplib",
    "sqlalchemy", "stripe", "twilio", "urllib3", "websocket", "websockets",
}

# Methods of built-in values, dates, and decimals, which a Step input or a literal may hold.
PYTHON_VALUE_METHODS = {
    name
    for value_type in (
        str, bytes, bytearray, list, dict, set, frozenset, tuple, int, float, complex, bool,
        datetime.datetime, datetime.date, datetime.time, datetime.timedelta, decimal.Decimal,
    )
    for name in dir(value_type)
    if not name.startswith("_")
}

# Positional arguments that these callables call.
PYTHON_CALLABLE_ARGUMENTS = {
    "map": 0, "filter": 0, "functools.partial": 0, "functools.reduce": 0, "itertools.starmap": 0,
    "itertools.filterfalse": 0, "itertools.takewhile": 0, "itertools.dropwhile": 0,
}

# Callables that call their key= argument; a list's sort method does too.
PYTHON_KEY_CALLABLES = {
    "sorted", "min", "max", "heapq.nlargest", "heapq.nsmallest", "itertools.groupby",
    "bisect.bisect", "bisect.bisect_left", "bisect.bisect_right", "bisect.insort", "bisect.insort_left", "bisect.insort_right",
}

# Resource methods that return application values; other resource methods return Dex SDK objects.
PYTHON_RESOURCE_VALUE_METHODS = {"get", "results"}

PYTHON_MAXIMUM_HELPER_DEPTH = 6

DATA = "data"
# SDK values are Dex SDK or pure standard-library objects; every method of one is allowed.
SDK = "sdk"
CONTEXT = "context"
OPAQUE = "opaque"
LOCAL_FUNCTION = "local_function"
# A value whose kind depends on itself, such as value = value.strip(); other bindings decide it.
CYCLE = "cycle"
# Asks helper_call_with_kinds to infer the result kind from the helper's returns.
RETURNED_KIND = "returned_kind"

# Directories that hold installed packages, never project modules.
PYTHON_INSTALLED_PACKAGE_DIRECTORIES = {"site-packages", "dist-packages", ".venv", "venv", "node_modules", "__pycache__"}
PYTHON_MAXIMUM_REEXPORT_DEPTH = 4


class UncertainCallee(str):
    # A possible external call that may be pure, such as a third-party library call.
    pass


def callee_like(text, inner):
    # Returns text with the certainty of inner, the call it reports through a helper.
    return UncertainCallee(text) if isinstance(inner, UncertainCallee) else text


class ExternalCallScope:
    # One function being checked: the class that self names, and the kind of each parameter.
    def __init__(self, function, self_kind, parameter_kinds, depth):
        self.function = function
        self.self_kind = self_kind
        self.parameter_kinds = parameter_kinds
        self.depth = depth


class ExternalCallAnalyzer:
    def initialize_external_calls(self):
        self.method_external_calls = []
        # Helper results keyed by function and parameter kinds; only exact results are cached.
        self.helper_external_call_results = {}
        self.helpers_in_progress = set()
        self.kinds_in_progress = set()
        self.pending_method_external_calls = []
        # Opaque while checking a project-module constructor whose caller passes opaque arguments.
        self.default_parameter_kind = DATA
        self.external_call_owner_id = ""
        # Parsed project modules by absolute path, shared with every module analyzer; None marks an unreadable module.
        self.project_module_analyzers = {}

    def defer_method_external_calls(self, owner_id, step_class, phase):
        self.pending_method_external_calls.append((owner_id, step_class, phase, self.current_frame))

    # Checks only Step methods that share a lock with an RPC; other methods get no marker, meaning unchecked.
    def record_deferred_method_external_calls(self):
        method_locks = {}
        rpc_locks = set()
        for edge in self.graph["edges"]:
            if edge["kind"] != "resource_lock":
                continue
            phase = edge.get("metadata", {}).get("phase")
            if phase == "rpc":
                rpc_locks.add(edge["to"])
            elif phase in ("execute", "wait_for"):
                method_locks.setdefault((edge["from"], phase), set()).add(edge["to"])
        step_frame = self.current_frame
        for owner_id, step_class, phase, frame in self.pending_method_external_calls:
            if not method_locks.get((owner_id, phase), set()) & rpc_locks:
                continue
            self.current_frame = frame
            try:
                self.record_method_external_calls(owner_id, step_class, phase)
            except RecursionError:
                self.kinds_in_progress.clear()
                self.helpers_in_progress.clear()
                self.add_method_external_calls(owner_id, phase, [self.external_call_entry(UncertainCallee(f"code dexcli cannot read ({phase} nests too deeply)"), step_class)])
        self.current_frame = step_frame

    def record_method_external_calls(self, owner_id, step_class, phase):
        method = self.method(step_class, phase)
        if method is None:
            if phase in self.scope_bindings.get(step_class, {}):
                self.add_method_external_calls(owner_id, phase, [self.external_call_entry(UncertainCallee(f"code dexcli cannot read ({phase} is assigned, not defined)"), step_class)])
            return
        for decorator in method.decorator_list:
            if not self.is_followed_step_method_decorator(decorator):
                self.add_method_external_calls(owner_id, phase, [self.external_call_entry(UncertainCallee(f"code dexcli cannot read ({phase} has decorator {self.unparse(decorator)})"), decorator)])
                return
        positional = [*method.args.posonlyargs, *method.args.args]
        is_static = any(isinstance(decorator, ast.Name) and decorator.id == "staticmethod" for decorator in method.decorator_list)
        parameter_kinds = {}
        if not is_static and positional:
            positional = positional[1:]
        for index, parameter in enumerate(positional):
            parameter_kinds[parameter.arg] = CONTEXT if index == 0 else DATA
        scope = ExternalCallScope(method, ("class", step_class.name), parameter_kinds, 0)
        self.external_call_owner_id = owner_id
        calls, _ = self.function_external_calls(scope, first_only=False)
        self.add_method_external_calls(owner_id, phase, calls)

    def add_method_external_calls(self, owner_id, phase, calls):
        self.method_external_calls.append({"nodeId": owner_id, "phase": phase, "calls": calls})

    def external_call_entry(self, callee, node):
        entry = {"callee": str(callee), "span": self.span(node)}
        if isinstance(callee, UncertainCallee):
            entry["certainty"] = "uncertain"
        return entry

    def is_followed_step_method_decorator(self, decorator):
        if isinstance(decorator, ast.Name) and decorator.id == "staticmethod":
            return True
        return not isinstance(decorator, ast.Call) and self.imported_name(decorator) in {"typing.override", "typing_extensions.override", "typing.final", "typing_extensions.final"}

    # Returns the possible external calls of scope.function in source order, and whether the result is exact.
    def function_external_calls(self, scope, first_only):
        calls = sorted(
            (node for statement in scope.function.body for node in ast.walk(statement) if isinstance(node, ast.Call)),
            key=lambda call: (call.lineno, call.col_offset),
        )
        found = []
        is_exact = True
        for call in calls:
            callee, _, call_is_exact = self.classify_call(call.func, call.args, call.keywords, scope)
            is_exact = is_exact and call_is_exact
            if callee is not None:
                found.append(self.external_call_entry(callee, call))
            for argument in self.called_arguments(call, scope):
                callee, _, argument_is_exact = self.classify_call(argument, [], [], scope)
                is_exact = is_exact and argument_is_exact
                if callee is not None:
                    found.append(self.external_call_entry(callee, argument))
            # A helper scan keeps looking past uncertain calls, so a later definite call still gives the warning.
            if first_only and any("certainty" not in entry for entry in found):
                break
        return found, is_exact

    def called_arguments(self, call, scope):
        name = self.callable_qualified_name(call.func)
        arguments = []
        if name in PYTHON_KEY_CALLABLES or (isinstance(call.func, ast.Attribute) and call.func.attr == "sort"):
            arguments = [keyword.value for keyword in call.keywords if keyword.arg == "key"]
        position = PYTHON_CALLABLE_ARGUMENTS.get(name)
        if position is not None and len(call.args) > position:
            arguments.append(call.args[position])
        return [argument for argument in arguments if not isinstance(argument, ast.Lambda)]

    def callable_qualified_name(self, expression):
        if isinstance(expression, ast.Name) and self.is_builtin_name(expression):
            return expression.id
        return self.qualified_import_name(expression)

    # Returns (external callee or None, kind of the call result, whether the answer is exact).
    def classify_call(self, function, arguments, keywords, scope):
        callee = self.unparse(function)
        if isinstance(function, ast.Lambda):
            return None, DATA, True
        qualified = self.qualified_import_name(function)
        if qualified is not None:
            if qualified == "dex" or qualified.startswith("dex."):
                if qualified.rsplit(".", 1)[-1] in PYTHON_DEX_EXTERNAL_NAMES:
                    return callee, OPAQUE, True
                return None, SDK, True
            if self.is_pure_standard_library_call(qualified):
                return None, SDK, True
            if qualified == "builtins.print":
                return UncertainCallee(callee), OPAQUE, True
            target = self.project_module_target(qualified)
            if target is not None:
                return self.project_module_call(callee, target, arguments, keywords, scope)
            return self.imported_callee(callee, qualified), OPAQUE, True
        if isinstance(function, ast.Name):
            return self.classify_name_call(function, arguments, keywords, scope)
        if isinstance(function, ast.Attribute):
            return self.classify_method_call(function, arguments, keywords, scope)
        return callee, OPAQUE, True

    def classify_name_call(self, function, arguments, keywords, scope):
        callee = function.id
        if self.is_builtin_name(function):
            if function.id in PYTHON_UNCERTAIN_BUILTINS:
                return UncertainCallee(callee), OPAQUE, True
            if function.id in PYTHON_EXTERNAL_BUILTINS:
                return callee, OPAQUE, True
            return None, DATA, True
        binding_scope = self.binding_scope(function)
        if binding_scope is self.tree:
            binding = self.static_binding(self.tree, function.id)
            if isinstance(binding, (ast.FunctionDef, ast.AsyncFunctionDef)):
                return self.helper_call(callee, binding, None, arguments, keywords, scope, RETURNED_KIND)
            if isinstance(binding, ast.ClassDef):
                return self.construction_call(callee, binding, arguments, keywords, scope)
            return callee, OPAQUE, True
        if self.value_kind(function, scope) == LOCAL_FUNCTION:
            for argument in [*arguments, *(keyword.value for keyword in keywords)]:
                if self.value_kind(argument, scope) == OPAQUE:
                    return f"{callee} (passes {self.unparse(argument)})", OPAQUE, True
            return None, DATA, True
        return callee, OPAQUE, True

    def classify_method_call(self, function, arguments, keywords, scope):
        callee = self.unparse(function)
        receiver = function.value
        if self.is_resource_receiver(receiver, scope):
            return None, DATA if function.attr in PYTHON_RESOURCE_VALUE_METHODS else SDK, True
        receiver_kind = self.value_kind(receiver, scope)
        if receiver_kind == CYCLE:
            # The outer evaluation of this receiver decides the call.
            return None, CYCLE, False
        if receiver_kind in (SDK, CONTEXT):
            return None, SDK if receiver_kind == SDK else DATA, True
        if receiver_kind == DATA:
            if function.attr in PYTHON_VALUE_METHODS:
                return None, DATA, True
            return self.module_method_call(callee, function.attr, arguments, keywords, scope)
        if isinstance(receiver_kind, tuple):
            declaration = self.classes.get(receiver_kind[1])
            method = self.method(declaration, function.attr) if declaration is not None else None
            if method is not None:
                is_static = any(isinstance(decorator, ast.Name) and decorator.id == "staticmethod" for decorator in method.decorator_list)
                return self.helper_call(callee, method, None if is_static else receiver_kind, arguments, keywords, scope, DATA)
        return (UncertainCallee(callee) if self.is_uncertain_receiver(receiver, scope, 0) else callee), OPAQUE, True

    # A method of a data value is pure when every same-module class that defines it is pure.
    def module_method_call(self, callee, name, arguments, keywords, scope):
        methods = [(declaration, self.method(declaration, name)) for declaration in self.classes.values()]
        methods = [(declaration, method) for declaration, method in methods if method is not None]
        if not methods:
            # Data holds no service, but another module's class may define this method.
            return UncertainCallee(callee), OPAQUE, True
        is_exact = True
        uncertain = None
        for declaration, method in methods:
            external, _, method_is_exact = self.helper_call(callee, method, ("class", declaration.name), arguments, keywords, scope, DATA)
            is_exact = is_exact and method_is_exact
            if external is not None and not isinstance(external, UncertainCallee):
                return external, OPAQUE, is_exact
            uncertain = uncertain or external
        return (uncertain, OPAQUE, is_exact) if uncertain is not None else (None, DATA, is_exact)

    # Construction runs the metaclass __call__, then __new__, __init__, and __post_init__ found along the bases.
    def construction_call(self, callee, declaration, arguments, keywords, scope):
        classes = self.same_file_class_chain(declaration)
        if classes is None:
            return UncertainCallee(f"{callee} (a constructor dexcli cannot read)"), OPAQUE, True
        constructors = []
        for metaclass in (keyword.value for chained in classes[0] for keyword in chained.keywords if keyword.arg == "metaclass"):
            metaclass_declaration = self.static_binding(self.tree, metaclass.id) if isinstance(metaclass, ast.Name) else None
            if not isinstance(metaclass_declaration, ast.ClassDef):
                qualified = self.qualified_import_name(metaclass)
                if qualified is None or not self.is_pure_standard_library_call(qualified):
                    return UncertainCallee(f"{callee} (a constructor dexcli cannot read)"), OPAQUE, True
                continue
            metaclass_chain = self.same_file_class_chain(metaclass_declaration)
            if metaclass_chain is None:
                return UncertainCallee(f"{callee} (a constructor dexcli cannot read)"), OPAQUE, True
            constructors.extend(self.first_class_method(metaclass_chain, "__call__"))
        for name in ("__new__", "__init__", "__post_init__"):
            constructors.extend(self.first_class_method(classes, name))
        is_exact = True
        uncertain = None
        for owner, method in constructors:
            passes_arguments = method.name != "__post_init__"
            external, _, method_is_exact = self.helper_call(
                callee, method, ("class", owner.name), arguments if passes_arguments else [], keywords if passes_arguments else [], scope, DATA,
            )
            is_exact = is_exact and method_is_exact
            if external is not None and not isinstance(external, UncertainCallee):
                return external, OPAQUE, is_exact
            uncertain = uncertain or external
        if uncertain is not None:
            return uncertain, OPAQUE, is_exact
        return None, ("class", declaration.name), is_exact

    # Single inheritance runs the first definition; multiple inheritance checks every definition, since super() may chain them.
    def first_class_method(self, chain, name):
        classes, has_multiple_inheritance = chain
        methods = [(declaration, self.method(declaration, name)) for declaration in classes]
        methods = [(declaration, method) for declaration, method in methods if method is not None]
        return methods if has_multiple_inheritance else methods[:1]

    # Returns (same-file classes in C3 order, whether any has several same-file bases), or None when a base may construct with I/O.
    def same_file_class_chain(self, declaration):
        local_bases = {}
        pending = [declaration]
        while pending:
            current = pending.pop()
            if current in local_bases:
                continue
            local_bases[current] = []
            for base in current.bases:
                base = base.value if isinstance(base, ast.Subscript) else base
                binding = self.static_binding(self.tree, base.id) if isinstance(base, ast.Name) else None
                if isinstance(binding, ast.ClassDef):
                    local_bases[current].append(binding)
                    pending.append(binding)
                elif not self.is_constructor_free_base(base):
                    return None
        has_multiple_inheritance = any(len(bases) > 1 for bases in local_bases.values())
        order = self.c3_class_order(declaration, local_bases, set())
        if order is None:
            # No consistent C3 order, or a base cycle: every class is a candidate.
            return list(local_bases), True
        return order, has_multiple_inheritance

    def c3_class_order(self, declaration, local_bases, visiting):
        if declaration in visiting:
            return None
        visiting.add(declaration)
        sequences = []
        for base in local_bases[declaration]:
            base_order = self.c3_class_order(base, local_bases, visiting)
            if base_order is None:
                return None
            sequences.append(base_order)
        visiting.discard(declaration)
        sequences.append(list(local_bases[declaration]))
        order = [declaration]
        while any(sequences):
            sequences = [sequence for sequence in sequences if sequence]
            head = next((sequence[0] for sequence in sequences if not any(sequence[0] in other[1:] for other in sequences)), None)
            if head is None:
                return None
            order.append(head)
            sequences = [sequence[1:] if sequence[0] is head else sequence for sequence in sequences]
        return order

    # Built-in, pure standard-library, and Dex SDK bases construct without I/O.
    def is_constructor_free_base(self, base):
        if self.is_builtin_name(base):
            return True
        qualified = self.qualified_import_name(base)
        return qualified is not None and self.is_allowed_qualified_value(qualified)

    def helper_call(self, callee, function, self_kind, arguments, keywords, scope, result_kind):
        parameter_kinds = self.helper_parameter_kinds(function, self_kind, arguments, keywords, scope)
        return self.helper_call_with_kinds(callee, function, self_kind, parameter_kinds, scope.depth, result_kind)

    # result_kind RETURNED_KIND infers the kind from the helper's return statements.
    def helper_call_with_kinds(self, callee, function, self_kind, parameter_kinds, depth, result_kind):
        # Step fields and resources resolve per Step node, so the node is part of the key.
        key = (self.external_call_owner_id, function, self_kind, tuple(sorted(parameter_kinds.items())))
        helper_scope = ExternalCallScope(function, self_kind, parameter_kinds, depth + 1)
        cached = self.helper_external_call_results.get(key, False)
        if cached is not False:
            if cached:
                return callee_like(f"{callee} (calls {cached})", cached), OPAQUE, True
            return None, self.helper_result_kind(helper_scope, result_kind), True
        if key in self.helpers_in_progress:
            return None, DATA if result_kind == RETURNED_KIND else result_kind, False
        if depth + 1 > PYTHON_MAXIMUM_HELPER_DEPTH:
            return UncertainCallee(f"{callee} (calls a helper chain deeper than dexcli follows)"), OPAQUE, False
        self.helpers_in_progress.add(key)
        calls, is_exact = self.function_external_calls(helper_scope, first_only=True)
        self.helpers_in_progress.discard(key)
        inner = None
        if calls:
            chosen = next((entry for entry in calls if "certainty" not in entry), calls[0])
            inner = UncertainCallee(chosen["callee"]) if chosen.get("certainty") else chosen["callee"]
        if is_exact:
            self.helper_external_call_results[key] = inner
        if inner is None:
            return None, self.helper_result_kind(helper_scope, result_kind), is_exact
        return callee_like(f"{callee} (calls {inner})", inner), OPAQUE, is_exact

    # A clean helper returns an SDK value when every return is one, such as a Channel; opaque when any return is unknown.
    def helper_result_kind(self, helper_scope, result_kind):
        if result_kind != RETURNED_KIND:
            return result_kind
        returns = [statement.value for statement in self.function_returns(helper_scope.function) if statement.value is not None]
        if not returns:
            return DATA
        key = ("returns", helper_scope.function, tuple(sorted(helper_scope.parameter_kinds.items())))
        if key in self.kinds_in_progress:
            return DATA
        self.kinds_in_progress.add(key)
        try:
            kind = self.combined_kind([self.value_kind(value, helper_scope) for value in returns])
        finally:
            self.kinds_in_progress.discard(key)
        # An unknown return path, such as a module-level client, keeps its methods external.
        if kind in (SDK, OPAQUE):
            return kind
        return DATA

    # defaults_analyzer reads default values in the callee's module, which may differ from the caller's.
    def helper_parameter_kinds(self, function, self_kind, arguments, keywords, scope, defaults_analyzer=None):
        all_positional = [*function.args.posonlyargs, *function.args.args]
        positional = all_positional[1:] if self_kind is not None and all_positional else all_positional
        kinds = {}
        for parameter in [*positional, *function.args.kwonlyargs]:
            kinds[parameter.arg] = self.default_parameter_kind
        defaults_analyzer = defaults_analyzer or self
        positional_defaults = function.args.defaults
        for parameter, default in zip(all_positional[len(all_positional) - len(positional_defaults):], positional_defaults):
            if parameter.arg in kinds:
                kinds[parameter.arg] = defaults_analyzer.default_value_kind(default)
        for parameter, default in zip(function.args.kwonlyargs, function.args.kw_defaults):
            if default is not None:
                kinds[parameter.arg] = defaults_analyzer.default_value_kind(default)
        extra_kinds = []
        for index, argument in enumerate(arguments):
            if isinstance(argument, ast.Starred):
                # An unpacked argument may fill any parameter with any value.
                extra_kinds.append(OPAQUE)
                continue
            kind = self.argument_kind(argument, scope)
            if index < len(positional):
                kinds[positional[index].arg] = kind
            else:
                extra_kinds.append(kind)
        for keyword in keywords:
            kind = self.argument_kind(keyword.value, scope) if keyword.arg is not None else OPAQUE
            if keyword.arg in kinds:
                kinds[keyword.arg] = kind
            else:
                extra_kinds.append(kind)
        # Unmatched arguments may land in any parameter.
        if any(kind != DATA for kind in extra_kinds):
            for name in kinds:
                kinds[name] = OPAQUE
        for parameter in (function.args.vararg, function.args.kwarg):
            if parameter is not None:
                kinds[parameter.arg] = OPAQUE if any(kind != DATA for kind in extra_kinds) else DATA
        return kinds

    # A default value is data or a Dex SDK value only when its module builds it from allowed calls.
    def default_value_kind(self, default):
        kind = self.module_value_kind(default)
        return kind if kind in (DATA, SDK) else OPAQUE

    # A helper argument still being resolved is checked as opaque, never as data.
    def argument_kind(self, argument, scope):
        kind = self.value_kind(argument, scope)
        return OPAQUE if kind == CYCLE else kind

    def is_resource_receiver(self, receiver, scope):
        if isinstance(receiver, ast.Name) and receiver.id == "self" and scope.self_kind is not None:
            return False
        if isinstance(receiver, ast.Attribute) and isinstance(receiver.value, ast.Name) and receiver.value.id == "self":
            declaration = self.classes.get(scope.self_kind[1]) if scope.self_kind is not None else None
            if declaration is None or (declaration not in self.step_classes.values() and declaration is not self.flow_class):
                return False
        if isinstance(receiver, ast.Name) and self.binding_scope(receiver) is not self.tree:
            return False
        return self.resource_for(receiver, self.external_call_owner_id) is not None

    # Kinds: DATA, SDK, CONTEXT, OPAQUE, LOCAL_FUNCTION, or ("class", name) for self or an instance of a module class.
    def value_kind(self, expression, scope):
        key = (expression, scope.function, scope.self_kind, tuple(sorted(scope.parameter_kinds.items())))
        if key in self.kinds_in_progress:
            return CYCLE
        self.kinds_in_progress.add(key)
        try:
            return self.expression_kind(expression, scope)
        finally:
            self.kinds_in_progress.discard(key)

    def expression_kind(self, expression, scope):
        if isinstance(expression, (ast.List, ast.Tuple, ast.Set)) and expression.elts:
            # A sequence of Dex SDK values, such as a tuple of Channels, keeps their methods.
            element_kinds = [self.value_kind(element, scope) for element in expression.elts]
            if all(kind == SDK for kind in element_kinds):
                return SDK
            return DATA
        if isinstance(expression, (ast.Constant, ast.JoinedStr, ast.List, ast.Tuple, ast.Set, ast.Dict, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp, ast.BinOp, ast.UnaryOp, ast.Compare)):
            return DATA
        if isinstance(expression, ast.BoolOp):
            return self.combined_kind([self.value_kind(value, scope) for value in expression.values])
        if isinstance(expression, ast.Lambda):
            return LOCAL_FUNCTION
        if isinstance(expression, (ast.Await, ast.NamedExpr, ast.Starred)):
            return self.value_kind(expression.value, scope)
        if isinstance(expression, ast.IfExp):
            return self.combined_kind([self.value_kind(expression.body, scope), self.value_kind(expression.orelse, scope)])
        if isinstance(expression, ast.Subscript):
            owner_kind = self.value_kind(expression.value, scope)
            if owner_kind == CYCLE:
                return CYCLE
            if owner_kind == SDK:
                return SDK
            return DATA if owner_kind in (DATA, CONTEXT) else OPAQUE
        if isinstance(expression, ast.Call):
            callee, kind, _ = self.classify_call(expression.func, expression.args, expression.keywords, scope)
            return OPAQUE if callee is not None else kind
        if isinstance(expression, ast.Name):
            return self.name_kind(expression, scope)
        if isinstance(expression, ast.Attribute):
            return self.attribute_kind(expression, scope)
        return OPAQUE

    def name_kind(self, name, scope):
        if name.id == "self" and scope.self_kind is not None and self.binding_scope(name) is scope.function:
            return scope.self_kind
        if self.is_builtin_name(name):
            return DATA
        qualified = self.qualified_import_name(name)
        if qualified is not None:
            return SDK if self.is_allowed_qualified_value(qualified) else self.project_module_value_kind(qualified)
        binding_scope = self.binding_scope(name)
        if binding_scope is self.tree:
            binding = self.static_binding(self.tree, name.id)
            if isinstance(binding, ast.ClassDef):
                return ("class", binding.name)
            if isinstance(binding, (ast.FunctionDef, ast.AsyncFunctionDef)):
                return OPAQUE
            statement = self.assignment_statement(self.tree, binding) if binding is not None else None
            if statement is None:
                return OPAQUE
            return self.module_value_kind(statement.value)
        if isinstance(binding_scope, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            bindings = self.scope_bindings.get(binding_scope, {}).get(name.id, [])
            return self.combined_kind([self.binding_kind(binding, binding_scope, scope) for binding in bindings])
        return OPAQUE

    # A module-level value is SDK or data only when every call that builds it is allowed.
    def module_value_kind(self, expression):
        module_scope = ExternalCallScope(self.tree, None, {}, PYTHON_MAXIMUM_HELPER_DEPTH)
        for node in ast.walk(expression):
            if isinstance(node, ast.Call) and self.classify_call(node.func, node.args, node.keywords, module_scope)[0] is not None:
                return OPAQUE
        return self.value_kind(expression, module_scope)

    def binding_kind(self, binding, binding_scope, scope):
        if isinstance(binding, ast.arg):
            if binding_scope is scope.function:
                return scope.parameter_kinds.get(binding.arg, OPAQUE)
            return DATA
        if isinstance(binding, (ast.FunctionDef, ast.AsyncFunctionDef)):
            return LOCAL_FUNCTION
        if isinstance(binding, ast.ExceptHandler):
            return DATA
        if not isinstance(binding, ast.Name):
            return OPAQUE
        target = binding
        parent = self.parents.get(target)
        while isinstance(parent, (ast.Tuple, ast.List, ast.Starred)):
            target, parent = parent, self.parents.get(parent)
        is_unpacked = target is not binding
        if isinstance(parent, (ast.Assign, ast.AnnAssign, ast.AugAssign, ast.NamedExpr)) and parent.value is not None:
            kind = self.value_kind(parent.value, scope)
        elif isinstance(parent, (ast.For, ast.AsyncFor, ast.comprehension)) and parent.target is target:
            kind = self.value_kind(parent.iter, scope)
            is_unpacked = True
        elif isinstance(parent, ast.withitem) and parent.optional_vars is target:
            kind = self.value_kind(parent.context_expr, scope)
        else:
            return OPAQUE
        if kind == CYCLE:
            return CYCLE
        if isinstance(parent, ast.AugAssign) and kind != OPAQUE:
            return DATA
        if is_unpacked:
            return DATA if kind in (DATA, SDK, CONTEXT) else OPAQUE
        return kind

    def attribute_kind(self, attribute, scope):
        qualified = self.qualified_import_name(attribute)
        if qualified is not None:
            return SDK if self.is_allowed_qualified_value(qualified) else self.project_module_value_kind(qualified)
        owner_kind = self.value_kind(attribute.value, scope)
        if owner_kind == CYCLE:
            return CYCLE
        if owner_kind in (DATA, CONTEXT):
            return DATA
        if owner_kind == SDK:
            return SDK
        if not isinstance(owner_kind, tuple):
            return OPAQUE
        if self.is_resource_receiver(attribute, scope):
            return SDK
        declaration = self.classes.get(owner_kind[1])
        if declaration is None:
            return OPAQUE
        if declaration in self.step_classes.values() or declaration is self.flow_class:
            return self.dex_field_kind(attribute)
        if isinstance(attribute.value, ast.Name) and self.static_binding(self.tree, attribute.value.id) is declaration:
            # A class attribute, such as an Enum member or a constant.
            return self.class_attribute_kind(declaration, attribute.attr)
        return self.instance_field_kind(declaration, attribute.attr)

    # A class attribute is data or an SDK value only when its class-body assignment builds it from allowed calls.
    # Any other binding of the name, such as a rebinding or del, keeps it opaque.
    def class_attribute_kind(self, declaration, name):
        if self.has_dynamic_attributes or name in self.foreign_attribute_stores:
            return OPAQUE
        bindings = self.scope_bindings.get(declaration, {}).get(name, [])
        statement = self.parents.get(bindings[0]) if len(bindings) == 1 else None
        if not isinstance(statement, (ast.Assign, ast.AnnAssign)) or statement.value is None or self.parents.get(statement) is not declaration:
            return OPAQUE
        if isinstance(statement, ast.Assign) and statement.targets != [bindings[0]]:
            return OPAQUE
        return self.default_value_kind(statement.value)

    # A Step or Flow field is data only when its stored value resolves; a Flow reference keeps its methods.
    def dex_field_kind(self, attribute):
        value, _ = self.resolved_value(attribute, self.current_frame)
        if self.flow_class is not None and self.self_reference_class(value) is self.flow_class:
            return ("class", self.flow_class.name)
        if value is attribute or isinstance(value, (ast.Name, ast.Attribute, ast.alias, ast.ClassDef)):
            return OPAQUE
        return self.module_value_kind(value)

    # An instance field is data when the class body assigns it or annotates it with value types.
    def instance_field_kind(self, declaration, name):
        for statement in declaration.body:
            if isinstance(statement, ast.AnnAssign) and isinstance(statement.target, ast.Name) and statement.target.id == name:
                if statement.value is not None:
                    return self.module_value_kind(statement.value)
                annotation = statement.annotation
                if isinstance(annotation, ast.Name) and isinstance(self.static_binding(self.tree, annotation.id), ast.ClassDef):
                    return ("class", annotation.id)
                return DATA if self.is_value_annotation(annotation) else OPAQUE
            if isinstance(statement, ast.Assign) and any(isinstance(target, ast.Name) and target.id == name for target in statement.targets):
                return self.module_value_kind(statement.value)
        return OPAQUE

    def is_value_annotation(self, annotation):
        for node in ast.walk(annotation):
            if isinstance(node, ast.Constant) and node.value is not None and node.value is not Ellipsis:
                return False
            if isinstance(node, ast.Name) and not self.is_builtin_name(node):
                qualified = self.qualified_import_name(node)
                if qualified is None or not self.is_pure_standard_library_call(qualified):
                    return False
        return True

    def combined_kind(self, kinds):
        resolved_kinds = [kind for kind in kinds if kind != CYCLE]
        if kinds and not resolved_kinds:
            return CYCLE
        kinds = resolved_kinds
        if not kinds or OPAQUE in kinds:
            return OPAQUE
        if all(kind == kinds[0] for kind in kinds):
            return kinds[0]
        if all(kind in (DATA, SDK) for kind in kinds):
            return DATA
        # A value that may be an instance of one module class is checked as that class, which is stricter.
        class_kinds = {kind for kind in kinds if isinstance(kind, tuple)}
        if len(class_kinds) == 1 and all(kind in (DATA, SDK) or isinstance(kind, tuple) for kind in kinds):
            return class_kinds.pop()
        return OPAQUE

    def is_builtin_name(self, name):
        if not isinstance(name, ast.Name) or not hasattr(builtins, name.id):
            return False
        return self.binding_scope(name) is self.tree and name.id not in self.scope_bindings.get(self.tree, {})

    def is_allowed_qualified_value(self, qualified):
        if qualified == "dex" or qualified.startswith("dex."):
            return qualified.rsplit(".", 1)[-1] not in PYTHON_DEX_EXTERNAL_NAMES
        return self.is_pure_standard_library_call(qualified)

    def is_pure_standard_library_call(self, qualified):
        if qualified in PYTHON_PURE_STANDARD_LIBRARY_CALLS:
            return True
        if qualified in PYTHON_DENIED_STANDARD_LIBRARY_CALLS:
            return False
        parts = qualified.split(".")
        return any(".".join(parts[:length]) in PYTHON_PURE_STANDARD_LIBRARY_MODULES for length in range(1, len(parts) + 1))

    # Returns the dotted import path that expression names, including dotted imports such as urllib.parse.
    def qualified_import_name(self, expression):
        if isinstance(expression, ast.Attribute):
            owner = self.qualified_import_name(expression.value)
            return f"{owner}.{expression.attr}" if owner else None
        if not isinstance(expression, ast.Name):
            return None
        scope = self.binding_scope(expression)
        binding = self.static_binding(scope, expression.id)
        if binding is None and expression.id not in self.declared_global_names:
            # import urllib.parse and import urllib.request both bind urllib.
            bindings = self.scope_bindings.get(scope, {}).get(expression.id, [])
            if bindings and all(isinstance(item, ast.alias) and isinstance(self.parents.get(item), ast.Import) and not item.asname for item in bindings):
                return expression.id
        statement = self.parents.get(binding)
        if not isinstance(binding, ast.alias):
            return None
        if isinstance(statement, ast.ImportFrom):
            module = "." * statement.level + (statement.module or "")
            return f"{module}.{binding.name}" if statement.level == 0 else f"{module}:{binding.name}"
        if binding.asname:
            return binding.name
        return binding.name.split(".")[0]

    # Standard-library I/O and known I/O packages are definite; other imports, such as dateutil, may be pure.
    def imported_callee(self, callee, qualified):
        if qualified == "dex" or qualified.startswith("dex."):
            return callee
        top_level = qualified.split(".")[0]
        if ":" not in qualified and (top_level in sys.stdlib_module_names or top_level in PYTHON_KNOWN_IO_PACKAGES):
            return callee
        return UncertainCallee(callee)

    # Returns whether an opaque receiver comes from an import that may be pure, rather than from self or a parameter.
    def is_uncertain_receiver(self, receiver, scope, depth):
        root = receiver
        while isinstance(root, (ast.Attribute, ast.Call, ast.Subscript, ast.Await)):
            root = root.func if isinstance(root, ast.Call) else root.value
        if depth > PYTHON_MAXIMUM_HELPER_DEPTH:
            return False
        if isinstance(root, (ast.BoolOp, ast.IfExp)):
            operands = root.values if isinstance(root, ast.BoolOp) else [root.body, root.orelse]
            return self.are_uncertain_operands(operands, scope, depth + 1)
        if not isinstance(root, ast.Name) or root.id == "self":
            return False
        qualified = self.qualified_import_name(root)
        if qualified is not None:
            # A project value the analyzer resolved but could not prove pure, such as a module-level client, stays definite.
            if self.project_module_target(qualified) is not None:
                return False
            return isinstance(self.imported_callee("", qualified), UncertainCallee)
        binding_scope = self.binding_scope(root)
        bindings = self.scope_bindings.get(binding_scope, {}).get(root.id, [])
        if len(bindings) != 1 or not isinstance(bindings[0], ast.Name):
            return False
        statement = self.parents.get(bindings[0])
        if not isinstance(statement, (ast.Assign, ast.AnnAssign)) or statement.value is None:
            return False
        return self.is_uncertain_receiver(statement.value, scope, depth + 1)

    # Constant operands, such as None, are skipped; any operand that is not an uncertain reference keeps it definite.
    def are_uncertain_operands(self, operands, scope, depth):
        kinds = [self.operand_certainty(operand, scope, depth) for operand in operands]
        return "uncertain" in kinds and all(kind in ("uncertain", "constant") for kind in kinds)

    # Returns "constant", "uncertain" for a plain name, attribute, or call of an uncertain value, or "definite".
    def operand_certainty(self, operand, scope, depth):
        if isinstance(operand, ast.Constant) or self.is_constant_name(operand):
            return "constant"
        root = operand
        while isinstance(root, (ast.Attribute, ast.Call)):
            root = root.func if isinstance(root, ast.Call) else root.value
        if isinstance(root, ast.Name) and self.is_uncertain_receiver(operand, scope, depth):
            return "uncertain"
        return "definite"

    def is_constant_name(self, expression):
        if not isinstance(expression, ast.Name):
            return False
        bindings = self.scope_bindings.get(self.binding_scope(expression), {}).get(expression.id, [])
        statement = self.parents.get(bindings[0]) if len(bindings) == 1 else None
        return isinstance(statement, (ast.Assign, ast.AnnAssign)) and isinstance(statement.value, ast.Constant)

    # Project modules are parsed, never imported or run, so following them executes no project code.
    def project_module_call(self, callee, target, arguments, keywords, scope):
        analyzer, kind, node = target
        if kind in ("function", "class") and not all(analyzer.is_followed_project_decorator(decorator) for decorator in node.decorator_list):
            # A decorator may replace the function or class with code that does I/O.
            return callee, OPAQUE, True
        if kind == "function":
            parameter_kinds = {
                name: parameter_kind if parameter_kind in (DATA, SDK, CONTEXT) else OPAQUE
                for name, parameter_kind in self.helper_parameter_kinds(node, None, arguments, keywords, scope, analyzer).items()
            }
            analyzer.external_call_owner_id = ""
            external, result_kind, is_exact = analyzer.helper_call_with_kinds(callee, node, None, parameter_kinds, scope.depth, RETURNED_KIND)
            return external, result_kind if external is None else OPAQUE, is_exact
        if kind == "class":
            argument_kinds = [OPAQUE if isinstance(argument, ast.Starred) else self.argument_kind(argument, scope) for argument in arguments]
            argument_kinds += [OPAQUE if keyword.arg is None else self.argument_kind(keyword.value, scope) for keyword in keywords]
            analyzer.default_parameter_kind = DATA if all(argument_kind in (DATA, SDK, CONTEXT) for argument_kind in argument_kinds) else OPAQUE
            analyzer.external_call_owner_id = ""
            try:
                external, _, is_exact = analyzer.construction_call(callee, node, [], [], ExternalCallScope(None, None, {}, scope.depth))
            finally:
                analyzer.default_parameter_kind = DATA
            return external, DATA if external is None else OPAQUE, is_exact
        return callee, OPAQUE, True

    # The Step method decorators, plus dataclasses.dataclass, whose generated methods the constructor check reads.
    def is_followed_project_decorator(self, decorator):
        if self.is_followed_step_method_decorator(decorator):
            return True
        return self.qualified_import_name(decorator.func if isinstance(decorator, ast.Call) else decorator) == "dataclasses.dataclass"

    # A project-module value is a Dex SDK value or data only when the module builds it from allowed calls.
    def project_module_value_kind(self, qualified):
        target = self.project_module_target(qualified)
        if target is None:
            return OPAQUE
        analyzer, kind, node = target
        if kind == "class_attribute":
            return analyzer.class_attribute_kind(*node)
        if kind != "value":
            return OPAQUE
        value_kind = analyzer.module_value_kind(node)
        return value_kind if value_kind in (DATA, SDK) else OPAQUE

    # Returns (module analyzer, "function" | "class" | "class_attribute" | "value", node) for a project-module name, or None.
    def project_module_target(self, qualified, reexport_depth=0):
        if reexport_depth > PYTHON_MAXIMUM_REEXPORT_DEPTH or not self.path:
            return None
        if ":" in qualified:
            module, _, rest = qualified.partition(":")
            level = len(module) - len(module.lstrip("."))
            base = os.path.dirname(os.path.abspath(self.path))
            # A relative import stays inside packages: every directory it climbs through has an __init__.py.
            for climbed in range(level):
                if not os.path.isfile(os.path.join(base, "__init__.py")):
                    return None
                if climbed < level - 1:
                    base = os.path.dirname(base)
            module_path = self.project_module_path(base, [part for part in module[level:].split(".") if part])
            names = rest.split(".")
        else:
            parts = qualified.split(".")
            module_path = self.project_module_path(self.project_boundary()["import_root"], parts[:1])
            names = parts[1:]
        if module_path is None or not names:
            return None
        return self.project_member_target(module_path, names, reexport_depth)

    # Resolves names[0] in a module as Python does for from-imports: a package binding first, then a submodule.
    # A package that binds the name and also has a submodule of that name is ambiguous, so it stays unresolved.
    def project_member_target(self, module_path, names, reexport_depth):
        analyzer = self.project_module_analyzer(module_path)
        if analyzer is None:
            return None
        is_bound = names[0] in analyzer.scope_bindings.get(analyzer.tree, {})
        submodule = None
        if os.path.basename(module_path) == "__init__.py" and len(names) > 1:
            submodule = self.project_module_path(os.path.dirname(module_path), names[:1])
        if is_bound and submodule is not None:
            return None
        if is_bound:
            return analyzer.project_module_binding(names, reexport_depth)
        if submodule is not None:
            return self.project_member_target(submodule, names[1:], reexport_depth)
        return None

    def project_module_binding(self, names, reexport_depth):
        binding = self.static_binding(self.tree, names[0])
        if isinstance(binding, ast.ClassDef):
            if len(names) == 1:
                return self, "class", binding
            return (self, "class_attribute", (binding, names[1])) if len(names) == 2 else None
        if len(names) != 1:
            return None
        if isinstance(binding, (ast.FunctionDef, ast.AsyncFunctionDef)):
            return self, "function", binding
        if isinstance(binding, ast.alias):
            # A package re-export, such as from .helpers import parse_local_time in __init__.py.
            statement = self.parents.get(binding)
            if not isinstance(statement, ast.ImportFrom):
                return None
            module = "." * statement.level + (statement.module or "")
            qualified = f"{module}.{binding.name}" if statement.level == 0 else f"{module}:{binding.name}"
            return self.project_module_target(qualified, reexport_depth + 1)
        statement = self.assignment_statement(self.tree, binding) if binding is not None else None
        return (self, "value", statement.value) if statement is not None else None

    # Returns the import root fixed by the Flow file: the directory above its outermost package, or its own directory.
    # Every analyzer of one run shares it, so a project module never moves the boundary.
    def project_boundary(self):
        boundary = self.project_module_analyzers.get("")
        if boundary is None:
            source_directory = os.path.dirname(os.path.abspath(self.path))
            import_root = source_directory
            while os.path.isfile(os.path.join(import_root, "__init__.py")) and os.path.dirname(import_root) != import_root:
                import_root = os.path.dirname(import_root)
            boundary = {"import_root": import_root}
            self.project_module_analyzers[""] = boundary
        return boundary

    # Python prefers a package directory over a same-named module file.
    # A module outside the import root, under an installed-package directory, or reached through a symbolic link stays unresolved.
    def project_module_path(self, root, parts):
        if any(not part.isidentifier() for part in parts):
            return None
        import_root = os.path.abspath(self.project_boundary()["import_root"])
        for candidate in (os.path.join(root, *parts, "__init__.py"), os.path.join(root, *parts) + ".py"):
            if not os.path.isfile(candidate):
                continue
            relative = os.path.relpath(os.path.abspath(candidate), import_root)
            components = relative.split(os.sep)
            if relative.startswith(os.pardir) or any(component in PYTHON_INSTALLED_PACKAGE_DIRECTORIES for component in components):
                return None
            path = import_root
            for component in components:
                path = os.path.join(path, component)
                if os.path.islink(path):
                    return None
            return path
        return None

    def project_module_analyzer(self, module_path):
        analyzers = self.project_module_analyzers
        self.project_boundary()
        analyzers.setdefault(os.path.abspath(self.path), self)
        if module_path in analyzers:
            return analyzers[module_path]
        analyzers[module_path] = None
        try:
            with open(module_path, encoding="utf-8") as module_file:
                source = module_file.read()
            analyzer = type(self)(module_path, source, "")
            analyzer.tree = ast.parse(source, filename=module_path)
        except (OSError, UnicodeDecodeError, SyntaxError, ValueError):
            return None
        analyzer.project_module_analyzers = analyzers
        analyzer.parents = {child: parent for parent in ast.walk(analyzer.tree) for child in ast.iter_child_nodes(parent)}
        analyzer.index_imports()
        analyzer.index_classes()
        analyzer.index_bindings()
        analyzers[module_path] = analyzer
        return analyzer
