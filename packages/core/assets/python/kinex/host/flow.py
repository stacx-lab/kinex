"""Flow charts for the TypeScript runtime: `flow.py FILE FUNCTION LIB_ROOT...` prints,
as JSON, the structured flow of a function, or of the whole program in FILE when
FUNCTION is empty, and of every function it can reach.

Source is parsed, never imported, so charting a program runs none of it. A flow is a
tree of steps: device operations, calls that open into the callee's own flow, subagent
judgments, and the branches, loops, scopes and concurrency around them. Each step shows
the source it comes from; computation draws nothing.
"""
import ast
import itertools
import json
import os
import sys
from importlib.machinery import PathFinder

DEFS = (ast.FunctionDef, ast.AsyncFunctionDef)
OPAQUE = (*DEFS, ast.Lambda, ast.ClassDef)
COMPREHENSIONS = (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)
# What a device's operation is reached through, with what calling it does.
ENDPOINTS = {"topic": None, "service": "request", "action": "act"}
SPAWN = {"asyncio.create_task", "asyncio.ensure_future"}
LIB = "kinex.lib"
LIMIT = 400


def dotted(node):
    """The names of an attribute chain such as a.b.c, or None for any other expression."""
    names = []
    while isinstance(node, ast.Attribute):
        names.append(node.attr)
        node = node.value
    return [node.id, *reversed(names)] if isinstance(node, ast.Name) else None


def spec(names, search):
    """What Python would import for a dotted module below search, without importing it."""
    found = None
    for name in names:
        found = PathFinder.find_spec(name, search) if search is not None else None
        if found is None:
            return None
        search = found.submodule_search_locations
    return found


class Module:
    def __init__(self, file, roots):
        self.file = file
        with open(file, encoding="utf-8") as handle:
            self.source = handle.read()
        self.lines = self.source.splitlines()
        self.tree = ast.parse(self.source, file)
        self.functions = {node.name: node for node in self.tree.body if isinstance(node, DEFS)}
        self.name = self.package = None
        for root in roots:
            relative = os.path.relpath(file, root)
            if not relative.startswith(os.pardir):
                parts = relative[:-len(".py")].split(os.sep)
                package = parts[-1] == "__init__"
                self.name = ".".join([LIB, *parts[:-1 if package else None]])
                self.package = self.name if package else self.name.rpartition(".")[0]
                break
        # Every name an import binds, as the dotted name it stands for.
        self.aliases = {}
        for node in ast.walk(self.tree):
            if isinstance(node, ast.Import):
                for item in node.names:
                    self.aliases[item.asname or item.name.partition(".")[0]] = item.name if item.asname else item.name.partition(".")[0]
            elif isinstance(node, ast.ImportFrom):
                base = node.module or ""
                if node.level:
                    if self.package is None:
                        continue
                    parent = self.package.split(".")[:len(self.package.split(".")) - node.level + 1]
                    base = ".".join([*parent, *([base] if base else [])])
                for item in node.names:
                    self.aliases[item.asname or item.name] = f"{base}.{item.name}"


