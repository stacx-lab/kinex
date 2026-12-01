"""Rest-to-rest joint move timing within velocity and acceleration limits; standard library only."""

import math

from kinex.common.geometry import number

# Planning rates when neither a plan nor the joint sets a lower one: (rotary, prismatic) in rad or m per s and s².
DEFAULT_RATES = {"max_velocity": (1.0, 0.1), "max_acceleration": (3.0, 0.3)}


def joint_rate(joint, key, requested=None):
    """A joint's planning rate for key (max_velocity or max_acceleration): the requested rate, or the
    default, capped by the joint's own limit."""
    limit = joint.get(key)
    if limit is not None and number(limit, key) <= 0:
        raise ValueError(f"{key} must be positive")
    if requested is None:
        rotary, linear = DEFAULT_RATES[key]
        requested = linear if joint["type"] == "prismatic" else rotary
    if number(requested, key) <= 0:
        raise ValueError(f"{key} must be positive")
    return min(requested, limit) if limit is not None else requested


def travel(joint, start, target):
    """Signed travel from start to target; a continuous joint takes the shorter way round."""
    distance = target - start
    if joint["type"] == "continuous":
        distance = math.atan2(math.sin(distance), math.cos(distance))
    return distance


def rest_to_rest_s(distance, velocity, acceleration):
    """Duration of a quintic rest-to-rest move over distance within velocity and acceleration: the exact
    extrema of 10s^3 - 15s^4 + 6s^5 and its derivatives."""
    return max(1.875 * abs(distance) / velocity, math.sqrt(10 / math.sqrt(3) * abs(distance) / acceleration))


def move_s(joints, start, target):
    """Duration of a synchronized rest-to-rest move from start to target at the default planning rates."""
    return max((rest_to_rest_s(travel(joint, a, b), joint_rate(joint, "max_velocity"),
                               joint_rate(joint, "max_acceleration"))
                for joint, a, b in zip(joints, start, target, strict=True)), default=0.0)
