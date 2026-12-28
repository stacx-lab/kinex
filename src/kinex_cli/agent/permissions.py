"""Permission policy for model requests, including Pi's own file and shell tools."""


class Permissions:
    def __init__(self, ws, *, mode, allow, external):
        self.ws = ws
        self.allow = frozenset(allow)
        self.external = external
        self.reset(mode)

    def reset(self, mode):
        if mode not in ("ask", "auto", "yolo"):
            raise ValueError("Expected ask, auto or yolo")
        self.mode = mode
        # Replace the set so pending confirmations cannot grant access after reset.
        self.granted = set()

    async def authorize(self, name, args, confirm):
        action = args.get("action")
        if name in ("skill", "lib") or (name, action) in (("record", "status"), ("setup_plan", "read")):
            return
        permission = {
            "profile_write": "profile_write",
            "device": "device_read" if action == "status" else "device_act",
            "record": "device_read" if action == "snap" else "record",
            "setup_plan": "setup_plan",
        }.get(name, "python_tool")
        await self.check(permission, args, confirm, name, action)

    def rule(self, permission):
        rules = self.ws.config().get("permission", {})
        if not isinstance(rules, dict):
            raise PermissionError("Invalid workspace permission rules")
        rule = rules.get(permission)
        if rule == "deny" or permission in rules and rule not in ("allow", "ask"):
            raise PermissionError(f"Workspace denied {permission}")
        return rule

    async def check(self, permission, args, confirm, name=None, action=None):
        rule = self.rule(permission)
        if rule == "allow" or self.mode != "ask" or permission in self.allow or permission in self.granted:
            return
        if rule is None:
            if self.external or permission in ("profile_write", "setup_plan"):
                return
            if (name, action) == ("device", "status"):
                return
        if confirm:
            grants = self.granted
            reply = await confirm(permission, args)
            if self.granted is not grants:
                raise PermissionError("Approval expired after a tool or mode change")
            self.rule(permission)  # An operator may have denied it while the dialog was open.
            if reply == "session":
                self.granted.add(permission)
            if reply:
                return
        raise PermissionError(f"Approval required for {permission}. Grant --allow {permission} at launch.")