class Charts:
    def __init__(self, roots):
        self.roots = roots
        self.modules = {}
        self.functions = {}
        self.problems = []

    def module(self, file):
        file = os.path.realpath(file)
        if file not in self.modules:
            try:
                self.modules[file] = Module(file, self.roots)
            except (OSError, SyntaxError, ValueError) as error:
                self.modules[file] = None
                self.problems.append(f"{file}: {error}")
        return self.modules[file]

    def locate(self, name, origin, seen=()):
        """The (module, function) a dotted name calls, following re-exports."""
        parts = name.split(".")
        if parts[:2] == LIB.split("."):
            search, parts = self.roots, parts[2:]
        elif origin.name is None:
            search = [os.path.dirname(origin.file)]
        else:
            return None
        *modules, function = parts
        found = spec(modules, search) if modules else None
        if not found or not found.origin or not found.origin.endswith(".py"):
            return None
        module = self.module(found.origin)
        if module is None or (module.file, function) in seen:
            return None
        if function in module.functions:
            return module, function
        alias = module.aliases.get(function)
        return self.locate(alias, module, (*seen, (module.file, function))) if alias else None

    def chart(self, module, qualified, node, outer=None, bind=None):
        """Chart a function, or a whole program from its module node, once per set of devices its
        parameters are bound to, and return its identifier."""
        bound = ", ".join(f"{name}={found[0]}" for name, found in (bind or {}).items())
        identifier = f"{module.file}::{qualified}" + (f"[{bound}]" if bound else "")
        if identifier not in self.functions and len(self.functions) < LIMIT:
            file = os.path.basename(module.file)
            if isinstance(node, ast.Module):
                path, signature, line, end = file, "", 1, len(module.lines)
            else:
                path = f"{module.name[len(LIB) + 1:]}.{qualified}".lstrip(".") if module.name else f"{file}:{qualified}"
                header = []
                for row in module.lines[node.lineno - 1:node.body[0].lineno]:
                    header.append(row.split("#")[0].strip())
                    if header[-1].endswith(":"):
                        break
                signature = " ".join(" ".join(header).split()).removesuffix(":")
                line, end = node.lineno, node.end_lineno
            entry = self.functions[identifier] = {
                "id": identifier, "path": path, "name": qualified.rpartition(".")[2] or file, "file": module.file, "line": line, "end": end,
                "signature": signature, "doc": ast.get_docstring(node) or "", "source": "\n".join(module.lines[line - 1:end]),
            }
            entry["bound"] = bound
            entry["body"] = Function(self, module, qualified, node, outer, bind).block(node.body)
        return identifier if identifier in self.functions else None


