"""Reads the scenario file name out of a finished match's `options` blob.

`mapname` is just "my map" for every custom scenario, so the lobby settings are
the only place the scenario shows up, e.g.
"The_Hobbit_V1,2c Legacy.aoe2scenario". It is what tells a Hobbit 3v3 from a
4v4 that lost two players.

The blob is base64, then zlib, then a JSON-quoted base64 string, then one count
byte followed by length-prefixed "key:value" strings. Key 38 is the scenario.

Shared by scrape_matches.py and rebuild_matches.py; checked by
tests/scenario_options_test.py.
"""

import base64
import json
import re
import zlib
from typing import Any, Dict, List

SCENARIO_OPTION_KEY = "38"

# A Hobbit 3v3, e.g. "The_Hobbit_V3vs3 V1,0e  Legacy.aoe2scenario", is the usual
# scenario without p4 and p8. js/core/matchRules.js keeps its own copy of this
# pattern; change both together.
HOBBIT_3V3 = re.compile(r"hobbit.*3[\s_]*vs?[\s_]*3", re.IGNORECASE)
SEATS_3V3 = {"p1", "p2", "p3", "p5", "p6", "p7"}


def decode_options(b64: str) -> Dict[str, str]:
    try:
        text = zlib.decompress(base64.b64decode(b64)).decode("latin-1")
        if text.startswith('"'):
            text = json.loads(text)
        blob = base64.b64decode(text)
    except Exception:
        return {}

    options: Dict[str, str] = {}
    pos = 1  # skip the count byte; the entries carry their own lengths
    while pos + 4 <= len(blob):
        size = int.from_bytes(blob[pos:pos + 4], "little")
        pos += 4
        if size <= 0 or pos + size > len(blob):
            break
        entry = blob[pos:pos + size].decode("utf-8", errors="replace")
        pos += size
        key, sep, value = entry.partition(":")
        if sep:
            options[key] = value
    return options


def scenario_name(match: Dict[str, Any]) -> str:
    return decode_options(match.get("options") or "").get(SCENARIO_OPTION_KEY, "").strip()


def is_hobbit_3v3(scenario: str) -> bool:
    return bool(HOBBIT_3V3.search(scenario))


def seated_3v3(members: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Only the players in the six seats that play.

    The lobby still has eight slots. An empty one comes back as profile "-1",
    and whoever sits in p4 or p8 is only watching.
    """
    return [
        member for member in members
        if member.get("civ_position") in SEATS_3V3 and member["profile_id"] != "-1"
    ]