class Function:
    """One function's statements as steps. A leaf step's text is the source it comes from:
    the whole statement when that is the step's only work, else its own expression."""

    def __init__(self, charts, module, qualified, node, outer=None, bind=None):
        self.charts, self.module, self.qualified = charts, module, qualified
        # Functions defined inside this one or around it; the names bound to devices, to their
        # operations, to goals and tasks that run until awaited (handles), and to coroutines
        # that run only where they are awaited (pending); and the name each call is assigned to.
        self.nested = dict(outer.nested) if outer else {}
        self.devices = {**(outer.devices if outer else {}), **(bind or {})}
        self.endpoints = dict(outer.endpoints) if outer else {}
        self.handles = set(outer.handles) if outer else set()
        self.pending, self.bound = {}, {}
        pending = list(node.body)
        while pending:
            child = pending.pop()
            if isinstance(child, DEFS):
                self.nested[child.name] = (f"{qualified}.{child.name}".lstrip("."), child, self)
            elif not isinstance(child, OPAQUE):
                pending.extend(ast.iter_child_nodes(child))

    def text(self, node, limit=100):
        """An expression or statement as written, on one line."""
        value = " ".join((ast.get_source_segment(self.module.source, node) or ast.unparse(node)).split())
        return value if len(value) <= limit else value[:limit - 1] + "…"

    def qualify(self, names):
        """A dotted name with its import resolved."""
        return ".".join([self.module.aliases.get(names[0], names[0]), *names[1:]]) if names else None

    def name(self, call):
        return self.qualify(dotted(call.func))

    def device(self, node):
        """The device an expression is, as (name or its expression, whether it is computed): device(...) or a
        name bound to one. None for any other expression."""
        if isinstance(node, ast.Name):
            return self.devices.get(node.id)
        if isinstance(node, ast.Call) and self.name(node) == "kinex.device" and node.args:
            first = node.args[0]
            literal = isinstance(first, ast.Constant) and isinstance(first.value, str)
            return (first.value if literal else "{" + self.text(first, 30) + "}"), not literal

    def endpoint(self, node):
        """The operation an expression is: a device's topic, service or action, or a name bound to one."""
        if isinstance(node, ast.Name):
            return self.endpoints.get(node.id)
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr in ENDPOINTS and node.args:
            device, first = self.device(node.func.value), node.args[0]
            literal = isinstance(first, ast.Constant) and isinstance(first.value, str)
            if device:
                return {"operation": f"{device[0]}.{first.value if literal else '{' + self.text(first, 30) + '}'}",
                        "device": None if device[1] else device[0], "dynamic": device[1] or not literal, "transport": node.func.attr}

    def io(self, endpoint, verb, source, at):
        return {"kind": "io", "verb": verb, "operation": endpoint["operation"], "device": endpoint["device"],
                "dynamic": endpoint["dynamic"], "text": self.text(source), **at}

    def resolve(self, name):
        """The (module, qualified name, node, outer function) a called name opens, or None."""
        if name in self.nested:
            qualified, node, outer = self.nested[name]
            return self.module, qualified, node, outer
        if name in self.module.functions:
            return self.module, name, self.module.functions[name], None
        found = self.charts.locate(name, self.module)
        return (found[0], found[1], found[0].functions[found[1]], None) if found else None

    def target(self, name, call=None):
        """The chart a called name opens, specialised to the devices the call passes."""
        found = self.resolve(name)
        if found is None:
            return None
        module, qualified, node, outer = found
        bind = {}
        if call is not None:
            parameters = [argument.arg for argument in (*node.args.posonlyargs, *node.args.args)]
            positional = itertools.takewhile(lambda argument: not isinstance(argument, ast.Starred), call.args)
            passed = [*zip(parameters, positional), *((keyword.arg, keyword.value) for keyword in call.keywords if keyword.arg)]
            bind = {parameter: device for parameter, argument in passed if (device := self.device(argument))}
        return self.charts.chart(module, qualified, node, outer, bind)

    def coroutine(self, node):
        """Whether an expression calls a charted async function, which runs only where it is awaited."""
        if not isinstance(node, ast.Call) or not dotted(node.func):
            return False
        found = self.resolve(self.name(node))
        return found is not None and isinstance(found[2], ast.AsyncFunctionDef)

    def started(self, node):
        """Whether an expression starts work that runs until awaited: a goal or a task."""
        if not isinstance(node, ast.Call):
            return None
        called = self.endpoint(node.func)
        if called and called["transport"] == "action":
            return "goal"
        if self.name(node) in SPAWN:
            return "task"

    def steps(self, node):
        """The steps an expression performs, in evaluation order."""
        if node is None or isinstance(node, OPAQUE):
            return []
        at = {"line": node.lineno, "end": node.end_lineno} if hasattr(node, "lineno") else {}
        if isinstance(node, COMPREHENSIONS):
            first, *rest = node.generators
            elements = [node.key, node.value] if isinstance(node, ast.DictComp) else [node.elt]
            inner = [step for part in (*first.ifs, *rest, *elements) for step in self.steps(part)]
            header = " ".join(f"for {self.text(g.target, 30)} in {self.text(g.iter, 40)}" for g in (first, *rest))
            return self.steps(first.iter) + ([{"kind": "loop", "header": header, "body": inner, "orelse": [], **at}] if inner else [])
        if isinstance(node, ast.Await) and isinstance(node.value, ast.Name):
            if node.value.id in self.pending:
                return self.deferred(node.value.id)
            if node.value.id in self.handles:
                return [{"kind": "join", "handle": node.value.id, "text": self.text(node), **at}]
        if isinstance(node, ast.Await) and isinstance(node.value, ast.Call):
            found = self.call(node.value, at)
            if found is None:
                # An awaited call is a point where the program waits, even when its target is unknown.
                found = self.steps(node.value.func) + self.inputs(node.value) + [{"kind": "call", "text": self.text(node.value), "target": None, **at}]
            if found and "text" in found[-1]:
                found[-1]["text"] = self.text(node)
            return found
        if isinstance(node, ast.Call):
            found = self.call(node, at)
            return found if found is not None else self.steps(node.func) + self.inputs(node)
        return [step for child in ast.iter_child_nodes(node) for step in self.steps(child)]

    def deferred(self, name):
        """A bound coroutine runs where it is awaited: its steps there, shown as the statement that bound it."""
        call, statement = self.pending[name]
        found = self.steps(call)
        if found and "text" in found[-1]:
            found[-1].update(text=self.text(statement), line=statement.lineno, end=statement.end_lineno)
        return found

    def inputs(self, call, skip=0):
        """The steps of a call's arguments."""
        parts = [*call.args[skip:], *(keyword.value for keyword in call.keywords)]
        return [step for part in parts for step in self.steps(part)]

    def branch(self, argument):
        """One concurrent branch of a gather or wait."""
        if isinstance(argument, ast.Starred) and isinstance(argument.value, COMPREHENSIONS):
            loop = self.steps(argument.value)
            if loop and loop[-1]["kind"] == "loop":
                return {"each": loop[-1]["header"], "body": loop[-1]["body"]}
        if isinstance(argument, ast.Starred):
            return {"each": f"for each of {self.text(argument.value, 40)}", "body": []}
        if isinstance(argument, ast.Name):
            if argument.id in self.pending:
                return {"each": None, "body": self.deferred(argument.id)}
            at = {"line": argument.lineno, "end": argument.end_lineno}
            return {"each": None, "body": [{"kind": "join", "handle": argument.id, "text": argument.id, **at}]}
        return {"each": None, "body": self.steps(argument)}

    def call(self, call, at):
        """The steps of a call this chart understands, or None for any other call."""
        name, source = self.name(call), self.text(call)
        # A service or an action is called with its fields; a topic is read and commanded through its methods.
        called = self.endpoint(call.func)
        if called and ENDPOINTS[called["transport"]]:
            return self.inputs(call) + [self.io(called, ENDPOINTS[called["transport"]], call, at)]
        reached = self.endpoint(call.func.value) if isinstance(call.func, ast.Attribute) and call.func.attr in ("next", "publish") else None
        if reached and reached["transport"] == "topic":
            return self.inputs(call) + [self.io(reached, call.func.attr, call, at)]
        if name == "kinex.world.wait":
            return self.inputs(call) + [{"kind": "wait", "text": source, **at}]
        if name == "kinex.world.now":
            return self.inputs(call)
        if name == "kinex.subagent" and call.args:
            first = call.args[0]
            literal = isinstance(first, ast.Constant) and isinstance(first.value, str) and first.value.strip()
            shown = next((keyword.value for keyword in call.keywords if keyword.arg == "show"), None)
            shows = [self.text(key, 30) if not isinstance(key, ast.Constant) else str(key.value) for key in shown.keys if key] if isinstance(shown, ast.Dict) else []
            instruction = first.value.strip().splitlines()[0] if literal else self.text(first, 120)
            return self.inputs(call, 1) + [{"kind": "subagent", "instruction": instruction, "dynamic": not literal, "shows": shows, "text": source, **at}]
        if name == "kinex.finish":
            return self.inputs(call) + [{"kind": "exit", "how": "finish", "text": source, **at}]
        func = call.func
        if isinstance(func, ast.Attribute) and func.attr == "cancel" and isinstance(func.value, ast.Name) and func.value.id in self.handles:
            return [{"kind": "cancel", "handle": func.value.id, "text": source, **at}]
        if name in SPAWN or (isinstance(func, ast.Attribute) and func.attr == "create_task"):
            task = self.bound.get(id(call))
            if task and name in SPAWN:
                self.handles.add(task)
            return [{"kind": "spawn", "task": task, "text": source, "body": self.steps(call.args[0]) if call.args else [], **at}]
        if name == "asyncio.gather":
            return [{"kind": "parallel", "mode": "all", "text": source, "branches": [self.branch(argument) for argument in call.args], **at}]
        if name == "asyncio.wait" and call.args:
            mode = next((self.text(keyword.value) for keyword in call.keywords if keyword.arg == "return_when"), "")
            tasks = call.args[0].elts if isinstance(call.args[0], (ast.List, ast.Tuple, ast.Set)) else [ast.Starred(call.args[0])]
            return [{"kind": "parallel", "mode": "first" if "FIRST" in mode else "all", "text": source, "branches": [self.branch(task) for task in tasks], **at}]
        if name == "asyncio.wait_for" and call.args:
            return [{"kind": "scope", "label": source, "timeout": True, "body": self.steps(call.args[0]), **at}]
        if name == "asyncio.sleep":
            return self.inputs(call) + [{"kind": "wait", "text": source, **at}]
        skip, direct = 0, call
        if name == "asyncio.to_thread" and call.args and dotted(call.args[0]):
            names, skip, direct = dotted(call.args[0]), 1, None
            name = self.qualify(names)
        if not name:
            return None
        target = self.target(name, direct)
        if target is None and not name.startswith(f"{LIB}."):
            return None
        return self.inputs(call, skip) + [{"kind": "call", "text": source, "target": target, **at}]

    def scope(self, item, prefix):
        """The scope a with item opens, as (steps before it, its label, extra fields)."""
        expression = item.context_expr
        label = f"{prefix}with {self.text(item.context_expr, 60)}" + (f" as {self.text(item.optional_vars, 20)}" if item.optional_vars else "")
        if isinstance(expression, ast.Call):
            name = self.name(expression)
            if name in ("asyncio.timeout", "asyncio.timeout_at") and expression.args:
                return self.inputs(expression), label, {"timeout": True}
            if name == "asyncio.TaskGroup":
                return [], label, {}
        return self.steps(expression), label, {}

    def bind(self, statement):
        """Record the names a simple statement binds; True when all it binds are coroutines, which run later."""
        value = getattr(statement, "value", None)
        targets = getattr(statement, "targets", None) or [getattr(statement, "target", None)]
        if isinstance(targets[0], ast.Tuple) and isinstance(value, ast.Tuple) and len(targets[0].elts) == len(value.elts):
            pairs = list(zip(targets[0].elts, value.elts))
        else:
            pairs = [(targets[0], value)]
        deferred = 0
        for target, value in pairs:
            if not isinstance(target, ast.Name):
                continue
            if isinstance(value, ast.Call) and self.coroutine(value):
                self.pending[target.id] = (value, statement)
                deferred += 1
                continue
            if isinstance(value, ast.Await):
                value = value.value
            if isinstance(value, ast.Call):
                self.bound[id(value)] = target.id
                if self.device(value):
                    self.devices[target.id] = self.device(value)
                elif self.endpoint(value):
                    self.endpoints[target.id] = self.endpoint(value)
                elif self.started(value) == "goal":
                    self.handles.add(target.id)
        return deferred == len(pairs)

    def closes(self, statement):
        """The handles a statement awaits or cancels, each with the line that does."""
        found = {}
        for node in walk(statement):
            names = []
            if isinstance(node, ast.Await) and isinstance(node.value, ast.Name):
                names = [node.value]
            elif isinstance(node, ast.Call) and self.name(node) in ("asyncio.gather", "asyncio.wait", "asyncio.wait_for"):
                for argument in node.args:
                    names.extend(argument.elts if isinstance(argument, (ast.List, ast.Tuple, ast.Set)) else [argument])
            elif isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "cancel":
                names = [node.func.value]
            for name in names:
                if isinstance(name, ast.Name) and name.id in self.handles:
                    found[name.id] = min(found.get(name.id, node.lineno), node.lineno)
        return found

    def item(self, statement):
        """One statement as its steps, the handles it starts (None for one it does not name) and the handles it
        awaits or cancels with their lines; None for a statement that draws nothing."""
        at = {"line": statement.lineno, "end": statement.end_lineno}
        if isinstance(statement, (ast.Import, ast.ImportFrom, ast.Pass, ast.Global, ast.Nonlocal, *OPAQUE)):
            return None
        if isinstance(statement, ast.Expr) and isinstance(statement.value, ast.Constant):
            return None
        starts = []
        if isinstance(statement, ast.If):
            arms, current = [], statement
            while True:
                arms.append({"condition": self.text(current.test), "body": self.block(current.body)})
                following = current.orelse
                # An elif whose test performs steps stays nested: it runs only when reached.
                if len(following) != 1 or not isinstance(following[0], ast.If) or self.steps(following[0].test):
                    break
                current = following[0]
            found = self.steps(statement.test) + [{"kind": "branch", "arms": arms, "orelse": self.block(current.orelse), **at}]
        elif isinstance(statement, getattr(ast, "Match", ())):
            arms = [{"condition": f"{self.text(statement.subject, 30)} matches {self.text(case.pattern, 40)}", "body": self.block(case.body)} for case in statement.cases]
            found = self.steps(statement.subject) + [{"kind": "branch", "arms": arms, "orelse": [], **at}]
        elif isinstance(statement, ast.While):
            body = self.steps(statement.test) + self.block(statement.body)
            found = [{"kind": "loop", "header": f"while {self.text(statement.test)}", "body": body, "orelse": self.block(statement.orelse), **at}]
        elif isinstance(statement, (ast.For, ast.AsyncFor)):
            prefix = "async " if isinstance(statement, ast.AsyncFor) else ""
            header = f"{prefix}for {self.text(statement.target, 30)} in {self.text(statement.iter, 50)}"
            stream = self.endpoint(statement.iter)
            body = self.block(statement.body)
            if prefix:
                head = {"line": statement.lineno, "end": statement.lineno}
                body = [self.io(stream, "next", statement.iter, head) if stream else {"kind": "wait", "text": self.text(statement.iter), **head}, *body]
            found = self.steps(statement.iter) + [{"kind": "loop", "header": header, "body": body, "orelse": self.block(statement.orelse), **at}]
        elif isinstance(statement, (ast.With, ast.AsyncWith)):
            prefix = "async " if isinstance(statement, ast.AsyncWith) else ""
            opened = [self.scope(item, prefix) for item in statement.items]
            body = self.block(statement.body)
            for before, label, extra in reversed(opened):
                body = before + [{"kind": "scope", "label": label, "timeout": False, **extra, "body": body, **at}]
            found = body
        elif isinstance(statement, (ast.Try, getattr(ast, "TryStar", ast.Try))):
            handlers = [{"exception": self.text(handler.type, 50) if handler.type else "any error", "body": self.block(handler.body)} for handler in statement.handlers]
            found = [{"kind": "try", "body": self.block(statement.body), "handlers": handlers,
                      "orelse": self.block(statement.orelse), "final": self.block(statement.finalbody), **at}]
        elif isinstance(statement, (ast.Return, ast.Raise)):
            value = statement.value if isinstance(statement, ast.Return) else statement.exc
            found = self.steps(value)
            leave = {"kind": "exit", "how": "return" if isinstance(statement, ast.Return) else "raise", "text": self.text(statement), **at}
            # A value that is one step's result: that step shows the statement, the exit only its keyword.
            work = [step for step in found if not computes(step)]
            if len(work) == 1 and "text" in work[0] and work[0]["kind"] != "exit":
                work[0]["text"], leave["text"] = self.text(statement), ""
            found.append(leave)
        elif isinstance(statement, (ast.Break, ast.Continue)):
            found = [{"kind": "exit", "how": "break" if isinstance(statement, ast.Break) else "continue", "text": self.text(statement), **at}]
        else:
            value = getattr(statement, "value", None)
            kind = self.started(value)
            if self.bind(statement):
                # Binding a coroutine runs nothing: the statement is drawn where the coroutine is awaited.
                return None
            found = self.steps(statement)
            if kind and isinstance(statement, (ast.Assign, ast.Expr)):
                starts = [self.bound.get(id(value))]
            work = [step for step in found if not computes(step)]
            if len(work) == 1 and "text" in work[0]:
                work[0]["text"] = self.text(statement)
        return {"statement": statement, "steps": found, "starts": starts, "closes": self.closes(statement)}

    def block(self, statements):
        return self.assemble([found for statement in statements if (found := self.item(statement))])

    def assemble(self, items):
        steps = []

        def add(item):
            # Plain computation and bindings draw nothing: a name shows only in the statements that use it.
            steps.extend(step for step in item["steps"] if not computes(step))

        index = 0
        while index < len(items):
            if not items[index]["starts"]:
                add(items[index])
                index += 1
                continue
            # Work started without waiting runs beside the statements after it, until they await
            # or cancel it: one branch each, the rest of the program in the first, the statement
            # that ends the last of them as the join. Work never ended here runs on past the block.
            region, waiting, forever = [], set(), False
            while index < len(items):
                region.append(items[index])
                for handle in items[index]["starts"]:
                    if handle:
                        waiting.add(handle)
                    else:
                        forever = True
                waiting -= set(items[index]["closes"])
                index += 1
                if not waiting and not forever:
                    break
            steps.extend(self.fork(region, None if forever or waiting else region[-1]))
        return steps

    def fork(self, region, last):
        """The steps of a region where started work runs beside the program."""
        handles = [item for item in region if item["starts"]]
        rest = [item for item in region if not item["starts"] and item is not last]
        join, extra = None, []
        if last is not None:
            work = [step for step in last["steps"] if not computes(step)]
            parallel = work[0] if len(work) == 1 and work[0]["kind"] == "parallel" else None
            if len(work) == 1 and work[0]["kind"] in ("join", "cancel"):
                join = {"kind": work[0]["kind"], "text": self.text(last["statement"]), "line": last["statement"].lineno, "end": last["statement"].end_lineno}
            elif parallel and parallel["mode"] == "all":
                join = {"kind": "join", "text": self.text(last["statement"]), "line": last["statement"].lineno, "end": last["statement"].end_lineno}
                extra = [branch for branch in parallel["branches"] if not (len(branch["body"]) == 1 and branch["body"][0]["kind"] == "join" and branch["body"][0]["handle"] in self.handles)]
            else:
                rest.append(last)
        main = self.assemble(rest)
        if join and not main and not extra and len(handles) == 1:
            return [*handles[0]["steps"], join]
        branches = []
        for item in handles:
            handle = item["starts"][0]
            closer = next((other for other in region if handle and handle in other["closes"]), None)
            end = "join" if join and closer is last else "open" if closer is None else closer["closes"][handle]
            branches.append({"each": None, "body": item["steps"], "end": end})
        branches += [{**branch, "end": "join"} for branch in extra]
        first, final = region[0]["statement"], region[-1]["statement"]
        return [{"kind": "fork", "main": main, "branches": branches, "join": join, "line": first.lineno, "end": final.end_lineno}]


def walk(node):
    """Every node of a statement, not entering functions defined in it."""
    pending = [node]
    while pending:
        node = pending.pop()
        yield node
        pending.extend(child for child in ast.iter_child_nodes(node) if not isinstance(child, OPAQUE))


def computes(step, looping=False):
    """Whether a step and everything inside it is computation only."""
    kind = step["kind"]
    blocks = []
    if kind == "exit":
        return looping and step["how"] in ("break", "continue")
    if kind == "branch":
        blocks = [step["orelse"], *(arm["body"] for arm in step["arms"])]
    elif kind == "loop":
        blocks, looping = [step["body"], step["orelse"]], True
    elif kind == "scope" and not step["timeout"] and step["label"].startswith("with "):
        blocks = [step["body"]]
    elif kind == "try":
        blocks = [step["body"], step["orelse"], step["final"], *(handler["body"] for handler in step["handlers"])]
    elif kind != "compute":
        return False
    return all(computes(inner, looping) for block in blocks for inner in block)


def main(file, function, roots):
    charts = Charts([os.path.realpath(root) for root in roots])
    module = charts.module(file)
    if module is None:
        sys.exit(charts.problems[0])
    if function and function not in module.functions:
        defined = ", ".join(module.functions) or "no functions"
        sys.exit(f"{file} defines no function {function}; it defines {defined}")
    entry = charts.chart(module, function, module.functions[function] if function else module.tree)
    return {"entry": entry, "functions": charts.functions, "problems": charts.problems}


if __name__ == "__main__":
    print(json.dumps(main(sys.argv[1], sys.argv[2], sys.argv[3:])))
